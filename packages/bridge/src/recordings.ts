// #171 Recording store (docs/specs/session-replay.md RD1, RD4, RD7). The extension streams already-masked
// steps over the paired socket; this writes them under ~/.tabagent/recordings/<session>/<recordingId>/:
//   manifest.json   formatVersion, session, times, tabs, masking version, byte sizes
//   steps.jsonl     one line per tool call (URL without query or fragment)
//   frames/*.jpg    masked JPEGs; a repeated identical picture points at the earlier file
//   motion/NNNNNN.jsonl.gz   #173: masked DOM events (one JSON line each, tagged with the tab), in chunks
// Retention keeps 14 days / 2 GB by default, oldest first. Everything here is plain fs: unit-tested in-process.
import { createHash, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  MOTION_LIMITS,
  motionChunkName,
  RECORD_MODES,
  RECORDING_FORMAT_VERSION,
  RECORDING_ID,
  RECORDING_IDLE,
  RECORDING_IDLE_DEFAULT_MS,
  RECORDING_LIMITS,
  originOnly,
  stripUrl,
  type RecordingManifest,
  type RecordingMotion,
  type RecordingStart,
  type RecordingStep,
  type RecordingStepLine,
  type RecordingStop,
  type RecordMode,
} from "@tabagent/protocol";
import { home, type Config } from "./config";

export function recordingsDir(): string {
  return join(home(), "recordings");
}

export interface Retention {
  maxAgeMs: number;
  maxBytes: number;
}

const DAY = 24 * 60 * 60_000;
const GB = 1024 * 1024 * 1024;

/** RD7: config replay.retentionDays / replay.maxGB, falling back to 14 days / 2 GB. */
export function retentionOf(cfg: Pick<Config, "replay">): Retention {
  const d = Number(cfg.replay?.retentionDays);
  const g = Number(cfg.replay?.maxGB);
  return {
    maxAgeMs: Number.isFinite(d) && d > 0 ? d * DAY : RECORDING_LIMITS.retentionDays * DAY,
    maxBytes: Number.isFinite(g) && g > 0 ? Math.round(g * GB) : RECORDING_LIMITS.retentionBytes,
  };
}

/** #173: config replay.motionMaxMB, falling back to 50 MB per recording. */
export function motionMaxBytesOf(cfg: Pick<Config, "replay">): number {
  const m = Number(cfg.replay?.motionMaxMB);
  return Number.isFinite(m) && m > 0 ? Math.round(m * 1024 * 1024) : MOTION_LIMITS.maxBytes;
}

/** #173: config replay.motion ("on" records motion too, like the panel's Steps + motion). */
export function motionModeOf(cfg: Pick<Config, "replay">): boolean {
  return cfg.replay?.motion === "on";
}

/**
 * #199 RD7: how long a recording may go without a tool call before the extension closes it, in ms. Config
 * replay.idleCloseMinutes (whole minutes, 1-60, default 2). replay.idleCloseSeconds (1-3600) is a
 * test-only override that only a hand-edited config file sets. Out-of-range values fall back.
 */
export function idleCloseMsOf(cfg: Pick<Config, "replay">): number {
  const s = Number(cfg.replay?.idleCloseSeconds);
  if (Number.isFinite(s) && s >= RECORDING_IDLE.minMs / 1000 && s <= RECORDING_IDLE.maxMs / 1000) return Math.round(s * 1000);
  const m = Number(cfg.replay?.idleCloseMinutes);
  if (Number.isInteger(m) && m >= RECORDING_IDLE.minMinutes && m <= RECORDING_IDLE.maxMinutes) return m * 60_000;
  return RECORDING_IDLE_DEFAULT_MS;
}

/** RD12: config replay.record; anything unknown is off. */
export function recordModeOf(cfg: Pick<Config, "replay">): RecordMode {
  const m = cfg.replay?.record;
  return (RECORD_MODES as readonly string[]).includes(String(m)) ? (m as RecordMode) : "off";
}

/** A session id as a directory name: readable, path-safe, and unique (a short hash of the real id). */
export function sessionDirName(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 60) || "session";
  return `${safe}-${createHash("sha256").update(sessionId).digest("hex").slice(0, 8)}`;
}

