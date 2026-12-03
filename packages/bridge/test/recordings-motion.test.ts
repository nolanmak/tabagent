// #173 Motion in the recording store (RD4): chunked motion/NNNNNN.jsonl.gz, the per-recording size cap, a
// restarted bridge carrying on in a new chunk, the Replay page's chunk reads, the daemon wiring
// (recording.motion, recording.motionCapped, replay.motion in recording.config) and `tabagent config replay.motion*`.
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { MASKING_VERSION, MOTION_LIMITS, motionChunkName, parseMotionText, type MotionEvent, type RecordingMotion, type RecordingStart } from "@tabagent/protocol";
import { loadConfig, saveConfig } from "../src/config";
import { replayConfigCommand } from "../src/commands";
import type { Daemon } from "../src/daemon";
import { motionMaxBytesOf, motionModeOf, newRecordingId, RecordingStore } from "../src/recordings";
import { onRecordingReadMessage, summaryOf } from "../src/recordingsRead";
import { pairedExt, startDaemon, tempHome } from "./helpers";

const T0 = Date.parse("2026-11-01T10:00:00Z");
const root = () => mkdtempSync(join(tmpdir(), "tabagent-motion-"));
function start(over: Partial<RecordingStart> = {}): RecordingStart {
  return { type: "recording.start", recordingId: newRecordingId(), sessionId: "mcp:local:1", label: "agent", startedAt: T0, source: "setting", maskingVersion: MASKING_VERSION, ...over };
}
const ev = (ts: number, extra: Partial<MotionEvent> = {}): MotionEvent => ({ ts, k: "v", w: 800, h: 600, ...extra }) as MotionEvent;
const motion = (recordingId: string, events: MotionEvent[], tabId = 7): RecordingMotion => ({ type: "recording.motion", recordingId, tabId, events });
const chunkLines = (dir: string, n: number) => parseMotionText(gunzipSync(readFileSync(join(dir, motionChunkName(n)))).toString("utf8"));

