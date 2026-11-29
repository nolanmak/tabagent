// #172 Replay page reads: recording.list / get / frame / delete on the paired extension socket (RD8), refused
// paths, the delete audit, and that none of it is reachable over REST or as a tool (RD11).
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getTool, MASKING_VERSION, RECORDING_READ_FEATURE, RecordingGotSchema, RecordingListedSchema, RecordingSummarySchema, type RecordingStart, type RecordingStep } from "@tabagent/protocol";
import type { Daemon } from "../src/daemon";
import { newRecordingId, RecordingStore } from "../src/recordings";
import { onRecordingReadMessage, summaryOf } from "../src/recordingsRead";
import { pairedExt, rest, startDaemon } from "./helpers";

const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag)]).toString("base64");
const T0 = Date.parse("2026-11-01T10:00:00Z");
function start(over: Partial<RecordingStart> = {}): RecordingStart {
  return { type: "recording.start", recordingId: newRecordingId(), sessionId: "mcp:local:1-a", label: "agent", startedAt: T0, source: "session", maskingVersion: MASKING_VERSION, ...over };
}
function step(recordingId: string, over: Partial<RecordingStep> = {}): RecordingStep {
  return { type: "recording.step", recordingId, ts: T0 + 1000, tabId: 3, url: "https://a.test/p?q=1", tool: "act.click", outcome: "ok", ms: 30, ...over };
}

function harness() {
  const store = new RecordingStore(mkdtempSync(join(tmpdir(), "tabagent-rr-")));
  const sent: any[] = [];
  const audits: { event: string; data: Record<string, unknown> }[] = [];
  const handle = (m: unknown) => onRecordingReadMessage(m, { store, send: (x) => sent.push(x), audited: (event, data) => audits.push({ event, data }) });
  return { store, sent, audits, handle };
}

function recorded(store: RecordingStore, over: Partial<RecordingStart> = {}, end = true) {
  const st = start(over);
  store.start(st);
  store.step(step(st.recordingId, { frame: jpeg("one") }));
  store.step(step(st.recordingId, { tool: "page.text", ts: T0 + 2000, frameSkipped: "read-only" }));
  if (end) store.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: T0 + 5000 });
  return st;
}

