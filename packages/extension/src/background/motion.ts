// #173 Motion recording, worker side (docs/specs/session-replay.md RD3, RD6, OT3). Every 250 ms, for each tab
// of a session that records with motion on, drain that tab's page recorder (pagelib/motion.ts) and stream
// the already-masked events to the bridge as recording.motion. Chrome-free: index.ts injects the tab list,
// the page calls and the socket.
//
//  - Pages that are never recorded (vault, mail, hard-denied, the user's denylist) get one "n" placeholder
//    event and their page recorder is stopped; nothing of them is sent. The document a batch came from is
//    checked too, so a navigation between the URL check and the drain can't leak.
//  - Backpressure: one drain per tab at a time, and no drain while the socket holds more than
//    MOTION_LIMITS.maxBufferedBytes. A page outrunning that stops itself (too many pending mutations).
//  - OT3: a tab sending more than maxBytesPerSecond on average over rateWindowMs, or a page changing too fast
//    for the page recorder, stops motion for that tab ("x" event); the recording carries on with steps only.
//  - A batch the socket refused restarts the tab with a fresh snapshot, so a replay never has holes.
//  - The bridge caps each recording's size and answers recording.motionCapped, after which nothing more is
//    drained for it.
//  - R3 amended, stylesheet text: the page reports cross-origin stylesheet URLs it can't read (need); their
//    text is read through CDP (cdpSheetTexts, at most SHEET_ASKS tries per URL) and handed to the next drain.
//    Sheet text ("c" events) is sent once per hash per recording, capped by maxSheetsBytes (past it: a skip
//    note), and doesn't count toward the OT3 byte rate, which is about DOM churn.
//  - Full-site replay: images and fonts the sent events refer to (src, srcset, poster, CSS url()) are read from
//    the browser's cache through CDP (cdpAssets: Page.getResourceContent, no refetch) and sent as "r" events,
//    each distinct content once per recording, capped by maxAssetBytes / maxAssetsBytes. Only referenced URLs
//    are read, so an image inside a masked element (whose src is never recorded) is never captured. What isn't
//    captured loads by its URL when the viewer has page resources on.
import { assetDataUrl, assetMime, captureAsset, MOTION_LIMITS, networkUrls, originOnly, resourceUrl, type MotionEvent, type MotionStopReason } from "@tabagent/protocol";
import { notRecordedReason } from "../pure/recording";

export type MotionCall = "motionStart" | "motionDrain" | "motionStop";

export interface MotionPage {
  call(name: MotionCall, args?: unknown[]): Promise<unknown>;
  /** Stylesheet text by URL, read through CDP (cross-origin sheets the page can't read). */
  sheets?(urls: string[]): Promise<Record<string, string>>;
  /** Images and fonts by recorded URL, read from the browser's cache through CDP. */
  assets?(urls: string[]): Promise<{ url: string; mime: string; data: string }[]>;
}

/** What cdpAssets needs of a debugger session (the tab's main target). */
export interface AssetCdp {
  mainFrameId: string | null;
  send(method: string, params?: Record<string, unknown>): Promise<any>;
}

const utf8Base64 = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};

/**
 * Images and fonts of the main frame whose recorded URL (query stripped, resourceUrl) is in `urls`, read with
 * Page.getResourceContent: what the browser already downloaded, never fetched again. Base64, with a type
 * players show (assetMime); anything else is left out (it loads by URL).
 */
export async function cdpAssets(cdp: AssetCdp, urls: string[]): Promise<{ url: string; mime: string; data: string }[]> {
  const want = new Set(urls.filter((u) => typeof u === "string" && u));
  const out: { url: string; mime: string; data: string }[] = [];
  if (!want.size) return out;
  const tree = (await cdp.send("Page.getResourceTree"))?.frameTree;
  const frameId: string | undefined = tree?.frame?.id;
  if (!frameId || (cdp.mainFrameId && frameId !== cdp.mainFrameId)) return out;
  const seen = new Set<string>();
  for (const r of Array.isArray(tree.resources) ? tree.resources : []) {
    const key = resourceUrl(String(r?.url ?? ""));
    const mime = assetMime(r?.mimeType, r?.type);
    if (!key || !mime || !want.has(key) || seen.has(key)) continue;
    try {
      const c = await cdp.send("Page.getResourceContent", { frameId, url: r.url });
      if (typeof c?.content !== "string") continue;
      out.push({ url: key, mime, data: c.base64Encoded ? c.content : utf8Base64(c.content) });
      seen.add(key);
    } catch {
      /* not in the cache (evicted, or still loading) */
    }
  }
  return out;
}

