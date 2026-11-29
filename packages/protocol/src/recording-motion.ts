// #173 Motion recording wire messages (docs/specs/session-replay.md RD4, RD6), only when the bridge advertises
// MOTION_FEATURE. Extension -> bridge: recording.motion carries a batch of already-masked DOM events of one tab.
// Bridge -> extension: recording.motionCapped once a recording reached its size cap (the extension stops
// draining that recording's tabs). The Replay page reads chunks with recording.motionChunk.
import { z } from "zod";
import { MOTION_CHUNK_PATH, MOTION_KINDS, MOTION_LIMITS, MOTION_STOP_REASONS } from "./motion";
import { RECORDING_ID, RECORDING_READ_CODES } from "./recording";

const id = z.string().regex(RECORDING_ID);
const reqId = z.string().min(1).max(200);

/** One event: checked for its kind and time only; its body was sanitised in the tab and is sanitised again by players. */
export const MotionEventSchema = z.looseObject({ ts: z.number().int().nonnegative(), k: z.enum(MOTION_KINDS) });

export const RecordingMotionSchema = z.object({
  type: z.literal("recording.motion"),
  recordingId: id,
  tabId: z.number().int(),
  events: z.array(MotionEventSchema).min(1).max(MOTION_LIMITS.maxEventsPerMessage),
});
export type RecordingMotion = z.infer<typeof RecordingMotionSchema>;

export const RecordingMotionCappedSchema = z.object({
  type: z.literal("recording.motionCapped"),
  recordingId: id,
  reason: z.enum(MOTION_STOP_REASONS),
});
export type RecordingMotionCapped = z.infer<typeof RecordingMotionCappedSchema>;

/** Read one chunk (base64 of the .jsonl.gz file) of a recording, by its manifest name. */
export const RecordingMotionChunkSchema = z.object({ type: z.literal("recording.motionChunk"), id: reqId, recordingId: id, chunk: z.string().regex(MOTION_CHUNK_PATH) });
export type RecordingMotionChunk = z.infer<typeof RecordingMotionChunkSchema>;
export const RecordingMotionChunkedSchema = z.object({ type: z.literal("recording.motionChunked"), id: reqId, ok: z.boolean(), data: z.string().optional(), code: z.enum(RECORDING_READ_CODES).optional() });
export type RecordingMotionChunked = z.infer<typeof RecordingMotionChunkedSchema>;
