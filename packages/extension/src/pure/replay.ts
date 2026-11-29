// #172 Replay page (docs/specs/session-replay.md RD8), steps mode: the step list model, the frame each step
// shows, the scrubber's time mapping and the playback state, as plain data in and escaped HTML out.
// ui/replay.ts wires it to the DOM and the worker. #173 motion adds a second frame source (realTimeAt);
// the timeline and playback here stay the clock for both.
import { capturesFrame, motionMoment, recordingTitle, shortRunId, type RecordingStepLine, type RecordingSummary } from "@tabagent/protocol";
import { esc } from "./html";
import { icon, type IconName } from "./icons";

export type ReplayStep = RecordingStepLine;

// ---------------------------------------------------------------------------
// Query string: replay.html?recording=<id>[&step=<seq>] or ?session=<id> (the session's newest recording)
// ---------------------------------------------------------------------------

export interface ReplayQuery {
  recordingId?: string;
  sessionId?: string;
  step?: number;
}

export function parseReplayQuery(search: string): ReplayQuery {
  const q = new URLSearchParams(search);
  const out: ReplayQuery = {};
  const r = q.get("recording");
  if (r && /^r-[a-z0-9]{8,32}$/.test(r)) out.recordingId = r;
  const s = q.get("session");
  if (s) out.sessionId = s.slice(0, 300);
  const n = Number(q.get("step"));
  if (q.get("step") && Number.isInteger(n) && n > 0) out.step = n;
  return out;
}

/** Link to the Replay page (relative to the extension root). */
export function replayHref(o: ReplayQuery): string {
  const q = new URLSearchParams();
  if (o.recordingId) q.set("recording", o.recordingId);
  else if (o.sessionId) q.set("session", o.sessionId);
  if (o.step) q.set("step", String(o.step));
  return `replay.html?${q.toString()}`;
}

/** The newest recording of a session (lists come newest first, but don't rely on it). */
export function newestOf(list: readonly RecordingSummary[], sessionId: string): RecordingSummary | undefined {
  return list.filter((r) => r.sessionId === sessionId).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
}

// ---------------------------------------------------------------------------
// Step list
// ---------------------------------------------------------------------------

const TITLES: Record<string, string> = {
  "act.click": "Click",
  "act.type": "Type",
  "act.press": "Press key",
  "act.select": "Select",
  "act.hover": "Hover",
  "act.scroll": "Scroll",
  "act.drag": "Drag",
  "act.upload": "Upload file",
  "form.fill": "Fill form",
  "form.submit": "Submit form",
  "nav.goto": "Go to page",
  "nav.back": "Back",
  "nav.forward": "Forward",
  "nav.reload": "Reload",
  "nav.wait": "Wait",
  "page.snapshot": "Snapshot",
  "page.text": "Read text",
  "page.markdown": "Read page",
  "page.screenshot": "Screenshot",
  "extract.table": "Extract table",
  "extract.paginate": "Paginate",
  "dialog.handle": "Answer dialog",
  "js.eval": "Run script",
  "captcha.solve": "Solve CAPTCHA",
  "auth.login": "Sign in",
  "auth.code": "Enter code",
  "auth.status": "Check sign-in",
  "auth.handoff": "Hand to you",
  "auth.signup": "Sign up",
  tabs: "Tabs",
};

/** "Click", "Tabs: new", "Session: list". */
export function toolTitle(tool: string, action?: string): string {
  const base = TITLES[tool] ?? tool.replace(/^[a-z]+\./, (m) => m.slice(0, -1) + ": ").replace(/[._]/g, " ").replace(/^./, (c) => c.toUpperCase());
  return action ? `${base}: ${action}` : base;
}

export function replayIcon(tool: string): IconName {
  if (tool.startsWith("act.")) return "cursor";
  if (tool.startsWith("nav.") || tool === "tabs") return "globe";
  if (tool.startsWith("form.")) return "pencil";
  if (tool.startsWith("auth.")) return "key";
  if (tool === "page.snapshot" || tool === "page.screenshot") return "camera";
  if (tool.startsWith("page.") || tool.startsWith("extract.")) return "file";
  if (tool === "js.eval") return "terminal";
  return "wrench";
}

/** Where the step happened, short: host + path ("shop.test/cart"). */
export function shortUrl(url: string): string {
  if (!url) return "";
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") return `${u.host}${u.pathname === "/" ? "" : u.pathname}`;
    return url;
  } catch {
    return url;
  }
}

