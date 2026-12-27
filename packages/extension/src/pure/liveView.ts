// #164: which linked agents are working in the browser, and the chat page's live view strip. Plain data in,
// plain data or escaped HTML out. The worker enriches agents (it knows sessions, tabs and running commands);
// ui/chat.ts and ui/sidepanel.ts render; background/screencast.ts streams the frames.
//
// The join: an agent's `tabagentSessionId` (from the bridge: its inbox stream's SessionMeta.id, or #237 the plain
// MCP stdio session whose proxy runs under the agent's pid) is the session id every command from that agent carries, which is the key of the worker's session map (sessions.ts)
// and of the router's feed events. So agent -> session -> tabIds, and agent -> session -> running commands.
import { BROWSER_BUSY_WINDOW_MS, redactUrlSecrets, type Agent, type AgentBrowser } from "@tabagent/protocol";
import { esc } from "./html";

// ---------------------------------------------------------------------------
// Activity: running commands and the last finished one, per session (from the router's feed events)
// ---------------------------------------------------------------------------

export interface ActivityState {
  /** Feed ids of commands that started and have not finished, per session. */
  running: Record<string, number[]>;
  /** Epoch ms when the session's last command finished (or was refused). */
  last: Record<string, number>;
}

export const initialActivity: ActivityState = { running: {}, last: {} };

export type ActivityEvent = { sessionId: string; id: number; status: "running" | "ok" | "error" | "denied"; ts: number } | { forget: string };

export function activityReducer(s: ActivityState, e: ActivityEvent): ActivityState {
  if ("forget" in e) {
    const { [e.forget]: _r, ...running } = s.running;
    const { [e.forget]: _l, ...last } = s.last;
    return { running, last };
  }
  const cur = s.running[e.sessionId] ?? [];
  if (e.status === "running") return cur.includes(e.id) ? s : { ...s, running: { ...s.running, [e.sessionId]: [...cur, e.id] } };
  const rest = cur.filter((x) => x !== e.id);
  const { [e.sessionId]: _drop, ...others } = s.running;
  return { running: rest.length ? { ...others, [e.sessionId]: rest } : others, last: { ...s.last, [e.sessionId]: e.ts } };
}

// ---------------------------------------------------------------------------
// agentBrowser: an agent's tabs and busy state
// ---------------------------------------------------------------------------

export interface BrowserContext {
  /** The worker's listSessions(): session id -> owned tabs and the active one. */
  sessions: { id: string; tabIds: number[]; active?: number; lastUsed?: number }[];
  /** Titles and URLs of those tabs (chrome.tabs). */
  tabs: Record<number, { title?: string; url?: string } | undefined>;
  activity: ActivityState;
  /** #189: when an extension page last sent this agent a message, by agent id. */
  sentAt?: Record<string, number>;
  /** #237 multi-profile: this Chrome profile's browserId (the bridge's browsers.list `self`), when known. */
  selfBrowserId?: string;
  /** #237: names of the bridge's browsers, by browserId. */
  browserNames?: Record<string, string>;
}

/**
 * #189: the agent's latest activity: what the bridge saw (transcript write, thread update), its linked
 * session's last tool call, or the last message sent to it from the panel or chat page. Whichever is newest.
 */
export function agentActiveAt(a: Pick<Agent, "id" | "activeAt" | "startedAt" | "tabagentSessionId">, ctx: Pick<BrowserContext, "sessions" | "activity" | "sentAt">): number {
  const sid = a.tabagentSessionId;
  const s = sid ? ctx.sessions.find((x) => x.id === sid) : undefined;
  return Math.max(a.activeAt ?? 0, a.startedAt || 0, s?.lastUsed ?? 0, sid ? (ctx.activity.last[sid] ?? 0) : 0, ctx.sentAt?.[a.id] ?? 0);
}

/**
 * Absent unless the agent has a TabAgent session: linked, or (#237) joined by process ancestry. Never another
 * session's tabs. A session bound to another Chrome profile shows no tabs here, only that profile's name.
 */