export function newRecordingId(): string {
  return "r-" + randomBytes(8).toString("hex");
}

/**
 * RD9/RD12: the upload record R4 writes next to manifest.json after each attempt (never uploaded itself).
 * Only the fields external viewers need are read here.
 */
export { UPLOAD_STATE_FILE } from "./recordings/s3";
import { UPLOAD_STATE_FILE } from "./recordings/s3";

export interface UploadSummary {
  state: "uploaded" | "failed";
  /** s3://bucket/key/ of the recording folder. */
  s3Uri?: string;
  /** ISO time of the attempt. */
  at?: string;
}

export function readUploadSummary(dir: string): UploadSummary | null {
  try {
    const j = JSON.parse(readFileSync(join(dir, UPLOAD_STATE_FILE), "utf8"));
    if (!j || (j.state !== "uploaded" && j.state !== "failed")) return null;
    return { state: j.state, ...(typeof j.s3Uri === "string" ? { s3Uri: j.s3Uri } : {}), ...(typeof j.at === "string" ? { at: j.at } : {}) };
  } catch {
    return null;
  }
}

export interface RecordingInfo {
  recordingId: string;
  sessionId: string;
  sessionLabel: string;
  runId?: string;
  runLabel?: string;
  formatVersion: number;
  upload: UploadSummary | null;
  startedAt: string;
  endedAt?: string;
  modes: string[];
  stepCount: number;
  frameCount: number;
  maskFailed: boolean;
  /** Bytes on disk (every file in the directory). */
  bytes: number;
  dir: string;
  /** #173: motion chunks, when the recording has motion. */
  motion?: RecordingManifest["motion"];
}

/**
 * RD12: one element of `tabagent recordings list --json`, the external-viewer contract
 * (docs/recording-format.md). Fields are only ever added; renaming or removing one bumps formatVersion.
 */
export interface RecordingListEntry {
  id: string;
  runId?: string;
  runLabel?: string;
  sessionId: string;
  sessionLabel: string;
  startedAt: string;
  endedAt?: string;
  modes: string[];
  steps: number;
  frames: number;
  maskFailed: boolean;
  bytes: number;
  dir: string;
  upload: UploadSummary | null;
  formatVersion: number;
}

export function listEntry(r: RecordingInfo): RecordingListEntry {
  return {
    id: r.recordingId,
    ...(r.runId ? { runId: r.runId } : {}),
    ...(r.runLabel ? { runLabel: r.runLabel } : {}),
    sessionId: r.sessionId,
    sessionLabel: r.sessionLabel,
    startedAt: r.startedAt,
    ...(r.endedAt ? { endedAt: r.endedAt } : {}),
    modes: r.modes,
    steps: r.stepCount,
    frames: r.frameCount,
    maskFailed: r.maskFailed,
    bytes: r.bytes,
    dir: r.dir,
    upload: r.upload,
    formatVersion: r.formatVersion,
  };
}

interface Open {
  dir: string;
  manifest: RecordingManifest;
  /** tabId -> last frame written for it, for RD5 dedupe. */
  last: Map<number, { hash: string; path: string }>;
  /** #173: lines of the motion chunk being written (rewritten whole, gzipped, after each batch). */
  chunk?: { n: number; lines: string[]; raw: number; gz: number };
}

/** #173: what RecordingStore.motion did with a batch. */
export type MotionWrite = { ok: true; capped?: false } | { ok: false; capped: true } | { ok: false; capped?: false };

const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

function ensureDir(dir: string) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* windows */
  }
}

function writePrivate(path: string, data: string | Buffer) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}

function dirBytes(dir: string): number {
  let n = 0;
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) n += dirBytes(p);
    else if (e.isFile()) {
      try {
        n += statSync(p).size;
      } catch {
        /* renamed or removed while we looked (a temp file becoming manifest.json) */
      }
    }
  }
  return n;
}