/** "0:07", "12:03", "1:02:03". */
export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

const NOT_RECORDED_TEXT: Record<string, string> = {
  denylisted: "Not recorded: this site is on your denylist",
  vault: "Not recorded: password manager or vault page",
  "hard-denied": "Not recorded: browser, mail or settings page",
  "mask-failed": "Not recorded: secret fields could not be covered",
};
const SKIPPED_TEXT: Record<string, string> = {
  "read-only": "No picture for read-only steps",
  rate: "No new picture (at most 2 a second)",
  lite: "No picture in Lite mode (no debugger)",
  "no-tab": "No tab for this step",
  "capture-failed": "The picture could not be taken",
};

export interface StepRow {
  index: number;
  seq: number;
  tool: string;
  icon: IconName;
  title: string;
  where: string;
  outcome: ReplayStep["outcome"];
  /** "ok", "error NOT_FOUND", "denied". */
  outcomeLabel: string;
  /** Real time since the recording started. */
  at: string;
  /** Acting step (the "previous/next action" buttons stop on these). */
  action: boolean;
  /** Why the step has no picture of its own, if it has none. */
  note?: string;
}

export function isActionStep(s: ReplayStep): boolean {
  return s.outcome !== "denied" && capturesFrame(s.tool, s.action);
}

export function stepRows(steps: readonly ReplayStep[], startedAtMs: number): StepRow[] {
  const t0 = Number.isFinite(startedAtMs) ? startedAtMs : (steps[0]?.ts ?? 0);
  return steps.map((s, index) => ({
    index,
    seq: s.seq,
    tool: s.tool,
    icon: replayIcon(s.tool),
    title: toolTitle(s.tool, s.action),
    where: shortUrl(s.url),
    outcome: s.outcome,
    outcomeLabel: s.outcome === "error" && s.errorCode ? `error ${s.errorCode}` : s.outcome,
    at: `+${clock(s.ts - t0)}`,
    action: isActionStep(s),
    ...(s.notRecorded ? { note: NOT_RECORDED_TEXT[s.notRecorded] } : !s.frame ? { note: s.outcome === "denied" ? "Denied: no picture" : (SKIPPED_TEXT[s.frameSkipped ?? ""] ?? "No picture") } : {}),
  }));
}

export function stepRowHtml(r: StepRow, current: boolean): string {
  const out = r.outcome === "ok" ? "" : ` <span class="rp-out ${esc(r.outcome)}">${esc(r.outcomeLabel)}</span>`;
  return `<li><button type="button" class="rp-step${current ? " current" : ""}${r.action ? " action" : ""}" data-step="${r.index}" data-seq="${r.seq}"${current ? ' aria-current="step"' : ""}><span class="rp-ico" aria-hidden="true">${icon(r.icon)}</span><span class="rp-txt"><span class="rp-title">${esc(r.title)}${out}</span><span class="rp-where" title="${esc(r.where)}">${esc(r.where || r.note || "")}</span></span><span class="rp-at">${esc(r.at)}</span></button></li>`;
}

// ---------------------------------------------------------------------------
// The frame a step shows
// ---------------------------------------------------------------------------

export type FrameView =
  /** A stored picture. `stale`: an earlier step's picture (this step took none), with `note` saying why. */
  | { kind: "frame"; path: string; stale: boolean; note?: string }
  | { kind: "placeholder"; text: string };

export function frameFor(steps: readonly ReplayStep[], index: number): FrameView {
  const s = steps[index];
  if (!s) return { kind: "placeholder", text: "No steps recorded yet" };
  if (s.notRecorded) return s.frame ? { kind: "frame", path: s.frame, stale: false, note: NOT_RECORDED_TEXT[s.notRecorded] } : { kind: "placeholder", text: NOT_RECORDED_TEXT[s.notRecorded] };
  if (s.frame) return { kind: "frame", path: s.frame, stale: false };
  const why = s.outcome === "denied" ? "Denied: no picture" : (SKIPPED_TEXT[s.frameSkipped ?? ""] ?? "No picture");
  // The last picture of the same tab, never one of a page that was not recorded.
  for (let i = index - 1; i >= 0; i--) {
    const p = steps[i];
    if (s.tabId != null && p.tabId !== s.tabId) continue;
    if (p.notRecorded) break;
    if (p.frame) return { kind: "frame", path: p.frame, stale: true, note: `${why}; showing step ${p.seq}` };
  }
  return { kind: "placeholder", text: why };
}

