// #218 Live view outside the browser (docs/specs/live-view.md LV1-LV5): the `live` feature, its wire messages
// between bridge and extension, the limits both sides share, and the pure rules for what a live frame or step
// may carry (captions per LV5 S2, steps from a fixed vocabulary per LV3 S3).
import { redactUrlSecrets } from "./urlSecrets";
import { z } from "zod";
import { ERROR_CODES } from "./errors";
import { NOT_RECORDED_REASONS, originOnly } from "./recording";

/** Both sides advertise this feature before any live.* message is sent (like gmail and recording.close). */
export const LIVE_FEATURE = "live";

export const LIVE_LIMITS = {
  /** LV2: `live.fps` is 1-5, default 2 (LOT2: the L1 e2e measured p95 capture time; see the PR). */
  fpsMin: 1,
  fpsMax: 5,
  fpsDefault: 2,
  /** LV2: one frame's image bytes (before base64). Larger frames are re-encoded smaller. */
  maxFrameBytes: 1.5 * 1024 * 1024,
  /** LV5: viewers per session and in total; beyond that `/v1/live` answers 429. */
  maxViewersPerSession: 4,
  maxViewersTotal: 8,
  /** LV5: `run=` waits this long for a session tagged with the run, then ends with `timeout`. */
  runWaitMs: 10 * 60_000,
  /** LV5 A4: `follow=active` switches sessions at most this often. */
  followSwitchMs: 2_000,
  /** LV5 A4: no command anywhere for this long gives `status{state:"idle"}`. */
  idleMs: 60_000,
  /** LV5: SSE comment interval. */
  pingMs: 15_000,
  /** LV5 S2 captions. */
  captionMax: 80,
  segmentMax: 24,
  /** LV1: one capture's budget (the recorder's RECORD_CAPTURE_MS). */
  captureMs: 3_000,
} as const;

export const LIVE_FORMATS = ["jpeg", "png"] as const;
export type LiveFormat = (typeof LIVE_FORMATS)[number];
export const LIVE_STATES = ["live", "waiting", "idle", "no-tab", "placeholder", "capture-failed", "offline"] as const;
export type LiveState = (typeof LIVE_STATES)[number];
/** Why a status: a switched target (LV5), why there is no picture (LV1, LV6), or an extension too old for live view. */
export const LIVE_STATUS_REASONS = ["switched", "lite", "unsupported", ...NOT_RECORDED_REASONS] as const;
export type LiveStatusReason = (typeof LIVE_STATUS_REASONS)[number];
export const LIVE_END_REASONS = ["session-ended", "timeout", "disabled"] as const;
export type LiveEndReason = (typeof LIVE_END_REASONS)[number];

/** LV3 S3: the action kinds a step may name. act.* tools give their suffix, `tabs` its action. */
export const LIVE_STEP_ACTIONS = ["click", "dblclick", "hover", "type", "fill", "press", "select", "check", "scroll", "drag", "upload", "list", "new", "close", "attach"] as const;
export type LiveStepAction = (typeof LIVE_STEP_ACTIONS)[number];
const TABS_ACTIONS = new Set(["list", "new", "select", "close", "attach"]);
const TOOL_NAME = /^[a-z]+(\.[a-z_]+)?$/;

const SessionIdSchema = z.string().min(1).max(300);
const FpsSchema = z.number().int().min(LIVE_LIMITS.fpsMin).max(LIVE_LIMITS.fpsMax);

// ---------------------------------------------------------------------------
// Bridge -> extension
// ---------------------------------------------------------------------------
/** The bridge's live.* config, after welcome and whenever config.json changes. Only the user sets it (LV4). */
export const LiveConfigSchema = z.object({
  type: z.literal("live.config"),
  enabled: z.boolean(),
  fps: FpsSchema,
  allowGmail: z.boolean(),
  /** The owner's own live view shows sensitive fields (recordings stay masked). Absent from older bridges. */
  unmasked: z.boolean().default(false),
});
export type LiveConfig = z.infer<typeof LiveConfigSchema>;

