// Agent sessions (#5, D8-D10). Each session owns a labelled, coloured tab group.
// A tab belongs to at most one session (D9); that map is the only tab lock.
// State is persisted in chrome.storage.session and restored after a worker restart (D11).
import { TabAgentError, type SessionMeta } from "@tabagent/protocol";
import { detachTab } from "./cdp";
import { disposeDrivers } from "./driver";
import { broadcast } from "./feed";
import { clearGrants, prompts } from "./permissions";
import { getSettings } from "./settings";
import { focusRefusal, sessionView, type SessionView } from "../pure/sessionsView";

type GroupColor = "grey" | "blue" | "red" | "yellow" | "green" | "pink" | "purple" | "cyan" | "orange";

export interface Session {
  meta: SessionMeta;
  tabIds: number[];
  /** Tabs adopted with tabs attach: ungrouped and left open on session end. */
  attached: number[];
  /** Task that opened each agent-created tab, and the running task for newly adopted popups. */
  tabTasks?: Record<number, string>;
  activeTask?: string;
  /** Tabs where the agent entered text or files and has not submitted or left the page since. */
  unsubmitted?: number[];
  active?: number;
  groupId?: number;
  color: GroupColor;
  index: number;
  created: number;
  lastUsed: number;
}

export const COLORS: GroupColor[] = ["purple", "blue", "cyan", "green", "orange", "pink", "red", "yellow", "grey"];

const sessions = new Map<string, Session>();
const owner = new Map<number, string>();
/** Tabs we are grouping right now: their groupId change is ours, not a user drag. */
const grouping = new Set<number>();
let nextIndex = 0;
let restored: Promise<void> | null = null;

export function restoreSessions(): Promise<void> {
  restored ??= (async () => {
    let raw: { sessions?: Session[]; nextIndex?: number } = {};
    try {
      raw = (await chrome.storage.session.get(["sessions", "nextIndex"])) as typeof raw;
    } catch {
      /* no storage */
    }
    nextIndex = raw.nextIndex ?? 0;
    for (const s of raw.sessions ?? []) {
      const live: number[] = [];
      for (const id of s.tabIds) {
        try {
          await chrome.tabs.get(id);
          live.push(id);
        } catch {
          /* closed while the worker was asleep */
        }
      }
      s.tabIds = live;
      s.attached = (s.attached ?? []).filter((t) => live.includes(t));
      if (s.tabTasks) s.tabTasks = Object.fromEntries(Object.entries(s.tabTasks).filter(([id]) => live.includes(Number(id))));
      if (s.active != null && !live.includes(s.active)) s.active = live[live.length - 1];
      sessions.set(s.meta.id, s);
      for (const id of live) owner.set(id, s.meta.id);
    }
  })();
  return restored;
}

/** Test hook: forget in-memory state (simulates a service-worker restart). */
export function __resetForTests() {
  sessions.clear();
  owner.clear();
  grouping.clear();
  locks.clear();
  privateTabs.clear();
  handoffs.clear();
  nextIndex = 0;
  restored = null;
}

let onChange: (() => void) | null = null;
/** index.ts hooks badge/UI refresh here. */
export function onSessionsChanged(fn: () => void) {
  onChange = fn;
}

async function persist() {
  await chrome.storage.session.set({ sessions: [...sessions.values()], nextIndex }).catch(() => {});
  onChange?.();
  broadcastSessions();
}

/** listSessions() plus each session's tabs with titles (#133), for the side panel. */
export async function sessionsView(): Promise<SessionView[]> {
  const list = listSessions();
  const titles: Record<number, string | undefined> = {};
  await Promise.all(
    list.flatMap((s) => s.tabIds).map(async (id) => {
      titles[id] = await chrome.tabs.get(id).then(
        (t) => t.title || t.pendingUrl || t.url,
        () => undefined,
      );
    }),
  );
  const names = namesOf();
  return list.map((s) => sessionView(s, titles, recordingOf(s.id), { names, running: runningOf(s.id), live: liveOf(s.id) }));
}

