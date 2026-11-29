// #171 Steps-mode recorder (docs/specs/session-replay.md RD2-RD5). After each command of a session that
// records, it streams one step to the bridge: a line for every tool call, plus a masked frame after acting
// tools and page.snapshot (at most 2 per second per tab), or a "not recorded" placeholder on pages that are
// never recorded. Chrome-free: index.ts injects settings, CDP capture and the bridge socket.
import { capturesFrame, MASKING_VERSION, originOnly, stripUrl, type NotRecordedReason, type RecordingStep } from "@tabagent/protocol";
import { FrameRate, notRecordedReason, type RecordSource } from "../pure/recording";

export interface ActiveRecording {
  recordingId: string;
  startedAt: number;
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
}

export function createRecorder(deps: RecorderDeps) {
  const rate = new FrameRate();
  let loading: Promise<Record<string, ActiveRecording>> | null = null;
  const starting = new Map<string, Promise<ActiveRecording | null>>();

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
      const rec = { recordingId: deps.newId(), startedAt: deps.now() };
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

  return {
    /** After a command finished (router hook). Never throws. */
    async afterCommand(c: RecordedCommand): Promise<void> {
      // session.end has already closed the session (and its recording) by the time this runs.
      if (c.tool === "session.end") return;
      try {
        const w = await deps.wanted(c.sessionId);
        if (!w.on) {
          if ((await state())[c.sessionId]) await this.stopSession(c.sessionId);
          return;
        }
        const rec = await ensureStarted(c, w.source ?? "setting");
        if (!rec) return;
        const rawUrl = c.tabId != null ? await deps.tabUrl(c.tabId).catch(() => "") : "";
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
          ...(await framePart(c, rawUrl)),
        };
        // Nothing is sent once recording was switched off or this recording was stopped during the capture.
        const s = await state();
        const still = (await deps.wanted(c.sessionId)).on;
        if (still && s[c.sessionId]?.recordingId === rec.recordingId) deps.send(step);
      } catch {
        /* recording never breaks a command */
      }
    },

    /** The session ended, or recording was switched off for it. */
    async stopSession(sessionId: string): Promise<void> {
      const s = await state();
      const rec = s[sessionId];
      if (!rec) return;
      delete s[sessionId];
      deps.send({ type: "recording.stop", recordingId: rec.recordingId, endedAt: Math.max(deps.now(), rec.startedAt) });
      await persist();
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
