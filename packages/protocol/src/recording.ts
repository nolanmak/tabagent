// #171 Session recording (docs/specs/session-replay.md RD1-RD5, RD7, RD12): the steps-mode wire messages
// between the extension and the bridge, the on-disk format version, and the pure rules both sides share
// (URL stripping, id validation, which tools produce a frame).
import { redactUrlSecrets } from "./urlSecrets";
import { z } from "zod";

/** Advertised in hello `features` by the extension and in welcome `features` by the bridge. */
export const RECORDING_FEATURE = "recording";

/** RD4 manifest `formatVersion`. Breaking changes to manifest.json / steps.jsonl bump it (RD12). */
export const RECORDING_FORMAT_VERSION = 1;
/** RD3/RD10: bumped whenever the masking rules change, so older recordings can be told apart. */
export const MASKING_VERSION = 1;

export const RECORDING_LIMITS = {
  /** RD5: at most this many frames per second per tab. */
  framesPerSecond: 2,
  /** RD4: frames are JPEG at this quality (0-100), at most this wide or tall. */
  jpegQuality: 70,
  maxFramePx: 1280,
  /** One frame on the wire, base64 (well under the socket's 64 MB maxPayload). */
  maxFrameBase64: 8 * 1024 * 1024,
  /** RD7 defaults: keep 14 days or 2 GB, whichever is hit first. */
  retentionDays: 14,
  retentionBytes: 2 * 1024 * 1024 * 1024,
  url: 2048,
  label: 200,
} as const;

/**
 * #199 RD7: a recording with no tool call for this long is closed (the session stays open; its next call
 * starts a new recording). `tabagent config replay.idleCloseMinutes <1-60>`; the bridge sends it as
 * recording.config idleCloseMs, and an extension on an older bridge uses the default.
 */
export const RECORDING_IDLE = {
  defaultMinutes: 2,
  minMinutes: 1,
  maxMinutes: 60,
  /** The wire value (ms) is bounded wider than the minutes setting so the test-only seconds override fits. */
  minMs: 1000,
  maxMs: 60 * 60_000,
} as const;
export const RECORDING_IDLE_DEFAULT_MS = RECORDING_IDLE.defaultMinutes * 60_000;

/** #199: advertised by an extension that understands recording.close (a run id change seen by the bridge). */
export const RECORDING_CLOSE_FEATURE = "recording.close";

/** Why a recording closed while its session stayed open. */
export const RECORDING_STOP_REASONS = ["idle", "run-change"] as const;
export type RecordingStopReason = (typeof RECORDING_STOP_REASONS)[number];

/** RD12: `tabagent config replay.record off|always`. */
export const RECORD_MODES = ["off", "always"] as const;
export type RecordMode = (typeof RECORD_MODES)[number];

/** Why a step has no captured picture. `denylisted`/`vault`/`hard-denied` get a "not recorded" placeholder frame. */
export const NOT_RECORDED_REASONS = ["denylisted", "vault", "hard-denied", "mask-failed"] as const;
export type NotRecordedReason = (typeof NOT_RECORDED_REASONS)[number];
export const FRAME_SKIPS = ["rate", "lite", "no-tab", "capture-failed", "read-only"] as const;
export type FrameSkip = (typeof FRAME_SKIPS)[number];

export const RECORDING_ID = /^r-[a-z0-9]{8,32}$/;
/** RD12 run ids: a caller's tag for its work (Jarvis passes `web:<turn_id>`). */
export const RUN_ID = /^[A-Za-z0-9:_-]{1,128}$/;
/** RD12: where a caller puts its run id. Env for `tabagent mcp` and CLI calls; headers on REST and /mcp. */
export const RUN_ENV = { id: "TABAGENT_RUN_ID", label: "TABAGENT_RUN_LABEL" } as const;
export const RUN_HEADER = "x-tabagent-run";
/** The label travels percent-encoded (UTF-8), since HTTP header values are bytes. */
export const RUN_LABEL_HEADER = "x-tabagent-run-label";
export const RUN_LABEL_MAX = 200;

export interface RunTag {
  runId: string;
  /** Free text for people (a turn title, a job name); never used in paths or keys. */
  runLabel?: string;
}

export type RunTagResult = { ok: true; tag?: RunTag } | { ok: false; error: string };

/**
 * RD12: validate a run id and its optional label. No id (absent or blank) is no tag, and a label without an
 * id is ignored. A bad id is an error, never silently dropped: a caller that tags its work expects to find it.
 */