describe("onRecordingReadMessage", () => {
  it("ignores other messages", () => {
    const { handle, sent } = harness();
    expect(handle({ type: "recording.step" })).toBe(false);
    expect(handle({ type: "tasks.list", id: "x" })).toBe(false);
    expect(handle({ type: "recording.constructor", id: "x" })).toBe(false);
    expect(handle(null)).toBe(false);
    expect(sent).toEqual([]);
  });

  it("lists recordings newest first, filtered by session, with active state and no local paths", () => {
    const { store, handle, sent } = harness();
    const a = recorded(store, { sessionId: "s1", startedAt: T0 });
    const b = recorded(store, { sessionId: "s2", startedAt: T0 + 60_000 }, false);
    expect(handle({ type: "recording.list", id: "L1" })).toBe(true);
    const listed = RecordingListedSchema.parse(sent.pop());
    expect(listed.recordings.map((r) => r.recordingId)).toEqual([b.recordingId, a.recordingId]);
    expect(listed.recordings[0]).toMatchObject({ active: true, sessionId: "s2", stepCount: 2, frameCount: 1 });
    expect(listed.recordings[1].active).toBe(false);
    expect(JSON.stringify(listed)).not.toContain(store.root);
    handle({ type: "recording.list", id: "L2", sessionId: "s1" });
    expect(sent.pop().recordings.map((r: any) => r.recordingId)).toEqual([a.recordingId]);
  });

  it("gets one recording's steps; drops torn lines and frame paths outside frames/", () => {
    const { store, handle, sent } = harness();
    const st = recorded(store);
    const dir = store.list()[0].dir;
    appendFileSync(join(dir, "steps.jsonl"), JSON.stringify({ seq: 3, ts: T0 + 3000, tabId: 3, url: "", tool: "act.click", outcome: "ok", ms: 1, frame: "../../etc/passwd" }) + "\n{torn\n" + JSON.stringify({ seq: "bad" }) + "\n");
    handle({ type: "recording.get", id: "G1", recordingId: st.recordingId });
    const got = RecordingGotSchema.parse(sent.pop());
    expect(got.ok).toBe(true);
    expect(got.recording).toMatchObject({ recordingId: st.recordingId, sessionLabel: "agent" });
    expect(got.steps!.map((s) => s.seq)).toEqual([1, 2, 3]);
    expect(got.steps![0]).toMatchObject({ tool: "act.click", frame: "frames/000001.jpg", url: "https://a.test/p" });
    expect(got.steps![1]).toMatchObject({ frameSkipped: "read-only" });
    expect(got.steps![2].frame).toBeUndefined();
  });

  it("reads a frame by its steps.jsonl path only", () => {
    const { store, handle, sent } = harness();
    const st = recorded(store);
    handle({ type: "recording.frame", id: "F1", recordingId: st.recordingId, frame: "frames/000001.jpg" });
    expect(sent.pop()).toEqual({ type: "recording.framed", id: "F1", ok: true, data: jpeg("one") });
    handle({ type: "recording.frame", id: "F2", recordingId: st.recordingId, frame: "frames/000009.jpg" });
    expect(sent.pop()).toEqual({ type: "recording.framed", id: "F2", ok: false, code: "NOT_FOUND" });
    for (const frame of ["../manifest.json", "manifest.json", "frames/../../x.jpg", "/etc/passwd"]) {
      handle({ type: "recording.frame", id: "F3", recordingId: st.recordingId, frame });
      expect(sent.pop()).toEqual({ type: "recording.framed", id: "F3", ok: false, code: "BAD_REQUEST" });
    }
    handle({ type: "recording.frame", id: "F4", recordingId: "r-00000000ffffffff", frame: "frames/000001.jpg" });
    expect(sent.pop()).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("refuses bad ids and unknown recordings", () => {
    const { handle, sent } = harness();
    handle({ type: "recording.get", id: "G", recordingId: "../../x" });
    expect(sent.pop()).toEqual({ type: "recording.got", id: "G", ok: false, code: "BAD_REQUEST" });
    handle({ type: "recording.get", id: "G2", recordingId: "r-00000000ffffffff" });
    expect(sent.pop()).toEqual({ type: "recording.got", id: "G2", ok: false, code: "NOT_FOUND" });
    handle({ type: "recording.list", id: "" });
    expect(sent).toEqual([]);
    handle({ type: "recording.delete", id: "D", recordingId: "nope" });
    expect(sent.pop()).toEqual({ type: "recording.deleted", id: "D", ok: false, code: "BAD_REQUEST" });
  });

  it("deletes an ended recording (audited without content) and refuses one still being written", () => {
    const { store, handle, sent, audits } = harness();
    const live = recorded(store, { sessionId: "live" }, false);
    handle({ type: "recording.delete", id: "D1", recordingId: live.recordingId });
    expect(sent.pop()).toEqual({ type: "recording.deleted", id: "D1", ok: false, code: "ACTIVE" });
    expect(store.list()).toHaveLength(1);
    const done = recorded(store, { sessionId: "done" });
    handle({ type: "recording.delete", id: "D2", recordingId: done.recordingId });
    expect(sent.pop()).toEqual({ type: "recording.deleted", id: "D2", ok: true });
    expect(store.list().map((r) => r.recordingId)).toEqual([live.recordingId]);
    expect(audits).toEqual([{ event: "recording.deleted", data: { recordingId: done.recordingId, session: "done", bytes: expect.any(Number) } }]);
    handle({ type: "recording.delete", id: "D3", recordingId: done.recordingId });
    expect(sent.pop()).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("answers ERROR when the store throws", () => {
    const sent: any[] = [];
    const store = { active: () => [], list: () => { throw new Error("disk"); } } as unknown as RecordingStore;
    expect(onRecordingReadMessage({ type: "recording.get", id: "E", recordingId: "r-00000000ffffffff" }, { store, send: (m) => sent.push(m) })).toBe(true);
    expect(sent.pop()).toEqual({ type: "recording.got", id: "E", ok: false, code: "ERROR" });
    onRecordingReadMessage({ type: "recording.list", id: "E2" }, { store, send: (m) => sent.push(m) });
    expect(sent.pop()).toEqual({ type: "recording.listed", id: "E2", recordings: [] });
  });

  it("#187: summaryOf carries the run label with the run id", () => {
    const s = summaryOf({ recordingId: "r-1", sessionId: "s", sessionLabel: "local", runId: "web:qa-1", runLabel: "Replay QA", startedAt: "a", modes: ["steps"], stepCount: 1, frameCount: 0, maskFailed: false, bytes: 5, dir: "/x", formatVersion: 1, upload: null }, []);
    expect(s).toMatchObject({ runId: "web:qa-1", runLabel: "Replay QA", sessionLabel: "local" });
    expect(RecordingSummarySchema.parse(s).runLabel).toBe("Replay QA");
  });

  it("summaryOf keeps run ids and end times", () => {
    const s = summaryOf({ recordingId: "r-1", sessionId: "s", sessionLabel: "l", runId: "web:1", startedAt: "a", endedAt: "b", modes: ["steps"], stepCount: 1, frameCount: 0, maskFailed: true, bytes: 5, dir: "/x", formatVersion: 1, upload: null }, ["r-1"]);
    expect(s).toEqual({ recordingId: "r-1", sessionId: "s", sessionLabel: "l", runId: "web:1", startedAt: "a", endedAt: "b", modes: ["steps"], stepCount: 1, frameCount: 0, maskFailed: true, bytes: 5, active: true });
  });
});

describe("daemon wiring", () => {
  let d: Daemon | undefined;
  afterEach(async () => {
    await d?.stop();
    d = undefined;
  });

  it("advertises recording.read and answers only the paired extension; never over REST or as a tool", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["files.resolve", "recording"]);
    expect(e.msgs.find((m) => m.type === "welcome").features).toContain(RECORDING_READ_FEATURE);
    const st = start();
    e.send(st);
    e.send(step(st.recordingId, { frame: jpeg("w") }));
    e.send({ type: "recording.stop", recordingId: st.recordingId, endedAt: T0 + 2000 });
    await new Promise((res) => setTimeout(res, 100));
    e.send({ type: "recording.list", id: "L" });
    expect((await e.next("recording.listed", (m) => m.id === "L")).recordings[0]).toMatchObject({ recordingId: st.recordingId, active: false });
    e.send({ type: "recording.frame", id: "F", recordingId: st.recordingId, frame: "frames/000001.jpg" });
    expect((await e.next("recording.framed", (m) => m.id === "F")).data).toBe(jpeg("w"));
    e.send({ type: "recording.delete", id: "D", recordingId: st.recordingId });
    expect((await e.next("recording.deleted", (m) => m.id === "D")).ok).toBe(true);
    const audit = readFileSync(join(r.home, "audit.jsonl"), "utf8");
    expect(audit).toContain('"event":"recording.deleted"');
    expect(audit).not.toContain(jpeg("w"));
    for (const name of ["recording.list", "recording.get", "recording.frame", "recording.delete"]) {
      expect(getTool(name)).toBeUndefined();
      const res = await rest(r.base, `/v1/${name}`, r.cfg.secret, { id: "x" });
      expect(res.status).not.toBe(200);
    }
    e.close();
  });
});

