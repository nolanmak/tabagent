// #171 Steps-mode recorder (docs/specs/session-replay.md RD2-RD5). After each command of a session that
// records, it streams one step to the bridge: a line for every tool call, plus a masked frame after acting
// tools and page.snapshot (at most 2 per second per tab), or a "not recorded" placeholder on pages that are
// never recorded. Chrome-free: index.ts injects settings, CDP capture and the bridge socket.
//
// #199 RD7: a recording with no tool call for the idle window (the bridge's replay.idleCloseMinutes) is
// closed by sweep(), which index.ts runs on a timer; the session stays open and its next call starts a new
// recording. A command still running holds the close off.
//
// #203: every call that completes while its session records writes exactly one step line. The frame part has
// a time budget (RECORD_CAPTURE_MS, under the router's RECORD_HOOK_MS) so a slow or hung capture yields a
// step with no frame instead of none, and each session's steps and stops run in one queue, so closing a
// recording (session end, idle close, run change) waits for the steps already on their way.
import { capturesFrame, MASKING_VERSION, originOnly, RECORDING_IDLE_DEFAULT_MS, stripUrl, type NotRecordedReason, type RecordingStep, type RecordingStopReason } from "@tabagent/protocol";
import { FrameRate, notRecordedReason, type RecordSource } from "../pure/recording";

/**
 * #203: how long a step waits for its frame (tab address, checks and capture). It stays under the router's
 * RECORD_HOOK_MS so the step is sent before the call's result is, even when the capture hangs.
 */
export const RECORD_CAPTURE_MS = 3_000;

export interface ActiveRecording {
  recordingId: string;
  startedAt: number;
  /** #199: when the session last made a tool call (missing in state saved by an older worker). */
  lastAt?: number;
}

export interface RecordedCommand {
  sessionId: string;
  label: string;
  tool: string;
  action?: string;
  /** The tab the command ran on, if any. */
  tabId?: number;
  outcome: "ok" | "error" | "denied";
  errorCode?: string;
  ms: number;
}

/** `url`: the page the picture shows, read after the capture (it may have navigated since the command). */
export type CaptureResult = { data: string; masks: number; url?: string } | { notRecorded: "mask-failed" };

export interface RecorderDeps {
  /** bridge.send; false when the bridge is not connected (the step is dropped). */
  send(msg: unknown): boolean;
  /** Does this session record now, and what turned it on (pure/recording.ts recordingWanted). */
  wanted(sessionId: string): Promise<{ on: boolean; source?: RecordSource }>;
  tabUrl(tabId: number): Promise<string>;
  denylist(): Promise<string[]>;
  /** The tab runs in Lite mode (no debugger, so no capture). */
  lite(tabId: number, url: string): Promise<boolean>;
  /** Masked JPEG (base64) of the tab's viewport, or mask-failed. Throws when no picture can be taken. */
  capture(tabId: number, url: string): Promise<CaptureResult>;
  /** Base64 JPEG saying "not recorded" and why. */
  placeholder(reason: NotRecordedReason): Promise<string>;
  /** Active recordings survive a service-worker restart (chrome.storage.session). */
  load(): Promise<Record<string, ActiveRecording>>;
  save(active: Record<string, ActiveRecording>): Promise<void>;
  now(): number;
  newId(): string;
  /** Called when a recording starts or stops (badge, panel). */
  onChange?(): void;
  /** #199: close a recording after this long without a tool call (default 2 minutes). */
  idleMs?(): number;
  /** #203: the frame budget (default RECORD_CAPTURE_MS; tests shorten it). */
  captureMs?(): number;
}

const TIMED_OUT = Symbol("timed out");

