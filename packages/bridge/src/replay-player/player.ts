// #176 (docs/specs/session-replay.md RD12): the standalone replay player, shipped in the npm package as
// dist/replay-player/replay-player.js so a dashboard can play a recording from presigned S3 URLs by serving
// that one file. Dependency-free, no build step for the host page:
//
//   <div id="replay"></div>
//   <script src="replay-player.js"></script>
//   <script>
//     TabAgentReplay.mount(document.getElementById("replay"), {
//       manifestUrl: "https://bucket.s3.../manifest.json?X-Amz-...",
//       stepsUrl: "https://bucket.s3.../steps.jsonl?X-Amz-...",
//       frameUrl: (name) => presigned[name],        // name is "frames/000003.jpg"
//     });
//   </script>
//
// Safety: everything from the recording is untrusted. Text is set with textContent only (never HTML), frame
// names must match frames/NNNNNN.jpg before frameUrl ever sees them, and a frame URL must be http(s), blob:
// or a data:image URL, shown in an <img> (which cannot run script). The UI lives in a shadow root, so host
// styles and the player's styles don't leak into each other.
//
// #173 motion: a recording whose manifest has `motion` is rebuilt, step by step and smoothly between steps
// while playing, inside an iframe sandboxed without allow-scripts whose srcdoc carries a CSP meta with no
// script, no connections and no frames (protocol/motion-replay.ts). Every attribute and text from the file
// is sanitised again before it is set; chunk names must match motion/NNNNNN.jsonl.gz.
import { createMotionFrame, fitScale, motionChunkText, MotionTimeline } from "../../../protocol/src/motion-replay";
import { MOTION_CHUNK_PATH, motionChunkName, motionMoment, parseMotionText, type MotionLine } from "../../../protocol/src/motion";
import { recordingTitle, shortRunId } from "../../../protocol/src/recording-title";

/** Highest manifest formatVersion this player understands (docs/recording-format.md). */
export const PLAYER_FORMAT_VERSION = 1;
export const PLAYER_VERSION = "1.1.0";

/** Same rule as the bridge writes (RD4): frames/ plus a six-digit step number. */
export const FRAME_NAME = /^frames\/\d{6}\.jpg$/;

export interface ReplayManifest {
  formatVersion: number;
  recordingId: string;
  sessionId?: string;
  sessionLabel?: string;
  runId?: string;
  runLabel?: string;
  startedAt: string;
  endedAt?: string;
  modes?: string[];
  stepCount?: number;
  maskFailed?: boolean;
  [k: string]: unknown;
}

export interface ReplayStep {
  seq: number;
  ts: number;
  tabId: number | null;
  url: string;
  tool: string;
  action?: string;
  outcome: string;
  errorCode?: string;
  ms: number;
  frame?: string;
  notRecorded?: string;
  frameSkipped?: string;
  masks?: number;
  runId?: string;
  [k: string]: unknown;
}

export interface MountOptions {
  manifest?: ReplayManifest;
  manifestUrl?: string;
  /** Parsed steps, or the raw steps.jsonl text. */
  steps?: ReplayStep[] | string;
  stepsUrl?: string;
  /** URL of a frame, given its relative name ("frames/000001.jpg"). Default: resolved next to manifestUrl. */
  frameUrl?: (name: string) => string | null | undefined;
  /**
   * Motion playback (#173). `url(name)` gives the URL of a chunk, name being "motion/000001.jsonl.gz" (default:
   * next to manifestUrl). Or pass `lines` (parsed lines, or chunk texts) to skip fetching. `false` shows steps only.
   */
  motion?: false | { url?: (name: string) => string | null | undefined; lines?: MotionLine[] | string | string[] };
  /**
   * Let the rebuilt page load what wasn't captured at record time (images, fonts, sheets) from the recorded
   * site by URL. Default true (full-site replay, the owner's accepted risk): a recorded page can plant URLs
   * (beacons, path-only GET actions) that fire, with the viewer's cookies, when anyone watches. Pass false
   * for a recording you don't trust: captured styles, images and fonts still show, and nothing is fetched.
   */
  resources?: boolean;
  /** Step index to open at (default 0). */
  start?: number;
  /** Render into a shadow root (default true). With false, style the classes yourself (replay-player.css). */
  shadow?: boolean;
  /** CSS put into the shadow root (default: the bundled stylesheet). Pass "" for none. */
  css?: string;
  /** fetch to use (default globalThis.fetch). */
  fetch?: typeof fetch;
  /** Called when the shown step changes. */
  onStep?: (index: number, step: ReplayStep) => void;
}

