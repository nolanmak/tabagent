// #172 Replay page (docs/specs/session-replay.md RD8), steps mode: replay.html?recording=<id>[&step=<seq>]
// (or ?session=<id> for that session's newest recording). Everything is read through the worker, which asks
// the bridge over the paired socket (ui.recording_get / ui.recording_frame); nothing is fetched over REST.
// Decisions and HTML live in ../pure/replay. R3 (motion) plugs a second frame source into showFrame().
import { icon } from "../pure/icons";
import {
  clock,
  frameFor,
  initialPlayback,
  isActionStep,
  keyAction,
  newestOf,
  parseReplayQuery,
  playbackReducer,
  recordingMeta,
  replayHref,
  stepRowHtml,
  stepRows,
  timeline,
  type Playback,
  type PlaybackAction,
  type PlaybackCtx,
  type ReplayStep,
  type StepRow,
} from "../pure/replay";
import type { RecordingSummary } from "@tabagent/protocol";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = (m: unknown): Promise<any> => chrome.runtime.sendMessage(m);

const query = parseReplayQuery(location.search);
let recordingId = query.recordingId ?? "";
let recording: RecordingSummary | null = null;
let steps: ReplayStep[] = [];
let rows: StepRow[] = [];
let ctx: PlaybackCtx = { tl: { offsets: [], duration: 0 }, actions: [] };
let pb: Playback = initialPlayback;
let uploadSupported = false;
let loadedOnce = false;
let lastStepsKey = "";
let pollTimer: ReturnType<typeof setTimeout> | null = null;

/** Frames by path (base64 JPEG), most recently used last; a few dozen at most. */
const frames = new Map<string, string>();
const FRAME_CACHE = 60;
const inflight = new Map<string, Promise<string | null>>();

function notice(text: string) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
  $("frameBox").hidden = !!text;
  $("controls").hidden = !!text || !steps.length;
}