export function parseRunTag(id: unknown, label?: unknown): RunTagResult {
  const raw = id == null ? "" : String(id).trim();
  if (!raw) return { ok: true };
  if (!RUN_ID.test(raw)) return { ok: false, error: `Run ids are 1-128 characters of A-Z a-z 0-9 : _ - (got ${JSON.stringify(raw.slice(0, 140))})` };
  const text = label == null ? "" : String(label).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, RUN_LABEL_MAX).trim();
  return { ok: true, tag: { runId: raw, ...(text ? { runLabel: text } : {}) } };
}

/** The run tag from `TABAGENT_RUN_ID` / `TABAGENT_RUN_LABEL`. */
export function runTagFromEnv(env: Record<string, string | undefined>): RunTagResult {
  return parseRunTag(env[RUN_ENV.id], env[RUN_ENV.label]);
}

/** The REST headers that carry a run tag (none without one). */
export function runHeaders(tag: RunTag | undefined): Record<string, string> {
  if (!tag) return {};
  return { [RUN_HEADER]: tag.runId, ...(tag.runLabel ? { [RUN_LABEL_HEADER]: encodeURIComponent(tag.runLabel) } : {}) };
}

/** The run tag a request carries (`x-tabagent-run`, `x-tabagent-run-label`). */
export function runTagFromHeaders(headers: Record<string, string | string[] | undefined>): RunTagResult {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const label = one(headers[RUN_LABEL_HEADER]);
  let decoded = label;
  if (label != null) {
    try {
      decoded = decodeURIComponent(label);
    } catch {
      /* not percent-encoded: keep it as sent */
    }
  }
  return parseRunTag(one(headers[RUN_HEADER]), decoded);
}

/**
 * RD4: origin + path only. Query strings and fragments are dropped (tokens live there); credentials in the
 * authority are dropped. Non-web URLs keep only their scheme (about:blank stays as is).
 */
export function stripUrl(url: string): string {
  const s = String(url ?? "").trim();
  if (!s) return "";
  if (/^about:(blank|srcdoc)\b/i.test(s)) return s.replace(/[?#].*$/, "").toLowerCase();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "file:" || u.protocol === "chrome-extension:") {
    if (u.protocol === "file:") return "file://";
    const origin = u.protocol === "chrome-extension:" ? `chrome-extension://${u.host}` : u.origin;
    return redactUrlSecrets(`${origin}${u.pathname}`).slice(0, RECORDING_LIMITS.url);
  }
  return u.protocol;
}

/** Origin only: what a step keeps for a page that is never recorded. */
export function originOnly(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : u.protocol;
  } catch {
    return "";
  }
}

const FRAME_TOOLS = new Set(["form.fill", "form.submit", "dialog.handle", "js.eval", "extract.paginate", "page.snapshot", "captcha.solve", "nav.goto", "nav.back", "nav.forward", "nav.reload"]);
const READ_AUTH = new Set(["auth.status"]);

/**
 * RD5: tools after which a frame is captured: acting tools (act.*, the acting form/nav tools, auth.* that
 * type or click, tabs changes) and page.snapshot. Everything else gets a step line only.
 */
export function capturesFrame(tool: string, action?: string): boolean {
  if (tool.startsWith("act.")) return true;
  if (tool.startsWith("auth.")) return !READ_AUTH.has(tool);
  if (tool === "tabs") return action === "new" || action === "select" || action === "attach";
  return FRAME_TOOLS.has(tool);
}

// ---------------------------------------------------------------------------
// Wire: extension -> bridge (only when both advertise RECORDING_FEATURE)
// ---------------------------------------------------------------------------
const id = z.string().regex(RECORDING_ID);

export const RecordingStartSchema = z.object({
  type: z.literal("recording.start"),
  recordingId: id,
  sessionId: z.string().min(1).max(300),
  label: z.string().max(RECORDING_LIMITS.label),
  startedAt: z.number().int().nonnegative(),
  /** What turned recording on: the panel toggle for this session, the global setting, or the bridge config. */
  source: z.enum(["session", "setting", "config"]),
  /** RD12: the caller's run id, when the session carries one (the bridge fills it in from its own sessions). */
  runId: z.string().regex(RUN_ID).optional(),
  runLabel: z.string().max(RUN_LABEL_MAX).optional(),
  maskingVersion: z.number().int().positive(),
});
export type RecordingStart = z.infer<typeof RecordingStartSchema>;

