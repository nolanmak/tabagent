// #172 Worker side of the Replay page reads: request -> reply over the bridge socket, feature checks,
// timeouts and malformed replies. #174's recording.upload uses the same path.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteRecording,
  getRecording,
  listRecordings,
  motionSupported,
  onRecordingsBridgeMessage,
  recordingMotionChunk,
  recordingFrame,
  recordingRequest,
  recordingsReadSupported,
  recordingsUploadSupported,
  setRecordingsSender,
  uploadRecording,
} from "../src/background/bridgeRecordings";

let sent: any[] = [];
beforeEach(() => {
  sent = [];
  setRecordingsSender((m) => (sent.push(m), true));
});

const summary = { recordingId: "r-0123456789abcdef", sessionId: "s", sessionLabel: "l", startedAt: "2026-11-01T00:00:00Z", modes: ["steps"], stepCount: 1, frameCount: 1, maskFailed: false, bytes: 10, active: false };

describe("bridgeRecordings", () => {
  it("feature checks", () => {
    expect(recordingsReadSupported(["recording", "recording.read"])).toBe(true);
    expect(recordingsReadSupported(["recording"])).toBe(false);
    expect(recordingsUploadSupported(["recording.upload"])).toBe(true);
    expect(recordingsUploadSupported([])).toBe(false);
    expect(recordingsUploadSupported(["recording.upload"], ["recording"])).toBe(false);
  });

  it("list, get, frame and delete resolve with the bridge's reply", async () => {
    const list = listRecordings("s");
    expect(sent[0]).toMatchObject({ type: "recording.list", sessionId: "s" });
    expect(onRecordingsBridgeMessage({ type: "recording.listed", id: sent[0].id, recordings: [summary] })).toBe(true);
    expect(await list).toEqual([summary]);

    const all = listRecordings();
    expect(sent[1].sessionId).toBeUndefined();
    onRecordingsBridgeMessage({ type: "recording.listed", id: sent[1].id, recordings: [] });
    expect(await all).toEqual([]);

    const got = getRecording("r-0123456789abcdef");
    onRecordingsBridgeMessage({ type: "recording.got", id: sent[2].id, ok: true, recording: summary, steps: [{ seq: 1, ts: 1, tabId: 1, url: "", tool: "act.click", outcome: "ok", ms: 1 }] });
    expect((await got).steps).toHaveLength(1);

    const fr = recordingFrame("r-0123456789abcdef", "frames/000001.jpg");
    expect(sent[3]).toMatchObject({ type: "recording.frame", frame: "frames/000001.jpg" });
    onRecordingsBridgeMessage({ type: "recording.framed", id: sent[3].id, ok: true, data: "AAA" });
    expect(await fr).toEqual({ type: "recording.framed", id: sent[3].id, ok: true, data: "AAA" });

    const del = deleteRecording("r-0123456789abcdef");
    onRecordingsBridgeMessage({ type: "recording.deleted", id: sent[4].id, ok: false, code: "ACTIVE" });
    expect(await del).toMatchObject({ ok: false, code: "ACTIVE" });
  });

  it("#173 motion chunks: needs recording.motion and recording.read; resolves with the bridge's reply", async () => {
    expect(motionSupported(["recording.motion", "recording.read"])).toBe(true);
    expect(motionSupported(["recording.motion"])).toBe(false);
    expect(motionSupported(["recording.read"])).toBe(false);
    const c = recordingMotionChunk("r-0123456789abcdef", "motion/000001.jsonl.gz");
    expect(sent[0]).toMatchObject({ type: "recording.motionChunk", recordingId: "r-0123456789abcdef", chunk: "motion/000001.jsonl.gz" });
    expect(onRecordingsBridgeMessage({ type: "recording.motionChunked", id: sent[0].id, ok: true, data: "H4sI" })).toBe(true);
    expect(await c).toMatchObject({ ok: true, data: "H4sI" });
  });

  it("upload uses #174's message and reply shape", async () => {
    const up = uploadRecording("r-0123456789abcdef");
    expect(sent[0]).toMatchObject({ type: "recording.upload", recordingId: "r-0123456789abcdef" });
    expect(sent[0]).not.toHaveProperty("force");
    onRecordingsBridgeMessage({ type: "recording.uploaded", id: sent[0].id, ok: true, result: { id: "r", s3Uri: "s3://b/k/", bytes: 1, zipBytes: 1, warnings: [] } });
    expect((await up).result.s3Uri).toBe("s3://b/k/");
    const refused = uploadRecording("r-0123456789abcdef");
    onRecordingsBridgeMessage({ type: "recording.uploaded", id: sent[1].id, ok: false, error: { code: "PERMISSION_DENIED", message: "masking failed", hint: "tabagent recordings upload <id> --force" } });
    expect((await refused).error).toMatchObject({ code: "PERMISSION_DENIED", hint: expect.stringContaining("--force") });
    const bad = uploadRecording("r-0123456789abcdef");
    onRecordingsBridgeMessage({ type: "recording.uploaded", id: sent[2].id });
    await expect(bad).rejects.toThrow(/Malformed recording.uploaded/);
  });

  it("ignores unrelated or unknown replies; a reply of the wrong type does not resolve", async () => {
    expect(onRecordingsBridgeMessage({ type: "recording.config", record: "off" })).toBe(false);
    expect(onRecordingsBridgeMessage({ type: "tasks.listed" })).toBe(false);
    expect(onRecordingsBridgeMessage(null)).toBe(false);
    expect(onRecordingsBridgeMessage({ type: "recording.listed", id: "nobody", recordings: [] })).toBe(true);
    vi.useFakeTimers();
    try {
      const p = getRecording("r-0123456789abcdef");
      onRecordingsBridgeMessage({ type: "recording.listed", id: sent[0].id, recordings: [] });
      vi.advanceTimersByTime(10_001);
      await expect(p).rejects.toThrow(/did not answer in time/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects malformed replies, a disconnected bridge and unknown requests", async () => {
    const p = listRecordings();
    onRecordingsBridgeMessage({ type: "recording.listed", id: sent[0].id, recordings: "nope" });
    await expect(p).rejects.toThrow(/Malformed/);
    setRecordingsSender(() => false);
    await expect(listRecordings()).rejects.toThrow(/not connected/);
    await expect(recordingRequest({ type: "recording.nope" as any })).rejects.toThrow(/Unknown recording request/);
  });
});
