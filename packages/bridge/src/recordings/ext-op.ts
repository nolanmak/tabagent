// #174: `recording.upload {recordingId}` from the paired extension socket (the Replay page's "Upload to S3" button,
// R2). Never forced: RD10 refusals come back as PERMISSION_DENIED with a hint to use the CLI.
import { join } from "node:path";
import { RecordingUploadSchema, TabAgentError, type RecordingUploaded } from "@tabagent/protocol";
import { home } from "../config";
import { execRunner, type Runner } from "../setup";
import { uploadRecording, type AuditSink } from "./s3";
import { findRecordingDir } from "./s3-cli";
import { readS3Config } from "./s3-config";

export interface ExtUploadDeps {
  audit?: AuditSink;
  run?: Runner;
  locate?: (id: string) => string | null;
}

const inFlight = new Set<string>();

/** True when `msg` was a recording.upload (answered asynchronously through `reply`). */
export function onRecordingUploadMessage(msg: unknown, reply: (m: RecordingUploaded) => void, deps: ExtUploadDeps = {}): boolean {
  const r = RecordingUploadSchema.safeParse(msg);
  if (!r.success) return false;
  const { id, recordingId } = r.data;
  const fail = (e: unknown) => {
    const err = e instanceof TabAgentError ? e : new TabAgentError("INTERNAL", (e as Error).message);
    reply({ type: "recording.uploaded", id, ok: false, error: { code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}) } });
  };
  if (inFlight.has(recordingId)) {
    fail(new TabAgentError("TAB_BUSY", `Recording ${recordingId} is already uploading`));
    return true;
  }
  const dir = (deps.locate ?? findRecordingDir)(recordingId);
  if (!dir) {
    fail(new TabAgentError("NOT_FOUND", `No recording ${recordingId}`));
    return true;
  }
  inFlight.add(recordingId);
  uploadRecording(dir, { cfg: readS3Config(), caller: "extension" }, { run: deps.run ?? execRunner, audit: deps.audit, checkedPath: join(home(), "replay-s3-checked.json") })
    .then((result) => reply({ type: "recording.uploaded", id, ok: true, result: { id: result.id, s3Uri: result.s3Uri, bytes: result.bytes, zipBytes: result.zipBytes, warnings: result.warnings } }))
    .catch(fail)
    .finally(() => inFlight.delete(recordingId));
  return true;
}