/** How many times a stylesheet URL is asked of CDP per tab before it is left as a link. */
export const SHEET_ASKS = 3;

/** What cdpSheetTexts needs of a debugger session (the tab's main target). */
export interface SheetCdp {
  mainFrameId: string | null;
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  /** Events of the main target until the returned function is called. */
  listen(fn: (method: string, params: any) => void): () => void;
}

/**
 * Text of the main frame's stylesheets with these URLs, read through CDP: CSS.enable reports every sheet
 * (styleSheetAdded, with its sourceURL) before it returns, CSS.getStyleSheetText reads one, even cross-origin,
 * without fetching it again. The CSS domain is disabled again at once, so later CSSOM changes don't stream.
 */
export async function cdpSheetTexts(cdp: SheetCdp, urls: string[]): Promise<Record<string, string>> {
  const want = new Set(urls.filter((u) => typeof u === "string" && u));
  const out: Record<string, string> = {};
  if (!want.size) return out;
  const ids = new Map<string, string>();
  const off = cdp.listen((method, p) => {
    const h = p?.header;
    if (method !== "CSS.styleSheetAdded" || !h || h.isInline || !want.has(h.sourceURL) || ids.has(h.sourceURL)) return;
    if (cdp.mainFrameId && h.frameId !== cdp.mainFrameId) return;
    ids.set(h.sourceURL, h.styleSheetId);
  });
  try {
    await cdp.send("CSS.enable");
    for (const [url, styleSheetId] of ids) {
      try {
        const r = await cdp.send("CSS.getStyleSheetText", { styleSheetId });
        if (typeof r?.text === "string") out[url] = r.text;
      } catch {
        /* gone since */
      }
    }
  } finally {
    off();
    await cdp.send("CSS.disable").catch(() => {});
  }
  return out;
}

export interface MotionTarget {
  recordingId: string;
  tabs: number[];
}

export interface MotionDeps {
  /** bridge.send; false when the bridge is not connected. */
  send(msg: unknown): boolean;
  /** Bytes waiting in the socket to the bridge. */
  buffered(): number;
  /** Recordings that want motion now, with the tabs of their session. */
  targets(): Promise<MotionTarget[]>;
  tabUrl(tabId: number): Promise<string>;
  denylist(): Promise<string[]>;
  /** The page recorder of a tab the debugger is attached to, else null (no motion for that tab now). */
  page(tabId: number): MotionPage | null;
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
  limits?: Partial<Record<keyof typeof MOTION_LIMITS, number>>;
}

interface TabState {
  recordingId: string;
  denied?: string;
  stopped?: MotionStopReason;
  busy: boolean;
  sent: { t: number; bytes: number }[];
  /** Cross-origin stylesheet URLs the page asked for, CDP texts read for them, and tries per URL. */
  need?: string[];
  texts?: Map<string, string>;
  asked?: Map<string, number>;
  /** Resource URLs the sent events refer to, not captured yet, with the times they were looked up. */
  assetWant?: Map<string, number>;
}

interface PageResult {
  running?: boolean;
  events?: MotionEvent[];
  need?: string[];
  url?: string;
}

/** Images and fonts a recording already holds (or gave up on: they load by URL). */
interface RecAssets {
  hashes: Set<string>;
  done: Set<string>;
  bytes: number;
}

/** Stylesheet text a recording already holds. */
interface RecSheets {
  hashes: Set<string>;
  skipped: Set<string>;
  bytes: number;
}

