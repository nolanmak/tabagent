// #218 live view outside the browser (docs/specs/live-view.md LV1-LV3, LV6): one capture loop per session the
// bridge subscribed. It shares only the recorder's capture primitive and its deps (masked capture, denylist,
// lite, placeholder, the URL rules), never its recording state, so live view works with recording off and the
// two never block each other. Nothing runs without a subscription, and nothing is kept across a worker restart
// (the bridge re-subscribes when the socket comes back).
//
// No unmasked frame ever leaves: masks are painted before encoding (recordCapture.ts), the page's URL is checked
// again after the capture, and a mask failure is a status with no image. Chrome-free: index.ts injects the deps.
import { LIVE_LIMITS, liveOrigin, livePath, liveStepOf, liveTitle, type LiveFormat, type LiveState, type LiveStatusReason, type LiveSubscribe, type NotRecordedReason } from "@tabagent/protocol";
import { captureStats, liveHiddenReason } from "../pure/liveCapture";

export interface LiveImage {
  data: string;
  w: number;
  h: number;
}

/** A masked capture in the formats asked for (a format whose image could not be made small enough is missing). */
export type LiveCaptureResult = { frames: Partial<Record<LiveFormat, LiveImage>>; masks: number; url?: string } | { notRecorded: "mask-failed" };

