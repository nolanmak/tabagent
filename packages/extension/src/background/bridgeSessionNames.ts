// #189: session names, worker side. The bridge owns them (~/.tabagent/session-names.json) and sends every
// name after the welcome and on each change; the worker keeps the last copy for the Sessions view. A rename is
// a request -> reply over the paired socket, sent only for ui.session_rename from an extension page (the user).
// Nothing here is a tool. Chrome-free.
import { SESSION_NAMES_FEATURE, SessionNamesSchema, SessionRenamedSchema, TabAgentError, validNameKey } from "@tabagent/protocol";

type Sender = (msg: unknown) => boolean;
let sender: Sender | null = null;
let names: Record<string, string> = {};
let onChange: (() => void) | null = null;
const waiting = new Map<string, { resolve: (r: { ok: boolean; name?: string | null; code?: string }) => void; timer: ReturnType<typeof setTimeout> }>();

export function setSessionNamesSender(fn: Sender) {
  sender = fn;
}

/** index.ts re-sends the Sessions view when the names change. */
export function onSessionNamesChanged(fn: () => void) {
  onChange = fn;
}

export function sessionNamesSupported(bridgeFeatures: readonly string[]): boolean {
  return bridgeFeatures.includes(SESSION_NAMES_FEATURE);
}

export function sessionNames(): Record<string, string> {
  return names;
}

/** Test hook. */
export function __resetSessionNames() {
  names = {};
  for (const w of waiting.values()) clearTimeout(w.timer);
  waiting.clear();
}

export function renameSession(key: unknown, name: unknown, timeoutMs = 5_000): Promise<{ ok: boolean; name?: string | null; code?: string; error?: string }> {
  if (!validNameKey(key) || (name !== null && typeof name !== "string")) return Promise.resolve({ ok: false, code: "BAD_REQUEST" });
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    if (!sender || !sender({ type: "session.rename", id, key, name })) {
      reject(new TabAgentError("NO_EXTENSION", "The bridge is not connected, so the session can't be renamed"));
      return;
    }
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new TabAgentError("TIMEOUT", "The bridge did not answer in time (session.rename)"));
    }, timeoutMs);
    waiting.set(id, { resolve, timer });
  });
}

/** Route a bridge message; true when it was session.names or session.renamed. */
export function onSessionNamesBridgeMessage(msg: unknown): boolean {
  const type = (msg as { type?: unknown })?.type;
  if (type === "session.names") {
    const p = SessionNamesSchema.safeParse(msg);
    if (p.success && JSON.stringify(p.data.names) !== JSON.stringify(names)) {
      names = p.data.names;
      onChange?.();
    }
    return true;
  }
  if (type !== "session.renamed") return false;
  const p = SessionRenamedSchema.safeParse(msg);
  if (!p.success) return true;
  const w = waiting.get(p.data.id);
  if (!w) return true;
  waiting.delete(p.data.id);
  clearTimeout(w.timer);
  w.resolve({ ok: p.data.ok, ...(p.data.name !== undefined ? { name: p.data.name } : {}), ...(p.data.code ? { code: p.data.code } : {}) });
  return true;
}