/** Start (or update) the capture loop for a session. `viewers` is how many watch it (the panel shows it). */
export const LiveSubscribeSchema = z.object({
  type: z.literal("live.subscribe"),
  sessionId: SessionIdSchema,
  fps: FpsSchema,
  formats: z.array(z.enum(LIVE_FORMATS)).min(1).max(2),
  viewers: z.number().int().nonnegative().max(100).optional(),
});
export type LiveSubscribe = z.infer<typeof LiveSubscribeSchema>;

export const LiveUnsubscribeSchema = z.object({ type: z.literal("live.unsubscribe"), sessionId: SessionIdSchema });
export type LiveUnsubscribe = z.infer<typeof LiveUnsubscribeSchema>;

// ---------------------------------------------------------------------------
// Extension -> bridge
// ---------------------------------------------------------------------------
/** The panel toggle "Allow live view outside the browser" (paired socket only); saved as `live.enabled`. */
export const LiveSetSchema = z.object({ type: z.literal("live.set"), enabled: z.boolean() });
export type LiveSet = z.infer<typeof LiveSetSchema>;

/** A masked frame (LV1). `path` and `title` follow the caption rules; both are empty on placeholder pages. */
export const LiveFrameSchema = z.object({
  type: z.literal("live.frame"),
  sessionId: SessionIdSchema,
  seq: z.number().int().nonnegative(),
  ts: z.number(),
  tabId: z.number().int(),
  origin: z.string().max(300),
  path: z.string().max(LIVE_LIMITS.captionMax),
  title: z.string().max(LIVE_LIMITS.captionMax),
  w: z.number().int().positive().max(10_000),
  h: z.number().int().positive().max(10_000),
  format: z.enum(LIVE_FORMATS),
  data: z.string().min(1).max(Math.ceil((LIVE_LIMITS.maxFrameBytes * 4) / 3) + 4),
});
export type LiveFrame = z.infer<typeof LiveFrameSchema>;

/** A finished command of a watched session, from the fixed vocabulary only (never params, refs or text). */
export const LiveStepSchema = z.object({
  type: z.literal("live.step"),
  sessionId: SessionIdSchema,
  seq: z.number().int().nonnegative(),
  ts: z.number(),
  tool: z.string().max(64).regex(TOOL_NAME),
  action: z.enum(LIVE_STEP_ACTIONS).optional(),
  outcome: z.enum(["ok", "error", "denied"]),
  errorCode: z.enum(ERROR_CODES).optional(),
});
export type LiveStep = z.infer<typeof LiveStepSchema>;

/** `unchanged`: the masked picture equals the last one sent; viewers keep showing it. */
export const LiveStatusSchema = z.object({
  type: z.literal("live.status"),
  sessionId: SessionIdSchema,
  state: z.enum(LIVE_STATES),
  reason: z.enum(LIVE_STATUS_REASONS).optional(),
  unchanged: z.literal(true).optional(),
});
export type LiveStatus = z.infer<typeof LiveStatusSchema>;

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------
/** LV2: a requested rate clamped to 1..cap (the user's `live.fps`). Anything unusable gives the cap. */
export function clampFps(want: unknown, cap: number = LIVE_LIMITS.fpsDefault): number {
  const max = Math.min(LIVE_LIMITS.fpsMax, Math.max(LIVE_LIMITS.fpsMin, Math.floor(Number(cap) || LIVE_LIMITS.fpsDefault)));
  const n = Math.floor(Number(want));
  if (!Number.isFinite(n) || n < LIVE_LIMITS.fpsMin) return max;
  return Math.min(n, max);
}

/** LV3 S3: the action kind a step may carry, or undefined. */
export function liveAction(tool: string, action?: string): LiveStepAction | undefined {
  const kind = tool.startsWith("act.") ? tool.slice(4) : tool === "tabs" ? action : undefined;
  if (!kind) return undefined;
  if (tool === "tabs" && !TABS_ACTIONS.has(kind)) return undefined;
  return (LIVE_STEP_ACTIONS as readonly string[]).includes(kind) ? (kind as LiveStepAction) : undefined;
}