/** Resolve with `p`, or with TIMED_OUT after `ms` (the slow work carries on and is ignored). */
function within<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<typeof TIMED_OUT>((r) => (timer = setTimeout(() => r(TIMED_OUT), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

export function createRecorder(deps: RecorderDeps) {
  const rate = new FrameRate();
  let loading: Promise<Record<string, ActiveRecording>> | null = null;
  const starting = new Map<string, Promise<ActiveRecording | null>>();
  /** #199: commands running per session (they hold the idle close off). */
  const running = new Map<string, number>();
  /** #199: when a session last started or finished a tool call, whether or not it was recording then. */
  const touched = new Map<string, number>();
  /** #203: each session's queue of step writes and stops, so they run in order and a stop never drops a step. */
  const queues = new Map<string, Promise<void>>();

  function enqueue(sessionId: string, job: () => Promise<void>): Promise<void> {
    const prev = queues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(job, job).catch(() => {});
    queues.set(sessionId, next);
    void next.then(() => {
      if (queues.get(sessionId) === next) queues.delete(sessionId);
    });
    return next;
  }

  function touch(sessionId: string) {
    touched.set(sessionId, deps.now());
  }

  /** One shared load: concurrent first callers must not each replace the state with their own snapshot. */
  function state(): Promise<Record<string, ActiveRecording>> {
    loading ??= deps.load().then(
      (a) => ({ ...(a ?? {}) }),
      () => ({}),
    );
    return loading;
  }

  async function persist() {
    await deps.save({ ...(await state()) }).catch(() => {});
    deps.onChange?.();
  }

  async function ensureStarted(c: RecordedCommand, source: RecordSource): Promise<ActiveRecording | null> {
    const cur = (await state())[c.sessionId];
    if (cur) return cur;
    const pending = starting.get(c.sessionId);
    if (pending) return pending;
    const p = (async () => {
      const s = await state();
      // Re-check right before sending: the user may have switched recording off meanwhile.
      if (!(await deps.wanted(c.sessionId)).on) return null;
      const rec: ActiveRecording = { recordingId: deps.newId(), startedAt: deps.now(), lastAt: deps.now() };
      const sent = deps.send({ type: "recording.start", recordingId: rec.recordingId, sessionId: c.sessionId, label: c.label, startedAt: rec.startedAt, source, maskingVersion: MASKING_VERSION });
      if (!sent) return null;
      s[c.sessionId] = rec;
      await persist();
      return rec;
    })().finally(() => starting.delete(c.sessionId));
    starting.set(c.sessionId, p);
    return p;
  }

  /** The frame part of a step: a masked capture, a placeholder, or why there is none. */
  async function framePart(c: RecordedCommand, rawUrl: string): Promise<Partial<RecordingStep>> {
    if (c.outcome === "denied") return {};
    if (!capturesFrame(c.tool, c.action)) return { frameSkipped: "read-only" };
    if (c.tabId == null) return { frameSkipped: "no-tab" };
    const reason = notRecordedReason(rawUrl, await deps.denylist().catch(() => []));
    if (reason) return { url: originOnly(rawUrl), notRecorded: reason, frame: await deps.placeholder(reason) };
    if (await deps.lite(c.tabId, rawUrl).catch(() => false)) return { frameSkipped: "lite" };
    if (!rate.take(c.tabId, deps.now())) return { frameSkipped: "rate" };
    try {
      const shot = await deps.capture(c.tabId, rawUrl);
      if ("notRecorded" in shot) return { url: originOnly(rawUrl), notRecorded: "mask-failed", frame: await deps.placeholder("mask-failed") };
      // The tab may have moved on to a page that is never recorded while the command finished.
      const shown = shot.url ?? rawUrl;
      const late = notRecordedReason(shown, await deps.denylist().catch(() => []));
      if (late) return { url: originOnly(shown), notRecorded: late, frame: await deps.placeholder(late) };
      return { url: stripUrl(shown), frame: shot.data, ...(shot.masks ? { masks: shot.masks } : {}) };
    } catch {
      return { frameSkipped: "capture-failed" };
    }
  }

  async function stopNow(sessionId: string, reason?: RecordingStopReason): Promise<void> {
    const s = await state();
    const rec = s[sessionId];
    if (!rec) return;
    delete s[sessionId];
    deps.send({ type: "recording.stop", recordingId: rec.recordingId, endedAt: Math.max(deps.now(), rec.startedAt), ...(reason ? { reason } : {}) });
    await persist();
  }

  /** One step line for a finished call (run in its session's queue). Never throws. */
  async function writeStep(c: RecordedCommand): Promise<void> {
    try {
      const w = await deps.wanted(c.sessionId);
      if (!w.on) {
        await stopNow(c.sessionId);
        return;
      }
      const rec = await ensureStarted(c, w.source ?? "setting");
      if (!rec) return;
      // #203: the tab address, the checks and the capture share one budget; past it the step has no frame.
      const deadline = deps.now() + (deps.captureMs?.() ?? RECORD_CAPTURE_MS);
      const left = () => Math.max(0, deadline - deps.now());
      let rawUrl = "";
      if (c.tabId != null) {
        const u = await within(deps.tabUrl(c.tabId).catch(() => ""), left());
        rawUrl = u === TIMED_OUT ? "" : u;
      }
      const frame = await within(framePart(c, rawUrl), left());
      const step: RecordingStep = {
        type: "recording.step",
        recordingId: rec.recordingId,
        ts: deps.now(),
        tabId: c.tabId ?? null,
        url: stripUrl(rawUrl),
        tool: c.tool,
        ...(c.action ? { action: c.action } : {}),
        outcome: c.outcome,
        ...(c.errorCode ? { errorCode: c.errorCode } : {}),
        ms: Math.max(0, Math.round(c.ms)),
        ...(frame === TIMED_OUT ? { frameSkipped: "capture-failed" as const } : frame),
      };
      // Nothing is sent once the user switched recording off during the capture (their choice wins).
      const s = await state();
      const still = (await deps.wanted(c.sessionId)).on;
      if (still && s[c.sessionId]?.recordingId === rec.recordingId) {
        deps.send(step);
        // #199: the idle window counts from the end of the last call (kept across a worker restart).
        touch(c.sessionId);
        s[c.sessionId].lastAt = deps.now();
        await deps.save({ ...s }).catch(() => {});
      }
    } catch {
      /* recording never breaks a command */
    }
  }

  return {
    /** After a command finished (router hook). Never throws. */
    afterCommand(c: RecordedCommand): Promise<void> {
      // session.end has already closed the session (and its recording) by the time this runs.
      if (c.tool === "session.end") return Promise.resolve();
      return enqueue(c.sessionId, () => writeStep(c));
    },

    /**
     * The session ended, or recording was switched off for it. #199: with a reason, the session stays open
     * (idle window passed, or the bridge saw a new run id) and its next call starts a new recording.
     * #203: it runs after the steps of calls that finished before it.
     */
    stopSession(sessionId: string, reason?: RecordingStopReason): Promise<void> {
      if (!reason) {
        touched.delete(sessionId);
        running.delete(sessionId);
      }
      return enqueue(sessionId, () => stopNow(sessionId, reason));
    },

    /** #199: a command of this session started (index.ts, before the router runs it). */
    commandStarted(sessionId: string) {
      running.set(sessionId, (running.get(sessionId) ?? 0) + 1);
      touch(sessionId);
    },

    /** #199: a command of this session finished, whatever its outcome. */
    commandEnded(sessionId: string) {
      const n = (running.get(sessionId) ?? 0) - 1;
      if (n > 0) running.set(sessionId, n);
      else running.delete(sessionId);
      touch(sessionId);
    },

    /** #199 RD7: close the recordings of sessions with no tool call for the idle window. Returns their ids. */
    async sweep(): Promise<string[]> {
      const idle = deps.idleMs?.() ?? RECORDING_IDLE_DEFAULT_MS;
      const now = deps.now();
      const closed: string[] = [];
      try {
        for (const [id, rec] of Object.entries(await state())) {
          // #203: nor while a step is still on its way (it is activity, and it must land first).
          if (running.get(id) || queues.has(id)) continue;
          const last = Math.max(rec.lastAt ?? rec.startedAt, touched.get(id) ?? 0);
          if (now - last < idle) continue;
          await this.stopSession(id, "idle");
          closed.push(id);
        }
      } catch {
        /* recording never breaks the worker */
      }
      return closed;
    },

    /** Stop the recordings of sessions that no longer want recording (a toggle or setting changed). */
    async sync(): Promise<void> {
      for (const id of Object.keys(await state())) if (!(await deps.wanted(id)).on) await this.stopSession(id);
    },

    async activeSessions(): Promise<string[]> {
      return Object.keys(await state());
    },

    /** #173: the recording each session is writing now (motion streams into it). */
    async active(): Promise<Record<string, ActiveRecording>> {
      return { ...(await state()) };
    },

    forgetTab(tabId: number) {
      rate.forget(tabId);
    },
  };
}

export type Recorder = ReturnType<typeof createRecorder>;