export const RecordingStepSchema = z.object({
  type: z.literal("recording.step"),
  recordingId: id,
  ts: z.number().int().nonnegative(),
  tabId: z.number().int().nullable(),
  url: z.string().max(RECORDING_LIMITS.url * 2),
  tool: z.string().min(1).max(64),
  action: z.string().max(64).optional(),
  outcome: z.enum(["ok", "error", "denied"]),
  errorCode: z.string().max(64).optional(),
  ms: z.number().int().nonnegative(),
  /** Base64 JPEG, already masked (RD3). Absent when no picture was taken. */
  frame: z.string().max(RECORDING_LIMITS.maxFrameBase64).optional(),
  /** The frame is a "not recorded" placeholder, and why. */
  notRecorded: z.enum(NOT_RECORDED_REASONS).optional(),
  frameSkipped: z.enum(FRAME_SKIPS).optional(),
  /** Mask boxes painted over this frame. */
  masks: z.number().int().nonnegative().optional(),
});
export type RecordingStep = z.infer<typeof RecordingStepSchema>;

export const RecordingStopSchema = z.object({
  type: z.literal("recording.stop"),
  recordingId: id,
  endedAt: z.number().int().nonnegative(),
  /** #199: closed while the session stayed open (no tool call for the idle window, or a new run id). */
  reason: z.enum(RECORDING_STOP_REASONS).optional(),
});
export type RecordingStop = z.infer<typeof RecordingStopSchema>;

/** Bridge -> extension: the bridge config's replay.record (RD12), sent after welcome and when it changes. */
export const RecordingConfigSchema = z.object({
  type: z.literal("recording.config"),
  record: z.enum(RECORD_MODES),
  /** #173: the bridge config's replay.motion (record motion too, for unattended machines). */
  motion: z.boolean().optional(),
  /** #199 RD7: close a recording after this long without a tool call (config replay.idleCloseMinutes). */
  idleCloseMs: z.number().int().min(RECORDING_IDLE.minMs).max(RECORDING_IDLE.maxMs).optional(),
});
export type RecordingConfig = z.infer<typeof RecordingConfigSchema>;

/**
 * #199 RD12, bridge -> extension (RECORDING_CLOSE_FEATURE): close this session's recording now. Sent when a
 * request carries a run id other than the one the session's open recording is tagged with, before that
 * request's command, so the new run's first call starts a fresh recording.
 */
export const RecordingCloseSchema = z.object({
  type: z.literal("recording.close"),
  sessionId: z.string().min(1).max(300),
  reason: z.enum(RECORDING_STOP_REASONS),
});
export type RecordingClose = z.infer<typeof RecordingCloseSchema>;

// ---------------------------------------------------------------------------
// On disk (RD4). Published as a contract in R5 (docs/recording-format.md); kept stable from formatVersion 1.
// ---------------------------------------------------------------------------
export interface RecordingManifest {
  formatVersion: number;
  recordingId: string;
  sessionId: string;
  sessionLabel: string;
  source: RecordingStart["source"];
  runId?: string;
  /** RD12: the caller's label for the run (free text). */
  runLabel?: string;
  /** Send-to-agent linked agent (later). */
  agent?: string;
  startedAt: string;
  endedAt?: string;
  tabs: number[];
  modes: ("steps" | "motion")[];
  maskingVersion: number;
  /** Some step's frame could not be masked; that step holds a "mask-failed" placeholder instead (RD10). */
  maskFailed: boolean;
  stepCount: number;
  frameCount: number;
  bytes: { frames: number; steps: number; total: number; motion?: number };
  /** #173: present once the recording holds motion (modes includes "motion"). */
  motion?: RecordingMotionInfo;
}

/** #173 manifest.json `motion`. */
export interface RecordingMotionInfo {
  /** Chunk files motion/000001.jsonl.gz ... motion/<chunks>.jsonl.gz. */
  chunks: number;
  events: number;
  /** Compressed bytes on disk. */
  bytes: number;
  /** The recording hit its motion size cap; later motion was not kept. */
  capped?: "size";
  /** Stylesheets whose text was over the size caps (MOTION_LIMITS.maxSheetBytes / maxSheetsBytes): they replay as links. */
  sheetsSkipped?: number;
}

export const RecordingMotionInfoSchema = z.object({
  chunks: z.number().int().nonnegative(),
  events: z.number().int().nonnegative(),
  bytes: z.number().nonnegative(),
  capped: z.literal("size").optional(),
  sheetsSkipped: z.number().int().nonnegative().optional(),
});

/** One steps.jsonl line. */
export interface RecordingStepLine {
  seq: number;
  ts: number;
  tabId: number | null;
  url: string;
  tool: string;
  action?: string;
  outcome: "ok" | "error" | "denied";
  errorCode?: string;
  ms: number;
  /** Relative path of the picture for this step; a repeated identical picture points at the earlier file. */
  frame?: string;
  notRecorded?: NotRecordedReason;
  frameSkipped?: FrameSkip;
  masks?: number;
  runId?: string;
}