/** LV3 S3: a live step from a finished command. Only the tool name, action kind, outcome and error code. */
export function liveStepOf(c: { sessionId: string; seq: number; ts: number; tool: string; action?: string; outcome: "ok" | "error" | "denied"; errorCode?: string }): LiveStep | null {
  if (!TOOL_NAME.test(c.tool) || c.tool.length > 64) return null;
  const action = liveAction(c.tool, c.action);
  const code = c.errorCode && (ERROR_CODES as readonly string[]).includes(c.errorCode) ? (c.errorCode as LiveStep["errorCode"]) : undefined;
  return { type: "live.step", sessionId: c.sessionId, seq: c.seq, ts: c.ts, tool: c.tool, ...(action ? { action } : {}), outcome: c.outcome, ...(code ? { errorCode: code } : {}) };
}

function cut(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Bits of Shannon entropy per character. */
function entropy(s: string): number {
  const n = new Map<string, number>();
  for (const ch of s) n.set(ch, (n.get(ch) ?? 0) + 1);
  let e = 0;
  for (const k of n.values()) {
    const p = k / s.length;
    e -= p * Math.log2(p);
  }
  return e;
}

/**
 * LV5 S2: a path segment that looks like an id, token or code rather than a word: 8+ characters that are all
 * hex or digits, mix 3+ digits with letters, or mix upper case, lower case and digits; or 12+ characters
 * without separators that are nearly vowel-free or mixed-case with high entropy. A file extension is ignored.
 */
export function highEntropySegment(seg: string): boolean {
  if (seg.length < 8) return false;
  if (/^[0-9a-f-]+$/i.test(seg) && /\d/.test(seg)) return true;
  const digits = (seg.match(/\d/g) ?? []).length;
  if (digits >= 3 && /[a-z]/i.test(seg)) return true;
  if (digits && /[a-z]/.test(seg) && /[A-Z]/.test(seg)) return true;
  const word = seg.replace(/\.[a-z0-9]{1,5}$/i, "");
  if (word.length < 12 || /[-_.~ +]/.test(word)) return false;
  const letters = word.replace(/[^a-z]/gi, "");
  const vowels = (letters.match(/[aeiouy]/gi) ?? []).length;
  if (letters.length && vowels / letters.length < 0.25) return true;
  return /[a-z]/.test(word) && /[A-Z]/.test(word) && entropy(word) >= 3.5;
}

/**
 * LV5 S2: the caption path of a page. Query and fragment are dropped, every segment longer than 24 characters
 * or with high entropy becomes `…`, and the result is cut to 80 characters. Non-web pages have no path.
 */
export function livePath(url: string): string {
  let u: URL;
  try {
    u = new URL(String(url ?? ""));
  } catch {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  const segs = u.pathname.split("/").map((raw) => {
    let seg = raw;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      /* keep the raw segment */
    }
    return seg.length > LIVE_LIMITS.segmentMax || highEntropySegment(seg) ? "…" : redactUrlSecrets(raw);
  });
  return cut(segs.join("/") || "/", LIVE_LIMITS.captionMax);
}

/** LV5 S2: an already-built caption path checked again (the bridge re-applies the rules to what it relays). */
export function sanitizeLivePath(path: string): string {
  const p = redactUrlSecrets(String(path ?? ""));
  if (!p.startsWith("/")) return "";
  const segs = p.split("/").map((seg) => (seg === "…" ? seg : seg.length > LIVE_LIMITS.segmentMax || highEntropySegment(seg) ? "…" : seg));
  return cut(segs.join("/").replace(/[?#].*$/, ""), LIVE_LIMITS.captionMax);
}

/** LV5 S2: the caption title, control characters removed and cut to 80 characters. */
export function liveTitle(title: string): string {
  return cut(redactUrlSecrets(String(title ?? "")).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim(), LIVE_LIMITS.captionMax);
}

/** LV5 S2: the origin a caption may name (web origins only). */
export function liveOrigin(url: string): string {
  const o = originOnly(url);
  return o.startsWith("http") ? o : "";
}
