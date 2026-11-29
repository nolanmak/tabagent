// #189: session names the user chose, in ~/.tabagent/session-names.json ({"names": {"<key>": "<name>"}}).
// The bridge and the CLI both read and write this file; the bridge re-reads it when its mtime changes, so a
// `tabagent sessions rename` reaches an open side panel. Only the user renames: the paired extension's pages
// (session.rename) and the local CLI. No tool reaches this.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanSessionName, sessionNameKey, SessionRenameSchema, validNameKey } from "@tabagent/protocol";
import { claudeNameKey } from "./agents/discovery";
import { home } from "./config";

export const SESSION_NAMES_MAX = 2000;

export function sessionNamesPath(): string {
  return join(home(), "session-names.json");
}

/** Names from the file's JSON, dropping anything malformed. */
export function parseNames(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const names = raw && typeof raw === "object" ? (raw as { names?: unknown }).names : undefined;
  if (!names || typeof names !== "object") return out;
  for (const [k, v] of Object.entries(names as Record<string, unknown>)) {
    const name = cleanSessionName(v);
    if (validNameKey(k) && name) out[k] = name;
  }
  return out;
}

export class SessionNameStore {
  private names: Record<string, string> = {};
  private mtime = -1;

  constructor(readonly path: string = sessionNamesPath()) {
    this.load();
  }

  /** Re-read the file; true when the names changed. */
  load(): boolean {
    let m = 0;
    try {
      m = statSync(this.path).mtimeMs;
    } catch {
      m = 0;
    }
    if (m === this.mtime) return false;
    this.mtime = m;
    let next: Record<string, string> = {};
    if (m) {
      try {
        next = parseNames(JSON.parse(readFileSync(this.path, "utf8")));
      } catch {
        next = {};
      }
    }
    const changed = JSON.stringify(next) !== JSON.stringify(this.names);
    this.names = next;
    return changed;
  }

  all(): Record<string, string> {
    return { ...this.names };
  }

  get(key: string): string | undefined {
    return this.names[key];
  }

  /** The user's name for a TabAgent session, if any. */
  forSession(s: { id: string; label: string }): string | undefined {
    return this.names[sessionNameKey(s)];
  }

  /** Set a name, or reset it with an empty/null name. Returns the stored name (null after a reset). */
  set(key: string, raw: string | null): string | null {
    if (!validNameKey(key)) throw new Error(`Not a session key: ${key}`);
    this.load();
    const name = cleanSessionName(raw);
    const next = { ...this.names };
    if (name) next[key] = name;
    else delete next[key];
    const keys = Object.keys(next);
    // Oldest entries go first when the file grows past the cap (insertion order is kept by JSON).
    for (const k of keys.slice(0, Math.max(0, keys.length - SESSION_NAMES_MAX))) delete next[k];
    this.write(next);
    this.names = next;
    return name;
  }

  private write(names: Record<string, string>) {
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ names }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      /* windows */
    }
    try {
      this.mtime = statSync(this.path).mtimeMs;
    } catch {
      /* gone already */
    }
  }
}

/** Route one extension message; true when it was a session.rename (answered). Paired socket only (the caller checks). */
export function onSessionNamesMessage(msg: unknown, d: { store: SessionNameStore; send(m: unknown): void; changed(): void; audited?(data: Record<string, unknown>): void }): boolean {
  if ((msg as { type?: unknown })?.type !== "session.rename") return false;
  const m = SessionRenameSchema.safeParse(msg);
  if (!m.success || !validNameKey(m.data.key)) {
    const id = typeof (msg as { id?: unknown }).id === "string" ? String((msg as { id: string }).id).slice(0, 200) : "";
    if (id) d.send({ type: "session.renamed", id, ok: false, code: "BAD_REQUEST" });
    return true;
  }
  try {
    const name = d.store.set(m.data.key, m.data.name);
    // The key only: names are the user's own words and stay out of the audit log.
    d.audited?.({ key: m.data.key, reset: name === null });
    d.send({ type: "session.renamed", id: m.data.id, ok: true, name });
    d.changed();
  } catch {
    d.send({ type: "session.renamed", id: m.data.id, ok: false, code: "ERROR" });
  }
  return true;
}

// ---------------------------------------------------------------------------
// `tabagent sessions rename <id> <name>`: which key an id the user typed means
// ---------------------------------------------------------------------------

export interface ResolveCtx {
  /** Recorded sessions (id and label), to find the client label of a random-id MCP session. */
  recordings: readonly { sessionId: string; sessionLabel: string }[];
  /** Claude's session id for a live agent id (`claude:<pid>:<startedAt>`), from its session record. */
  claudeSessionId?: (pid: number, startedAt: number) => string | undefined;
}

/**
 * A key as typed (`claude:<session id>` (stored as its digest), `claude:h-<digest>`, `codex:<thread>`, `session:…`, `client:<label>`, `agent:…`), a TabAgent
 * session id (`rest:…`, or a recorded `mcp:…` / `mcp-…`), or an agent id from the side panel (`claude:<pid>:<startedAt>`).
 */
export function resolveSessionKey(id: string, ctx: ResolveCtx): { key: string } | { error: string } {
  const raw = id.trim();
  const agent = /^claude:(\d+):(\d+)$/.exec(raw);
  if (agent) {
    const sid = ctx.claudeSessionId?.(Number(agent[1]), Number(agent[2]));
    return sid ? { key: claudeNameKey(sid) } : { error: `No running Claude session ${raw}. Use its session id: tabagent sessions rename claude:<session id> <name>` };
  }
  if (raw.startsWith("rest:")) return { key: sessionNameKey({ id: raw, label: "" }) };
  // Claude's own session id, as `claude --resume` shows it: stored under its digest, like the panel's renames.
  const claudeSid = /^claude:(?!h-)([A-Za-z0-9-]{1,100})$/.exec(raw);
  if (claudeSid) return { key: claudeNameKey(claudeSid[1]) };
  if (validNameKey(raw)) return { key: raw };
  // An MCP session id names its client only through its label: find it among the recorded sessions.
  const rec = ctx.recordings.find((r) => r.sessionId === raw);
  if (rec) return { key: sessionNameKey({ id: rec.sessionId, label: rec.sessionLabel }) };
  return { error: `Unknown session ${raw}. Use a key from tabagent sessions list, or claude:<session id>, codex:<thread id>, client:<label>.` };
}