// ---------------------------------------------------------------------------
// #172 Replay page reads (RD8): extension pages read recordings through the worker and the paired socket only
// (no REST). Request/response pairs keyed by `id`; the bridge advertises RECORDING_READ_FEATURE.
// ---------------------------------------------------------------------------

/** Advertised in welcome by a bridge that answers recording.list / get / frame / delete. */
export const RECORDING_READ_FEATURE = "recording.read";
/** A frame path inside a recording directory, as steps.jsonl writes it. Nothing else can be read. */
export const RECORDING_FRAME_PATH = /^frames\/\d{6}\.jpg$/;

const reqId = z.string().min(1).max(200);
export const RECORDING_READ_CODES = ["NOT_FOUND", "ACTIVE", "BAD_REQUEST", "ERROR"] as const;
export type RecordingReadCode = (typeof RECORDING_READ_CODES)[number];

export const RecordingSummarySchema = z.object({
  recordingId: z.string(),
  sessionId: z.string(),
  sessionLabel: z.string(),
  /** #189: the name the user gave the session, when they renamed it. */
  sessionName: z.string().optional(),
  runId: z.string().optional(),
  /** #187: the run label, with the run id. */
  runLabel: z.string().optional(),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  modes: z.array(z.string()),
  stepCount: z.number().int().nonnegative(),
  frameCount: z.number().int().nonnegative(),
  maskFailed: z.boolean(),
  /** Bytes on disk. */
  bytes: z.number().nonnegative(),
  /** This bridge is still writing it. */
  active: z.boolean(),
  /** #173: motion chunks, when the recording has motion. */
  motion: RecordingMotionInfoSchema.optional(),
});
export type RecordingSummary = z.infer<typeof RecordingSummarySchema>;

export const RecordingStepLineSchema = z.object({
  seq: z.number().int(),
  ts: z.number(),
  tabId: z.number().int().nullable(),
  url: z.string(),
  tool: z.string(),
  action: z.string().optional(),
  outcome: z.enum(["ok", "error", "denied"]),
  errorCode: z.string().optional(),
  ms: z.number(),
  frame: z.string().optional(),
  notRecorded: z.enum(NOT_RECORDED_REASONS).optional(),
  frameSkipped: z.enum(FRAME_SKIPS).optional(),
  masks: z.number().optional(),
  runId: z.string().optional(),
});

export const RecordingListSchema = z.object({ type: z.literal("recording.list"), id: reqId, sessionId: z.string().min(1).max(300).optional() });
export type RecordingList = z.infer<typeof RecordingListSchema>;
export const RecordingListedSchema = z.object({ type: z.literal("recording.listed"), id: reqId, recordings: z.array(RecordingSummarySchema) });
export type RecordingListed = z.infer<typeof RecordingListedSchema>;

export const RecordingGetSchema = z.object({ type: z.literal("recording.get"), id: reqId, recordingId: id });
export type RecordingGet = z.infer<typeof RecordingGetSchema>;
export const RecordingGotSchema = z.object({
  type: z.literal("recording.got"),
  id: reqId,
  ok: z.boolean(),
  recording: RecordingSummarySchema.optional(),
  steps: z.array(RecordingStepLineSchema).optional(),
  code: z.enum(RECORDING_READ_CODES).optional(),
});
export type RecordingGot = z.infer<typeof RecordingGotSchema>;

export const RecordingFrameSchema = z.object({ type: z.literal("recording.frame"), id: reqId, recordingId: id, frame: z.string().regex(RECORDING_FRAME_PATH) });
export type RecordingFrame = z.infer<typeof RecordingFrameSchema>;
export const RecordingFramedSchema = z.object({ type: z.literal("recording.framed"), id: reqId, ok: z.boolean(), data: z.string().optional(), code: z.enum(RECORDING_READ_CODES).optional() });
export type RecordingFramed = z.infer<typeof RecordingFramedSchema>;

export const RecordingDeleteSchema = z.object({ type: z.literal("recording.delete"), id: reqId, recordingId: id });
export type RecordingDelete = z.infer<typeof RecordingDeleteSchema>;
export const RecordingDeletedSchema = z.object({ type: z.literal("recording.deleted"), id: reqId, ok: z.boolean(), code: z.enum(RECORDING_READ_CODES).optional() });
export type RecordingDeleted = z.infer<typeof RecordingDeletedSchema>;