async function getFrame(path: string): Promise<string | null> {
  const hit = frames.get(path);
  if (hit) {
    frames.delete(path);
    frames.set(path, hit);
    return hit;
  }
  let p = inflight.get(path);
  if (!p) {
    p = send({ type: "ui.recording_frame", recordingId, frame: path })
      .then((r) => (r?.ok && typeof r.data === "string" ? r.data : null))
      .catch(() => null)
      .finally(() => inflight.delete(path));
    inflight.set(path, p);
  }
  const data = await p;
  if (data) {
    frames.set(path, data);
    while (frames.size > FRAME_CACHE) frames.delete(frames.keys().next().value!);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderHeader() {
  const label = recording?.sessionName || recording?.sessionLabel || "Recording";
  $("title").textContent = label;
  document.title = `${label} · Replay · TabAgent`;
  $("meta").textContent = recording ? recordingMeta(recording, Date.now()) + (recording.maskFailed ? " · some pictures could not be masked" : "") : "";
  $("live").hidden = !recording?.active;
  $("uploadBtn").hidden = !uploadSupported || !recording || recording.active;
  $("stepCount").textContent = steps.length ? String(steps.length) : "";
}

function renderSteps() {
  const key = `${recordingId}|${steps.length}`;
  const list = $("steps");
  if (key !== lastStepsKey) {
    lastStepsKey = key;
    list.innerHTML = rows.length ? rows.map((r) => stepRowHtml(r, r.index === pb.index)).join("") : `<li class="rail-empty">${recording?.active ? "Waiting for the first step…" : "No steps recorded."}</li>`;
  }
  for (const b of list.querySelectorAll<HTMLButtonElement>(".rp-step")) {
    const cur = Number(b.dataset.step) === pb.index;
    if (b.classList.contains("current") === cur) continue;
    b.classList.toggle("current", cur);
    if (cur) b.setAttribute("aria-current", "step");
    else b.removeAttribute("aria-current");
  }
  const cur = list.querySelector<HTMLElement>(".rp-step.current");
  if (cur) {
    const box = list.getBoundingClientRect();
    const r = cur.getBoundingClientRect();
    if (r.top < box.top || r.bottom > box.bottom) cur.scrollIntoView({ block: "nearest" });
  }
}

let shownIndex = -2;
let frameToken = 0;
async function showFrame() {
  if (pb.index === shownIndex) return;
  shownIndex = pb.index;
  const token = ++frameToken;
  const row = rows[pb.index];
  const view = frameFor(steps, pb.index);
  const img = $<HTMLImageElement>("frame");
  const ph = $("placeholder");
  const box = $("frameBox");
  const facts = row ? [`Step ${row.seq}`, row.title, row.where, row.outcomeLabel, `${steps[pb.index].ms} ms`].filter(Boolean).join(" · ") : "";
  const note = view.kind === "frame" ? view.note : view.text;
  $("caption").textContent = note ? `${facts} — ${note}` : facts;
  box.classList.toggle("stale", view.kind === "frame" && view.stale);
  if (view.kind === "placeholder") {
    img.hidden = true;
    ph.hidden = false;
    ph.textContent = view.text;
    return;
  }
  const data = await getFrame(view.path);
  if (token !== frameToken) return;
  if (!data) {
    img.hidden = true;
    ph.hidden = false;
    ph.textContent = "This picture could not be read.";
    return;
  }
  img.src = `data:image/jpeg;base64,${data}`;
  img.alt = row ? `Step ${row.seq}: ${row.title}${row.where ? ` on ${row.where}` : ""}` : "";
  img.hidden = false;
  ph.hidden = true;
  // Fetch the next pictures ahead of playback.
  for (let i = pb.index + 1; i <= pb.index + 3 && i < steps.length; i++) {
    const v = frameFor(steps, i);
    if (v.kind === "frame") void getFrame(v.path);
  }
}

function renderControls() {
  $("controls").hidden = !steps.length || !$("notice").hidden;
  const sc = $<HTMLInputElement>("scrubber");
  sc.max = String(Math.round(ctx.tl.duration));
  if (document.activeElement !== sc || !scrubbing) sc.value = String(Math.round(pb.t));
  sc.setAttribute("aria-valuetext", rows[pb.index] ? `Step ${rows[pb.index].seq} of ${steps.length}` : "");
  const play = $("playBtn");
  play.innerHTML = icon(pb.playing ? "pause" : "play");
  play.setAttribute("aria-label", pb.playing ? "Pause" : "Play");
  play.setAttribute("aria-pressed", String(pb.playing));
  $("speedBtn").textContent = `${pb.speed}×`;
  $("speedBtn").setAttribute("aria-label", `Playback speed ${pb.speed}×`);
  $<HTMLButtonElement>("prevStep").disabled = pb.index <= 0;
  $<HTMLButtonElement>("nextStep").disabled = pb.index >= steps.length - 1;
  $<HTMLButtonElement>("prevAction").disabled = !ctx.actions.slice(0, Math.max(0, pb.index)).some(Boolean);
  $<HTMLButtonElement>("nextAction").disabled = !ctx.actions.slice(pb.index + 1).some(Boolean);
  $("clock").textContent = steps.length ? `${clock(pb.t)} / ${clock(ctx.tl.duration)} · step ${Math.max(1, pb.index + 1)} of ${steps.length}` : "";
}

let urlIndex = -1;
function syncUrl() {
  if (pb.index === urlIndex || !recordingId || !rows[pb.index]) return;
  urlIndex = pb.index;
  history.replaceState(null, "", replayHref({ recordingId, step: rows[pb.index].seq }));
}

function render() {
  renderHeader();
  renderSteps();
  renderControls();
  void showFrame();
  syncUrl();
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------

let raf = 0;
let lastTick = 0;
function dispatch(a: PlaybackAction) {
  pb = playbackReducer(pb, a, ctx);
  if (pb.playing && !raf) {
    lastTick = performance.now();
    raf = requestAnimationFrame(loop);
  }
  render();
}

function loop(now: number) {
  raf = 0;
  if (!pb.playing) return;
  const dt = Math.min(250, now - lastTick);
  lastTick = now;
  pb = playbackReducer(pb, { type: "tick", dt }, ctx);
  render();
  if (pb.playing) raf = requestAnimationFrame(loop);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function schedulePoll() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => void load(), 2000);
}

async function resolveSession(): Promise<boolean> {
  if (recordingId || !query.sessionId) return !!recordingId;
  const r = await send({ type: "ui.recordings_list", sessionId: query.sessionId });
  if (r?.supported === false) return notice("This bridge can't read recordings. Update TabAgent (npm i -g @nolmak/tabagent)."), false;
  const hit = newestOf(r?.recordings ?? [], query.sessionId);
  if (!hit) {
    notice("Nothing recorded for this session yet. The replay opens when the agent's first step is saved.");
    schedulePoll();
    return false;
  }
  recordingId = hit.recordingId;
  history.replaceState(null, "", replayHref({ recordingId, ...(query.step ? { step: query.step } : {}) }));
  return true;
}

async function load() {
  pollTimer = null;
  try {
    if (!(await resolveSession())) return;
    const r = await send({ type: "ui.recording_get", recordingId });
    if (r?.supported === false) return notice("This bridge can't read recordings. Update TabAgent (npm i -g @nolmak/tabagent).");
    if (r?.error) throw new Error(r.error);
    if (!r?.ok) return notice(r?.code === "NOT_FOUND" ? "This recording was deleted, or it was never on this computer." : `Couldn't open the recording (${r?.code ?? "error"}).`);
    recording = r.recording;
    uploadSupported = !!r.upload;
    const grew = r.steps.length !== steps.length;
    steps = r.steps;
    rows = stepRows(steps, Date.parse(recording!.startedAt));
    ctx = { tl: timeline(steps), actions: steps.map(isActionStep) };
    notice("");
    if (!loadedOnce) {
      loadedOnce = true;
      const at = query.step ? steps.findIndex((s) => s.seq === query.step) : 0;
      pb = playbackReducer(initialPlayback, { type: "goto", index: at < 0 ? 0 : at }, ctx);
    } else if (grew) pb = playbackReducer(pb, { type: "goto", index: pb.index }, ctx);
    shownIndex = grew ? -2 : shownIndex;
    render();
    if (recording!.active) schedulePoll();
  } catch (e) {
    notice(`TabAgent can't reach the bridge: ${String((e as Error)?.message ?? e)}`);
    schedulePoll();
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

$("prevAction").innerHTML = icon("prev");
$("nextAction").innerHTML = icon("next");
$("steps").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>(".rp-step");
  if (!b) return;
  pb = playbackReducer(pb, { type: "pause" }, ctx);
  dispatch({ type: "goto", index: Number(b.dataset.step) });
});
$("playBtn").addEventListener("click", () => dispatch({ type: "toggle" }));
$("prevStep").addEventListener("click", () => dispatch({ type: "step", delta: -1 }));
$("nextStep").addEventListener("click", () => dispatch({ type: "step", delta: 1 }));
$("prevAction").addEventListener("click", () => dispatch({ type: "action", dir: -1 }));
$("nextAction").addEventListener("click", () => dispatch({ type: "action", dir: 1 }));
$("speedBtn").addEventListener("click", () => dispatch({ type: "speed" }));
let scrubbing = false;
const scrubber = $<HTMLInputElement>("scrubber");
scrubber.addEventListener("pointerdown", () => (scrubbing = true));
scrubber.addEventListener("pointerup", () => (scrubbing = false));
scrubber.addEventListener("input", () => {
  if (pb.playing) pb = playbackReducer(pb, { type: "pause" }, ctx);
  dispatch({ type: "seek", t: Number(scrubber.value) });
});
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || !steps.length) return;
  const a = keyAction(e.key, { shift: e.shiftKey, count: steps.length });
  if (!a) return;
  // The scrubber and buttons would handle these keys themselves; one meaning everywhere on the page.
  e.preventDefault();
  dispatch(a);
});
$("uploadBtn").addEventListener("click", async () => {
  const b = $<HTMLButtonElement>("uploadBtn");
  const note = $("uploadNote");
  b.disabled = true;
  b.textContent = "Uploading…";
  note.hidden = false;
  note.className = "rp-note small";
  note.textContent = "Uploading with the AWS CLI…";
  try {
    const r = await send({ type: "ui.recording_upload", recordingId });
    if (r?.ok && r.result) {
      note.className = "rp-note small ok";
      note.textContent = `Uploaded to ${r.result.s3Uri}${r.result.warnings?.length ? ` · ${r.result.warnings.join(" · ")}` : ""}`;
    } else {
      const err = r?.error ?? {};
      note.className = "rp-note small err";
      note.textContent = `Upload failed${err.code ? ` (${err.code})` : ""}: ${err.message ?? String(r?.error ?? "unknown error")}${err.hint ? ` ${err.hint}` : ""}`;
    }
  } catch (e) {
    note.className = "rp-note small err";
    note.textContent = `Upload failed: ${String((e as Error)?.message ?? e)}`;
  } finally {
    b.disabled = false;
    b.textContent = "Upload to S3";
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && recording?.active) void load();
});

if (!recordingId && !query.sessionId) notice("No recording chosen. Open one from Recordings in the TabAgent side panel.");
else void load();
