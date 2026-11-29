// #172 Replay page reads, worker side (docs/specs/session-replay.md RD8): recording.list / get / frame /
// delete and #174's recording.upload as request -> reply over the paired bridge socket. Extension pages ask
// the worker (ui.recordings_*); nothing here is a tool, and nothing is read over REST. Chrome-free.
import { MOTION_FEATURE, RECORDING_READ_FEATURE, RECORDING_UPLOAD_FEATURE, RecordingDeletedSchema, RecordingMotionChunkedSchema, RecordingFramedSchema, RecordingGotSchema, RecordingListedSchema, RecordingUploadedSchema, TabAgentError } from "@tabagent/protocol";

type Sender = (msg: unknown) => boolean;
let sender: Sender | null = null;

export function setRecordingsSender(fn: Sender) {
  sender = fn;
}

export function recordingsReadSupported(bridgeFeatures: readonly string[]): boolean {
  return bridgeFeatures.includes(RECORDING_READ_FEATURE);
}
/** #173: the bridge stores motion and answers recording.motionChunk. */
export function motionSupported(bridgeFeatures: readonly string[]): boolean {
  return bridgeFeatures.includes(MOTION_FEATURE) && bridgeFeatures.includes(RECORDING_READ_FEATURE);
}
/** Upload to S3 needs both sides to advertise recording.upload (the extension always does, from #172). */
export function recordingsUploadSupported(bridgeFeatures: readonly string[], extFeatures: readonly string[] = [RECORDING_UPLOAD_FEATURE]): boolean {
  return extFeatures.includes(RECORDING_UPLOAD_FEATURE) && bridgeFeatures.includes(RECORDING_UPLOAD_FEATURE);
}

type Waiter = { reply: string; resolve: (r: any) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> };
const waiting = new Map<string, Waiter>();

const REPLIES: Record<string, { reply: string; parse: (m: unknown) => { success: boolean; data?: any } }> = {
  "recording.list": { reply: "recording.listed", parse: (m) => RecordingListedSchema.safeParse(m) },
  "recording.get": { reply: "recording.got", parse: (m) => RecordingGotSchema.safeParse(m) },
  "recording.frame": { reply: "recording.framed", parse: (m) => RecordingFramedSchema.safeParse(m) },
  "recording.delete": { reply: "recording.deleted", parse: (m) => RecordingDeletedSchema.safeParse(m) },
  // #174: {id, ok, result?: {id, s3Uri, bytes, zipBytes, warnings}, error?: {code, message, hint?}}.
  "recording.upload": { reply: "recording.uploaded", parse: (m) => RecordingUploadedSchema.safeParse(m) },
  // #173: {id, ok, data?: base64 of motion/NNNNNN.jsonl.gz, code?}.
  "recording.motionChunk": { reply: "recording.motionChunked", parse: (m) => RecordingMotionChunkedSchema.safeParse(m) },
};

export function recordingRequest(msg: { type: keyof typeof REPLIES & string } & Record<string, unknown>, timeoutMs = 10_000): Promise<any> {
  const spec = REPLIES[msg.type];
  if (!spec) return Promise.reject(new TabAgentError("BAD_REQUEST", `Unknown recording request ${msg.type}`));
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    if (!sender || !sender({ ...msg, id })) {
      reject(new TabAgentError("NO_EXTENSION", "The bridge is not connected, so recordings can't be read"));
      return;
    }
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new TabAgentError("TIMEOUT", `The bridge did not answer in time (${msg.type})`));
    }, timeoutMs);
    waiting.set(id, { reply: spec.reply, resolve, reject, timer });
  });
}

export const listRecordings = (sessionId?: string) => recordingRequest({ type: "recording.list", ...(sessionId ? { sessionId } : {}) }).then((r) => r.recordings);
export const getRecording = (recordingId: string) => recordingRequest({ type: "recording.get", recordingId });
export const recordingFrame = (recordingId: string, frame: string) => recordingRequest({ type: "recording.frame", recordingId, frame });
export const deleteRecording = (recordingId: string) => recordingRequest({ type: "recording.delete", recordingId });
export const recordingMotionChunk = (recordingId: string, chunk: string) => recordingRequest({ type: "recording.motionChunk", recordingId, chunk });
/** Uploads take as long as the AWS CLI does; the page shows "Uploading…" meanwhile. */
export const uploadRecording = (recordingId: string, timeoutMs = 15 * 60_000) => recordingRequest({ type: "recording.upload", recordingId }, timeoutMs);

/** Route a bridge message; true when it answered a recording request. */
export function onRecordingsBridgeMessage(msg: any): boolean {
  const type = msg?.type;
  if (typeof type !== "string" || !type.startsWith("recording.")) return false;
  const spec = Object.values(REPLIES).find((s) => s.reply === type);
  if (!spec) return false;
  const w = typeof msg.id === "string" ? waiting.get(msg.id) : undefined;
  if (!w || w.reply !== type) return true;
  waiting.delete(msg.id);
  clearTimeout(w.timer);
  const p = spec.parse(msg);
  if (p.success) w.resolve(p.data);
  else w.reject(new TabAgentError("BAD_REQUEST", `Malformed ${type} from the bridge`));
  return true;
}