export interface ReplayController {
  readonly manifest: ReplayManifest;
  readonly steps: ReplayStep[];
  readonly index: number;
  readonly playing: boolean;
  readonly speed: number;
  seek(index: number): void;
  next(): void;
  prev(): void;
  /** The next step that acted (not a read). */
  nextAction(): void;
  play(): void;
  pause(): void;
  setSpeed(speed: 1 | 2 | 4): void;
  destroy(): void;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** steps.jsonl text -> steps sorted by seq; blank and torn lines are skipped. */
export function parseSteps(input: ReplayStep[] | string): ReplayStep[] {
  const raw: unknown[] = typeof input === "string" ? input.split("\n").flatMap((l) => {
    if (!l.trim()) return [];
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  }) : Array.isArray(input) ? input : [];
  const ok = raw.filter((s): s is ReplayStep => !!s && typeof s === "object" && typeof (s as ReplayStep).seq === "number" && typeof (s as ReplayStep).tool === "string");
  return ok.sort((a, b) => a.seq - b.seq);
}

/** A frame URL the player will show, or null. Only frames/NNNNNN.jpg names, and only safe URL schemes. */
export function safeFrameUrl(name: string | undefined, frameUrl: (n: string) => string | null | undefined): string | null {
  if (!name || !FRAME_NAME.test(name)) return null;
  let u: string | null | undefined;
  try {
    u = frameUrl(name);
  } catch {
    return null;
  }
  if (typeof u !== "string" || !u) return null;
  if (/^data:image\/(jpeg|png|webp);/i.test(u)) return u;
  try {
    const p = new URL(u, globalThis.location?.href);
    return p.protocol === "https:" || p.protocol === "http:" || p.protocol === "blob:" ? p.href : null;
  } catch {
    return null;
  }
}

/** A motion chunk URL the player will fetch, or null. Only motion/NNNNNN.jsonl.gz names, http(s), blob or data URLs. */
export function safeChunkUrl(name: string, url: (n: string) => string | null | undefined): string | null {
  if (!MOTION_CHUNK_PATH.test(name)) return null;
  let u: string | null | undefined;
  try {
    u = url(name);
  } catch {
    return null;
  }
  if (typeof u !== "string" || !u) return null;
  if (/^data:/i.test(u)) return u;
  try {
    const p = new URL(u, globalThis.location?.href);
    return p.protocol === "https:" || p.protocol === "http:" || p.protocol === "blob:" ? p.href : null;
  } catch {
    return null;
  }
}

/** The motion chunk count a manifest says it has (0 for none or nonsense). */
export function motionChunks(m: ReplayManifest): number {
  const c = (m.motion as { chunks?: unknown } | undefined)?.chunks;
  return typeof c === "number" && Number.isInteger(c) && c > 0 && c < 100_000 ? c : 0;
}

/** Load a recording's motion lines from opts.motion (or next to the manifest). */
export async function loadMotion(f: typeof fetch | undefined, manifest: ReplayManifest, opts: MountOptions): Promise<MotionLine[]> {
  const mo = opts.motion;
  if (mo === false) return [];
  if (mo?.lines != null) {
    const l = mo.lines;
    if (typeof l === "string") return parseMotionText(l);
    return l.flatMap((x) => (typeof x === "string" ? parseMotionText(x) : x && typeof x === "object" ? [x as MotionLine] : []));
  }
  const n = motionChunks(manifest);
  if (!n || !f) return [];
  const url = mo?.url ?? frameUrlNextTo(opts.manifestUrl);
  const out: MotionLine[] = [];
  for (let i = 1; i <= n; i++) {
    const u = safeChunkUrl(motionChunkName(i), url);
    if (!u) throw new Error(`no URL for ${motionChunkName(i)}`);
    const r = await f(u, { credentials: "omit", referrerPolicy: "no-referrer" });
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${motionChunkName(i)}`);
    out.push(...parseMotionText(await motionChunkText(new Uint8Array(await r.arrayBuffer()))));
  }
  return out;
}

/** Default frameUrl: the frame next to manifest.json. */
export function frameUrlNextTo(manifestUrl: string | undefined): (name: string) => string | null {
  return (name) => {
    if (!manifestUrl) return null;
    try {
      const base = new URL(manifestUrl, globalThis.location?.href);
      base.search = "";
      base.hash = "";
      return new URL(name, base).href;
    } catch {
      return null;
    }
  };
}

const READ_TOOLS = /^(page\.(text|markdown|snapshot|screenshot)|extract\.|tabs$|auth\.status|session\.|net\.|console\.)/;

/** Did this step act on the page (for "jump to next action")? */
export function isAction(s: ReplayStep): boolean {
  if (s.tool === "tabs") return s.action === "new" || s.action === "select" || s.action === "close";
  return !READ_TOOLS.test(s.tool);
}

/** One-line summary of a step for the list. */
export function stepTitle(s: ReplayStep): string {
  return s.action ? `${s.tool} (${s.action})` : s.tool;
}

/** Why a step shows no picture of its own, in words; "" when it has one. */
export function frameNote(s: ReplayStep): string {
  if (s.notRecorded) return `Not recorded: ${s.notRecorded}`;
  if (s.frame) return "";
  if (s.frameSkipped) return `No picture for this step (${s.frameSkipped}); showing the previous one`;
  if (s.outcome === "denied") return "Denied; no picture";
  return "No picture for this step";
}

/** Index of the picture shown for step i: its own frame, else the closest earlier one. */
export function frameIndexFor(steps: ReplayStep[], i: number): number {
  for (let j = Math.min(i, steps.length - 1); j >= 0; j--) if (steps[j].frame) return j;
  return -1;
}

/** Delay before moving to the next step while playing: the recorded gap, kept between 0.3 s and 3 s. */
export function playDelay(steps: ReplayStep[], i: number, speed: number): number {
  const a = steps[i]?.ts;
  const b = steps[i + 1]?.ts;
  const gap = typeof a === "number" && typeof b === "number" ? b - a : 1000;
  return Math.round(Math.min(3000, Math.max(300, gap)) / (speed || 1));
}

function fmtOffset(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const s = Math.floor(ms / 1000);
  return `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------
declare const __PLAYER_CSS__: string | undefined;
const BUNDLED_CSS = typeof __PLAYER_CSS__ === "string" ? __PLAYER_CSS__ : "";

/** A manifest field as text: the file is untrusted, so anything but a string counts as absent. */
const str = (v: unknown): string => (typeof v === "string" ? v : "");

function h<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

async function loadJson(f: typeof fetch, url: string): Promise<unknown> {
  const r = await f(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!r.ok) throw new Error(`HTTP ${r.status} for manifest`);
  return r.json();
}

async function loadText(f: typeof fetch, url: string): Promise<string> {
  const r = await f(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!r.ok) throw new Error(`HTTP ${r.status} for steps`);
  return r.text();
}

/** Fetch what's missing, then render. Rejects (and shows the error in el) when the recording can't load. */
export async function mount(el: HTMLElement, opts: MountOptions): Promise<ReplayController> {
  if (!el || typeof el.appendChild !== "function") throw new TypeError("TabAgentReplay.mount needs an element");
  const doc = el.ownerDocument;
  const useShadow = opts.shadow !== false && typeof el.attachShadow === "function";
  const root: ShadowRoot | HTMLElement = useShadow ? (el.shadowRoot ?? el.attachShadow({ mode: "open" })) : el;
  while (root.firstChild) root.removeChild(root.firstChild);
  if (useShadow) {
    const css = opts.css ?? BUNDLED_CSS;
    if (css) root.appendChild(h(doc, "style", undefined, css));
  }
  const wrap = h(doc, "div", "tar");
  root.appendChild(wrap);
  const status = h(doc, "div", "tar-status", "Loading recording…");
  wrap.appendChild(status);

  let manifest: ReplayManifest;
  let steps: ReplayStep[];
  let motion: MotionLine[] = [];
  let motionError = "";
  try {
    const f = opts.fetch ?? globalThis.fetch?.bind(globalThis);
    const m = opts.manifest ?? (opts.manifestUrl && f ? await loadJson(f, opts.manifestUrl) : null);
    if (!m || typeof m !== "object" || typeof (m as ReplayManifest).recordingId !== "string") throw new Error("No manifest (pass manifest or manifestUrl)");
    manifest = m as ReplayManifest;
    const s = opts.steps ?? (opts.stepsUrl && f ? await loadText(f, opts.stepsUrl) : null);
    if (s == null) throw new Error("No steps (pass steps or stepsUrl)");
    steps = parseSteps(s);
    try {
      motion = await loadMotion(f, manifest, opts);
    } catch (e) {
      motionError = (e as Error).message;
    }
  } catch (e) {
    status.textContent = `Could not load the recording: ${(e as Error).message}`;
    status.classList.add("tar-error");
    throw e;
  }
  wrap.removeChild(status);
  return render(doc, wrap, manifest, steps, opts, motion, motionError);
}

/** Which tab the motion view follows at step i: the step's own tab, else the closest earlier step's. */
export function motionTab(steps: ReplayStep[], i: number): number | null {
  for (let j = Math.min(i, steps.length - 1); j >= 0; j--) if (typeof steps[j].tabId === "number") return steps[j].tabId;
  return null;
}

function render(doc: Document, wrap: HTMLElement, manifest: ReplayManifest, steps: ReplayStep[], opts: MountOptions, motionLines: MotionLine[] = [], motionError = ""): ReplayController {
  const frameUrl = opts.frameUrl ?? frameUrlNextTo(opts.manifestUrl);
  const started = Date.parse(manifest.startedAt);

  const head = h(doc, "div", "tar-head");
  // #187: same title rule as the extension (a manifest has no rename): run label, else session label.
  const named = recordingTitle({ runLabel: str(manifest.runLabel), sessionLabel: str(manifest.sessionLabel) }, manifest.recordingId);
  const title = h(doc, "strong", "tar-title", named.title);
  title.title = named.title;
  head.appendChild(title);
  if (named.subtitle) head.appendChild(h(doc, "span", "tar-sub", named.subtitle));
  const metaEl = h(doc, "span", "tar-meta", [`${steps.length} step${steps.length === 1 ? "" : "s"}`, manifest.startedAt ? new Date(manifest.startedAt).toLocaleString() : ""].filter(Boolean).join(" · "));
  const runId = str(manifest.runId);
  if (runId) {
    const run = h(doc, "span", "tar-run", `run ${shortRunId(runId)}`);
    run.title = runId;
    metaEl.append(" · ", run);
  }
  head.appendChild(metaEl);
  wrap.appendChild(head);
  const notes: string[] = [];
  if (typeof manifest.formatVersion === "number" && manifest.formatVersion > PLAYER_FORMAT_VERSION) notes.push(`This recording uses format ${manifest.formatVersion}; this player knows ${PLAYER_FORMAT_VERSION}. Some details may be missing.`);
  if (manifest.maskFailed) notes.push("Masking failed for at least one step; those steps show a placeholder.");
  const tl = motionLines.length ? new MotionTimeline(motionLines) : null;
  if (tl) tl.resources = opts.resources !== false;
  if (manifest.modes?.includes("motion") && !tl) notes.push(motionError ? `Motion could not be loaded (${motionError}); showing steps.` : "This recording has motion, but none was loaded; showing steps.");
  for (const n of notes) wrap.appendChild(h(doc, "div", "tar-note", n));

  const body = h(doc, "div", "tar-body");
  const list = h(doc, "ol", "tar-steps");
  list.setAttribute("aria-label", "Steps");
  const stage = h(doc, "div", "tar-stage");
  const img = h(doc, "img", "tar-frame");
  img.alt = "";
  img.referrerPolicy = "no-referrer";
  img.decoding = "async";
  const empty = h(doc, "div", "tar-empty");
  const caption = h(doc, "div", "tar-caption");
  const motionBox = h(doc, "div", "tar-motion");
  motionBox.hidden = true;
  stage.append(img, motionBox, empty, caption);
  let motionDoc: Document | null = null;
  let motionFrame: HTMLIFrameElement | null = null;
  if (tl) {
    const { frame, ready } = createMotionFrame(doc, { resources: opts.resources !== false, title: "Recorded page (replay; scripts never run)" });
    motionFrame = frame;
    motionBox.appendChild(frame);
    void ready.then((fr) => {
      motionDoc = fr.contentDocument;
      if (index >= 0 && !destroyed) {
        const i = index;
        index = -1;
        show(i);
      }
    });
  }

  /** Show the recorded page at `ts` (step i's tab); false when the frame should show instead. */
  function showMotion(i: number, ts: number): boolean {
    if (!tl || !motionDoc || !motionFrame) return false;
    const next = steps[i + 1];
    const v = tl.seek(motionDoc, motionTab(steps, i), ts, next ? motionMoment(next.ts, steps[i + 2]?.ts) : Number.POSITIVE_INFINITY);
    if (v.kind !== "dom") {
      motionBox.hidden = true;
      return false;
    }
    const k = fitScale(v.w, v.h, stage.clientWidth || 640, 480);
    motionBox.style.width = `${Math.round(v.w * k)}px`;
    motionBox.style.height = `${Math.round(v.h * k)}px`;
    motionFrame.style.width = `${v.w}px`;
    motionFrame.style.height = `${v.h}px`;
    motionFrame.style.transform = `scale(${k})`;
    motionBox.hidden = false;
    return true;
  }
  body.append(list, stage);
  wrap.appendChild(body);

  const bar = h(doc, "div", "tar-bar");
  const btn = (label: string, title: string) => {
    const b = h(doc, "button", "tar-btn", label);
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    return b;
  };
  const prevB = btn("‹", "Previous step");
  const playB = btn("▶", "Play");
  const nextB = btn("›", "Next step");
  const actB = btn("»", "Jump to next action");
  const speedB = btn("1×", "Speed");
  const scrub = h(doc, "input", "tar-scrub");
  scrub.type = "range";
  scrub.min = "0";
  scrub.max = String(Math.max(0, steps.length - 1));
  scrub.setAttribute("aria-label", "Step");
  const pos = h(doc, "span", "tar-pos");
  bar.append(prevB, playB, nextB, actB, scrub, pos, speedB);
  wrap.appendChild(bar);

  const items = steps.map((s, i) => {
    const li = h(doc, "li", `tar-step tar-${s.outcome === "ok" ? "ok" : s.outcome === "denied" ? "denied" : "error"}`);
    const b = h(doc, "button", "tar-step-btn");
    b.type = "button";
    b.appendChild(h(doc, "span", "tar-step-seq", String(s.seq)));
    b.appendChild(h(doc, "span", "tar-step-tool", stepTitle(s)));
    b.appendChild(h(doc, "span", "tar-step-time", Number.isFinite(started) ? fmtOffset(s.ts - started) : ""));
    b.addEventListener("click", () => ctl.seek(i));
    li.appendChild(b);
    list.appendChild(li);
    return li;
  });

  let index = -1;
  let playing = false;
  let speed = 1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;

  function show(i: number) {
    if (!steps.length) {
      img.hidden = true;
      empty.hidden = false;
      empty.textContent = "This recording has no steps.";
      caption.textContent = "";
      pos.textContent = "0 / 0";
      return;
    }
    const n = Math.max(0, Math.min(steps.length - 1, Math.trunc(Number(i)) || 0));
    const changed = n !== index;
    index = n;
    const s = steps[n];
    items.forEach((li, k) => li.classList.toggle("tar-current", k === n));
    items[n].setAttribute("aria-current", "step");
    items.forEach((li, k) => k !== n && li.removeAttribute("aria-current"));
    const fi = s.notRecorded ? n : frameIndexFor(steps, n);
    const src = fi >= 0 ? safeFrameUrl(steps[fi].frame, frameUrl) : null;
    if (showMotion(n, motionMoment(s.ts, steps[n + 1]?.ts))) {
      img.hidden = true;
      empty.hidden = true;
    } else if (src) {
      if (img.getAttribute("src") !== src) img.src = src;
      img.hidden = false;
      img.classList.toggle("tar-stale", fi !== n);
      empty.hidden = true;
    } else {
      img.hidden = true;
      img.removeAttribute("src");
      empty.hidden = false;
      empty.textContent = s.notRecorded ? `Not recorded (${s.notRecorded})` : "No picture yet";
    }
    const note = frameNote(s);
    caption.textContent = [`#${s.seq} ${stepTitle(s)} · ${s.outcome}${s.errorCode ? ` ${s.errorCode}` : ""} · ${s.ms} ms`, s.url, note].filter(Boolean).join("\n");
    scrub.value = String(n);
    pos.textContent = `${n + 1} / ${steps.length}`;
    if (changed) opts.onStep?.(n, s);
  }

  let raf = 0;
  function tick() {
    if (!playing || destroyed) return;
    if (index >= steps.length - 1) return ctl.pause();
    const delay = playDelay(steps, index, speed);
    // With motion, the recorded page plays through the real gap between the two steps, squeezed into the delay.
    if (tl && motionDoc && typeof requestAnimationFrame === "function") {
      const from = index;
      const a = motionMoment(steps[from].ts, steps[from + 1].ts);
      const b = motionMoment(steps[from + 1].ts, steps[from + 2]?.ts);
      const t0 = performance.now();
      const frame = (now: number) => {
        raf = 0;
        if (!playing || destroyed || index !== from) return;
        const f = Math.min(1, (now - t0) / delay);
        if (f < 1) {
          showMotion(from, a + (b - a) * f);
          raf = requestAnimationFrame(frame);
        }
      };
      raf = requestAnimationFrame(frame);
    }
    timer = setTimeout(() => {
      if (!playing || destroyed) return;
      show(index + 1);
      tick();
    }, delay);
  }

  const ctl: ReplayController = {
    get manifest() {
      return manifest;
    },
    get steps() {
      return steps;
    },
    get index() {
      return index;
    },
    get playing() {
      return playing;
    },
    get speed() {
      return speed;
    },
    seek: (i) => show(i),
    next: () => show(index + 1),
    prev: () => show(index - 1),
    nextAction() {
      for (let j = index + 1; j < steps.length; j++) if (isAction(steps[j])) return show(j);
    },
    play() {
      if (playing || !steps.length) return;
      if (index >= steps.length - 1) show(0);
      playing = true;
      playB.textContent = "❚❚";
      playB.title = "Pause";
      playB.setAttribute("aria-label", "Pause");
      tick();
    },
    pause() {
      playing = false;
      clearTimeout(timer);
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      raf = 0;
      playB.textContent = "▶";
      playB.title = "Play";
      playB.setAttribute("aria-label", "Play");
    },
    setSpeed(v) {
      speed = v === 2 || v === 4 ? v : 1;
      speedB.textContent = `${speed}×`;
      if (playing) {
        clearTimeout(timer);
        if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
        raf = 0;
        tick();
      }
    },
    destroy() {
      destroyed = true;
      ctl.pause();
      wrap.remove();
    },
  };

  prevB.addEventListener("click", () => ctl.prev());
  nextB.addEventListener("click", () => ctl.next());
  actB.addEventListener("click", () => ctl.nextAction());
  playB.addEventListener("click", () => (playing ? ctl.pause() : ctl.play()));
  speedB.addEventListener("click", () => ctl.setSpeed(speed === 1 ? 2 : speed === 2 ? 4 : 1));
  scrub.addEventListener("input", () => ctl.seek(Number(scrub.value)));
  wrap.tabIndex = 0;
  wrap.addEventListener("keydown", (e) => {
    if ((e.target as HTMLElement)?.tagName === "INPUT") return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") ctl.next();
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") ctl.prev();
    else if (e.key === " ") (playing ? ctl.pause() : ctl.play());
    else return;
    e.preventDefault();
  });

  show(opts.start ?? 0);
  return ctl;
}