const isSheetText = (e: MotionEvent): e is Extract<MotionEvent, { k: "c"; css: string }> => e.k === "c" && "css" in e && typeof e.css === "string";

/** Split events into messages of at most `maxEvents` events and `maxBytes` of JSON; null when one event alone is too big. */
export function batchEvents(events: MotionEvent[], maxEvents: number, maxBytes: number): { events: MotionEvent[]; bytes: number }[] | null {
  const out: { events: MotionEvent[]; bytes: number }[] = [];
  let cur: MotionEvent[] = [];
  let size = 0;
  for (const e of events) {
    const n = JSON.stringify(e).length + 1;
    if (n > maxBytes) return null;
    if (cur.length && (cur.length >= maxEvents || size + n > maxBytes)) {
      out.push({ events: cur, bytes: size });
      cur = [];
      size = 0;
    }
    cur.push(e);
    size += n;
  }
  if (cur.length) out.push({ events: cur, bytes: size });
  return out;
}

export function createMotionLoop(d: MotionDeps) {
  const L = { ...MOTION_LIMITS, ...(d.limits ?? {}) };
  const tabs = new Map<number, TabState>();
  const capped = new Set<string>();
  const recSheets = new Map<string, RecSheets>();
  const recAssets = new Map<string, RecAssets>();
  let timer: unknown = null;
  let ticking = false;

  function stopPage(tab: number) {
    try {
      void d
        .page(tab)
        ?.call("motionStop")
        .catch(() => {});
    } catch {
      /* tab gone */
    }
  }

  function send(st: TabState, tab: number, events: MotionEvent[]) {
    return d.send({ type: "recording.motion", recordingId: st.recordingId, tabId: tab, events });
  }

  function stopTab(tab: number, st: TabState, reason: MotionStopReason) {
    if (st.stopped) return;
    st.stopped = reason;
    stopPage(tab);
    send(st, tab, [{ ts: d.now(), k: "x", reason }]);
  }

  function denied(tab: number, st: TabState, reason: string, url: string) {
    if (st.denied === reason) return;
    st.denied = reason;
    stopPage(tab);
    send(st, tab, [{ ts: d.now(), k: "n", reason, url: originOnly(url) }]);
  }

  /** OT3: bytes per second averaged over the window. */
  function overRate(st: TabState, bytes: number): boolean {
    const t = d.now();
    st.sent.push({ t, bytes });
    while (st.sent.length && t - st.sent[0].t > L.rateWindowMs) st.sent.shift();
    const total = st.sent.reduce((n, x) => n + x.bytes, 0);
    return total > (L.maxBytesPerSecond * L.rateWindowMs) / 1000;
  }

  /** Texts for the URLs the page asked for last time: from the tab's cache, else read through CDP. */
  async function sheetTexts(st: TabState, page: MotionPage): Promise<Record<string, string> | undefined> {
    const need = st.need ?? [];
    if (!need.length || !page.sheets) return undefined;
    const texts = (st.texts ??= new Map());
    const asked = (st.asked ??= new Map());
    const missing = need.filter((u) => !texts.has(u) && (asked.get(u) ?? 0) < SHEET_ASKS);
    if (missing.length) {
      for (const u of missing) asked.set(u, (asked.get(u) ?? 0) + 1);
      const got = await page.sheets(missing).catch(() => ({}) as Record<string, string>);
      let total = [...texts.values()].reduce((n, t) => n + t.length, 0);
      for (const [u, t] of Object.entries(got ?? {}))
        if (typeof t === "string" && missing.includes(u)) {
          if (total + t.length > L.maxSheetsBytes) {
            texts.clear();
            total = 0;
          }
          texts.set(u, t);
          total += t.length;
        }
    }
    const out: Record<string, string> = {};
    for (const u of need) if (texts.has(u)) out[u] = texts.get(u)!;
    return Object.keys(out).length ? out : undefined;
  }

  /** Drop sheet text the recording already has; past maxSheetsBytes turn it into a skip note. Undo: on a lost batch. */
  function dedupeSheets(recordingId: string, events: MotionEvent[]): { events: MotionEvent[]; undo: () => void } {
    let rs = recSheets.get(recordingId);
    if (!rs) recSheets.set(recordingId, (rs = { hashes: new Set(), skipped: new Set(), bytes: 0 }));
    const r = rs;
    const added: { hash?: string; skip?: string; bytes: number }[] = [];
    const out: MotionEvent[] = [];
    const skip = (e: MotionEvent & { k: "c" }) => {
      const key = e.url ?? "";
      if (r.skipped.has(key)) return;
      r.skipped.add(key);
      added.push({ skip: key, bytes: 0 });
      out.push({ ts: e.ts, k: "c", skip: "size", ...(e.url ? { url: e.url } : {}) });
    };
    for (const e of events) {
      if (e.k !== "c") out.push(e);
      else if (!isSheetText(e)) skip(e);
      else if (r.hashes.has(e.hash)) continue;
      else if (r.bytes + e.css.length > L.maxSheetsBytes) skip(e);
      else {
        r.hashes.add(e.hash);
        r.bytes += e.css.length;
        added.push({ hash: e.hash, bytes: e.css.length });
        out.push(e);
      }
    }
    return {
      events: out,
      undo: () => {
        for (const a of added) {
          if (a.hash) r.hashes.delete(a.hash);
          if (a.skip != null) r.skipped.delete(a.skip);
          r.bytes -= a.bytes;
        }
      },
    };
  }

  /** Read the images and fonts the sent events refer to from the cache and send them ("r" events). */
  async function assets(tab: number, st: TabState, page: MotionPage, sentEvents: MotionEvent[]) {
    if (!page.assets) return;
    let ra = recAssets.get(st.recordingId);
    if (!ra) recAssets.set(st.recordingId, (ra = { hashes: new Set(), done: new Set(), bytes: 0 }));
    const want = (st.assetWant ??= new Map());
    if (sentEvents.length) for (const u of networkUrls(JSON.stringify(sentEvents))) if (!ra.done.has(u) && !want.has(u)) want.set(u, 0);
    if (!want.size) return;
    const ask = [...want.keys()].slice(0, L.maxAssetsPerDrain);
    for (const u of ask) want.set(u, want.get(u)! + 1);
    const got = await page.assets(ask).catch(() => []);
    const out: MotionEvent[] = [];
    const added: { url: string; hash?: string; bytes: number }[] = [];
    for (const a of Array.isArray(got) ? got : []) {
      if (!a || !want.has(a.url) || ra.done.has(a.url) || !assetDataUrl(a.mime, a.data)) continue;
      ra.done.add(a.url);
      want.delete(a.url);
      const c = captureAsset(a.mime, a.data, L.maxAssetBytes);
      if ("skip" in c) {
        added.push({ url: a.url, bytes: 0 });
        continue;
      }
      if (ra.hashes.has(c.hash)) {
        added.push({ url: a.url, bytes: 0 });
        out.push({ ts: d.now(), k: "r", url: a.url, hash: c.hash });
      } else if (ra.bytes + c.bytes > L.maxAssetsBytes) added.push({ url: a.url, bytes: 0 });
      else {
        ra.hashes.add(c.hash);
        ra.bytes += c.bytes;
        added.push({ url: a.url, hash: c.hash, bytes: c.bytes });
        out.push({ ts: d.now(), k: "r", url: a.url, hash: c.hash, mime: a.mime, data: a.data });
      }
    }
    // Not in the cache after assetTries looks: it loads by URL.
    for (const u of ask) if (want.has(u) && want.get(u)! >= L.assetTries) {
      want.delete(u);
      ra.done.add(u);
    }
    if (!out.length) return;
    const batches = batchEvents(out, L.maxEventsPerMessage, L.maxMessageBytes) ?? [];
    for (const b of batches)
      if (!send(st, tab, b.events)) {
        // Lost: forget them, so the next drain that refers to them reads them again.
        for (const x of added) {
          ra.done.delete(x.url);
          if (x.hash) ra.hashes.delete(x.hash);
          ra.bytes -= x.bytes;
        }
        return;
      }
  }

  async function one(tab: number, recordingId: string) {
    let st = tabs.get(tab);
    if (!st) tabs.set(tab, (st = { recordingId, busy: false, sent: [] }));
    if (st.busy || st.stopped) return;
    st.busy = true;
    try {
      const url = await d.tabUrl(tab).catch(() => "");
      const deny = notRecordedReason(url, await d.denylist().catch(() => []));
      if (deny) return denied(tab, st, deny, url);
      const page = d.page(tab);
      if (!page) return;
      const texts = await sheetTexts(st, page);
      let r = (await page.call("motionDrain", texts ? [texts] : [])) as PageResult | null;
      if (!r?.running) r = (await page.call("motionStart")) as PageResult | null;
      if (!r) return;
      st.need = Array.isArray(r.need) ? r.need.filter((u) => typeof u === "string") : [];
      // The document these events came from may already be another page than the URL checked above.
      const late = notRecordedReason(r.url ?? url, await d.denylist().catch(() => []));
      if (late) return denied(tab, st, late, r.url ?? url);
      st.denied = undefined;
      const deduped = dedupeSheets(st.recordingId, Array.isArray(r.events) ? r.events : []);
      const events = deduped.events;
      if (!events.length) return await assets(tab, st, page, []);
      const batches = batchEvents(events, L.maxEventsPerMessage, L.maxMessageBytes);
      if (!batches) {
        deduped.undo();
        return stopTab(tab, st, "size");
      }
      for (const b of batches) {
        // Lost events would leave the replay with holes: start over with a fresh snapshot once the bridge is back.
        if (!send(st, tab, b.events)) {
          deduped.undo();
          return stopPage(tab);
        }
        const sheetBytes = b.events.filter(isSheetText).reduce((n, e) => n + JSON.stringify(e).length + 1, 0);
        if (overRate(st, b.bytes - sheetBytes)) return stopTab(tab, st, "rate");
      }
      const x = events.find((e) => e.k === "x");
      if (x && x.k === "x") st.stopped = x.reason;
      else await assets(tab, st, page, events);
    } catch {
      /* navigating, detached, a dialog open: try again next tick */
    } finally {
      st.busy = false;
    }
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const targets = await d.targets().catch(() => [] as MotionTarget[]);
      const want = new Map<number, string>();
      for (const t of targets) if (!capped.has(t.recordingId)) for (const tab of t.tabs) want.set(tab, t.recordingId);
      const live = new Set(targets.map((t) => t.recordingId));
      for (const id of recSheets.keys()) if (!live.has(id)) recSheets.delete(id);
      for (const id of recAssets.keys()) if (!live.has(id)) recAssets.delete(id);
      for (const [tab, st] of tabs) {
        if (want.get(tab) === st.recordingId) continue;
        tabs.delete(tab);
        if (!st.stopped && !st.denied) stopPage(tab);
      }
      if (!targets.length && timer != null) {
        d.clearInterval(timer);
        timer = null;
        return;
      }
      if (d.buffered() > L.maxBufferedBytes) return;
      await Promise.all([...want].map(([tab, rec]) => one(tab, rec)));
    } finally {
      ticking = false;
    }
  }

  return {
    tick,
    /** Something about recording changed: make sure the loop runs (it stops itself when nothing records). */
    kick() {
      if (timer != null) return;
      timer = d.setInterval(() => void tick(), L.batchMs);
      // A recording that just started gets its first snapshot now, not a drain period later.
      void tick();
    },
    /** The bridge capped this recording: stop draining its tabs. */
    capped(recordingId: string) {
      capped.add(recordingId);
      for (const [tab, st] of tabs) if (st.recordingId === recordingId) {
        tabs.delete(tab);
        stopPage(tab);
      }
    },
    /** A tab closed or left its session. */
    forget(tab: number) {
      tabs.delete(tab);
    },
    /** For tests and the panel. */
    state(tab: number): Readonly<TabState> | undefined {
      return tabs.get(tab);
    },
    get running() {
      return timer != null;
    },
  };
}

export type MotionLoop = ReturnType<typeof createMotionLoop>;