describe("RecordingStore.motion", () => {
  it("writes gzipped JSON lines tagged with the tab, adds the motion mode and counts bytes", () => {
    const s = new RecordingStore(root());
    const st = start();
    s.start(st);
    expect(s.motion(motion(st.recordingId, [ev(T0 + 1), ev(T0 + 2)]))).toEqual({ ok: true });
    expect(s.motion(motion(st.recordingId, [ev(T0 + 3)], 9))).toEqual({ ok: true });
    const m = s.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: T0 + 10 })!;
    const dir = s.list()[0].dir;
    expect(m.modes).toEqual(["steps", "motion"]);
    expect(m.tabs).toEqual([7, 9]);
    expect(m.motion).toMatchObject({ chunks: 1, events: 3 });
    expect(m.motion!.bytes).toBe(statSync(join(dir, "motion/000001.jsonl.gz")).size);
    expect(m.bytes.motion).toBe(m.motion!.bytes);
    expect(m.bytes.total).toBe(m.bytes.frames + m.bytes.steps + m.motion!.bytes);
    expect(chunkLines(dir, 1)).toEqual([
      { ts: T0 + 1, k: "v", w: 800, h: 600, tab: 7 },
      { ts: T0 + 2, k: "v", w: 800, h: 600, tab: 7 },
      { ts: T0 + 3, k: "v", w: 800, h: 600, tab: 9 },
    ]);
    if (process.platform !== "win32") expect(statSync(join(dir, "motion/000001.jsonl.gz")).mode & 0o777).toBe(0o600);
    expect(s.list()[0].motion).toEqual(m.motion);
    expect(summaryOf(s.list()[0], []).motion).toEqual(m.motion);
  });

  it("starts the next chunk after chunkRawBytes of lines; every chunk is a complete gzip", () => {
    const s = new RecordingStore(root());
    const st = start();
    s.start(st);
    const big = "x".repeat(300 * 1024);
    for (let i = 0; i < 5; i++) s.motion(motion(st.recordingId, [ev(T0 + i, { k: "n", reason: big, url: "" } as Partial<MotionEvent>)]));
    const dir = s.list()[0].dir;
    const files = readdirSync(join(dir, "motion")).sort();
    expect(files.length).toBeGreaterThan(1);
    expect(s.get(st.recordingId)!.manifest.motion!.chunks).toBe(files.length);
    const all = files.flatMap((_f, i) => chunkLines(dir, i + 1));
    expect(all.map((l) => l.ts)).toEqual([0, 1, 2, 3, 4].map((i) => T0 + i));
  });

  it("caps a recording's motion: one last size event, manifest says capped, later batches refused", () => {
    const s = new RecordingStore(root());
    s.motionMaxBytes = 2000;
    const st = start();
    s.start(st);
    const noisy = (i: number) => ev(T0 + i, { k: "n", reason: Array.from({ length: 400 }, (_, j) => (i * 7919 + j * 104729) % 9973).join(","), url: "" } as Partial<MotionEvent>);
    let r: ReturnType<RecordingStore["motion"]> = { ok: true };
    let i = 0;
    while (r.ok && i < 100) r = s.motion(motion(st.recordingId, [noisy(i++)]));
    expect(r).toEqual({ ok: false, capped: true });
    expect(s.motion(motion(st.recordingId, [ev(T0 + 999)]))).toEqual({ ok: false, capped: true });
    const man = s.get(st.recordingId)!.manifest;
    expect(man.motion!.capped).toBe("size");
    const dir = s.list()[0].dir;
    const last = chunkLines(dir, man.motion!.chunks).at(-1)!;
    expect(last).toMatchObject({ k: "x", reason: "size", tab: 7 });
    expect(man.motion!.bytes).toBeLessThan(2000 + 1024);
  });

  it("stylesheets skipped for size (k: c, skip) are counted in the manifest as sheetsSkipped", () => {
    const s = new RecordingStore(root());
    const st = start();
    s.start(st);
    s.motion(motion(st.recordingId, [ev(T0 + 1, { k: "c", hash: "h", css: "a{}", url: "https://cdn.example/a.css" } as Partial<MotionEvent>)]));
    expect(s.get(st.recordingId)!.manifest.motion!.sheetsSkipped).toBeUndefined();
    s.motion(motion(st.recordingId, [ev(T0 + 2, { k: "c", skip: "size", url: "https://cdn.example/big.css" } as Partial<MotionEvent>), ev(T0 + 3, { k: "c", skip: "size", url: "https://cdn.example/big2.css" } as Partial<MotionEvent>)]));
    expect(s.get(st.recordingId)!.manifest.motion!.sheetsSkipped).toBe(2);
  });

  it("refuses unknown, ended and deleted recordings, and oversized batches", () => {
    const s = new RecordingStore(root());
    expect(s.motion(motion(newRecordingId(), [ev(1)]))).toEqual({ ok: false });
    const st = start();
    s.start(st);
    const huge = ev(1, { k: "n", reason: "y".repeat(MOTION_LIMITS.maxMessageBytes), url: "" } as Partial<MotionEvent>);
    expect(s.motion(motion(st.recordingId, [huge]))).toEqual({ ok: false });
    s.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: T0 + 1 });
    expect(s.motion(motion(st.recordingId, [ev(2)]))).toEqual({ ok: false });
    const st2 = start();
    s.start(st2);
    const other = new RecordingStore(s.root);
    other.delete(st2.recordingId);
    expect(s.motion(motion(st2.recordingId, [ev(3)]))).toEqual({ ok: false });
  });

  it("a restarted bridge keeps the chunks on disk and carries on in a new one", () => {
    const dir = root();
    const a = new RecordingStore(dir);
    const st = start();
    a.start(st);
    a.motion(motion(st.recordingId, [ev(T0 + 1)]));
    const b = new RecordingStore(dir);
    expect(b.motion(motion(st.recordingId, [ev(T0 + 2)]))).toEqual({ ok: true });
    const m = b.get(st.recordingId)!.manifest;
    expect(m.motion!.chunks).toBe(2);
    const rdir = b.list()[0].dir;
    expect(chunkLines(rdir, 1).map((l) => l.ts)).toEqual([T0 + 1]);
    expect(chunkLines(rdir, 2).map((l) => l.ts)).toEqual([T0 + 2]);
    expect(m.motion!.bytes).toBe(statSync(join(rdir, motionChunkName(1))).size + statSync(join(rdir, motionChunkName(2))).size);
  });

  it("motionMaxBytesOf / motionModeOf read the config with defaults", () => {
    expect(motionMaxBytesOf({})).toBe(MOTION_LIMITS.maxBytes);
    expect(motionMaxBytesOf({ replay: { motionMaxMB: 2 } })).toBe(2 * 1024 * 1024);
    expect(motionMaxBytesOf({ replay: { motionMaxMB: -1 } })).toBe(MOTION_LIMITS.maxBytes);
    expect(motionModeOf({})).toBe(false);
    expect(motionModeOf({ replay: { motion: "on" } })).toBe(true);
    expect(motionModeOf({ replay: { motion: "yes" as "on" } })).toBe(false);
  });
});

