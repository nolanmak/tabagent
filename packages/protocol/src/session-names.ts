// #189: session names the user chose. Only the user renames a session (side panel, chat page, CLI); no tool
// can. The bridge keeps the names in ~/.tabagent/session-names.json, keyed by a stable session key, so a name
// survives restarts and shows in `tabagent recordings list` and on the Replay page.
import { z } from "zod";

/** Advertised in hello/welcome by sides that send and apply session names. */
export const SESSION_NAMES_FEATURE = "session.names";
/** Longest name kept; longer input is cut. */
export const SESSION_NAME_MAX = 80;
const KEY_MAX = 300;

/**
 * The stable key of a TabAgent session. A REST session's id is the credential plus the session name the caller
 * chose (`rest:<who>:<session>`), so the id itself is stable. MCP sessions (the stdio proxy's `mcp:<who>:<pid>-…`,
 * streamable HTTP's random `mcp-…`) get a new id per process or connection; their client label is the stable part.
 */
export function sessionNameKey(s: { id: string; label: string }): string {
  return s.id.startsWith("rest:") ? `session:${s.id}` : `client:${s.label}`;
}

/**
 * The stable key of an agent. Claude: `claude:h-<digest>`, a digest of Claude's session id computed by the bridge
 * (the agent id has the pid in it, and the session id itself never goes on the wire, AD3), passed in as
 * `claudeDigest`. Codex: the agent id (`codex:<thread>`).
 */
export function agentNameKey(a: { id: string; vendor: string }, claudeDigest?: string): string {
  if (a.vendor === "claude") return claudeDigest ? `claude:h-${claudeDigest}` : `agent:${a.id}`;
  return a.id;
}

export function validNameKey(k: unknown): k is string {
  return typeof k === "string" && k.length <= KEY_MAX && /^(session|client|claude|codex|agent):\S/.test(k) && !/[\u0000-\u001f\u007f]/.test(k);
}

/** A name as stored: control characters dropped, whitespace collapsed, cut to SESSION_NAME_MAX. Empty means reset (null). */
export function cleanSessionName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!s) return null;
  return s.length > SESSION_NAME_MAX ? s.slice(0, SESSION_NAME_MAX).trimEnd() : s;
}

// ---------------------------------------------------------------------------
// Wire: worker <-> bridge (paired socket only, both sides advertise SESSION_NAMES_FEATURE)
// ---------------------------------------------------------------------------
const reqId = z.string().min(1).max(200);
const NamesSchema = z.record(z.string().max(KEY_MAX), z.string().max(SESSION_NAME_MAX));

/** Worker -> bridge: set (or with name null, reset) one name. Sent only for a user's rename in an extension page. */
export const SessionRenameSchema = z.object({ type: z.literal("session.rename"), id: reqId, key: z.string().min(1).max(KEY_MAX), name: z.string().max(1000).nullable() });
export type SessionRename = z.infer<typeof SessionRenameSchema>;

export const SessionRenamedSchema = z.object({ type: z.literal("session.renamed"), id: reqId, ok: z.boolean(), name: z.string().nullable().optional(), code: z.enum(["BAD_REQUEST", "ERROR"]).optional() });
export type SessionRenamed = z.infer<typeof SessionRenamedSchema>;

/** Bridge -> worker: every name, after the welcome and whenever one changes (a rename, or the CLI edited the file). */
export const SessionNamesSchema = z.object({ type: z.literal("session.names"), names: NamesSchema });
export type SessionNames = z.infer<typeof SessionNamesSchema>;
