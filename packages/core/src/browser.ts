// The public API: one session of tabs, where every action asks the host's guard first.
//
// The rule that keeps it so: the driver, the CDP tab and the page script never leave this file, and
// everything below that touches a page goes through grant(). test/browser.test.ts lists the methods and
// fails for one that is not in its list, or that reaches the page before the guard has answered.
//
// What was checked is what is acted on. A read is thrown away when the tab's address changed under it. A
// click, key, fill or scroll goes through a gate in the page (page/gate.ts) that holds the element to the
// facts the guard was given, up to the moment the event arrives. When the page changed, the guard is asked
// again about what is there now, a few times, and then the action fails.
import type { Action, Browser, BrowserEvent, BrowserOptions, CaptchaWidget, Changed, DialogFacts, GuardRequest, Match, PageInfo } from "./api";
import { detachTab, dialogsOf, forgetDialogs, getCdpTab, onDialogOpened, resumeDebugger, sleep, startCdp, type CdpTab, type FrameInfo } from "./cdp";
import { CdpDriver } from "./driver";
import { HeldCopies } from "./held";
import type { Checked, ScrollState } from "./page/gate";
import type { RefTarget } from "./refs";
import { refTable } from "./refTable";
import { staleRef, taErr } from "./taErr";
import { OwnedTabs, TabQueue, type TabSession } from "./tabs";
import { pollUntil } from "./wait";

declare const PAGE_SCRIPT: string | undefined;

const TRIES = 4;
const FIND_MAX = 2_000;
const DEFAULT_MS = 5_000;
const OPEN_MS = 30_000;
const SCROLL_WAIT_MS = 2_000;
const clock = { now: () => Date.now(), sleep: (ms: number) => sleep(ms) as Promise<void> };

interface Session extends TabSession {
  id: string;
  label: string;
}

interface Tab {
  id: number;
  cdp: CdpTab;
  drv: CdpDriver;
  lastDialog?: DialogFacts;
  /** The gate of input that a held dialog interrupted. */
  closeGate?: () => Promise<unknown>;
  opened: number[];
}

/** Answers the guard gave during one action: each covers one address and one set of facts. */
type Granted = Set<string>;

interface Look extends Checked {
  frameKey: string;
  url: string;
  frameUrl: string;
}

const isBlank = (url: string) => !url || /^about:/i.test(url);

/** A frame without an address of its own shows its parent's content. */
function addressOf(f: FrameInfo | undefined, frames: FrameInfo[]): string {
  let cur = f;
  while (cur && isBlank(cur.url) && cur.parentKey) cur = frames.find((p) => p.key === cur!.parentKey);
  return cur?.url || "about:blank";
}

