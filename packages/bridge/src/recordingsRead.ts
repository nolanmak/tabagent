// #172 Replay page reads (docs/specs/session-replay.md RD8, RD11). The paired extension's pages list
// recordings, read one recording's steps and frames, and delete a recording, over the extension socket only
// (no REST, no tool: agents can't reach any of this). Frames are read only by their steps.jsonl path
// (frames/NNNNNN.jpg) inside the recording's own directory.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MOTION_CHUNK_PATH,
  RecordingMotionChunkSchema,
  RECORDING_FRAME_PATH,
  RecordingDeleteSchema,
  RecordingFrameSchema,
  RecordingGetSchema,
  RecordingListSchema,
  RecordingStepLineSchema,
  type RecordingSummary,
} from "@tabagent/protocol";
import type { RecordingInfo, RecordingStore } from "./recordings";

export interface RecordingReadDeps {
  store: RecordingStore;
  send(msg: unknown): void;
  /** #189: the user's name for a session, if they renamed it. */
  nameOf?(s: { id: string; label: string }): string | undefined;
  /** Audit a deletion (id and session only, never content). */
  audited?(event: string, data: Record<string, unknown>, session?: string): void;
}

const REPLY: Record<string, string> = { "recording.list": "recording.listed", "recording.get": "recording.got", "recording.frame": "recording.framed", "recording.delete": "recording.deleted", "recording.motionChunk": "recording.motionChunked" };

export function summaryOf(r: RecordingInfo, active: readonly string[], nameOf?: RecordingReadDeps["nameOf"]): RecordingSummary {
  const sessionName = nameOf?.({ id: r.sessionId, label: r.sessionLabel });
  return {
    recordingId: r.recordingId,
    sessionId: r.sessionId,
    sessionLabel: r.sessionLabel,
    ...(sessionName ? { sessionName } : {}),
    ...(r.runId ? { runId: r.runId } : {}),
    ...(r.runId && r.runLabel ? { runLabel: r.runLabel } : {}),
    startedAt: r.startedAt,
    ...(r.endedAt ? { endedAt: r.endedAt } : {}),
    modes: r.modes,
    stepCount: r.stepCount,
    frameCount: r.frameCount,
    maskFailed: r.maskFailed,
    bytes: r.bytes,
    active: active.includes(r.recordingId),
    ...(r.motion ? { motion: { chunks: Number(r.motion.chunks) || 0, events: Number(r.motion.events) || 0, bytes: Number(r.motion.bytes) || 0, ...(r.motion.capped === "size" ? { capped: "size" as const } : {}) } } : {}),
  };
}

/** Route one extension message; true when it was a recording read (answered or refused). */
export function onRecordingReadMessage(msg: unknown, d: RecordingReadDeps): boolean {
  const t = (msg as { type?: unknown })?.type;
  if (typeof t !== "string" || !t.startsWith("recording.") || !REPLY[t]) return false;
  const reqId = typeof (msg as { id?: unknown }).id === "string" ? String((msg as { id: string }).id).slice(0, 200) : "";
  const reply = REPLY[t];
  const fail = (code: "NOT_FOUND" | "ACTIVE" | "BAD_REQUEST" | "ERROR") => {
    if (!reqId) return;
    d.send(reply === "recording.listed" ? { type: reply, id: reqId, recordings: [] } : { type: reply, id: reqId, ok: false, code });
  };
  try {
    const active = d.store.active();
    if (t === "recording.list") {
      const m = RecordingListSchema.safeParse(msg);
      if (!m.success) return fail("BAD_REQUEST"), true;
      const list = d.store.list().filter((r) => !m.data.sessionId || r.sessionId === m.data.sessionId);
      d.send({ type: "recording.listed", id: m.data.id, recordings: list.map((r) => summaryOf(r, active, d.nameOf)) });
      return true;
    }
    if (t === "recording.get") {
      const m = RecordingGetSchema.safeParse(msg);
      if (!m.success) return fail("BAD_REQUEST"), true;
      const r = d.store.get(m.data.recordingId);
      if (!r) return fail("NOT_FOUND"), true;
      // Only well-formed lines go to the page; a frame path that isn't frames/NNNNNN.jpg is dropped.
      const steps = r.steps.flatMap((s) => {
        const p = RecordingStepLineSchema.safeParse(s);
        if (!p.success) return [];
        const line = p.data;
        if (line.frame && !RECORDING_FRAME_PATH.test(line.frame)) delete line.frame;
        return [line];
      });
      d.send({ type: "recording.got", id: m.data.id, ok: true, recording: summaryOf(r.info, active, d.nameOf), steps });
      return true;
    }
    if (t === "recording.frame") {
      const m = RecordingFrameSchema.safeParse(msg);
      if (!m.success) return fail("BAD_REQUEST"), true;
      const info = d.store.list().find((r) => r.recordingId === m.data.recordingId);
      if (!info) return fail("NOT_FOUND"), true;
      let data: string;
      try {
        data = readFileSync(join(info.dir, m.data.frame)).toString("base64");
      } catch {
        return fail("NOT_FOUND"), true;
      }
      d.send({ type: "recording.framed", id: m.data.id, ok: true, data });
      return true;
    }
    if (t === "recording.motionChunk") {
      // #173: one motion chunk, only by its motion/NNNNNN.jsonl.gz name, inside the recording's own directory.
      const m = RecordingMotionChunkSchema.safeParse(msg);
      if (!m.success || !MOTION_CHUNK_PATH.test(m.data.chunk)) return fail("BAD_REQUEST"), true;
      const info = d.store.list().find((r) => r.recordingId === m.data.recordingId);
      if (!info) return fail("NOT_FOUND"), true;
      let data: string;
      try {
        data = readFileSync(join(info.dir, m.data.chunk)).toString("base64");
      } catch {
        return fail("NOT_FOUND"), true;
      }
      d.send({ type: "recording.motionChunked", id: m.data.id, ok: true, data });
      return true;
    }
    const m = RecordingDeleteSchema.safeParse(msg);
    if (!m.success) return fail("BAD_REQUEST"), true;
    // A recording this bridge is still writing: stop recording the session first (the panel says so).
    if (active.includes(m.data.recordingId)) return fail("ACTIVE"), true;
    const info = d.store.list().find((r) => r.recordingId === m.data.recordingId);
    if (!info || !d.store.delete(m.data.recordingId)) return fail("NOT_FOUND"), true;
    d.audited?.("recording.deleted", { recordingId: info.recordingId, session: info.sessionId, bytes: info.bytes }, info.sessionId);
    d.send({ type: "recording.deleted", id: m.data.id, ok: true });
    return true;
  } catch {
    fail("ERROR");
    return true;
  }
}