export function agentBrowser(a: Pick<Agent, "tabagentSessionId" | "tabagentBrowserId">, ctx: BrowserContext, now: number): AgentBrowser | undefined {
  const sid = a.tabagentSessionId;
  if (!sid) return undefined;
  const bound = a.tabagentBrowserId;
  if (bound && ctx.selfBrowserId && bound !== ctx.selfBrowserId) return { tabs: [], busy: false, elsewhere: ctx.browserNames?.[bound] || "other" };
  const s = ctx.sessions.find((x) => x.id === sid);
  const tabs = (s?.tabIds ?? []).map((tabId) => {
    const t = ctx.tabs[tabId];
    const url = redactUrlSecrets(t?.url ?? "");
    return { tabId, title: redactUrlSecrets(t?.title?.trim() ?? "") || url || `Tab ${tabId}`, url };
  });
  const lastActionAt = ctx.activity.last[sid];
  const busy = (ctx.activity.running[sid]?.length ?? 0) > 0 || (lastActionAt != null && now - lastActionAt < BROWSER_BUSY_WINDOW_MS);
  const activeTabId = s?.active != null && s.tabIds.includes(s.active) ? s.active : undefined;
  return { tabs, ...(activeTabId != null ? { activeTabId } : {}), busy, ...(lastActionAt != null ? { lastActionAt } : {}) };
}

export function enrichAgents(agents: Agent[], ctx: BrowserContext, now: number): Agent[] {
  return agents.map((a) => {
    const browser = agentBrowser(a, ctx, now);
    const activeAt = agentActiveAt(a, ctx);
    return { ...a, ...(activeAt ? { activeAt } : {}), ...(browser ? { browser } : {}) };
  });
}

/** The tab the agent is on: its active tab, else the newest. */
export function focusTab(b: AgentBrowser): AgentBrowser["tabs"][number] | undefined {
  return b.tabs.find((t) => t.tabId === b.activeTabId) ?? b.tabs[b.tabs.length - 1];
}

const plural = (n: number) => `${n} tab${n === 1 ? "" : "s"}`;

/** Busy: a pulsing "Working in browser" and the tab's title. Idle with tabs: the tab count. Else nothing. */
export function browserBadgeHtml(b: AgentBrowser | undefined): string {
  if (!b) return "";
  // #237: the tabs are in another profile; that profile's side panel opens them.
  if (b.elsewhere && !b.tabs.length) {
    const note = `Open in the ${b.elsewhere} profile`;
    return `<span class="browser-badge elsewhere" title="${esc(`This session's tabs are in the ${b.elsewhere} Chrome profile; its TabAgent side panel can open them`)}">${esc(note)}</span>`;
  }
  if (b.busy) {
    const t = focusTab(b);
    const title = t ? `<span class="browser-tab">${esc(t.title)}</span>` : "";
    return `<span class="browser-badge busy" title="${esc(t ? `Working in browser: ${t.title}` : "Working in browser")}"><span class="pulse" aria-hidden="true"></span><span class="browser-word">Working in browser</span>${title}</span>`;
  }
  if (!b.tabs.length) return "";
  return `<span class="browser-badge" title="${esc(b.tabs.map((t) => t.title).join("\n"))}">${plural(b.tabs.length)}</span>`;
}

// ---------------------------------------------------------------------------
// #202: open the tab a session is using (view only: focusing a tab never changes who owns it)
// ---------------------------------------------------------------------------

export type BrowserTabItem = AgentBrowser["tabs"][number] & { active: boolean };

/** The session's tabs for the pick list: the one it is on first (focusTab), then the rest newest first. */
export function browserTabList(b: AgentBrowser | undefined): BrowserTabItem[] {
  if (!b?.tabs.length) return [];
  const lead = focusTab(b)!;
  const rest = b.tabs.filter((t) => t.tabId !== lead.tabId).reverse();
  return [{ ...lead, active: true }, ...rest.map((t) => ({ ...t, active: false }))];
}