describe("Replay page reads: recording.motionChunk", () => {
  it("reads a chunk by its manifest name only, inside the recording's own directory", () => {
    const store = new RecordingStore(root());
    const st = start();
    store.start(st);
    store.motion(motion(st.recordingId, [ev(T0 + 1)]));
    const sent: any[] = [];
    const handle = (m: unknown) => onRecordingReadMessage(m, { store, send: (x) => sent.push(x) });
    expect(handle({ type: "recording.motionChunk", id: "1", recordingId: st.recordingId, chunk: "motion/000001.jsonl.gz" })).toBe(true);
    expect(sent[0]).toMatchObject({ type: "recording.motionChunked", id: "1", ok: true });
    expect(gunzipSync(Buffer.from(sent[0].data, "base64")).toString()).toContain(`"ts":${T0 + 1}`);
    for (const chunk of ["../manifest.json", "motion/000001.jsonl", "frames/000001.jpg", "motion/../../x.jsonl.gz"]) {
      handle({ type: "recording.motionChunk", id: "2", recordingId: st.recordingId, chunk });
      expect(sent.at(-1)).toEqual({ type: "recording.motionChunked", id: "2", ok: false, code: "BAD_REQUEST" });
    }
    handle({ type: "recording.motionChunk", id: "3", recordingId: st.recordingId, chunk: "motion/000009.jsonl.gz" });
    expect(sent.at(-1)).toEqual({ type: "recording.motionChunked", id: "3", ok: false, code: "NOT_FOUND" });
    handle({ type: "recording.motionChunk", id: "4", recordingId: newRecordingId(), chunk: "motion/000001.jsonl.gz" });
    expect(sent.at(-1)).toEqual({ type: "recording.motionChunked", id: "4", ok: false, code: "NOT_FOUND" });
  });
});

describe("daemon wiring", () => {
  let d: Daemon | undefined;
  afterEach(async () => {
    await d?.stop();
    d = undefined;
  });

  it("advertises recording.motion, stores batches, tells the extension when a recording is capped (audited once)", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["files.resolve", "recording"]);
    expect(e.msgs.find((m) => m.type === "welcome").features).toContain("recording.motion");
    expect(await e.next("recording.config")).toMatchObject({ record: "off", motion: false });
    const st = start();
    e.send(st);
    e.send(motion(st.recordingId, [ev(T0 + 1)]));
    await new Promise((res) => setTimeout(res, 150));
    expect(r.d.recordings.get(st.recordingId)!.manifest.motion).toMatchObject({ chunks: 1, events: 1 });
    r.d.recordings.motionMaxBytes = 1;
    e.send(motion(st.recordingId, [ev(T0 + 2)]));
    expect(await e.next("recording.motionCapped")).toMatchObject({ type: "recording.motionCapped", recordingId: st.recordingId, reason: "size" });
    e.send(motion(st.recordingId, [ev(T0 + 3)]));
    await e.next("recording.motionCapped");
    const audit = readFileSync(join(r.home, "audit.jsonl"), "utf8");
    expect(audit.split("\n").filter((l) => l.includes('"recording.motion_capped"'))).toHaveLength(1);
    e.send({ type: "recording.motion", recordingId: st.recordingId, tabId: 1, events: [{ ts: 1, k: "bogus" }] });
    e.close();
  });

  it("replay.motion on is pushed in recording.config when config changes", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["recording"]);
    expect((await e.next("recording.config")).motion).toBe(false);
    const cfg = loadConfig();
    cfg.replay = { motion: "on", motionMaxMB: 3 };
    saveConfig(cfg);
    await fetch(`${r.base}/v1/status`, { headers: { authorization: `Bearer ${cfg.secret}` } });
    expect(await e.next("recording.config")).toMatchObject({ record: "off", motion: true });
    expect(r.d.recordings.motionMaxBytes).toBe(3 * 1024 * 1024);
    e.close();
  });
});

describe("tabagent config replay.motion / motionMaxMB", () => {
  it("sets, shows and validates", () => {
    const home = tempHome();
    expect(replayConfigCommand("replay.motion", "on").out[2]).toMatch(/^Motion: on\./);
    expect(replayConfigCommand("replay.motionMaxMB", "5").out[2]).toMatch(/5\.0 MB/);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).replay).toEqual({ motion: "on", motionMaxMB: 5 });
    expect(replayConfigCommand("replay.motionMaxMB", "default").code).toBe(0);
    expect(replayConfigCommand("replay.motion", "off").out[2]).toMatch(/^Motion: off/);
    for (const [k, v] of [
      ["replay.motion", "always"],
      ["replay.motionMaxMB", "0"],
      ["replay.motionMaxMB", "x"],
      ["replay.motionMaxMB", undefined],
    ] as const)
      expect(replayConfigCommand(k, v).code).toBe(1);
    expect(existsSync(join(home, "config.json"))).toBe(true);
  });
});