/** #189: the user's session names (from the bridge) and whether a session has a command running (index.ts owns both). */
let namesOf: () => Record<string, string> = () => ({});
let runningOf: (sessionId: string) => boolean = () => false;
/** #218: how many people watch a session live (outside the browser). */
let liveOf: (sessionId: string) => number = () => 0;
export function setSessionViewLookups(o: { names?: () => Record<string, string>; running?: (sessionId: string) => boolean; live?: (sessionId: string) => number }) {
  if (o.names) namesOf = o.names;
  if (o.running) runningOf = o.running;
  if (o.live) liveOf = o.live;
}

/** #189: activity reorders the panel's lists; re-send the view at most this often while a session is busy. */
export const ACTIVITY_BROADCAST_MS = 2_000;
let activityTimer: ReturnType<typeof setTimeout> | null = null;
let lastActivityBroadcast = 0;
function activityBroadcast() {
  if (activityTimer) return;
  const wait = Math.max(0, lastActivityBroadcast + ACTIVITY_BROADCAST_MS - Date.now());
  activityTimer = setTimeout(() => {
    activityTimer = null;
    lastActivityBroadcast = Date.now();
    broadcastSessions();
  }, wait);
}

/** #171: whether a session is being recorded (index.ts owns the recording state). */
let recordingOf: (sessionId: string) => boolean = () => false;
export function setRecordingLookup(fn: (sessionId: string) => boolean) {
  recordingOf = fn;
}
/** Re-send the Sessions view (e.g. a session's recording toggled). */
export function refreshSessionsView() {
  broadcastSessions();
}

let broadcastSeq = 0;
/** Titles are read asynchronously; only the newest view is sent so a slow read never overwrites a fresher one. */
function broadcastSessions() {
  const seq = ++broadcastSeq;
  void sessionsView().then(
    (sessions) => {
      if (seq === broadcastSeq) broadcast({ type: "sessions", sessions });
    },
    () => {},
  );
}

/**
 * ui.focusTab (#133): the user asked to see a session's tab. Only tabs a session owns; a tab that
 * has since closed leaves its session (which refreshes the panel) and reports "Tab closed".
 */