export function createBrowser(o: BrowserOptions): Browser {
  if (typeof o?.guard !== "function") throw new TypeError("createBrowser needs a guard: a function asked before every action");
  startCdp({ pageScript: typeof PAGE_SCRIPT === "string" ? PAGE_SCRIPT : "", worldName: "__tabagent_core__" });

  const { guard } = o;
  const holdDialogs = o.dialogs === "hold";
  const id = o.id ?? "default";
  const KEY = `tabagentCore:${id}`;
  const owned = new OwnedTabs<Session>({ idOf: (s) => s.id, labelOf: (s) => s.label, groupTitle: (s) => s.label });
  const queue = new TabQueue();
  const held = new HeldCopies();
  const tabs = new Map<number, Tab>();
  let session: Session = { id, label: o.label, tabIds: [], attached: [], color: o.color ?? "blue" };
  owned.sessions.set(id, session);
  let ended = false;

  const ready = (async () => {
    const saved = (await chrome.storage.session.get(KEY).catch(() => ({})))[KEY as never] as Session | undefined;
    if (!saved) return;
    session = { ...saved, label: o.label };
    await owned.restore(session);
  })();
  const persist = () => (ended ? Promise.resolve() : chrome.storage.session.set({ [KEY]: session }).catch(() => {}));

  function live() {
    if (ended) throw taErr("KILLED", "This session has ended");
  }
  const emit = (e: BrowserEvent) => {
    if (ended) return;
    try {
      o.onEvent?.(e);
    } catch (err) {
      console.error(err);
    }
  };

  // -------------------------------------------------------------------------
  // The guard
  // -------------------------------------------------------------------------
  async function allowed(r: GuardRequest): Promise<{ ok: true } | { ok: false; reason?: string }> {
    live();
    const v = await guard(r);
    live();
    return v && typeof v === "object" && v.allow === true ? { ok: true } : { ok: false, reason: v && typeof v === "object" && "reason" in v ? v.reason : undefined };
  }
  async function ask(r: GuardRequest) {
    const v = await allowed(r);
    if (!v.ok) throw taErr("PERMISSION_DENIED", `Refused: ${v.reason ?? "not allowed here"}`, undefined, { pageText: true });
  }
  /** Ask, unless this action already has a yes for exactly this address and these facts. */
  async function grant(t: Tab, granted: Granted, action: Action, look: Look) {
    const key = JSON.stringify([look.url, look.frameUrl, look.print]);
    if (granted.has(key)) return live();
    await ask({ action, tabId: t.id, page: { url: look.url, frameUrl: look.frameUrl }, element: look.element });
    granted.add(key);
  }

  // -------------------------------------------------------------------------
  // Tabs
  // -------------------------------------------------------------------------
  function attach(tabId: number): Tab {
    let t = tabs.get(tabId);
    if (t) return t;
    const cdp = getCdpTab(tabId);
    const made: Tab = {
      id: tabId,
      cdp,
      opened: [],
      drv: new CdpDriver(cdp, refTable, {
        // Child frames are asked about one by one; a refused one, or a guard that throws, leaves it out.
        deniedFrame: async (f, frames) => {
          const frameUrl = addressOf(f, frames);
          const url = frames.find((x) => !x.parentKey)?.url ?? cdp.url;
          const ok = await allowed({ action: { kind: "frame" }, tabId, page: { url, frameUrl }, element: null }).then(
            (v) => v.ok,
            () => (live(), false),
          );
          return ok ? null : URL.canParse(frameUrl) ? new URL(frameUrl).origin : "a frame";
        },
        showOverlay: async () => false,
        nudgeCaptures: true,
      }),
    };
    cdp.onDetached((reason) => {
      if (reason === "canceled_by_user" && tabs.get(tabId) === made) emit({ type: "stopped", tabId });
    });
    tabs.set(tabId, (t = made));
    return t;
  }

  async function forget(tabId: number) {
    owned.drop(tabId);
    tabs.get(tabId)?.drv.dispose();
    tabs.delete(tabId);
    refTable.dropTab(tabId);
    held.dropTab(tabId);
    forgetDialogs(tabId);
    await Promise.all([detachTab(tabId), persist()]);
  }

  async function adopt(openerTabId: number, tabId: number) {
    if (!owned.openerSession(openerTabId, tabId)) return;
    owned.claim(session, tabId, { makeActive: false });
    tabs.get(openerTabId)?.opened.push(tabId);
    const info = await chrome.tabs.get(tabId).catch(() => undefined);
    emit({ type: "tab-opened", tabId, openerTabId, url: info?.pendingUrl || info?.url || "" });
    await owned.group(session, tabId);
    await persist();
  }

  function pick(tabId?: number): number {
    if (tabId !== undefined) {
      owned.assertOwned(session, tabId, "Only tabs this session opened can be used.");
      return tabId;
    }
    if (session.active === undefined) throw taErr("NOT_FOUND", "This session has no tabs yet", "Open an address first.");
    return session.active;
  }
  function tabOfRef(ref: string): number {
    const target = refTable.get(ref);
    if (!target || owned.owner.get(target.tabId) !== id) throw staleRef(ref, "unknown ref (the page changed, or the extension restarted)");
    return target.tabId;
  }

  async function pageInfo(tabId: number): Promise<PageInfo> {
    const i = await chrome.tabs.get(tabId);
    return { tabId, url: tabs.get(tabId)?.cdp.url || i.url || "", title: i.title ?? "" };
  }

  /** Run `fn` on a tab of this session, after whatever is already running on it. */
  async function on<T>(tab: () => number, fn: (t: Tab) => Promise<T>): Promise<T> {
    live();
    await ready;
    live();
    return queue.run(tab(), async () => {
      live();
      const tabId = tab(); // it may have closed while this waited
      const t = attach(tabId);
      await t.cdp.ensure();
      if (!holdDialogs) await pollUntil(() => !t.cdp.dialog, 2_000, clock, 20);
      t.cdp.assertNoDialog();
      return fn(t);
    });
  }

  // -------------------------------------------------------------------------
  // Looking at an element without touching it
  // -------------------------------------------------------------------------
  async function look(t: Tab, target: RefTarget | undefined, o: { mode: "click" | "set"; x?: number; y?: number }): Promise<Look> {
    const main = t.cdp.mainKey();
    const frameKey = target?.frameKey ?? main;
    const c = (await t.cdp.pagelib(frameKey, "gateCheck", [o], target?.backendNodeId)).value as Checked;
    return placed(t, frameKey, c);
  }
  async function placed(t: Tab, frameKey: string, c: Checked): Promise<Look> {
    if (frameKey === t.cdp.mainKey()) return { ...c, frameKey, url: c.href, frameUrl: c.href };
    const url = await address(t);
    const frames = isBlank(c.href) ? await t.cdp.frames() : [];
    return { ...c, frameKey, url, frameUrl: isBlank(c.href) ? addressOf(frames.find((f) => f.key === frameKey), frames) : c.href };
  }
  const address = async (t: Tab) => ((await t.cdp.pagelibValue(t.cdp.mainKey(), "here", [])) as { href: string }).href;

  const changedTooOften = () => taErr("NOT_ACTIONABLE", "The page kept changing between the check and the action", "Read the page again and use fresh refs.");

  /** Read something, for an address the guard allowed from before the read until after it. */
  async function read<T>(t: Tab, granted: Granted, action: Action, ref: string | undefined, fn: (target: RefTarget | undefined) => Promise<T>, frames = false): Promise<T> {
    for (let i = 0; i < TRIES; i++) {
      const seq = t.cdp.addressSeq;
      const target = ref === undefined ? undefined : await t.drv.resolveRef(ref);
      const l = await look(t, target, { mode: "set" });
      await grant(t, granted, action, l);
      if (t.cdp.addressSeq !== seq) continue;
      const value = await fn(target);
      live();
      if ((await address(t)) !== l.url || t.cdp.addressSeq !== seq) continue;
      // A child frame that loaded another document meanwhile was not the one the guard allowed.
      if (frames && t.drv.framesRead().some((f) => f.parentKey && t.cdp.loaders.get(f.key) !== f.loaderId)) continue;
      return value;
    }
    throw changedTooOften();
  }

  /** A read whose answer may be long: cut to size, the rest held for its cursor. */
  async function paged<T, R>(
    action: Action,
    o: { tabId?: number; ref?: string; cursor?: string },
    fetch: (t: Tab, target: RefTarget | undefined) => Promise<T>,
    cut: { first: (w: { tabId: number; kind: string; seq: number }, v: T) => R; more: (w: { tabId: number; kind: string; seq: number }, cursor: string) => R },
    frames = false,
  ): Promise<PageInfo & R> {
    return on(
      () => pick(o.tabId ?? (o.ref !== undefined && o.cursor === undefined ? tabOfRef(o.ref) : undefined)),
      async (t) => {
        const ref = o.cursor === undefined ? o.ref : undefined;
        const at = () => ({ tabId: t.id, kind: action.kind, seq: t.cdp.addressSeq });
        const part = await read(t, new Set(), action, ref, async (target) => (o.cursor === undefined ? cut.first(at(), await fetch(t, target)) : cut.more(at(), o.cursor)), frames);
        return { ...(await pageInfo(t.id)), ...part };
      },
    );
  }
  const asText = {
    first: (w: Parameters<HeldCopies["text"]>[0], v: string) => held.text(w, v),
    more: (w: Parameters<HeldCopies["text"]>[0], c: string) => held.moreText(w, c),
  };

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------
  /**
   * Open the gate for `l`, with every other frame shut, so input that lands in one goes nowhere. Returns how
   * to close it, or null when the page is no longer as the guard saw it.
   */
  async function openGate(t: Tab, l: Look, point?: { x: number; y: number }): Promise<null | (() => Promise<{ seen: boolean; blocked: null | "before" | "link" | "partly" }>)> {
    const main = t.cdp.mainKey();
    const shut = (
      await Promise.all(
        (await t.cdp.frames())
          .filter((f) => f.key !== l.frameKey)
          .map(async (f) => {
            try {
              const c = (await t.cdp.pagelibValue(f.key, "gateCheck", [{ mode: "none" }])) as Checked;
              if (f.key === main && c.href !== l.url) return "moved" as const;
              await t.cdp.pagelibValue(f.key, "gateOpen", [c.id]);
              return { key: f.key, id: c.id };
            } catch {
              return f.key === main ? ("moved" as const) : null; // a frame that is going away
            }
          }),
      )
    ).filter((x) => x !== null);
    const closeAll = async () => {
      const others = await Promise.all(shut.map(async (s) => (s === "moved" ? null : ((await t.cdp.pagelibValue(s.key, "gateClose", [s.id]).catch(() => null)) as { blocked: string | null } | null))));
      return others.some((r) => r?.blocked);
    };
    live();
    const r = shut.includes("moved") ? { ok: false } : ((await t.cdp.pagelibValue(l.frameKey, "gateOpen", [l.id, point])) as { ok: boolean });
    if (!r.ok) {
      await closeAll();
      return null;
    }
    return async () => {
      // The page may have gone, with its gate: the input did what it does.
      const mine = (await t.cdp.pagelibValue(l.frameKey, "gateClose", [l.id]).catch(() => ({ seen: true, blocked: null }))) as { seen: boolean; blocked: null | "before" | "link" | "partly" };
      const elsewhere = await closeAll();
      return elsewhere && !mine.blocked && !mine.seen ? { seen: false, blocked: "before" } : mine;
    };
  }

  /** Send input through an open gate. True when it went through; false to look and ask again. */
  async function through(t: Tab, close: NonNullable<Awaited<ReturnType<typeof openGate>>>, input: () => Promise<{ dialog?: unknown }>): Promise<boolean> {
    live();
    let r: Awaited<ReturnType<typeof close>> = { seen: true, blocked: null };
    let heldNow = false;
    try {
      await input();
      // A dialog cuts the wait short, but not the input: its remaining events still need the gate. While the
      // caller holds the dialog the page answers nothing, so the gate stays open until answerDialog().
      heldNow = holdDialogs && !!t.cdp.dialog;
      if (heldNow) t.closeGate = close;
      if (!heldNow) await Promise.race([t.drv.inputDone.catch(() => {}), sleep(DEFAULT_MS)]);
    } finally {
      if (!heldNow) r = await close().catch(() => r);
    }
    if (r.blocked === "partly") throw taErr("NOT_ACTIONABLE", "The element changed while it was being used, so it was stopped", "Read the page again to see what it did.");
    return !r.blocked;
  }

  async function clickRef(t: Tab, ref: string, timeout: number) {
    const action: Action = { kind: "click" };
    const granted: Granted = new Set();
    for (let i = 0; i < TRIES; i++) {
      const target = await t.drv.resolveRef(ref);
      // Asked before the element is waited for or scrolled to, then again if something else is under the pointer.
      await grant(t, granted, action, await look(t, target, { mode: "click" }));
      const p = await t.drv.actionPoint(ref, { timeout });
      const l = await look(t, target, { mode: "click", ...p.local });
      if (l.covered) continue;
      await grant(t, granted, action, l);
      await t.drv.wake();
      const close = await openGate(t, l, p.local);
      if (close && (await through(t, close, () => t.drv.clickPoint(p.x, p.y)))) return;
    }
    throw changedTooOften();
  }

  async function lookAtFocus(t: Tab): Promise<Look> {
    const mode = [{ mode: "key" }];
    const main = t.cdp.mainKey();
    const c = (await t.cdp.pagelibValue(main, "gateCheck", mode)) as Checked;
    if (!c.inFrame) return placed(t, main, c);
    const { allowed: frames } = await t.drv.listFrames();
    for (const f of frames) {
      if (!f.parentKey) continue;
      const inner = (await t.cdp.pagelibValue(f.key, "gateCheck", mode).catch(() => null)) as Checked | null;
      if (inner?.hasFocus && !inner.inFrame) return placed(t, f.key, inner);
    }
    throw taErr("PERMISSION_DENIED", "The focus is inside a frame that may not be used");
  }

  async function pressKey(t: Tab, key: string) {
    const granted: Granted = new Set();
    for (let i = 0; i < TRIES; i++) {
      const l = await lookAtFocus(t);
      await grant(t, granted, { kind: "press", key }, l);
      await t.drv.wake();
      const close = await openGate(t, l);
      if (close && (await through(t, close, () => t.drv.press(key)))) return;
    }
    throw changedTooOften();
  }

  async function fillAll(t: Tab, fields: { ref: string; value: string }[], timeout: number) {
    const granted = fields.map((): Granted => new Set());
    const lookAt = async (i: number) => {
      const l = await look(t, await t.drv.resolveRef(fields[i].ref), { mode: "set" });
      await grant(t, granted[i], { kind: "fill", value: fields[i].value }, l);
      return l;
    };
    for (let i = 0; i < fields.length; i++) await lookAt(i);
    for (let i = 0; i < fields.length; i++) {
      const { ref, value } = fields[i];
      let done = false;
      for (let n = 0; n < TRIES && !done; n++) {
        const first = await lookAt(i);
        await t.drv.actionPoint(ref, { timeout, needEditable: first.element?.tag !== "select" });
        const l = await lookAt(i);
        if (l.frameKey !== t.cdp.mainKey() && (await address(t)) !== l.url) continue;
        live();
        const r = (await t.cdp.pagelibValue(l.frameKey, "gateSet", [l.id, value])) as { ok: boolean; error?: string };
        if (r.error) throw taErr("NOT_ACTIONABLE", `${ref}: ${r.error}`, undefined, { pageText: true });
        done = r.ok;
      }
      if (!done) throw changedTooOften();
    }
  }

  /** Do something to the page, then say what came of it. */
  async function act(t: Tab, fn: () => Promise<void>): Promise<Changed> {
    const epoch = t.drv.navEpoch();
    const seq = t.cdp.addressSeq;
    t.lastDialog = undefined;
    t.opened = [];
    await fn();
    if (!t.cdp.dialog) {
      await t.drv.settle(epoch);
      await t.drv.quiet();
    }
    live();
    const { lastDialog: dialog, opened } = t;
    return { ...(await pageInfo(t.id)), navigated: t.cdp.addressSeq !== seq, opened, ...(dialog ? { dialog } : {}) };
  }

  // -------------------------------------------------------------------------
  // What the browser tells us. Registered now, not later: Chrome wakes a worker only for these.
  // -------------------------------------------------------------------------
  const offs: (() => void)[] = [];
  function listen<F extends (...a: any[]) => void>(ev: { addListener(f: F): void; removeListener(f: F): void } | undefined, fn: F) {
    ev?.addListener(fn);
    offs.push(() => ev?.removeListener(fn));
  }
  /** After the saved tabs are known, and in the order the events came. */
  const later = (fn: () => void) => void ready.then(() => (ended ? undefined : fn()));
  const mine = (tabId: number) => owned.owner.has(tabId);
  const moved = (kind: "document" | "in-page") => (d: { tabId: number; frameId: number; url: string }) =>
    later(() => {
      if (d.frameId === 0 && mine(d.tabId)) emit({ type: "navigated", tabId: d.tabId, url: d.url, kind });
    });
  listen(chrome.webNavigation.onCommitted, moved("document"));
  listen(chrome.webNavigation.onHistoryStateUpdated, moved("in-page"));
  listen(chrome.webNavigation.onReferenceFragmentUpdated, moved("in-page"));
  // Only what a page opened (window.open, target=_blank). A tab's openerTabId is also set for the person's
  // own new tab, which must never become the session's.
  listen(chrome.webNavigation.onCreatedNavigationTarget, (d) => later(() => void adopt(d.sourceTabId, d.tabId)));
  const gone = (tabId: number, closed: boolean) => {
    emit({ type: "tab-gone", tabId, closed });
    void forget(tabId);
  };
  listen(chrome.tabs.onRemoved, (tabId: number) => later(() => mine(tabId) && gone(tabId, true)));
  listen(chrome.tabs.onUpdated, (tabId: number, info: { groupId?: number }) =>
    later(() => {
      if (info.groupId !== undefined && owned.draggedOut(tabId, info.groupId)) gone(tabId, false);
    }),
  );
  offs.push(
    onDialogOpened((tabId, d) => {
      if (!mine(tabId)) return;
      const dialog = { type: d.type, message: d.message };
      const t = tabs.get(tabId);
      if (t) t.lastDialog = dialog;
      emit({ type: "dialog", tabId, dialog });
      if (!holdDialogs) void dialogsOf(tabId).handle("dismiss").catch(() => {});
    }),
  );

  // -------------------------------------------------------------------------
  // The API
  // -------------------------------------------------------------------------
  return {
    async open({ url, tabId, timeout = OPEN_MS }) {
      live();
      await ready;
      if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw taErr("BAD_REQUEST", "Only http and https addresses can be opened");
      const target = new URL(url).href;
      const from = tabId === undefined ? "about:blank" : (await pageInfo(pick(tabId))).url || "about:blank";
      await ask({ action: { kind: "open", url: target }, tabId: tabId ?? -1, page: { url: from, frameUrl: from }, element: null });
      let use = tabId;
      if (use === undefined) {
        use = (await owned.create(session, "about:blank")).id!;
        owned.claim(session, use);
        await owned.group(session, use);
      }
      const go = use;
      try {
        return await on(
          () => pick(go),
          async (t) => {
            const r = await t.drv.navigate(target, "load", timeout);
            session.active = go;
            await persist();
            return { ...(await pageInfo(go)), ...(r.warning ? { warning: r.warning } : {}) };
          },
        );
      } catch (e) {
        if (tabId === undefined) {
          await forget(go);
          await chrome.tabs.remove(go).catch(() => {});
        }
        throw e;
      }
    },

    outline: (q) => paged({ kind: "outline" }, q, async (t) => (await t.drv.snapshot({ root: q.ref, maxTokens: Number.MAX_SAFE_INTEGER / 8, collapse: false })).text, asText, true),

    text: (q) => paged({ kind: "text" }, q, async (t, target) => ((await t.cdp.pagelib(target?.frameKey ?? t.cdp.mainKey(), "text", [Number.MAX_SAFE_INTEGER], target?.backendNodeId)).value as { text: string }).text, asText),

    table: (q) =>
      paged(
        { kind: "table" },
        q,
        async (t, target) => {
          const r = (await t.cdp.pagelib(target?.frameKey ?? t.cdp.mainKey(), "tableRows", [], target?.backendNodeId)).value as { rows: string[][]; error?: string };
          if (r.error) throw taErr("NOT_FOUND", r.error);
          return r.rows;
        },
        {
          first: (w, rows) => (({ items, cursor }) => ({ rows: items as string[][], cursor }))(held.items(w, rows)),
          more: (w, c) => (({ items, cursor }) => ({ rows: items as string[][], cursor }))(held.moreItems(w, c)),
        },
      ),

    find: (q) => {
      if (q.cursor === undefined && !q.text && !q.role) return Promise.reject(taErr("BAD_REQUEST", "find needs text or role"));
      const by = q.role ? { by: "role" as const, value: q.role, name: q.text } : { by: "text" as const, value: q.text ?? "" };
      return paged(
        { kind: "find", ...(q.text ? { text: q.text } : {}), ...(q.role ? { role: q.role } : {}) },
        q,
        async (t) => (await t.drv.find({ ...by, limit: FIND_MAX })).matches,
        {
          first: (w, m) => (({ items, cursor }) => ({ matches: items as Match[], cursor }))(held.items(w, m)),
          more: (w, c) => (({ items, cursor }) => ({ matches: items as Match[], cursor }))(held.moreItems(w, c)),
        },
        true,
      );
    },

    async wait({ tabId, text, ref, timeout = DEFAULT_MS }) {
      if (!text && ref === undefined) throw taErr("BAD_REQUEST", "wait needs text or ref");
      const end = Date.now() + timeout;
      const granted: Granted = new Set();
      const tab = () => pick(tabId ?? (ref !== undefined ? tabOfRef(ref) : undefined));
      for (;;) {
        // Each look takes its turn, so an action can run while this waits.
        const found = await on(tab, (t) =>
          read(t, granted, { kind: "wait", ...(text ? { text } : {}) }, ref, async (target) => {
            const main = target?.frameKey ?? t.cdp.mainKey();
            if (target && !((await t.cdp.pagelib(main, "info", [], target.backendNodeId)).value as { visible: boolean }).visible) return false;
            return !text || !!(await t.cdp.pagelibValue(main, "waitText", [text]));
          }),
        );
        if (found) return pageInfo(tab());
        if (Date.now() >= end) throw taErr("TIMEOUT", `Not there after ${timeout}ms`);
        await sleep(150);
      }
    },

    screenshot: ({ tabId, ref, full = false, maxHeight, format = "png", quality }) =>
      on(
        () => pick(tabId ?? (ref !== undefined ? tabOfRef(ref) : undefined)),
        async (t) => {
          const shot = await read(t, new Set(), { kind: "screenshot", full }, ref, async () => {
            await t.drv.wake();
            return t.drv.screenshot({ target: ref !== undefined ? "ref" : full ? "full" : "viewport", ref, format, quality, maxHeight });
          });
          const { dataBase64, ...rest } = shot;
          return { ...(await pageInfo(t.id)), ...rest, base64: dataBase64 };
        },
      ),

    captcha: ({ tabId }) =>
      on(
        () => pick(tabId),
        async (t) => {
          const widgets = await read(
            t,
            new Set(),
            { kind: "captcha" },
            undefined,
            async () => {
              const out: CaptchaWidget[] = [];
              for (const f of (await t.drv.listFrames()).allowed) {
                const r = (await t.cdp.pagelibValue(f.key, "humanCheck", []).catch(() => null)) as { widgets: (CaptchaWidget & { passive?: boolean })[] } | null;
                for (const w of r?.widgets ?? []) out.push({ vendor: w.vendor, visible: w.visible, solved: w.solved, challengeVisible: w.challengeVisible, passive: !!w.passive });
              }
              return out;
            },
            true,
          );
          return { ...(await pageInfo(t.id)), widgets };
        },
      ),

    click: ({ ref, timeout = DEFAULT_MS }) => on(() => tabOfRef(ref), (t) => act(t, () => clickRef(t, ref, timeout))),

    fill: ({ fields, submit, timeout = DEFAULT_MS }) =>
      on(
        () => {
          if (!fields.length) throw taErr("BAD_REQUEST", "fill needs at least one field");
          const [tabId, ...rest] = new Set(fields.map((f) => tabOfRef(f.ref)));
          if (rest.length) throw taErr("BAD_REQUEST", "fill works on one tab at a time");
          return tabId;
        },
        (t) =>
          act(t, async () => {
            await fillAll(t, fields, timeout);
            if (submit) await pressKey(t, "Enter");
          }),
      ),

    press: ({ tabId, key }) => on(() => pick(tabId), (t) => act(t, () => pressKey(t, key))),

    scroll: ({ tabId, ref, to }) =>
      on(
        () => pick(tabId ?? (ref !== undefined ? tabOfRef(ref) : undefined)),
        async (t) => {
          const granted: Granted = new Set();
          for (let i = 0; i < TRIES; i++) {
            const l = await look(t, ref === undefined ? undefined : await t.drv.resolveRef(ref), { mode: "set" });
            await grant(t, granted, { kind: "scroll", to }, l);
            await t.drv.wake();
            if (l.frameKey !== t.cdp.mainKey() && (await address(t)) !== l.url) continue;
            live();
            const r = (await t.cdp.pagelibValue(l.frameKey, "gateScroll", [l.id, to])) as { ok: boolean; before: ScrollState };
            if (!r.ok) continue;
            let now: ScrollState | null = r.before;
            const loadedMore = await pollUntil(
              async () => {
                now = (await t.cdp.pagelibValue(l.frameKey, "scrollState", [l.id])) as ScrollState | null;
                return !!now && (now.height > r.before.height || now.count > r.before.count);
              },
              SCROLL_WAIT_MS,
              clock,
            );
            return { ...(await pageInfo(t.id)), moved: !!now && (now as ScrollState).top !== r.before.top, loadedMore };
          }
          throw changedTooOften();
        },
      ),

    async answerDialog({ tabId, accept, promptText }) {
      live();
      await ready;
      const t = pick(tabId);
      const state = dialogsOf(t);
      const d = state.current();
      if (!d) throw taErr("NOT_FOUND", "No dialog is open on this tab");
      const url = tabs.get(t)?.cdp.url || (await pageInfo(t)).url;
      await ask({ action: { kind: "dialog", accept, type: d.type, message: d.message, ...(promptText !== undefined ? { promptText } : {}) }, tabId: t, page: { url, frameUrl: d.url ?? url }, element: null });
      if (state.current() !== d) throw taErr("NOT_FOUND", "That dialog is no longer open");
      await state.handle(accept ? "accept" : "dismiss", promptText);
      const tab = tabs.get(t);
      const closeGate = tab?.closeGate;
      if (tab && closeGate) {
        // Let the interrupted input finish behind its gate. It may open the next dialog, which holds it again.
        await Promise.race([tab.drv.inputDone.catch(() => {}), pollUntil(() => !!tab.cdp.dialog, DEFAULT_MS, clock, 50)]);
        if (!tab.cdp.dialog) {
          tab.closeGate = undefined;
          await closeGate().catch(() => {});
        }
      }
      return { type: d.type, message: d.message };
    },

    async tabs() {
      live();
      await ready;
      const all = await Promise.all(session.tabIds.map((t) => pageInfo(t).catch(() => null)));
      return all.filter((t) => t !== null).map((t) => ({ ...t, selected: t.tabId === session.active }));
    },
    async select({ tabId }) {
      live();
      await ready;
      session.active = pick(tabId);
      await persist();
    },
    async close({ tabId }) {
      live();
      await ready;
      pick(tabId);
      await forget(tabId);
      await chrome.tabs.remove(tabId);
      emit({ type: "tab-gone", tabId, closed: true });
    },
    async resume({ tabId }) {
      live();
      await ready;
      resumeDebugger(pick(tabId));
    },
    async end({ closeTabs = false } = {}) {
      if (ended) return;
      ended = true;
      offs.forEach((f) => f());
      await ready;
      const mineNow = session.tabIds.slice();
      await Promise.all(mineNow.map(forget));
      owned.clear();
      await chrome.storage.session.remove(KEY).catch(() => {});
      if (closeTabs) await Promise.all(mineNow.map((t) => chrome.tabs.remove(t).catch(() => {})));
    },
  };
}
