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
import { MOTION_LIMITS, originOnly, type MotionEvent, type MotionStopReason } from "@tabagent/protocol";
import { notRecordedReason } from "../pure/recording";

export type MotionCall = "motionStart" | "motionDrain" | "motionStop";

export interface MotionPage {
  call(name: MotionCall): Promise<unknown>;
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
}

interface PageResult {
  running?: boolean;
  events?: MotionEvent[];
  url?: string;
}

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
      let r = (await page.call("motionDrain")) as PageResult | null;
      if (!r?.running) r = (await page.call("motionStart")) as PageResult | null;
      if (!r) return;
      // The document these events came from may already be another page than the URL checked above.
      const late = notRecordedReason(r.url ?? url, await d.denylist().catch(() => []));
      if (late) return denied(tab, st, late, r.url ?? url);
      st.denied = undefined;
      const events = Array.isArray(r.events) ? r.events : [];
      if (!events.length) return;
      const batches = batchEvents(events, L.maxEventsPerMessage, L.maxMessageBytes);
      if (!batches) return stopTab(tab, st, "size");
      for (const b of batches) {
        // Lost events would leave the replay with holes: start over with a fresh snapshot once the bridge is back.
        if (!send(st, tab, b.events)) return stopPage(tab);
        if (overRate(st, b.bytes)) return stopTab(tab, st, "rate");
      }
      const x = events.find((e) => e.k === "x");
      if (x && x.k === "x") st.stopped = x.reason;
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
