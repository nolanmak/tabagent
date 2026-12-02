// Side panel Sessions list (#133): each session's tabs and the click-to-view row, as plain data in and
// escaped HTML out. The worker builds the view (it has the tab titles); sidepanel.ts renders and wires it.
import { sessionNameKey } from "@tabagent/protocol";
import { esc } from "./html";
import { profileTagHtml } from "./profileView";
import { replayHref } from "./replay";
import { activeText, renameButtonHtml, renameInputHtml } from "./sessionOrder";

/** Longest tab title shown in a session's tab list, ellipsis included. */
export const TITLE_MAX = 60;

export interface SessionTabView {
  tabId: number;
  title: string;
  /** The session's active tab: where a click on the row goes. */
  active: boolean;
}

/** One entry of the worker's listSessions(). */
export interface SessionSummary {
  id: string;
  label: string;
  color: string;
  cap: string;
  tabs: number;
  tabIds: number[];
  active?: number;
  lastUsed: number;
  [k: string]: unknown;
}

export interface SessionView extends SessionSummary {
  /** Active tab first, then the rest most recently added first. */
  tabList: SessionTabView[];
  /** The tab a click on the row focuses; absent when the session has no tabs. */
  viewTabId?: number;
  /** #171: this session is being recorded (red dot, and the toggle shows pressed). */
  recording?: boolean;
  /** #189: the stable key a rename is stored under. */
  nameKey: string;
  /** #189: the name the user gave it, when renamed. Shown instead of `label`. */
  name?: string;
  /** #189: a command of this session is running right now. */
  running?: boolean;
  /** #218: people watching this session live outside the browser (GET /v1/live). */
  liveViewers?: number;
}

/** #189: what the row calls the session: the user's name, else the client label. */
export function sessionName(s: Pick<SessionView, "name" | "label">): string {
  return s.name || s.label;
}

export function truncateTitle(title: string, max = TITLE_MAX): string {
  const t = title.trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

export function sessionTabs(s: { tabIds: number[]; active?: number }, titles: Record<number, string | undefined>): SessionTabView[] {
  const recent = s.tabIds.slice().reverse();
  const active = s.active != null && s.tabIds.includes(s.active) ? s.active : recent[0];
  const ordered = active == null ? recent : [active, ...recent.filter((t) => t !== active)];
  return ordered.map((tabId) => ({ tabId, title: titles[tabId]?.trim() || `Tab ${tabId}`, active: tabId === active }));
}

export function sessionView(s: SessionSummary, titles: Record<number, string | undefined>, recording = false, extra: { names?: Record<string, string>; running?: boolean; live?: number } = {}): SessionView {
  const tabList = sessionTabs(s, titles);
  const nameKey = sessionNameKey(s);
  const name = extra.names?.[nameKey];
  return { ...s, tabList, viewTabId: tabList[0]?.tabId, recording, nameKey, ...(name ? { name } : {}), ...(extra.running ? { running: true } : {}), ...(extra.live ? { liveViewers: extra.live } : {}) };
}

/** #189: options for one row: the activity line's clock, and the rename editor's value when this row is being renamed. */
export interface SessionRowOpts {
  now?: number;
  /** Latest activity (the worker's lastUsed, or a newer feed entry). */
  activeAt?: number;
  /** This row's name is being edited; the input holds this value. */
  editing?: string;
  /** Multi-profile D5: this Chrome profile's name, given only while several profiles are connected. */
  profile?: string;
}

/**
 * `replayable` (#172): the session has a recording on disk, so the row links to its replay even after recording
 * stopped. The row's button and each listed tab carry
 * `data-open-tab` (#237): a click goes through the same ui.focusTab path as the Agents panel's badge (#202), view
 * only, with its "Tab closed" note. The Sessions list only holds this profile's sessions, so its tabs are always here.
 */
export function sessionRowHtml(s: SessionView, replayable = false, o: SessionRowOpts = {}): string {
  const n = s.tabList.length;
  const shown = sessionName(s);
  const rec = s.recording ? `<span class="rec-dot" role="img" aria-label="Recording" title="Recording this session"></span>` : "";
  const live = s.liveViewers ? ` <span class="live-viewers" title="Watched live outside the browser (masked)">Live: ${Number(s.liveViewers)} viewer${s.liveViewers === 1 ? "" : "s"}</span>` : "";
  const active = o.now != null ? activeText(o.activeAt ?? s.lastUsed, o.now) : "";
  const meta = [`${n} tab${n === 1 ? "" : "s"}`, s.cap, ...(s.name && s.name !== s.label ? [s.label] : []), ...(active ? [active] : [])].map(esc).join(" · ");
  const summary = `<span class="dot g-${esc(s.color)}" aria-hidden="true"></span><span class="session-text"><b class="session-label" data-rename-name="${esc(s.nameKey)}" title="${esc(shown)}">${esc(shown)}</b>${rec}${live} <span class="muted small session-meta">${meta}</span>${profileTagHtml(o.profile)}</span>`;
  const recBtn = `<button type="button" class="ghost sm rec-toggle${s.recording ? " on" : ""}" data-record="${esc(s.id)}" aria-pressed="${s.recording ? "true" : "false"}" title="${s.recording ? "Stop recording this session" : "Record this session (masked steps, kept on this computer)"}" aria-label="${s.recording ? "Stop recording" : "Record"} session ${esc(shown)}">${s.recording ? "Recording" : "Record"}</button>`;
  const replay = s.recording || replayable ? `<a class="rec-replay" href="${esc(replayHref({ sessionId: s.id }))}" target="_blank" rel="noopener" data-replay-session="${esc(s.id)}" title="Open the replay of this session's newest recording" aria-label="Replay session ${esc(shown)}">Replay</a>` : "";
  const head = o.editing !== undefined
    ? `<span class="session-summary editing"><span class="dot g-${esc(s.color)}" aria-hidden="true"></span>${renameInputHtml(s.nameKey, o.editing, s.label)}</span>`
    : s.viewTabId != null
      ? `<button type="button" class="session-view" data-open-tab="${Number(s.viewTabId)}" title="View this session's tab" aria-label="View tab of session ${esc(shown)}">${summary}</button>`
      : `<span class="session-summary">${summary}</span>`;
  const tabs =
    n > 1
      ? `<ul class="session-tabs">${s.tabList
          .map((t) => `<li><button type="button" class="session-tab${t.active ? " active" : ""}" data-open-tab="${Number(t.tabId)}" aria-label="${esc(`Open ${truncateTitle(t.title, 300)} tab`)}" title="${esc(truncateTitle(t.title, 300))}"${t.active ? ' aria-current="true"' : ""}>${esc(truncateTitle(t.title))}</button></li>`)
          .join("")}</ul>`
      : "";
  const pencil = o.editing !== undefined ? "" : renameButtonHtml(s.nameKey, shown);
  return `<li class="session${s.running ? " running" : ""}" data-session="${esc(s.id)}"><div class="session-head">${head}${pencil}${replay}${recBtn}<button type="button" class="ghost sm" data-end="${esc(s.id)}" aria-label="End session ${esc(shown)}">End</button></div>${tabs}</li>`;
}

/** Why ui.focusTab must not focus this tab, or null when a TabAgent session owns it. */
export function focusRefusal(tabId: unknown, ownerOf: (tabId: number) => string | undefined): string | null {
  if (typeof tabId !== "number" || !Number.isInteger(tabId)) return "Invalid tab id";
  if (!ownerOf(tabId)) return `Tab ${tabId} is not a TabAgent session tab`;
  return null;
}