/** What a click opens: the picked tab while the session still has it, else (no pick) the tab it is on. */
export function openTabTarget(b: AgentBrowser | undefined, tabId?: number): AgentBrowser["tabs"][number] | undefined {
  if (!b) return undefined;
  return tabId == null ? focusTab(b) : b.tabs.find((t) => t.tabId === tabId);
}

export const TAB_CLOSED = "Tab closed";

/**
 * The note after ui.focusTab, or null when the tab came to the front. The worker answers "Tab closed" for a tab
 * that is gone, and "not a TabAgent session tab" once its session already dropped it: both mean the same here.
 */
export function openTabNote(res: { ok?: boolean; error?: unknown; [k: string]: unknown } | undefined | null): string | null {
  if (res?.ok) return null;
  const err = typeof res?.error === "string" ? res.error : "";
  if (err === TAB_CLOSED || err.endsWith("is not a TabAgent session tab")) return TAB_CLOSED;
  return err ? `Could not open the tab: ${err}` : "Could not open the tab";
}

const openLabel = (title: string) => `Open ${title} tab`;

/**
 * The badge as a button that brings the session's tab to the front, plus (several tabs) a toggle for a list of
 * every tab by title. `key` names the row for the toggle (the agent id); `menuOpen` shows the list. Titles are
 * page data: always escaped. A busy badge with no tab yet stays plain (nothing to open).
 */
export function browserOpenHtml(b: AgentBrowser | undefined, key: string, menuOpen: boolean): string {
  const badge = browserBadgeHtml(b);
  const target = openTabTarget(b);
  if (!badge || !b || !target) return badge;
  const open = `<button type="button" class="browser-open" data-open-tab="${Number(target.tabId)}" aria-label="${esc(openLabel(target.title))}">${badge}</button>`;
  if (b.tabs.length < 2) return open;
  const toggle = `<button type="button" class="browser-tabs-toggle" data-tabs-menu="${esc(key)}" aria-expanded="${menuOpen}" aria-label="Show this session's tabs" title="Show this session's tabs">▾</button>`;
  if (!menuOpen) return open + toggle;
  const items = browserTabList(b)
    .map((t) => `<button type="button" class="browser-tab-item${t.active ? " active" : ""}" data-open-tab="${Number(t.tabId)}" aria-label="${esc(openLabel(t.title))}" title="${esc(t.url || t.title)}"${t.active ? ' aria-current="true"' : ""}>${esc(t.title)}</button>`)
    .join("");
  return `${open}${toggle}<span class="browser-tab-list" role="group" aria-label="This session's tabs">${items}</span>`;
}

// ---------------------------------------------------------------------------
// The live view strip (chat page): off -> starting -> live, or ended / unavailable
// ---------------------------------------------------------------------------

export type LiveStateName = "off" | "starting" | "live" | "ended" | "unavailable";

export interface LiveState {
  /** The strip is expanded (watching); collapsed stops the screencast. */
  open: boolean;
  /** The bigger view. */
  expanded: boolean;
  tabId?: number;
  /** The user chose this tab; otherwise the strip follows the agent's active tab. */
  picked: boolean;
  state: LiveStateName;
  reason?: string;
  /** The tabs the agent owns, as last seen. */
  tabIds: number[];
}

export const initialLive: LiveState = { open: true, expanded: false, picked: false, state: "off", tabIds: [] };

export type LiveAction =
  | { type: "agent"; browser: AgentBrowser | undefined }
  | { type: "pick"; tabId: number }
  | { type: "toggle" }
  | { type: "expand" }
  | { type: "state"; tabId: number; state: "starting" | "live" | "ended" | "unavailable"; reason?: string }
  | { type: "frame"; tabId: number };

/** A new target tab starts over. */
const retarget = (s: LiveState, tabId: number | undefined, picked: boolean): LiveState => {
  if (tabId === s.tabId) return { ...s, picked };
  if (tabId == null) return { ...s, tabId: undefined, picked: false, state: s.state === "off" ? "off" : "ended", reason: undefined };
  return { ...s, tabId, picked, state: s.open ? "starting" : "off", reason: undefined };
};

