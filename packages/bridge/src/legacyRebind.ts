// MP6a (#239): a profile that was connected as the legacy browser (no browserId, "Chrome", legacy-<ext id>) and
// reconnects with a newer build comes back under a real browserId. Sessions bound to the legacy entry would stay
// bound to a browser that never returns. These rules decide when such a session may move, and when the legacy
// entry leaves the browser list. Pure; the daemon owns the state.
import { LEGACY_BROWSER_PREFIX } from "@tabagent/protocol";

/** A legacy entry disconnected this long, with no session bound to it, is no longer listed (the audit keeps it). */
export const LEGACY_STALE_MS = 10 * 60_000;

/**
 * #241: after a new browser connects, the eager move waits this long for more profiles of the same Chrome restart,
 * so two that come back together are both seen (and nothing is guessed).
 */
export const LEGACY_REBIND_SETTLE_MS = 5_000;

/** What moved the sessions: their own next call (lazy), a browser connecting, or the owner's default changing. */
export type LegacyRebindTrigger = "call" | "connect" | "default";

export function isLegacyBrowserId(id: string): boolean {
  return id.startsWith(LEGACY_BROWSER_PREFIX);
}

export type LegacyRebind = { ok: true; id: string; why: "only" | "default" } | { ok: false };

/**
 * Where sessions bound to a disconnected legacy browser go. `since`: browsers that connected after the legacy one
 * dropped; `live`: connected now. Exactly one connected non-legacy browser in `since` is the upgraded profile.
 * Otherwise the owner's default, when it is a connected non-legacy browser. Otherwise nowhere: it is ambiguous.
 */
export function legacyRebindTarget(o: { since: Iterable<string>; live: string[]; defaultBrowser?: string }): LegacyRebind {
  const live = new Set(o.live.filter((id) => !isLegacyBrowserId(id)));
  const candidates = [...new Set(o.since)].filter((id) => live.has(id));
  if (candidates.length === 1) return { ok: true, id: candidates[0], why: "only" };
  if (o.defaultBrowser && live.has(o.defaultBrowser)) return { ok: true, id: o.defaultBrowser, why: "default" };
  return { ok: false };
}

/** The error for a session still bound to a dead legacy entry while other profiles are connected. */
export function legacyStuckError(connected: string[]): { message: string; hint: string } {
  const names = connected.map((n) => `"${n}"`).join(", ");
  return {
    message: `This session is bound to "Chrome", the old TabAgent connection of a profile that has since reloaded, and TabAgent cannot tell which connected profile it became (connected: ${names})`,
    hint: "Run `tabagent profiles default <name>` with the right one (this session moves there at once), or reconnect the TabAgent MCP server to start a new session.",
  };
}

/**
 * Whether the browser list leaves out this entry: a legacy browser, not connected, not the default, no session
 * bound to it, and offline for longer than `staleMs` (`offlineSince` unknown: kept).
 */
export function hideStaleLegacy(b: { id: string; connected: boolean; isDefault: boolean }, o: { offlineSince?: number; bound: boolean; now: number; staleMs?: number }): boolean {
  if (!isLegacyBrowserId(b.id) || b.connected || b.isDefault || o.bound || o.offlineSince == null) return false;
  return o.now - o.offlineSince > (o.staleMs ?? LEGACY_STALE_MS);
}