// ---------------------------------------------------------------------------
// Timeline: playback time per step. Real gaps (an agent thinking for minutes) are squeezed into 0.4-3 s,
// so a recording plays in a watchable time at 1x; the list still shows real times.
// ---------------------------------------------------------------------------

export const GAP_MIN_MS = 400;
export const GAP_MAX_MS = 3000;
/** How long the last step stays on screen. */
export const TAIL_MS = 1200;

export interface Timeline {
  offsets: number[];
  duration: number;
}

export function timeline(steps: readonly ReplayStep[]): Timeline {
  const offsets: number[] = [];
  let t = 0;
  for (let i = 0; i < steps.length; i++) {
    if (i > 0) t += Math.min(GAP_MAX_MS, Math.max(GAP_MIN_MS, (steps[i].ts || 0) - (steps[i - 1].ts || 0)));
    offsets.push(t);
  }
  return { offsets, duration: steps.length ? t + TAIL_MS : 0 };
}

/** The step on screen at playback time t: the last one that started at or before t. */
export function indexAt(tl: Timeline, t: number): number {
  if (!tl.offsets.length) return -1;
  let lo = 0;
  let hi = tl.offsets.length - 1;
  if (t <= 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tl.offsets[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * #173: the recorded moment shown at playback time t, for motion. A step shows the page just after it
 * (motionMoment); between two steps, playback time maps linearly onto the real gap between them (so a
 * squeezed minute of typing still plays through), and after the last one real time runs on through the tail.
 */
export function realTimeAt(steps: readonly ReplayStep[], tl: Timeline, t: number): number {
  const i = indexAt(tl, t);
  if (i < 0) return 0;
  const at = (j: number) => motionMoment(steps[j].ts, steps[j + 1]?.ts);
  const a = at(i);
  if (i + 1 >= steps.length) return a + Math.max(0, Math.round(t - tl.offsets[i]));
  const span = tl.offsets[i + 1] - tl.offsets[i];
  const f = span > 0 ? Math.min(1, Math.max(0, (t - tl.offsets[i]) / span)) : 0;
  return Math.round(a + f * (at(i + 1) - a));
}

/** #173: which tab motion shows at step i: the step's own tab, else the closest earlier step's. */
export function motionTabAt(steps: readonly ReplayStep[], i: number): number | null {
  for (let j = Math.min(i, steps.length - 1); j >= 0; j--) if (steps[j].tabId != null) return steps[j].tabId;
  return null;
}

/** #173: why motion isn't shown, in words, for the caption. */
export function motionNote(kind: "none" | "notRecorded" | "stopped", reason?: string): string {
  if (kind === "notRecorded") return NOT_RECORDED_TEXT[reason as keyof typeof NOT_RECORDED_TEXT] ?? "Not recorded";
  if (kind === "stopped") return reason === "size" ? "Motion stopped: this recording reached its motion size limit; showing pictures" : reason === "rate" ? "Motion stopped: the page changed too fast to record; showing pictures" : "Motion stopped for this tab; showing pictures";
  return "";
}

// ---------------------------------------------------------------------------
// Playback state
// ---------------------------------------------------------------------------

export const SPEEDS = [1, 2, 4] as const;
export type Speed = (typeof SPEEDS)[number];

export interface Playback {
  index: number;
  t: number;
  playing: boolean;
  speed: Speed;
}

export const initialPlayback: Playback = { index: -1, t: 0, playing: false, speed: 1 };

export type PlaybackAction =
  | { type: "play" }
  | { type: "pause" }
  | { type: "toggle" }
  | { type: "tick"; dt: number }
  | { type: "seek"; t: number }
  | { type: "goto"; index: number }
  | { type: "step"; delta: number }
  | { type: "action"; dir: 1 | -1 }
  | { type: "speed"; speed?: Speed };

export interface PlaybackCtx {
  tl: Timeline;
  /** isActionStep per step. */
  actions: readonly boolean[];
}

function at(s: Playback, ctx: PlaybackCtx, index: number, playing = false): Playback {
  const n = ctx.tl.offsets.length;
  if (!n) return { ...s, index: -1, t: 0, playing: false };
  const i = Math.max(0, Math.min(n - 1, index));
  return { ...s, index: i, t: ctx.tl.offsets[i], playing };
}

export function playbackReducer(s: Playback, a: PlaybackAction, ctx: PlaybackCtx): Playback {
  const n = ctx.tl.offsets.length;
  switch (a.type) {
    case "play":
      if (!n) return s;
      // At the end, play starts over.
      if (s.t >= ctx.tl.duration) return at(s, ctx, 0, true);
      return { ...s, index: Math.max(0, s.index), playing: true };
    case "pause":
      return s.playing ? { ...s, playing: false } : s;
    case "toggle":
      return playbackReducer(s, { type: s.playing ? "pause" : "play" }, ctx);
    case "tick": {
      if (!s.playing || !n) return s;
      const t = s.t + Math.max(0, a.dt) * s.speed;
      if (t >= ctx.tl.duration) return { ...s, t: ctx.tl.duration, index: n - 1, playing: false };
      return { ...s, t, index: indexAt(ctx.tl, t) };
    }
    case "seek": {
      if (!n) return s;
      const t = Math.max(0, Math.min(ctx.tl.duration, a.t));
      return { ...s, t, index: indexAt(ctx.tl, t) };
    }
    case "goto":
      return at(s, ctx, a.index, s.playing);
    case "step":
      return at(s, ctx, (s.index < 0 ? 0 : s.index) + a.delta);
    case "action": {
      for (let i = s.index + a.dir; i >= 0 && i < n; i += a.dir) if (ctx.actions[i]) return at(s, ctx, i);
      return { ...s, playing: false };
    }
    case "speed": {
      const next = a.speed ?? SPEEDS[(SPEEDS.indexOf(s.speed) + 1) % SPEEDS.length];
      return { ...s, speed: next };
    }
  }
}

/** Keyboard: ←/→ previous/next step, Shift+←/→ previous/next action, Space play/pause, Home/End. */
export function keyAction(key: string, o: { shift?: boolean; count: number }): PlaybackAction | null {
  switch (key) {
    case "ArrowLeft":
      return o.shift ? { type: "action", dir: -1 } : { type: "step", delta: -1 };
    case "ArrowRight":
      return o.shift ? { type: "action", dir: 1 } : { type: "step", delta: 1 };
    case " ":
    case "Spacebar":
      return { type: "toggle" };
    case "Home":
      return { type: "goto", index: 0 };
    case "End":
      return { type: "goto", index: o.count - 1 };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Header facts
// ---------------------------------------------------------------------------

export function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** "Nov 28, 6:04 PM · 3:12 · 14 steps · 2.1 MB", with "Recording" while the bridge still writes it. */
export function recordingMeta(r: RecordingSummary, now: number): string {
  const start = Date.parse(r.startedAt);
  const end = r.endedAt ? Date.parse(r.endedAt) : now;
  const when = Number.isFinite(start) ? new Date(start).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  const parts = [when, Number.isFinite(start) ? clock(end - start) : "", `${r.stepCount} step${r.stepCount === 1 ? "" : "s"}`, fmtBytes(r.bytes)].filter(Boolean);
  return parts.join(" · ");
}

// #187: the run label and run id of a run-tagged recording. The title rule itself is protocol's recordingTitle,
// shared with the standalone player.

export interface ReplayHeader {
  title: string;
  subtitle: string;
  docTitle: string;
}

export function replayHeader(r: RecordingSummary | null): ReplayHeader {
  const { title, subtitle } = recordingTitle(r ?? {});
  return { title, subtitle, docTitle: `${title} · Replay · TabAgent` };
}

/** "run web:qa-1" in monospace, cut in the middle when long, the full id in title=. "" without an id. */
export function runIdHtml(runId: string | undefined, cls = "rp-run"): string {
  if (!runId) return "";
  return `<span class="${cls}" title="${esc(runId)}">run ${esc(shortRunId(runId))}</span>`;
}

/** The Replay page meta line as HTML: recordingMeta, `extra` (plain text), then the run id. */
export function recordingMetaHtml(r: RecordingSummary, now: number, extra = ""): string {
  const run = runIdHtml(r.runId);
  return esc(recordingMeta(r, now) + extra) + (run ? ` · ${run}` : "");
}