export interface LiveDeps {
  /** bridge.send; false when the bridge is not connected. */
  send(msg: unknown): boolean;
  /** The bridge's live.config. */
  config(): { enabled: boolean; fps: number; allowGmail: boolean; unmasked?: boolean };
  /** The extension's own "Allow agents in Gmail". */
  gmailAllowed(): Promise<boolean>;
  /** The tab a session's live view shows now, if it has one. */
  targetTab(sessionId: string): number | undefined;
  tabInfo(tabId: number): Promise<{ url: string; title: string }>;
  denylist(): Promise<string[]>;
  /** The tab runs in Lite mode (no debugger, so no capture). */
  lite(tabId: number, url: string): Promise<boolean>;
  /** A command of the session is running, or a dialog is open on the tab: skip this tick. */
  busy(sessionId: string, tabId: number): boolean;
  /** `unmasked`: the owner turned on live.unmasked; no masks, so nothing can fail to mask. */
  capture(tabId: number, url: string, formats: LiveFormat[], opts?: { unmasked?: boolean }): Promise<LiveCaptureResult>;
  placeholder(reason: NotRecordedReason, format: LiveFormat): Promise<LiveImage>;
  now(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(h: unknown): void;
  /** Called when a session's viewer count changes (the panel's Sessions rows). */
  onChange?(): void;
  /** Capture budget (default LIVE_LIMITS.captureMs; tests shorten it). */
  captureMs?(): number;
}

interface Sub {
  fps: number;
  formats: LiveFormat[];
  viewers: number;
  timer: unknown;
  /** A capture (or its publishing) is still running: the next tick is skipped. */
  running: boolean;
  /** The last image sent per format, to send `unchanged` instead of the same bytes again. */
  last: Partial<Record<LiveFormat, string>>;
  /** The last status sent ("state:reason"). */
  state: string;
  seq: number;
}

type Outcome =
  | { kind: "frames"; tabId: number; url: string; title: string; frames: Partial<Record<LiveFormat, LiveImage>> }
  | { kind: "placeholder"; tabId: number; url: string; reason: NotRecordedReason }
  | { kind: "status"; state: LiveState; reason?: LiveStatusReason }
  | { kind: "skip" };

const TIMED_OUT = Symbol("timed out");
/** Capture times kept for LOT2 (p95). */
const SAMPLES = 500;

function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof TIMED_OUT>((r) => (timer = setTimeout(() => r(TIMED_OUT), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export function createLiveCapture(deps: LiveDeps) {
  const subs = new Map<string, Sub>();
  let captures = 0;
  const times: number[] = [];

  function send(m: Record<string, unknown>) {
    deps.send(m);
  }

  function status(sessionId: string, sub: Sub, state: LiveState, reason?: LiveStatusReason) {
    const key = `${state}:${reason ?? ""}`;
    if (sub.state === key) return;
    sub.state = key;
    send({ type: "live.status", sessionId, state, ...(reason ? { reason } : {}) });
  }

  /** Read the tab, apply the never-live rules, capture (masked), and check the page again after it. */
  async function work(tabId: number, formats: LiveFormat[]): Promise<Outcome> {
    const info = await deps.tabInfo(tabId).catch(() => ({ url: "", title: "" }));
    const deny = await deps.denylist().catch(() => [] as string[]);
    const gmail = deps.config().allowGmail && (await deps.gmailAllowed().catch(() => false));
    const reason = liveHiddenReason(info.url, deny, { gmail });
    if (reason) return { kind: "placeholder", tabId, url: info.url, reason };
    if (await deps.lite(tabId, info.url).catch(() => false)) return { kind: "status", state: "placeholder", reason: "lite" };
    captures++;
    const t0 = deps.now();
    try {
      const shot = await deps.capture(tabId, info.url, formats, { unmasked: deps.config().unmasked === true });
      times.push(deps.now() - t0);
      if (times.length > SAMPLES) times.shift();
      if ("notRecorded" in shot) return { kind: "status", state: "placeholder", reason: "mask-failed" };
      // The tab may have moved on to a page that is never shown live while the picture was taken (S1).
      const shown = shot.url ?? info.url;
      const late = liveHiddenReason(shown, await deps.denylist().catch(() => [] as string[]), { gmail });
      if (late) return { kind: "placeholder", tabId, url: shown, reason: late };
      if (!Object.keys(shot.frames).length) return { kind: "status", state: "capture-failed" };
      return { kind: "frames", tabId, url: shown, title: shown === info.url ? info.title : "", frames: shot.frames };
    } catch {
      return { kind: "status", state: "capture-failed" };
    }
  }

  async function publish(sessionId: string, sub: Sub, out: Outcome) {
    if (out.kind === "skip") return;
    if (out.kind === "status") {
      sub.last = {};
      status(sessionId, sub, out.state, out.reason);
      return;
    }
    const ts = deps.now();
    if (out.kind === "placeholder") {
      // Placeholder pages: the origin only, no path or title (S2).
      status(sessionId, sub, "placeholder", out.reason);
      for (const format of sub.formats) {
        const img = await deps.placeholder(out.reason, format).catch(() => null);
        if (img) emit(sessionId, sub, { ts, tabId: out.tabId, origin: liveOrigin(out.url), path: "", title: "", format, ...img });
      }
      return;
    }
    status(sessionId, sub, "live");
    for (const format of sub.formats) {
      const img = out.frames[format];
      if (img) emit(sessionId, sub, { ts, tabId: out.tabId, origin: liveOrigin(out.url), path: livePath(out.url), title: liveTitle(out.title), format, ...img });
    }
  }

  function emit(sessionId: string, sub: Sub, f: { ts: number; tabId: number; origin: string; path: string; title: string; format: LiveFormat; data: string; w: number; h: number }) {
    if (sub.last[f.format] === f.data) {
      send({ type: "live.status", sessionId, state: "live", unchanged: true });
      return;
    }
    sub.last[f.format] = f.data;
    send({ type: "live.frame", sessionId, seq: sub.seq++, ...f });
  }

  async function tick(sessionId: string) {
    const sub = subs.get(sessionId);
    if (!sub || sub.running) return;
    const tabId = deps.targetTab(sessionId);
    if (tabId == null) {
      sub.last = {};
      status(sessionId, sub, "no-tab");
      return;
    }
    // A command or dialog on the tab owns it now; the next tick retries (LV1 collisions).
    if (deps.busy(sessionId, tabId)) return;
    sub.running = true;
    const p = work(tabId, [...sub.formats]);
    try {
      const out = await within(p, deps.captureMs?.() ?? LIVE_LIMITS.captureMs);
      // The session may have been unsubscribed while capturing: then nothing is sent.
      if (subs.get(sessionId) !== sub) return;
      await publish(sessionId, sub, out === TIMED_OUT ? { kind: "status", state: "capture-failed" } : out);
    } finally {
      // A capture past its budget still holds the loop until it settles: one capture at a time per session.
      void p.finally(() => (sub.running = false));
    }
  }

  function start(sessionId: string, sub: Sub) {
    if (sub.timer != null) deps.clearInterval(sub.timer);
    sub.timer = deps.setInterval(() => void tick(sessionId), Math.round(1000 / sub.fps));
  }

  function stop(sessionId: string) {
    const sub = subs.get(sessionId);
    if (!sub) return;
    if (sub.timer != null) deps.clearInterval(sub.timer);
    subs.delete(sessionId);
    deps.onChange?.();
  }

  return {
    /** live.subscribe: start the session's loop, or change its rate, formats or viewer count. */
    subscribe(m: LiveSubscribe) {
      const cfg = deps.config();
      if (!cfg.enabled) return;
      const fps = Math.max(LIVE_LIMITS.fpsMin, Math.min(m.fps, cfg.fps, LIVE_LIMITS.fpsMax));
      const formats = [...new Set(m.formats)];
      const cur = subs.get(m.sessionId);
      if (cur) {
        const rate = cur.fps !== fps;
        cur.fps = fps;
        cur.formats = formats;
        const changed = cur.viewers !== (m.viewers ?? cur.viewers);
        cur.viewers = m.viewers ?? cur.viewers;
        if (rate) start(m.sessionId, cur);
        if (changed) deps.onChange?.();
        return;
      }
      const sub: Sub = { fps, formats, viewers: m.viewers ?? 1, timer: null, running: false, last: {}, state: "", seq: 0 };
      subs.set(m.sessionId, sub);
      start(m.sessionId, sub);
      deps.onChange?.();
      void tick(m.sessionId);
    },

    unsubscribe(sessionId: string) {
      stop(sessionId);
    },

    /** The bridge socket closed or the session ended: the bridge subscribes again when it is back. */
    stopAll() {
      for (const id of [...subs.keys()]) stop(id);
    },

    /** live.config changed: off stops every loop; a lower fps cap slows the loops down. */
    configChanged() {
      const cfg = deps.config();
      if (!cfg.enabled) return this.stopAll();
      for (const [id, sub] of subs) {
        if (sub.fps <= cfg.fps) continue;
        sub.fps = cfg.fps;
        start(id, sub);
      }
    },

    /** LV3: a finished command of a watched session, as a fixed-vocabulary step (S3). Never throws. */
    afterCommand(c: { sessionId: string; tool: string; action?: string; outcome: "ok" | "error" | "denied"; errorCode?: string }) {
      const sub = subs.get(c.sessionId);
      if (!sub) return;
      const step = liveStepOf({ ...c, seq: sub.seq++, ts: deps.now() });
      if (step) send(step);
    },

    viewers(sessionId: string): number {
      return subs.get(sessionId)?.viewers ?? 0;
    },

    subscribed(): string[] {
      return [...subs.keys()];
    },

    /** How many captures ran (the L1 exit: 0 with no viewers) and their timing (LOT2). */
    stats() {
      return { captures, ...captureStats(times) };
    },

    /** Tests: run one tick now. */
    tick,
  };
}

export type LiveCapture = ReturnType<typeof createLiveCapture>;