export async function focusSessionTab(tabId: unknown) {
  await restoreSessions();
  const refused = focusRefusal(tabId, (id) => owner.get(id));
  if (refused) throw new Error(refused);
  const id = tabId as number;
  const tab = await chrome.tabs.get(id).catch(() => undefined);
  if (!tab) {
    await removeTab(id);
    throw new Error("Tab closed");
  }
  await chrome.tabs.update(id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  if (tab.groupId != null && tab.groupId >= 0) {
    const g = await chrome.tabGroups.get(tab.groupId).catch(() => undefined);
    if (g?.collapsed) await chrome.tabGroups.update(g.id, { collapsed: false }).catch(() => {});
  }
  return { ok: true, tabId: id };
}

export function listSessions() {
  return [...sessions.values()].map((s) => ({ id: s.meta.id, label: s.meta.label, tabs: s.tabIds.length, tabIds: s.tabIds.slice(), attached: s.attached.slice(), active: s.active, color: s.color, cap: s.meta.cap, lastUsed: s.lastUsed }));
}

/** @deprecated the badge is owned by index.ts (D40); kept for older imports. */
export function updateBadge() {
  onChange?.();
}

export async function getSession(meta: SessionMeta, taskId?: string | null): Promise<Session> {
  await restoreSessions();
  let s = sessions.get(meta.id);
  if (!s) {
    const index = nextIndex++;
    s = { meta, tabIds: [], attached: [], color: COLORS[index % COLORS.length], index, created: Date.now(), lastUsed: Date.now() };
    if (taskId) s.activeTask = taskId;
    sessions.set(meta.id, s);
    await persist();
  } else {
    s.meta = meta;
    s.lastUsed = Date.now();
    if (taskId !== undefined && s.activeTask !== (taskId ?? undefined)) {
      s.activeTask = taskId ?? undefined;
      await persist();
    }
    // #189: a tool call is activity: the panel moves this session up (throttled).
    activityBroadcast();
  }
  return s;
}

export function sessionById(id: string) {
  return sessions.get(id);
}

export function ownerOf(tabId: number) {
  return owner.get(tabId);
}

export function groupTitle(label: string) {
  return `🤖 ${label}`;
}

async function groupTab(s: Session, tabId: number) {
  grouping.add(tabId);
  try {
    if (s.groupId != null) {
      try {
        await chrome.tabGroups.get(s.groupId);
        await chrome.tabs.group({ groupId: s.groupId, tabIds: [tabId] });
        return;
      } catch {
        s.groupId = undefined;
      }
    }
    // Without windowId the group lands in the *focused* window, which fails when that is a popup
    // (our prompt window) or DevTools.
    const { windowId } = await chrome.tabs.get(tabId);
    s.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    await chrome.tabGroups.update(s.groupId, { title: groupTitle(s.meta.label), color: s.color, collapsed: false });
  } catch {
    /* windows without tab-group support (popups) */
  } finally {
    // events for our own grouping carry s.groupId once it is set, so the guard can end here
    grouping.delete(tabId);
  }
}

export async function addTab(s: Session, tabId: number, opts: { attached?: boolean; makeActive?: boolean; taskId?: string } = {}) {
  if (privateTabs.has(tabId)) throw new TabAgentError("PERMISSION_DENIED", `Tab ${tabId} is a private sign-in tab`);
  const o = owner.get(tabId);
  if (o && o !== s.meta.id) throw new TabAgentError("TAB_BUSY", `Tab ${tabId} belongs to another agent session (${sessions.get(o)?.meta.label ?? o})`);
  if (!s.tabIds.includes(tabId)) {
    s.tabIds.push(tabId);
    if (opts.taskId && !opts.attached) (s.tabTasks ??= {})[tabId] = opts.taskId;
  }
  if (opts.attached && !s.attached.includes(tabId)) s.attached.push(tabId);
  owner.set(tabId, s.meta.id);
  if (opts.makeActive !== false) s.active = tabId;
  await groupTab(s, tabId);
  await persist();
}

export async function newTab(s: Session, url = "about:blank", taskId?: string): Promise<chrome.tabs.Tab> {
  let windowId: number | undefined;
  const ref = s.tabIds[s.tabIds.length - 1];
  if (ref != null) {
    try {
      windowId = (await chrome.tabs.get(ref)).windowId;
    } catch {
      /* gone */
    }
  }
  if (windowId == null) {
    const wins = await chrome.windows.getAll({ windowTypes: ["normal"] });
    windowId = (wins.find((w) => w.focused) ?? wins[0])?.id;
    if (windowId == null) windowId = (await chrome.windows.create({ url: "about:blank", focused: false }))?.id;
  }
  // D10: never bring a tab or window to the front.
  const tab = await chrome.tabs.create({ url, active: false, windowId });
  await addTab(s, tab.id!, { taskId });
  return tab;
}

// ---------------------------------------------------------------------------
// M6 auth hooks: private sign-in tabs and user handoff.
// ---------------------------------------------------------------------------
const privateTabs = new Set<number>();
export interface HandoffInfo {
  tabId: number;
  sessionId: string;
  sessionLabel: string;
  origin: string;
  reason: string;
  created: number;
}
const handoffs = new Map<number, { info: HandoffInfo; resolve: (r: "done" | "cancel") => void }>();

/** A private auth tab belongs to no session, is never listed, and every agent command naming it is refused. */
export async function markPrivateTab(tabId: number) {
  privateTabs.add(tabId);
  // never owned: drop it from any session without detaching (the auth flow may be driving it)
  const sid = owner.get(tabId);
  if (sid) {
    owner.delete(tabId);
    const s = sessions.get(sid);
    if (s) {
      s.tabIds = s.tabIds.filter((t) => t !== tabId);
      s.attached = s.attached.filter((t) => t !== tabId);
      if (s.tabTasks) delete s.tabTasks[tabId];
      if (s.active === tabId) s.active = s.tabIds[s.tabIds.length - 1];
      await persist();
    }
  }
}
export function unmarkPrivateTab(tabId: number) {
  privateTabs.delete(tabId);
}
export function isPrivateTab(tabId: number) {
  return privateTabs.has(tabId);
}

/**
 * Hand a tab to the user (e.g. to finish a sign-in by hand). While in handoff, agent commands on it
 * return TAB_BUSY. Resolves when the user presses Done or Cancel in the side panel.
 */
export function startHandoff(info: Omit<HandoffInfo, "created">): Promise<"done" | "cancel"> {
  endHandoff(info.tabId, "cancel");
  return new Promise((resolve) => {
    handoffs.set(info.tabId, { info: { ...info, created: Date.now() }, resolve });
    broadcast({ type: "handoffs", handoffs: listHandoffs() });
  });
}
export function endHandoff(tabId: number, result: "done" | "cancel"): boolean {
  const h = handoffs.get(tabId);
  if (!h) return false;
  handoffs.delete(tabId);
  h.resolve(result);
  broadcast({ type: "handoffs", handoffs: listHandoffs() });
  return true;
}
/** Kill switch: every open handoff ends as "cancel". */
export function endAllHandoffs() {
  for (const tabId of [...handoffs.keys()]) endHandoff(tabId, "cancel");
}
export function listHandoffs(): HandoffInfo[] {
  return [...handoffs.values()].map((h) => h.info);
}
export function inHandoff(tabId: number) {
  return handoffs.has(tabId);
}

function refusePrivateOrHandoff(tabId: number) {
  if (privateTabs.has(tabId)) throw new TabAgentError("PERMISSION_DENIED", `Tab ${tabId} is a private sign-in tab`, "Agents cannot use private sign-in tabs.");
  if (handoffs.has(tabId)) throw new TabAgentError("TAB_BUSY", `Tab ${tabId} is handed to the user`, "Wait until the user presses Done (TabAgent side panel or the remote handoff page), then retry.");
}

export const NO_TABS_HINT = "call tabs new (tabs action=new), or nav.goto with a url";

/** Resolve the tab a command should act on (D9, D10). */
export async function resolveTab(s: Session, tabId?: number, create = false, taskId?: string): Promise<number> {
  await restoreSessions();
  if (tabId != null) {
    refusePrivateOrHandoff(tabId);
    const o = owner.get(tabId);
    if (o === s.meta.id) return tabId;
    if (o) throw new TabAgentError("TAB_BUSY", `Tab ${tabId} belongs to another agent session (${sessions.get(o)?.meta.label ?? o})`);
    throw new TabAgentError("NOT_FOUND", `Tab ${tabId} is not in this session`, "Use tabs action=attach to adopt a user tab (asks the user), or tabs action=new.");
  }
  if (s.active != null && s.tabIds.includes(s.active)) {
    refusePrivateOrHandoff(s.active);
    return s.active;
  }
  if (s.tabIds.length) {
    s.active = s.tabIds[s.tabIds.length - 1];
    refusePrivateOrHandoff(s.active);
    return s.active;
  }
  if (create) return (await newTab(s, "about:blank", taskId)).id!;
  throw new TabAgentError("NOT_FOUND", "This session has no tabs yet", NO_TABS_HINT);
}

/** tabs select: changes the session's active tab only. Never activates or focuses (D10). */
export async function selectTab(s: Session, tabId: number) {
  const id = await resolveTab(s, tabId);
  s.active = id;
  await persist();
  return id;
}

/** The tab a no-tabId attach adopts: the active tab of the last-focused window (D9). */
export async function userActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const w = await chrome.windows.getLastFocused({ populate: true, windowTypes: ["normal"] }).catch(() => undefined);
  return w?.tabs?.find((t) => t.active);
}