function readManifest(dir: string): RecordingManifest | null {
  try {
    const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as RecordingManifest;
    return m && typeof m === "object" && typeof m.recordingId === "string" ? m : null;
  } catch {
    return null;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/** An unended recording written to this recently is still being recorded (prune leaves it alone). */
export const ACTIVE_GRACE_MS = 60 * 60_000;

/** When anything in a recording directory was last written. */
function lastWrite(dir: string): number {
  let t = 0;
  for (const f of ["manifest.json", "steps.jsonl"]) {
    try {
      t = Math.max(t, statSync(join(dir, f)).mtimeMs);
    } catch {
      /* missing */
    }
  }
  return t;
}
const pad = (n: number) => String(n).padStart(6, "0");

export class RecordingStore {
  private open = new Map<string, Open>();
  /** #173: compressed motion bytes allowed per recording (config replay.motionMaxMB). */
  motionMaxBytes: number = MOTION_LIMITS.maxBytes;

  constructor(
    readonly root: string = recordingsDir(),
    private now: () => number = Date.now,
  ) {}

  /** Ids of recordings this process has open for writing. */
  active(): string[] {
    return [...this.open.keys()];
  }

  /** #199: the recordings of a session this process has open, with the run id each is tagged with. */
  openFor(sessionId: string): { recordingId: string; runId?: string }[] {
    const out: { recordingId: string; runId?: string }[] = [];
    for (const [id, o] of this.open) if (o.manifest.sessionId === sessionId) out.push({ recordingId: id, ...(o.manifest.runId ? { runId: o.manifest.runId } : {}) });
    return out;
  }

  start(m: RecordingStart): RecordingManifest {
    if (!RECORDING_ID.test(m.recordingId)) throw new Error("bad recording id");
    const existing = this.locate(m.recordingId);
    if (existing) {
      // The extension restarted and re-announced a recording already on disk: keep writing into it.
      const o = this.reopen(m.recordingId, existing);
      if (o) return o.manifest;
    }
    const dir = join(this.root, sessionDirName(m.sessionId), m.recordingId);
    ensureDir(this.root);
    ensureDir(join(this.root, sessionDirName(m.sessionId)));
    ensureDir(dir);
    ensureDir(join(dir, "frames"));
    const manifest: RecordingManifest = {
      formatVersion: RECORDING_FORMAT_VERSION,
      recordingId: m.recordingId,
      sessionId: m.sessionId,
      sessionLabel: m.label,
      source: m.source,
      ...(m.runId ? { runId: m.runId } : {}),
      ...(m.runId && m.runLabel ? { runLabel: m.runLabel } : {}),
      startedAt: iso(m.startedAt),
      tabs: [],
      modes: ["steps"],
      maskingVersion: m.maskingVersion,
      maskFailed: false,
      stepCount: 0,
      frameCount: 0,
      bytes: { frames: 0, steps: 0, total: 0 },
    };
    writePrivate(join(dir, "steps.jsonl"), "");
    const o: Open = { dir, manifest, last: new Map() };
    this.open.set(m.recordingId, o);
    this.saveManifest(o);
    return manifest;
  }

  /** Append one step. Returns the written line, or null when the recording is unknown or already ended. */
  step(m: RecordingStep): RecordingStepLine | null {
    const o = this.open.get(m.recordingId) ?? this.reopen(m.recordingId);
    if (!o) return null;
    if (!existsSync(join(o.dir, "manifest.json"))) {
      // Deleted or pruned from under us (another process, e.g. `tabagent recordings delete`).
      this.open.delete(m.recordingId);
      return null;
    }
    const man = o.manifest;
    const seq = man.stepCount + 1;
    // Defence in depth: the extension strips URLs already; a not-recorded page keeps only its origin.
    const url = m.notRecorded ? originOnly(m.url) : stripUrl(m.url);
    const line: RecordingStepLine = { seq, ts: m.ts, tabId: m.tabId, url, tool: m.tool, ...(m.action ? { action: m.action } : {}), outcome: m.outcome, ...(m.errorCode ? { errorCode: m.errorCode } : {}), ms: m.ms };
    if (m.frame) {
      const buf = Buffer.from(m.frame, "base64");
      if (buf.length >= 3 && buf.subarray(0, 3).equals(JPEG_MAGIC)) {
        const hash = createHash("sha256").update(buf).digest("hex");
        const prev = m.tabId != null ? o.last.get(m.tabId) : undefined;
        if (prev && prev.hash === hash) line.frame = prev.path;
        else {
          const rel = `frames/${pad(seq)}.jpg`;
          writePrivate(join(o.dir, rel), buf);
          man.frameCount++;
          man.bytes.frames += buf.length;
          line.frame = rel;
          if (m.tabId != null) o.last.set(m.tabId, { hash, path: rel });
        }
      } else line.frameSkipped = "capture-failed";
    }
    if (m.notRecorded) line.notRecorded = m.notRecorded;
    if (m.frameSkipped && !line.frameSkipped) line.frameSkipped = m.frameSkipped;
    if (m.masks) line.masks = m.masks;
    if (man.runId) line.runId = man.runId;
    if (m.notRecorded === "mask-failed") man.maskFailed = true;
    if (m.tabId != null && !man.tabs.includes(m.tabId)) man.tabs.push(m.tabId);
    const text = JSON.stringify(line) + "\n";
    appendFileSync(join(o.dir, "steps.jsonl"), text, { mode: 0o600 });
    man.stepCount = seq;
    man.bytes.steps += Buffer.byteLength(text);
    this.saveManifest(o);
    return line;
  }

  /**
   * #173: append one batch of motion events (already masked in the tab) to the recording's current chunk.
   * The chunk file is rewritten whole and gzipped after every batch (so it is always a complete .gz), and
   * the next one starts after MOTION_LIMITS.chunkRawBytes of lines. Past motionMaxBytes the recording is
   * capped: a last "x" line says so, the manifest records it, and further batches are refused.
   */
  motion(m: RecordingMotion): MotionWrite {
    const o = this.open.get(m.recordingId) ?? this.reopen(m.recordingId);
    if (!o) return { ok: false };
    if (!existsSync(join(o.dir, "manifest.json"))) {
      this.open.delete(m.recordingId);
      return { ok: false };
    }
    const man = o.manifest;
    if (man.motion?.capped) return { ok: false, capped: true };
    const lines = m.events.map((e) => JSON.stringify({ ...e, tab: m.tabId }));
    const raw = lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
    if (raw > MOTION_LIMITS.maxMessageBytes) return { ok: false };
    const info = (man.motion ??= { chunks: 0, events: 0, bytes: 0 });
    if (!man.modes.includes("motion")) man.modes.push("motion");
    if (m.tabId != null && !man.tabs.includes(m.tabId)) man.tabs.push(m.tabId);
    // The size cap counts what is on disk now plus a pessimistic guess for this batch (it compresses well).
    if (info.bytes + Math.ceil(raw / 4) > this.motionMaxBytes) {
      this.writeChunk(o, [JSON.stringify({ ts: Math.max(0, ...m.events.map((e) => e.ts)), k: "x", reason: "size", tab: m.tabId })]);
      info.capped = "size";
      this.saveManifest(o);
      return { ok: false, capped: true };
    }
    this.writeChunk(o, lines);
    info.events += lines.length;
    // R3 amended: stylesheets left as links because their text was over the size caps.
    const skipped = m.events.filter((e) => e.k === "c" && (e as { skip?: unknown }).skip != null).length;
    if (skipped) info.sheetsSkipped = (info.sheetsSkipped ?? 0) + skipped;
    this.saveManifest(o);
    return { ok: true };
  }

  private writeChunk(o: Open, lines: string[]) {
    const info = (o.manifest.motion ??= { chunks: 0, events: 0, bytes: 0 });
    if (!o.chunk || o.chunk.raw >= MOTION_LIMITS.chunkRawBytes) {
      ensureDir(join(o.dir, "motion"));
      o.chunk = { n: info.chunks + 1, lines: [], raw: 0, gz: 0 };
      info.chunks = o.chunk.n;
    }
    const c = o.chunk;
    c.lines.push(...lines);
    c.raw += lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
    const gz = gzipSync(c.lines.join("\n") + "\n");
    writePrivate(join(o.dir, motionChunkName(c.n)), gz);
    info.bytes += gz.length - c.gz;
    c.gz = gz.length;
    o.manifest.bytes.motion = info.bytes;
  }

  stop(m: RecordingStop): RecordingManifest | null {
    const o = this.open.get(m.recordingId) ?? this.reopen(m.recordingId);
    if (!o) return null;
    o.manifest.endedAt = iso(Math.max(m.endedAt, Date.parse(o.manifest.startedAt) || 0));
    this.saveManifest(o);
    this.open.delete(m.recordingId);
    return o.manifest;
  }

  list(): RecordingInfo[] {
    const out: RecordingInfo[] = [];
    let sessions: string[] = [];
    try {
      sessions = readdirSync(this.root);
    } catch {
      return out;
    }
    for (const s of sessions) {
      const sdir = join(this.root, s);
      let ids: string[] = [];
      try {
        if (!statSync(sdir).isDirectory()) continue;
        ids = readdirSync(sdir);
      } catch {
        continue;
      }
      for (const id of ids) {
        if (!RECORDING_ID.test(id)) continue;
        const dir = join(sdir, id);
        const m = readManifest(dir);
        if (!m) continue;
        out.push({
          recordingId: m.recordingId,
          sessionId: m.sessionId,
          sessionLabel: m.sessionLabel,
          ...(m.runId ? { runId: m.runId } : {}),
          ...(m.runLabel ? { runLabel: m.runLabel } : {}),
          formatVersion: m.formatVersion,
          upload: readUploadSummary(dir),
          startedAt: m.startedAt,
          ...(m.endedAt ? { endedAt: m.endedAt } : {}),
          modes: m.modes,
          stepCount: m.stepCount,
          frameCount: m.frameCount,
          maskFailed: !!m.maskFailed,
          bytes: dirBytes(dir),
          dir,
          ...(m.motion && typeof m.motion === "object" ? { motion: m.motion } : {}),
        });
      }
    }
    return out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  }

  /** The manifest and parsed steps of one recording. */
  get(id: string): { info: RecordingInfo; manifest: RecordingManifest; steps: RecordingStepLine[] } | null {
    const info = this.list().find((r) => r.recordingId === id);
    if (!info) return null;
    const manifest = readManifest(info.dir)!;
    const steps: RecordingStepLine[] = [];
    let text = "";
    try {
      text = readFileSync(join(info.dir, "steps.jsonl"), "utf8");
    } catch {
      /* no steps yet */
    }
    for (const l of text.split("\n")) {
      if (!l.trim()) continue;
      try {
        steps.push(JSON.parse(l));
      } catch {
        /* torn line */
      }
    }
    return { info, manifest, steps };
  }

  delete(id: string): boolean {
    if (!RECORDING_ID.test(id)) return false;
    const dir = this.locate(id);
    if (!dir) return false;
    this.open.delete(id);
    rmSync(dir, { recursive: true, force: true });
    this.dropEmptyParent(dir);
    return true;
  }

  /**
   * RD7: delete recordings older than maxAgeMs (by end time, else start), then the oldest until the total is
   * under maxBytes. A recording that has not ended and was written to within ACTIVE_GRACE_MS is being
   * recorded, by this process or another bridge, and is never deleted; one abandoned longer than that
   * (the extension went away without stopping it) is treated like any other.
   */
  prune(r: Retention, o: { dryRun?: boolean; keep?: string[] } = {}): { deleted: RecordingInfo[]; freedBytes: number; totalBytes: number } {
    const now = this.now();
    const all = this.list().sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    const keep = new Set([...(o.keep ?? []), ...all.filter((x) => !x.endedAt && now - lastWrite(x.dir) < ACTIVE_GRACE_MS).map((x) => x.recordingId)]);
    let total = all.reduce((n, x) => n + x.bytes, 0);
    const deleted: RecordingInfo[] = [];
    const drop = (x: RecordingInfo) => {
      deleted.push(x);
      total -= x.bytes;
      if (!o.dryRun) {
        rmSync(x.dir, { recursive: true, force: true });
        this.dropEmptyParent(x.dir);
      }
    };
    const rest: RecordingInfo[] = [];
    for (const x of all) {
      if (keep.has(x.recordingId)) continue;
      const at = Date.parse(x.endedAt ?? x.startedAt);
      if (Number.isFinite(at) && now - at > r.maxAgeMs) drop(x);
      else rest.push(x);
    }
    for (const x of rest) {
      if (total <= r.maxBytes) break;
      drop(x);
    }
    return { deleted, freedBytes: deleted.reduce((n, x) => n + x.bytes, 0), totalBytes: total };
  }

  private saveManifest(o: Open) {
    const m = o.manifest;
    m.bytes.total = m.bytes.frames + m.bytes.steps + (m.bytes.motion ?? 0);
    writePrivate(join(o.dir, "manifest.json"), JSON.stringify(m, null, 2));
  }

  private locate(id: string): string | null {
    const o = this.open.get(id);
    if (o) return o.dir;
    let sessions: string[] = [];
    try {
      sessions = readdirSync(this.root);
    } catch {
      return null;
    }
    for (const s of sessions) {
      const dir = join(this.root, s, id);
      if (existsSync(join(dir, "manifest.json"))) return dir;
    }
    return null;
  }

  /**
   * A recording on disk that has not ended (the bridge restarted while it ran). The step journal is the
   * truth: the manifest may lag behind it by the last step, so counts are rebuilt from steps.jsonl and
   * frames/ before more steps are accepted, and a torn last line is closed off.
   */
  private reopen(id: string, dir = RECORDING_ID.test(id) ? this.locate(id) : null): Open | null {
    if (!dir) return null;
    const manifest = readManifest(dir);
    if (!manifest || manifest.endedAt || manifest.recordingId !== id) return null;
    ensureDir(join(dir, "frames"));
    const stepsPath = join(dir, "steps.jsonl");
    let text = "";
    try {
      text = readFileSync(stepsPath, "utf8");
    } catch {
      /* none yet */
    }
    if (text && !text.endsWith("\n")) {
      appendFileSync(stepsPath, "\n", { mode: 0o600 });
      text += "\n";
    }
    let maxSeq = manifest.stepCount;
    for (const l of text.split("\n")) {
      try {
        const v = JSON.parse(l);
        if (typeof v?.seq === "number" && v.seq > maxSeq) maxSeq = v.seq;
        if (v?.notRecorded === "mask-failed") manifest.maskFailed = true;
        if (typeof v?.tabId === "number" && !manifest.tabs.includes(v.tabId)) manifest.tabs.push(v.tabId);
      } catch {
        /* blank or torn */
      }
    }
    // A frame written for a step whose line never landed still owns its number.
    let frames: string[] = [];
    try {
      frames = readdirSync(join(dir, "frames")).filter((f) => /^\d{6}\.jpg$/.test(f));
    } catch {
      /* none */
    }
    for (const f of frames) maxSeq = Math.max(maxSeq, Number(f.slice(0, 6)));
    // #173: chunks on disk are complete files; the next batch starts a new one after the last.
    let chunks: string[] = [];
    try {
      chunks = readdirSync(join(dir, "motion")).filter((f) => /^\d{6}\.jsonl\.gz$/.test(f));
    } catch {
      /* no motion */
    }
    if (chunks.length || manifest.motion) {
      const last = chunks.reduce((n, f) => Math.max(n, Number(f.slice(0, 6))), 0);
      const bytes = chunks.reduce((n, f) => n + statSync(join(dir, "motion", f)).size, 0);
      manifest.motion = { ...(manifest.motion ?? { events: 0 }), chunks: last, bytes, events: manifest.motion?.events ?? 0 };
      manifest.bytes.motion = bytes;
    }
    manifest.stepCount = maxSeq;
    manifest.frameCount = frames.length;
    manifest.bytes.frames = frames.reduce((n, f) => n + statSync(join(dir, "frames", f)).size, 0);
    manifest.bytes.steps = Buffer.byteLength(text);
    const o: Open = { dir, manifest, last: new Map() };
    this.open.set(id, o);
    return o;
  }

  private dropEmptyParent(dir: string) {
    const parent = join(dir, "..");
    try {
      // rmdir only removes an empty directory, so a recording another process just started there survives.
      rmdirSync(parent);
    } catch {
      /* gone */
    }
  }
}