export function liveReducer(s: LiveState, a: LiveAction): LiveState {
  switch (a.type) {
    case "agent": {
      const b = a.browser;
      const tabIds = b?.tabs.map((t) => t.tabId) ?? [];
      const next = { ...s, tabIds };
      if (s.picked && s.tabId != null && tabIds.includes(s.tabId)) return next;
      const want = b ? focusTab(b)?.tabId : undefined;
      // The tab being watched closed: say so, then follow the next one.
      return retarget(next, want, false);
    }
    case "pick":
      if (!s.tabIds.includes(a.tabId)) return s;
      return retarget(s, a.tabId, true);
    case "toggle":
      if (s.open) return { ...s, open: false, expanded: false, state: s.tabId != null ? "off" : s.state };
      return { ...s, open: true, state: s.tabId != null ? "starting" : s.state, reason: undefined };
    case "expand":
      return { ...s, expanded: !s.expanded, open: true };
    case "state":
      if (a.tabId !== s.tabId || !s.open) return s;
      return { ...s, state: a.state, reason: a.reason };
    case "frame":
      if (a.tabId !== s.tabId || !s.open) return s;
      return s.state === "live" ? s : { ...s, state: "live", reason: undefined };
  }
}

/** The tab the page should be screencasting now, or null (collapsed, no tab, ended, unavailable). */
export function liveWant(s: LiveState): { tabId: number } | null {
  return s.open && s.tabId != null && (s.state === "starting" || s.state === "live") ? { tabId: s.tabId } : null;
}

const STATE_WORDS: Record<LiveStateName, string> = { off: "Paused", starting: "Starting live view…", live: "Live", ended: "Tab closed", unavailable: "Live view not available" };

/**
 * The strip above the composer. Empty when the agent has no tabs. Read-only: the picture is an <img>; nothing
 * the user does on it reaches the page. ui/chat.ts sets the <img> src for each frame.
 */
export function liveStripHtml(s: LiveState, b: AgentBrowser | undefined): string {
  if (!b?.tabs.length) return "";
  const cur = b.tabs.find((t) => t.tabId === s.tabId);
  const words = s.state === "unavailable" && s.reason ? s.reason : STATE_WORDS[s.state];
  const dot = `<span class="live-dot live-${s.state}" aria-hidden="true"></span>`;
  const picker =
    b.tabs.length > 1
      ? `<select class="live-pick" data-live-pick aria-label="Tab to watch">${b.tabs.map((t) => `<option value="${t.tabId}"${t.tabId === s.tabId ? " selected" : ""}>${esc(t.title.slice(0, 80))}</option>`).join("")}</select>`
      : `<span class="live-title" title="${esc(cur?.url ?? "")}">${esc(cur?.title ?? "")}</span>`;
  // #202: bring the watched tab to the front (view only; the agent keeps it).
  const openBtn = cur ? `<button type="button" class="link live-open" data-open-tab="${Number(cur.tabId)}" aria-label="${esc(openLabel(cur.title))}">Open tab</button>` : "";
  const head = `<div class="live-head"><button type="button" class="live-toggle" data-live-toggle aria-expanded="${s.open}" aria-controls="liveBody"><span class="live-label">Live view</span></button>${dot}<span class="live-state" role="status">${esc(words)}</span>${picker}${openBtn}${s.open ? `<button type="button" class="link live-expand" data-live-expand aria-pressed="${s.expanded}">${s.expanded ? "Smaller" : "Larger"}</button>` : ""}</div>`;
  if (!s.open) return `<div class="live-strip collapsed">${head}</div>`;
  const showImg = s.state === "live" || s.state === "starting";
  const body = `<div id="liveBody" class="live-body"><img id="liveImg" class="live-img" alt="${esc(cur ? `Live view of ${cur.title}` : "Live view")}" data-live-expand${showImg ? "" : " hidden"} />${showImg ? "" : `<div class="live-empty muted small">${esc(words)}</div>`}</div>`;
  return `<div class="live-strip${s.expanded ? " live-expanded" : ""}">${head}${body}</div>`;
}
