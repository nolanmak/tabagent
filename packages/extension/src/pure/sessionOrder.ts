// #189: the order, filter and rename rules shared by the side panel's Sessions and Agents lists, the chat
// page's rail and header. Newest activity first; running sessions and sessions waiting on an approval stay
// pinned at the top; a list the pointer is over (or whose composer is open) keeps its order until that ends.
// Plain data in, plain data or escaped HTML out.
import { cleanSessionName, SESSION_NAME_MAX } from "@tabagent/protocol";
import { esc } from "./html";
import { icon } from "./icons";

export interface Ordered {
  id: string;
  /** Epoch ms of the latest activity. */
  activeAt: number;
  /** Running or waiting on approval: kept at the top. */
  pinned: boolean;
}

/** Pinned first, then newest activity; ties keep their input order (Array.prototype.sort is stable). */
export function byActivity<T extends Ordered>(rows: readonly T[]): T[] {
  return rows.slice().sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.activeAt - a.activeAt);
}

/**
 * Rows stay where they are while `hold` (pointer over the list, its composer open, a rename in progress): the
 * previous order is kept, rows that went away are dropped and new rows go at the end. Without `hold`, `sorted`.
 */
export function stableOrder(prev: readonly string[] | null, sorted: readonly string[], hold: boolean): string[] {
  if (!hold || !prev) return sorted.slice();
  const now = new Set(sorted);
  const kept = prev.filter((id) => now.has(id));
  const seen = new Set(kept);
  return [...kept, ...sorted.filter((id) => !seen.has(id))];
}

/** `rows` in the order of `ids` (ids not in rows are skipped). */
export function arrange<T extends { id: string }>(rows: readonly T[], ids: readonly string[]): T[] {
  const by = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => by.get(id)).filter((r): r is T => !!r);
}

/** "active just now", "active 2m ago", "active 3h ago", "active 2d ago". */
export function activeText(activeAt: number, now: number): string {
  if (!activeAt) return "";
  const s = Math.max(0, Math.floor((now - activeAt) / 1000));
  if (s < 60) return "active just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `active ${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `active ${h}h ago`;
  return `active ${Math.floor(h / 24)}d ago`;
}

/** Every word of the query appears in one of the fields (case-insensitive). An empty query matches all. */
export function matchesQuery(query: string, fields: readonly (string | undefined | null)[]): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = fields.filter(Boolean).join("\n").toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** "3 of 7 sessions" while filtering, "" otherwise. */
export function filterCount(shown: number, total: number, query: string, noun = "session"): string {
  if (!query.trim()) return "";
  return `${shown} of ${total} ${noun}${total === 1 ? "" : "s"}`;
}

// ---------------------------------------------------------------------------
// Rename: inline pencil or double-click on the name; Enter saves, Esc cancels, an empty value resets
// ---------------------------------------------------------------------------

export type RenameOutcome = { kind: "save"; name: string } | { kind: "reset" } | { kind: "cancel" };

/**
 * What an Enter with `value` does. An empty value resets to the default name; a value equal to what is
 * shown already (or to the default when there is no custom name) changes nothing.
 */
export function renameOutcome(value: string, current: { userName?: string | null; defaultName: string }): RenameOutcome {
  const name = cleanSessionName(value);
  if (!name) return current.userName ? { kind: "reset" } : { kind: "cancel" };
  if (name === (current.userName || current.defaultName)) return { kind: "cancel" };
  return { kind: "save", name };
}

/** The pencil button next to a name. `key` is the stable session key the rename is stored under. */
export function renameButtonHtml(key: string, label: string): string {
  return `<button type="button" class="rename-btn" data-rename="${esc(key)}" title="Rename" aria-label="Rename ${esc(label)}">${icon("pencil")}</button>`;
}

/** The inline editor that replaces a name while renaming. */
export function renameInputHtml(key: string, value: string, defaultName: string): string {
  return `<input class="rename-input" data-rename-input="${esc(key)}" value="${esc(value)}" maxlength="${SESSION_NAME_MAX}" placeholder="${esc(defaultName)}" aria-label="New name (empty resets to ${esc(defaultName)})" spellcheck="false" autocomplete="off"/>`;
}