export async function removeTab(tabId: number) {
  const o = owner.get(tabId);
  owner.delete(tabId);
  disposeDrivers(tabId);
  await detachTab(tabId);
  if (!o) return;
  const s = sessions.get(o);
  if (!s) return;
  s.tabIds = s.tabIds.filter((t) => t !== tabId);
  s.attached = s.attached.filter((t) => t !== tabId);
  if (s.tabTasks) delete s.tabTasks[tabId];
  if (s.active === tabId) s.active = s.tabIds[s.tabIds.length - 1];
  s.unsubmitted = s.unsubmitted?.filter((t) => t !== tabId);
  await persist();
}

/**
 * Give an attached tab back to the user: it leaves the session and is ungrouped, never closed (AD11: a
 * Send's grant whose message expired). Only a tab this session owns and holds as attached is touched.
 */
export async function releaseAttachedTab(sessionId: string, tabId: number): Promise<boolean> {
  await restoreSessions();
  const s = sessions.get(sessionId);
  if (!s || owner.get(tabId) !== sessionId || !s.attached.includes(tabId)) return false;
  await removeTab(tabId);
  await chrome.tabs.ungroup(tabId).catch(() => {});
  return true;
}

/** The agent entered form input in this tab: closing it now would lose that work. */
export async function noteFormInput(tabId: number) {
  await restoreSessions();
  const s = sessions.get(owner.get(tabId) ?? "");
  if (!s || s.unsubmitted?.includes(tabId)) return;
  (s.unsubmitted ??= []).push(tabId);
  await persist();
}

