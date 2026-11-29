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
// styles and the player's styles don't leak into each other. Motion recordings (R3) will play in a sandboxed
// iframe with scripts disabled; the `motion` option is reserved for that and is ignored until then.

/** Highest manifest formatVersion this player understands (docs/recording-format.md). */
export const PLAYER_FORMAT_VERSION = 1;
export const PLAYER_VERSION = "1.0.0";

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
  /** Reserved for motion playback (R3): the URL of motion/<tabId>.jsonl.gz. Ignored by this version. */
  motion?: { url: (tabId: number) => string };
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
  try {
    const f = opts.fetch ?? globalThis.fetch?.bind(globalThis);
    const m = opts.manifest ?? (opts.manifestUrl && f ? await loadJson(f, opts.manifestUrl) : null);
    if (!m || typeof m !== "object" || typeof (m as ReplayManifest).recordingId !== "string") throw new Error("No manifest (pass manifest or manifestUrl)");
    manifest = m as ReplayManifest;
    const s = opts.steps ?? (opts.stepsUrl && f ? await loadText(f, opts.stepsUrl) : null);
    if (s == null) throw new Error("No steps (pass steps or stepsUrl)");
    steps = parseSteps(s);
  } catch (e) {
    status.textContent = `Could not load the recording: ${(e as Error).message}`;
    status.classList.add("tar-error");
    throw e;
  }
  wrap.removeChild(status);
  return render(doc, wrap, manifest, steps, opts);
}

function render(doc: Document, wrap: HTMLElement, manifest: ReplayManifest, steps: ReplayStep[], opts: MountOptions): ReplayController {
  const frameUrl = opts.frameUrl ?? frameUrlNextTo(opts.manifestUrl);
  const started = Date.parse(manifest.startedAt);

  const head = h(doc, "div", "tar-head");
  head.appendChild(h(doc, "strong", "tar-title", manifest.runLabel || manifest.sessionLabel || manifest.recordingId));
  const meta = [manifest.runId ? `run ${manifest.runId}` : "", `${steps.length} step${steps.length === 1 ? "" : "s"}`, manifest.startedAt ? new Date(manifest.startedAt).toLocaleString() : ""].filter(Boolean).join(" · ");
  head.appendChild(h(doc, "span", "tar-meta", meta));
  wrap.appendChild(head);
  const notes: string[] = [];
  if (typeof manifest.formatVersion === "number" && manifest.formatVersion > PLAYER_FORMAT_VERSION) notes.push(`This recording uses format ${manifest.formatVersion}; this player knows ${PLAYER_FORMAT_VERSION}. Some details may be missing.`);
  if (manifest.maskFailed) notes.push("Masking failed for at least one step; those steps show a placeholder.");
  if (manifest.modes?.includes("motion")) notes.push("This recording also has motion; this player shows its steps.");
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
  stage.append(img, empty, caption);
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
    if (src) {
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

  function tick() {
    if (!playing || destroyed) return;
    if (index >= steps.length - 1) return ctl.pause();
    timer = setTimeout(() => {
      if (!playing || destroyed) return;
      show(index + 1);
      tick();
    }, playDelay(steps, index, speed));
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
      playB.textContent = "▶";
      playB.title = "Play";
      playB.setAttribute("aria-label", "Play");
    },
    setSpeed(v) {
      speed = v === 2 || v === 4 ? v : 1;
      speedB.textContent = `${speed}×`;
      if (playing) {
        clearTimeout(timer);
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
