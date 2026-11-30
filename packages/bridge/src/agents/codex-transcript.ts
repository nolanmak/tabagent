// #201: chat page history for Codex threads. Codex writes each thread to a rollout file,
// `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<local time>-<threadId>.jsonl`, one `{timestamp, type, payload}`
// record per line. Only `response_item` messages (user / assistant) and tool calls become entries, in the same
// AgentEntry shape as Claude history; everything else (session_meta, event_msg, turn_context, reasoning,
// developer / system messages, the environment-context preamble) is skipped.
//
// Paging reuses the Claude reader (transcript.ts): read backwards from the end, the cursor is a byte offset.
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENT_HISTORY_LIMITS, type AgentEntry } from "@tabagent/protocol";
import { clean, clip, readHistoryPage, tabAgentPrompt, toolDisplayName, toolInputSummary, TRANSCRIPT_LINE_MAX, type HistoryPage } from "./transcript";

export function defaultCodexHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env.CODEX_HOME || join(home, ".codex");
}

// ---------------------------------------------------------------------------
// Normalisation (pure)
// ---------------------------------------------------------------------------

type Rec = Record<string, unknown>;

/** User text Codex adds itself: the environment context, AGENTS.md / user instructions and similar wrappers. */
const PREAMBLE_PREFIX = /^\s*(<(environment_context|user_instructions|permissions instructions|recommended_plugins|user_action|skill|turn_aborted|subagent_notification|user_shell_command|INSTRUCTIONS)[\s>]|# AGENTS\.md instructions\b)/;
/** Any text that is one XML-ish wrapper from start to end (`<some_tag>…</some_tag>`): Codex's, never typed. */
const WRAPPED = /^\s*<([A-Za-z][\w-]{0,60})>[\s\S]*<\/\1>\s*$/;

function isPreamble(s: string): boolean {
  return PREAMBLE_PREFIX.test(s) || WRAPPED.test(s);
}

function timestamp(rec: Rec): number {
  const t = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
  return Number.isFinite(t) ? t : 0;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** Content items (`input_text` / `output_text` / `input_image`) as text pieces; images become `[image]`. */
function contentParts(content: unknown, skipPreamble: boolean): string[] {
  if (typeof content === "string") return skipPreamble && isPreamble(content) ? [] : [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const blk = b as Rec;
    if ((blk.type === "input_text" || blk.type === "output_text" || blk.type === "text") && typeof blk.text === "string") {
      if (!(skipPreamble && isPreamble(blk.text))) out.push(blk.text);
    } else if (blk.type === "input_image" || blk.type === "image") out.push("[image]");
  }
  return out;
}

/** A function call's arguments (a JSON string) as an object, when they parse to one. */
function parseArgs(args: unknown): unknown {
  if (typeof args !== "string") return args;
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

/** The one thing worth showing about a Codex tool call: the command, the patched files, else the generic summary. */
export function codexToolSummary(name: unknown, input: unknown): string {
  const n = typeof name === "string" ? name : "";
  const i = input && typeof input === "object" && !Array.isArray(input) ? (input as Rec) : null;
  let s: string | undefined;
  if (typeof input === "string") {
    if (n === "apply_patch") {
      const files = [...input.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
      s = files.length ? files.join(", ") : undefined;
    }
    s ??= input.split("\n").find((l) => l.trim()) ?? "";
  } else if (i) {
    const cmd = i.command ?? i.cmd;
    if (Array.isArray(cmd) && cmd.every((c) => typeof c === "string")) s = cmd.join(" ");
    else s = str(cmd);
    if (s === undefined) return toolInputSummary(n, i);
  }
  return clip(clean(s ?? ""), AGENT_HISTORY_LIMITS.toolSummary);
}

/** A tool output: a plain string, a JSON string with an `output` field (older Codex), content items, or `{content}`. */
function outputText(output: unknown): string {
  if (typeof output === "string") {
    if (output.startsWith("{")) {
      try {
        const o = JSON.parse(output) as unknown;
        if (o && typeof o === "object" && typeof (o as Rec).output === "string") return (o as Rec).output as string;
      } catch {
        // not JSON: shown as it is
      }
    }
    return output;
  }
  if (Array.isArray(output)) return contentParts(output, false).join("\n");
  if (output && typeof output === "object") {
    const o = output as Rec;
    if (typeof o.content === "string") return o.content;
    if (Array.isArray(o.content)) return contentParts(o.content, false).join("\n");
    if (typeof o.output === "string") return o.output;
  }
  return "";
}

/** One rollout record as zero or more entries. `key` identifies the line when the item has no id. Pure. */
export function normalizeCodexRecord(rec: unknown, key: string): AgentEntry[] {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return [];
  const r = rec as Rec;
  if (r.type !== "response_item") return [];
  const p = r.payload && typeof r.payload === "object" && !Array.isArray(r.payload) ? (r.payload as Rec) : null;
  if (!p) return [];
  const uuid = typeof p.id === "string" && p.id && p.id.length <= 150 ? p.id : key;
  const ts = timestamp(r);
  const callId = typeof p.call_id === "string" && p.call_id ? p.call_id.slice(0, 200) : undefined;

  if (p.type === "message") {
    if (p.role !== "user" && p.role !== "assistant") return [];
    const parts = contentParts(p.content, p.role === "user");
    const joined = clean(parts.join(p.role === "user" ? "\n" : "\n\n")).replace(/^\n+|\s+$/g, "");
    if (!joined) return [];
    if (p.role === "user") {
      const prompt = tabAgentPrompt(joined);
      if (prompt != null) return prompt ? [{ uuid, ts, role: "user", text: clip(prompt, AGENT_HISTORY_LIMITS.text), fromTabAgent: true }] : [];
    }
    return [{ uuid, ts, role: p.role, text: clip(joined, AGENT_HISTORY_LIMITS.text) }];
  }
  if (p.type === "function_call" || p.type === "custom_tool_call") {
    const input = p.type === "function_call" ? parseArgs(p.arguments) : p.input;
    return [{ uuid, ts, role: "tool", tool: { name: toolDisplayName(p.name), summary: codexToolSummary(p.name, input), ...(callId ? { id: callId } : {}) } }];
  }
  if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
    const summary = clip(clean(outputText(p.output)).trim(), AGENT_HISTORY_LIMITS.toolSummary);
    return [{ uuid, ts, role: "tool", tool: { name: "result", summary, ...(callId ? { id: callId } : {}), result: true } }];
  }
  // reasoning, local_shell_call, web_search_call, agent messages…: not shown.
  return [];
}

/** Cheap pre-check so session_meta (with its base instructions) and events are never parsed. */
const MAYBE_ITEM = /"type":\s*"response_item"/;

/** One raw rollout line (bytes) at `offset` as entries; malformed, oversized and non-item lines give none. */
export function normalizeCodexLine(line: Buffer | string, offset: number): AgentEntry[] {
  if (line.length === 0 || line.length > TRANSCRIPT_LINE_MAX) return [];
  const s = typeof line === "string" ? line : line.toString("utf8");
  if (!MAYBE_ITEM.test(s)) return [];
  let rec: unknown;
  try {
    rec = JSON.parse(s);
  } catch {
    return [];
  }
  return normalizeCodexRecord(rec, `o${offset}`);
}

/** A history page from a rollout file: the Claude reader with the Codex line normaliser. */
export function readCodexHistoryPage(path: string, o: { before?: number; limit: number; chunk?: number; scanMax?: number }): Promise<HistoryPage> {
  return readHistoryPage(path, { ...o, normalize: normalizeCodexLine });
}

// ---------------------------------------------------------------------------
// Finder: thread id -> rollout path
// ---------------------------------------------------------------------------

/** Thread ids are UUIDs; anything with path characters is refused before touching the disk. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Day directories scanned (newest first) before giving up. */
export const ROLLOUT_SCAN_DAYS = 400;
/** Bytes read from the top of a rollout to check its session_meta. */
const META_PEEK = 64 * 1024;

async function dirs(path: string, re: RegExp): Promise<string[]> {
  try {
    const all = await readdir(path, { withFileTypes: true });
    return all
      .filter((d) => d.isDirectory() && re.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * Finds a thread's rollout: the date directories around the thread's start time first (Codex names them in
 * local time), then the newest `maxDays` day directories. Hits are cached; a cached path that is gone is looked up
 * again. Misses are not cached (the rollout appears with the thread's first turn).
 */
export class RolloutFinder {
  readonly sessionsDir: string;
  private maxDays: number;
  private cache = new Map<string, string>();
  /** Full directory scans run (tests). */
  scans = 0;

  constructor(o: { codexHome?: string; maxDays?: number } = {}) {
    this.sessionsDir = join(o.codexHome ?? defaultCodexHome(), "sessions");
    this.maxDays = o.maxDays ?? ROLLOUT_SCAN_DAYS;
  }

  async find(threadId: string, hintMs?: number): Promise<string | null> {
    if (!SAFE_ID.test(threadId)) return null;
    const cached = this.cache.get(threadId);
    if (cached) {
      if (await stat(cached).then((s) => s.isFile(), () => false)) return cached;
      this.cache.delete(threadId);
    }
    const hit = await this.scan(threadId, hintMs);
    if (hit) this.cache.set(threadId, hit);
    return hit;
  }

  private async scan(threadId: string, hintMs?: number): Promise<string | null> {
    this.scans++;
    const tried = new Set<string>();
    if (hintMs && Number.isFinite(hintMs) && hintMs > 0) {
      for (const off of [0, -1, 1]) {
        const d = new Date(hintMs + off * 86_400_000);
        const rel = join(String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
        tried.add(rel);
        const hit = await this.inDay(rel, threadId);
        if (hit) return hit;
      }
    }
    let days = 0;
    for (const y of await dirs(this.sessionsDir, /^\d{4}$/)) {
      for (const m of await dirs(join(this.sessionsDir, y), /^\d{2}$/)) {
        for (const d of await dirs(join(this.sessionsDir, y, m), /^\d{2}$/)) {
          if (days++ >= this.maxDays) return null;
          const rel = join(y, m, d);
          if (tried.has(rel)) continue;
          const hit = await this.inDay(rel, threadId);
          if (hit) return hit;
        }
      }
    }
    return null;
  }

  /** The newest `rollout-*-<threadId>.jsonl` in one day directory whose session_meta names the thread. */
  private async inDay(rel: string, threadId: string): Promise<string | null> {
    const dir = join(this.sessionsDir, rel);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return null;
    }
    const suffix = `-${threadId}.jsonl`;
    const hits = names.filter((n) => n.startsWith("rollout-") && n.endsWith(suffix)).sort().reverse();
    for (const n of hits) {
      const p = join(dir, n);
      if (await metaMatches(p, threadId)) return p;
    }
    return null;
  }
}

/** The file starts with a session_meta record whose payload.id is the thread (checked on the first bytes only). */
async function metaMatches(path: string, threadId: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(path, "r");
    const buf = Buffer.alloc(META_PEEK);
    const { bytesRead } = await fh.read(buf, 0, META_PEEK, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const nl = head.indexOf("\n");
    const first = nl >= 0 ? head.slice(0, nl) : head;
    if (!/"type":\s*"session_meta"/.test(first)) return false;
    if (nl >= 0) {
      try {
        const rec = JSON.parse(first) as { payload?: { id?: unknown } };
        return rec.payload?.id === threadId;
      } catch {
        return false;
      }
    }
    // A first line longer than the peek: the id comes before the base instructions.
    return first.includes(`"id":"${threadId}"`);
  } catch {
    return false;
  } finally {
    await fh?.close();
  }
}