/** The form was submitted, or the page it was on is gone. */
export async function clearFormInput(tabId: number) {
  await restoreSessions();
  const s = sessions.get(owner.get(tabId) ?? "");
  if (!s?.unsubmitted?.includes(tabId)) return;
  s.unsubmitted = s.unsubmitted.filter((t) => t !== tabId);
  await persist();
}

/**
 * What task.end closes: `finished` spares tabs with an unsubmitted form, `keep` closes nothing,
 * `all` closes unsubmitted forms too. Attached and handed-off tabs stay open in every mode.
 */
export type TaskTabsMode = "finished" | "keep" | "all";
export interface TaskTabsResult {
  closedTabs: number;
  /** The task's tabs left open, so the agent can tell the user or close them. */
  keptTabs: number[];
}

/** Release the task's tabs, closing only those the session still owns. */
export async function finishTaskTabs(sessionId: string, taskId: string, mode: TaskTabsMode): Promise<TaskTabsResult> {
  await restoreSessions();
  const s = sessions.get(sessionId);
  const keptTabs: number[] = [];
  if (!s) return { closedTabs: 0, keptTabs };
  if (s.activeTask === taskId) s.activeTask = undefined;
  let closed = 0;
  try {
    for (const tabId of s.tabIds.slice()) {
      if (s.tabTasks?.[tabId] !== taskId) continue;
      const close = mode === "all" || (mode === "finished" && !s.unsubmitted?.includes(tabId));
      if (close && owner.get(tabId) === sessionId && !s.attached.includes(tabId) && !inHandoff(tabId)) {
        try {
          await chrome.tabs.remove(tabId);
          closed++;
        } catch {
          if (owner.get(tabId) === sessionId && await chrome.tabs.get(tabId).catch(() => null)) {
            throw new TabAgentError("INTERNAL", `Could not close tab ${tabId}`, "Retry task.end to close the remaining tabs.");
          }
        }
      } else keptTabs.push(tabId);
      delete s.tabTasks[tabId];
    }
  } finally {
    await persist();
  }
  return { closedTabs: closed, keptTabs };
}

