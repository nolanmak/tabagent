// Tab ownership (D9): a tab belongs to at most one session, and that map is the only tab lock. A session's
// tabs sit in one labelled, coloured tab group. Tabs opened by a session tab join it; a tab the user drags
// out of the group leaves it. What a session is, and when it ends, is the host's business.
import { TabAgentError } from "./errors";

export type GroupColor = "grey" | "blue" | "red" | "yellow" | "green" | "pink" | "purple" | "cyan" | "orange";

export interface TabSession {
  tabIds: number[];
  /** Tabs adopted from the user: ungrouped and left open when the session ends. */
  attached: number[];
  active?: number;
  groupId?: number;
  color: GroupColor;
}

export interface OwnedTabsHost<S extends TabSession> {
  idOf(s: S): string;
  /** The session's name in errors ("belongs to another agent session (…)"). */
  labelOf(s: S): string;
  groupTitle(s: S): string;
}

export class OwnedTabs<S extends TabSession> {
  readonly sessions = new Map<string, S>();
  readonly owner = new Map<number, string>();
  /** Tabs we are grouping right now: their groupId change is ours, not a user drag. */
  private grouping = new Set<number>();

  constructor(private host: OwnedTabsHost<S>) {}

  clear() {
    this.sessions.clear();
    this.owner.clear();
    this.grouping.clear();
  }

  /** Take back a session saved before a worker restart, without the tabs that closed meanwhile. */
  async restore(s: S): Promise<void> {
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
    if (s.active != null && !live.includes(s.active)) s.active = live[live.length - 1];
    this.sessions.set(this.host.idOf(s), s);
    for (const id of live) this.owner.set(id, this.host.idOf(s));
  }

  private busy(tabId: number, ownerId: string) {
    const o = this.sessions.get(ownerId);
    return new TabAgentError("TAB_BUSY", `Tab ${tabId} belongs to another agent session (${o ? this.host.labelOf(o) : ownerId})`);
  }

  /** Make `tabId` the session's. True when it was not already. Ownership holds as soon as this returns. */
  claim(s: S, tabId: number, opts: { attached?: boolean; makeActive?: boolean } = {}): boolean {
    const o = this.owner.get(tabId);
    if (o && o !== this.host.idOf(s)) throw this.busy(tabId, o);
    const added = !s.tabIds.includes(tabId);
    if (added) s.tabIds.push(tabId);
    if (opts.attached && !s.attached.includes(tabId)) s.attached.push(tabId);
    this.owner.set(tabId, this.host.idOf(s));
    if (opts.makeActive !== false) s.active = tabId;
    return added;
  }

  /** Forget a tab. Returns the session it left, if any. */
  drop(tabId: number): S | undefined {
    const o = this.owner.get(tabId);
    this.owner.delete(tabId);
    const s = o ? this.sessions.get(o) : undefined;
    if (!s) return undefined;
    s.tabIds = s.tabIds.filter((t) => t !== tabId);
    s.attached = s.attached.filter((t) => t !== tabId);
    if (s.active === tabId) s.active = s.tabIds[s.tabIds.length - 1];
    return s;
  }

  /** Throws unless `tabId` is this session's. */
  assertOwned(s: S, tabId: number, hint?: string) {
    const o = this.owner.get(tabId);
    if (o === this.host.idOf(s)) return;
    if (o) throw this.busy(tabId, o);
    throw new TabAgentError("NOT_FOUND", `Tab ${tabId} is not in this session`, hint);
  }

  /** The session a tab opened by `openerTabId` joins, or undefined when it joins none. */
  openerSession(openerTabId: number, tabId: number): S | undefined {
    const sid = this.owner.get(openerTabId);
    if (!sid || this.owner.has(tabId)) return undefined;
    return this.sessions.get(sid);
  }

  /** Whether this group change is the user dragging the tab out of its session's group. */
  draggedOut(tabId: number, groupId: number): boolean {
    const sid = this.owner.get(tabId);
    if (!sid || this.grouping.has(tabId)) return false;
    const s = this.sessions.get(sid);
    return !!s && s.groupId != null && groupId !== s.groupId;
  }

  async group(s: S, tabId: number) {
    this.grouping.add(tabId);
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
      await chrome.tabGroups.update(s.groupId, { title: this.host.groupTitle(s), color: s.color, collapsed: false });
    } catch {
      /* windows without tab-group support (popups) */
    } finally {
      // events for our own grouping carry s.groupId once it is set, so the guard can end here
      this.grouping.delete(tabId);
    }
  }

  /** Open a tab next to the session's others. D10: never bring a tab or window to the front. */
  async create(s: S, url: string): Promise<chrome.tabs.Tab> {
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
    return chrome.tabs.create({ url, active: false, windowId });
  }
}

/** Runs work on one tab in arrival order (D9). */
export class TabQueue {
  private locks = new Map<number, Promise<unknown>>();

  clear() {
    this.locks.clear();
  }

  async run<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const chain = prev.then(() => mine);
    this.locks.set(tabId, chain);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(tabId) === chain) this.locks.delete(tabId);
    }
  }
}