/** #171: told about every session that ends, whichever way (panel, session.end, the bridge). */
let sessionEndListener: ((id: string) => void) | null = null;
export function onSessionEnd(fn: (id: string) => void) {
  sessionEndListener = fn;
}

export async function endSession(id: string, how?: "collapse" | "close" | "keep") {
  await restoreSessions();
  const s = sessions.get(id);
  if (!s) return false;
  sessionEndListener?.(id);
  const mode = how ?? (await getSettings()).onSessionEnd;
  sessions.delete(id);
  await clearGrants(id);
  prompts.dropSession(id);
  for (const t of s.tabIds) {
    owner.delete(t);
    disposeDrivers(t);
    await detachTab(t);
  }
  // Attached tabs were the user's: ungroup, never close.
  if (s.attached.length) await chrome.tabs.ungroup(s.attached as [number, ...number[]]).catch(() => {});
  const own = s.tabIds.filter((t) => !s.attached.includes(t));
  if (mode === "close" && own.length) await chrome.tabs.remove(own).catch(() => {});
  else if (s.groupId != null && own.length) {
    try {
      await chrome.tabGroups.update(s.groupId, { collapsed: mode === "collapse", title: `✓ ${s.meta.label}` });
    } catch {
      /* group gone */
    }
  }
  await persist();
  return true;
}

export async function endAllSessions() {
  for (const id of [...sessions.keys()]) await endSession(id);
}

// ---------------------------------------------------------------------------
// Serial queue: commands from one session to one tab run in arrival order (D9).
// ---------------------------------------------------------------------------
const locks = new Map<number, Promise<unknown>>();
export async function serialize<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(tabId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chain = prev.then(() => mine);
  locks.set(tabId, chain);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(tabId) === chain) locks.delete(tabId);
  }
}

// ---------------------------------------------------------------------------
// Tab events
// ---------------------------------------------------------------------------

/** A tab opened by a session tab (popup, target=_blank) joins that session (D9). */
export async function adoptOpened(openerTabId: number | undefined, tabId: number | undefined) {
  if (openerTabId == null || tabId == null) return;
  await restoreSessions();
  const sid = owner.get(openerTabId);
  if (!sid || owner.has(tabId) || privateTabs.has(tabId) || privateTabs.has(openerTabId)) return;
  const s = sessions.get(sid);
  if (!s) return;
  await addTab(s, tabId, { makeActive: false, taskId: s.activeTask });
}

/** The user dragged a tab out of the session's group: it leaves the session (D9). */
export async function onGroupChanged(tabId: number, groupId: number) {
  await restoreSessions();
  const sid = owner.get(tabId);
  if (!sid || grouping.has(tabId)) return;
  const s = sessions.get(sid);
  if (!s || s.groupId == null || groupId === s.groupId) return;
  await removeTab(tabId);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  privateTabs.delete(tabId);
  endHandoff(tabId, "cancel");
  if (owner.has(tabId)) removeTab(tabId).catch(() => {});
  else {
    disposeDrivers(tabId);
    detachTab(tabId).catch(() => {});
  }
});

// Only page-initiated opens (window.open, target=_blank, modified clicks) join the opener's
// session. tabs.onCreated's openerTabId is also set for the user's own Ctrl+T / new-tab button
// while an agent tab is focused, which must never hand the user's tab to the agent.
chrome.webNavigation?.onCreatedNavigationTarget?.addListener((d) => {
  adoptOpened(d.sourceTabId, d.tabId).catch(() => {});
});

// A new document in the main frame: whatever was typed into the old one was sent or dropped.
chrome.webNavigation?.onCommitted?.addListener((d) => {
  if (d.frameId === 0 && owner.has(d.tabId)) clearFormInput(d.tabId).catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.groupId !== undefined) onGroupChanged(tabId, info.groupId).catch(() => {});
  // the panel lists session tabs by title (#133)
  if (info.title !== undefined && owner.has(tabId)) broadcastSessions();
});
