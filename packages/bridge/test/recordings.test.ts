// #171 recording store (RD1, RD4, RD7), its daemon wiring (recording.* on the paired socket, replay.record
// pushed to the extension, audit events) and `tabagent recordings` / `tabagent config replay.*`.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MASKING_VERSION, RECORDING_FORMAT_VERSION, type RecordingStart, type RecordingStep } from "@tabagent/protocol";
import { loadConfig, saveConfig } from "../src/config";
import { configCommand, recordingsCommand, replayConfigCommand } from "../src/commands";
import type { Daemon } from "../src/daemon";
import { ACTIVE_GRACE_MS, idleCloseMsOf, newRecordingId, recordModeOf, RecordingStore, retentionOf, sessionDirName } from "../src/recordings";
import { FakeExt, okEnvelope, pairedExt, rest, startDaemon, tempHome } from "./helpers";

const DAY = 86_400_000;
/** The smallest byte string the store accepts as a JPEG, distinguished by a tag. */
const jpeg = (tag: string, pad = 0) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag), Buffer.alloc(pad)]).toString("base64");

function start(over: Partial<RecordingStart> = {}): RecordingStart {
  return { type: "recording.start", recordingId: newRecordingId(), sessionId: "mcp:local:42-abc", label: "agent", startedAt: Date.parse("2026-11-01T10:00:00Z"), source: "session", maskingVersion: MASKING_VERSION, ...over };
}
function step(recordingId: string, over: Partial<RecordingStep> = {}): RecordingStep {
  return { type: "recording.step", recordingId, ts: Date.parse("2026-11-01T10:00:01Z"), tabId: 7, url: "https://shop.example/cart?token=SECRET#x", tool: "act.click", outcome: "ok", ms: 40, ...over };
}
const root = () => mkdtempSync(join(tmpdir(), "tabagent-rec-"));
const lines = (dir: string) => readFileSync(join(dir, "steps.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("RecordingStore", () => {
  it("writes manifest.json, steps.jsonl and frames/ (RD4)", () => {
    const s = new RecordingStore(root());
    const st = start();
    s.start(st);
    s.step(step(st.recordingId, { frame: jpeg("one"), masks: 2 }));
    s.step(step(st.recordingId, { tool: "page.text", frame: undefined, frameSkipped: "read-only" }));
    const m = s.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: Date.parse("2026-11-01T10:05:00Z") })!;
    const info = s.list()[0];
    expect(info.dir).toBe(join(s.root, sessionDirName(st.sessionId), st.recordingId));
    expect(m).toMatchObject({ formatVersion: RECORDING_FORMAT_VERSION, recordingId: st.recordingId, sessionId: st.sessionId, sessionLabel: "agent", modes: ["steps"], maskingVersion: MASKING_VERSION, maskFailed: false, stepCount: 2, frameCount: 1, tabs: [7], startedAt: "2026-11-01T10:00:00.000Z", endedAt: "2026-11-01T10:05:00.000Z" });
    expect(JSON.parse(readFileSync(join(info.dir, "manifest.json"), "utf8"))).toEqual(m);
    const [a, b] = lines(info.dir);
    expect(a).toEqual({ seq: 1, ts: Date.parse("2026-11-01T10:00:01Z"), tabId: 7, url: "https://shop.example/cart", tool: "act.click", outcome: "ok", ms: 40, frame: "frames/000001.jpg", masks: 2 });
    expect(b).toMatchObject({ seq: 2, tool: "page.text", frameSkipped: "read-only" });
    expect(b.frame).toBeUndefined();
    expect(readFileSync(join(info.dir, "frames/000001.jpg"))).toEqual(Buffer.from(jpeg("one"), "base64"));
    expect(m.bytes.frames).toBe(Buffer.from(jpeg("one"), "base64").length);
    expect(m.bytes.total).toBe(m.bytes.frames + m.bytes.steps);
    // Private files: the recording can show personal data.
    if (process.platform !== "win32") {
      expect(statSync(info.dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(info.dir, "steps.jsonl")).mode & 0o777).toBe(0o600);
      expect(statSync(join(info.dir, "frames/000001.jpg")).mode & 0o777).toBe(0o600);
    }
  });

  it("successive identical frames of a tab point at one file (RD5 dedupe)", () => {
    const s = new RecordingStore(root());
    const st = start();
    s.start(st);
    s.step(step(st.recordingId, { frame: jpeg("same") }));
    s.step(step(st.recordingId, { frame: jpeg("same") }));
    s.step(step(st.recordingId, { frame: jpeg("same"), tabId: 8 }));
    s.step(step(st.recordingId, { frame: jpeg("new") }));
    const dir = s.list()[0].dir;
    expect(lines(dir).map((l) => l.frame)).toEqual(["frames/000001.jpg", "frames/000001.jpg", "frames/000003.jpg", "frames/000004.jpg"]);
    expect(existsSync(join(dir, "frames/000002.jpg"))).toBe(false);
    expect(s.list()[0].frameCount).toBe(3);
  });

  it("refuses frames that are not JPEG and keeps only the origin of a not-recorded page", () => {
    const s = new RecordingStore(root());
    const st = start();
    s.start(st);
    s.step(step(st.recordingId, { frame: Buffer.from("<svg>").toString("base64") }));
    s.step(step(st.recordingId, { url: "https://bank.example/accounts/123?x", notRecorded: "denylisted", frame: jpeg("placeholder") }));
    s.step(step(st.recordingId, { notRecorded: "mask-failed", frame: jpeg("placeholder2") }));
    const [a, b, c] = lines(s.list()[0].dir);
    expect(a.frameSkipped).toBe("capture-failed");
    expect(a.frame).toBeUndefined();
    expect(b).toMatchObject({ url: "https://bank.example", notRecorded: "denylisted", frame: "frames/000002.jpg" });
    expect(c).toMatchObject({ url: "https://shop.example", notRecorded: "mask-failed" });
    expect(s.list()[0].maskFailed).toBe(true);
  });

  it("ignores steps for unknown or ended recordings, and reopens one a restarted bridge left open", () => {
    const dir = root();
    const s = new RecordingStore(dir);
    expect(s.step(step("r-0000000000000000"))).toBeNull();
    const st = start();
    s.start(st);
    s.step(step(st.recordingId, { frame: jpeg("a") }));
    // A new bridge process: same disk, no memory.
    const s2 = new RecordingStore(dir);
    expect(s2.step(step(st.recordingId, { frame: jpeg("b") }))?.seq).toBe(2);
    expect(s2.active()).toEqual([st.recordingId]);
    s2.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: Date.now() });
    expect(new RecordingStore(dir).step(step(st.recordingId))).toBeNull();
    // A re-announced recording that is still open continues where it was.
    const st2 = start();
    s.start(st2);
    s.step(step(st2.recordingId));
    expect(new RecordingStore(dir).start(st2).stepCount).toBe(1);
  });

  it("reopening rebuilds counts from the journal, so a manifest that lags never makes a step overwrite a frame", () => {
    const dir = root();
    const s = new RecordingStore(dir);
    const st = start();
    s.start(st);
    s.step(step(st.recordingId, { frame: jpeg("one") }));
    const rec = s.list()[0];
    const manifestAfterOne = readFileSync(join(rec.dir, "manifest.json"), "utf8");
    s.step(step(st.recordingId, { frame: jpeg("two") }));
    // The bridge died after appending step 2 but before saving its manifest, mid-way through a third line.
    writeFileSync(join(rec.dir, "manifest.json"), manifestAfterOne);
    appendFileSync(join(rec.dir, "steps.jsonl"), '{"seq":3,"ts":');
    const s2 = new RecordingStore(dir);
    expect(s2.step(step(st.recordingId, { frame: jpeg("three") }))?.seq).toBe(3);
    expect(readFileSync(join(rec.dir, "frames/000002.jpg"))).toEqual(Buffer.from(jpeg("two"), "base64"));
    expect(readFileSync(join(rec.dir, "frames/000003.jpg"))).toEqual(Buffer.from(jpeg("three"), "base64"));
    const parsed = s2.get(st.recordingId)!;
    expect(parsed.steps.map((l) => l.seq)).toEqual([1, 2, 3]);
    expect(parsed.manifest).toMatchObject({ stepCount: 3, frameCount: 3 });
  });

  it("a recording deleted by another process stops taking steps", () => {
    const dir = root();
    const s = new RecordingStore(dir);
    const st = start();
    s.start(st);
    s.step(step(st.recordingId));
    expect(new RecordingStore(dir).delete(st.recordingId)).toBe(true);
    expect(s.step(step(st.recordingId))).toBeNull();
    expect(s.active()).toEqual([]);
    expect(existsSync(join(dir, sessionDirName(st.sessionId)))).toBe(false);
  });

  it("stores the run id (RD12) on the manifest and every step line", () => {
    const s = new RecordingStore(root());
    const st = start({ runId: "web:turn_1" });
    s.start(st);
    s.step(step(st.recordingId));
    expect(s.list()[0].runId).toBe("web:turn_1");
    expect(lines(s.list()[0].dir)[0].runId).toBe("web:turn_1");
  });

  it("get() and delete()", () => {
    const s = new RecordingStore(root());
    const st = start();
    s.start(st);
    s.step(step(st.recordingId));
    expect(s.get(st.recordingId)?.steps).toHaveLength(1);
    expect(s.get("r-ffffffffffffffff")).toBeNull();
    expect(s.delete("../../etc")).toBe(false);
    expect(s.delete(st.recordingId)).toBe(true);
    expect(s.list()).toEqual([]);
    expect(existsSync(join(s.root, sessionDirName(st.sessionId)))).toBe(false);
    expect(s.delete(st.recordingId)).toBe(false);
  });

  it("sessionDirName is path-safe and unique per session id", () => {
    expect(sessionDirName("mcp:local:42")).toMatch(/^mcp_local_42-[0-9a-f]{8}$/);
    expect(sessionDirName("../..")).not.toContain("/");
    expect(sessionDirName("../..").startsWith(".")).toBe(false);
    expect(sessionDirName("a:b")).not.toBe(sessionDirName("a_b"));
  });
});

describe("retention (RD7)", () => {
  function seeded(now: number) {
    const s = new RecordingStore(root(), () => now);
    const ids: string[] = [];
    for (const [daysAgo, pad] of [
      [20, 10],
      [10, 3000],
      [5, 3000],
      [1, 3000],
    ] as const) {
      const st = start({ startedAt: now - daysAgo * DAY });
      ids.push(st.recordingId);
      s.start(st);
      s.step(step(st.recordingId, { frame: jpeg(`d${daysAgo}`, pad) }));
      s.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: now - daysAgo * DAY + 1000 });
    }
    return { s, ids };
  }

  it("deletes recordings older than the age limit first, then the oldest until under the size cap", () => {
    const now = Date.parse("2026-11-28T00:00:00Z");
    const { s, ids } = seeded(now);
    const one = s.list().find((r) => r.recordingId === ids[3])!.bytes;
    const r = s.prune({ maxAgeMs: 14 * DAY, maxBytes: one * 2 + 100 });
    expect(r.deleted.map((x) => x.recordingId)).toEqual([ids[0], ids[1]]);
    expect(s.list().map((x) => x.recordingId).sort()).toEqual([ids[2], ids[3]].sort());
    expect(r.totalBytes).toBeLessThanOrEqual(one * 2 + 100);
  });

  it("--dry-run deletes nothing; a recording being written is never pruned", () => {
    const now = Date.parse("2026-11-28T00:00:00Z");
    const { s, ids } = seeded(now);
    expect(s.prune({ maxAgeMs: DAY / 2, maxBytes: 1 }, { dryRun: true }).deleted).toHaveLength(4);
    expect(s.list()).toHaveLength(4);
    const live = start({ startedAt: now - 30 * DAY });
    s.start(live);
    s.prune({ maxAgeMs: DAY / 2, maxBytes: 1 });
    expect(s.list().map((x) => x.recordingId)).toEqual([live.recordingId]);
    expect(ids).not.toContain(live.recordingId);
  });

  it("another process (the CLI) never prunes a recording that is being written, but does prune an abandoned one", () => {
    const dir = root();
    const writer = new RecordingStore(dir);
    const live = start({ startedAt: Date.now() - 30 * DAY });
    writer.start(live);
    writer.step(step(live.recordingId, { frame: jpeg("live", 2000) }));
    const cli = new RecordingStore(dir);
    expect(cli.prune({ maxAgeMs: DAY, maxBytes: 1 }).deleted).toEqual([]);
    // Two hours of silence and no recording.stop: the extension went away.
    const later = new RecordingStore(dir, () => Date.now() + ACTIVE_GRACE_MS + 60_000);
    expect(later.prune({ maxAgeMs: DAY, maxBytes: 1 }).deleted.map((x) => x.recordingId)).toEqual([live.recordingId]);
  });

  it("retentionOf / recordModeOf read the config with defaults", () => {
    expect(retentionOf({})).toEqual({ maxAgeMs: 14 * DAY, maxBytes: 2 * 1024 ** 3 });
    expect(retentionOf({ replay: { retentionDays: 3, maxGB: 0.5 } })).toEqual({ maxAgeMs: 3 * DAY, maxBytes: 0.5 * 1024 ** 3 });
    expect(retentionOf({ replay: { retentionDays: -1, maxGB: Number.NaN } })).toEqual({ maxAgeMs: 14 * DAY, maxBytes: 2 * 1024 ** 3 });
    expect(recordModeOf({})).toBe("off");
    expect(recordModeOf({ replay: { record: "always" } })).toBe("always");
    expect(recordModeOf({ replay: { record: "yes" as never } })).toBe("off");
  });
});

describe("daemon wiring", () => {
  let d: Daemon | undefined;
  afterEach(async () => {
    await d?.stop();
    d = undefined;
  });

  it("advertises recording, writes recording.* from the paired extension and audits start/stop without content", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["files.resolve", "recording"]);
    expect(e.msgs.find((m) => m.type === "welcome").features).toContain("recording");
    expect((await e.next("recording.config")).record).toBe("off");
    const st = start();
    e.send(st);
    e.send(step(st.recordingId, { frame: jpeg("x") }));
    e.send({ type: "recording.stop", recordingId: st.recordingId, endedAt: st.startedAt + 5000 });
    await new Promise((res) => setTimeout(res, 150));
    const rec = r.d.recordings.get(st.recordingId)!;
    expect(rec.manifest.endedAt).toBeDefined();
    expect(rec.steps[0].frame).toBe("frames/000001.jpg");
    expect(rec.info.dir.startsWith(join(r.home, "recordings"))).toBe(true);
    const audit = readFileSync(join(r.home, "audit.jsonl"), "utf8");
    expect(audit).toContain('"event":"recording.started"');
    expect(audit).toContain('"event":"recording.stopped"');
    expect(audit).not.toContain("SECRET");
    expect(audit).not.toContain(jpeg("x"));
    e.close();
  });

  it("an extension without the feature gets no recording.config; replay.record always is pushed when config changes", async () => {
    const r = await startDaemon();
    d = r.d;
    const plain = await pairedExt(r.d);
    await new Promise((res) => setTimeout(res, 50));
    expect(plain.msgs.some((m) => m.type === "recording.config")).toBe(false);
    plain.close();
    await new Promise((res) => setTimeout(res, 50));
    const e = new FakeExt(r.d.port);
    expect((await e.hello({ secret: r.cfg.secret, features: ["recording"] })).type).toBe("welcome");
    expect((await e.next("recording.config")).record).toBe("off");
    const cfg = loadConfig();
    cfg.replay = { record: "always" };
    saveConfig(cfg);
    // Any authenticated request re-reads config.json (the 5 s timer does it too).
    await fetch(`${r.base}/v1/status`, { headers: { authorization: `Bearer ${cfg.secret}` } });
    expect((await e.next("recording.config")).record).toBe("always");
    e.close();
  });

  it("RD12: a REST caller's x-tabagent-run tags its session's recording; bad run ids are refused; session end forgets it", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["recording"]);
    const sessions: string[] = [];
    e.onCommand = (m) => {
      sessions.push(m.session.id);
      return okEnvelope({ tabs: [] }, "tabs");
    };
    const H = { "x-tabagent-session": "turn-1", "x-tabagent-run": "web:turn-1", "x-tabagent-run-label": encodeURIComponent("Café run") };
    expect((await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, H)).status).toBe(200);
    const sid = sessions[0];
    expect(r.d.runIdFor(sid)).toEqual({ runId: "web:turn-1", runLabel: "Café run" });

    const st = start({ sessionId: sid });
    e.send(st);
    e.send(step(st.recordingId));
    // A run id the extension sends itself wins over the bridge's.
    const own = start({ sessionId: sid, runId: "ext:own" });
    e.send(own);
    await expect.poll(() => r.d.recordings.get(own.recordingId)).not.toBeNull();
    const rec = r.d.recordings.get(st.recordingId)!;
    expect(rec.manifest).toMatchObject({ runId: "web:turn-1", runLabel: "Café run" });
    expect(rec.steps[0].runId).toBe("web:turn-1");
    expect(r.d.recordings.get(own.recordingId)!.manifest.runId).toBe("ext:own");
    expect(readFileSync(join(r.home, "audit.jsonl"), "utf8")).toContain('"runId":"web:turn-1"');

    // A later run on the same session replaces the tag (for its next recording).
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { ...H, "x-tabagent-run": "web:turn-2", "x-tabagent-run-label": "" });
    expect(r.d.runIdFor(sid)).toEqual({ runId: "web:turn-2" });
    // No header leaves the tag alone; an untagged session has none.
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { "x-tabagent-session": "turn-1" });
    expect(r.d.runIdFor(sid)).toEqual({ runId: "web:turn-2" });
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { "x-tabagent-session": "other" });
    expect(r.d.runIdFor(sessions.at(-1)!)).toEqual({});

    for (const bad of ["a b", "web/1", "x".repeat(129)]) {
      const res = await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { ...H, "x-tabagent-run": bad });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("BAD_REQUEST");
      expect(res.body.error.message).toMatch(/x-tabagent-run/);
    }
    expect((await rest(r.base, "/mcp", r.cfg.secret, { jsonrpc: "2.0", id: 1, method: "initialize" }, { "x-tabagent-run": "bad id" })).status).toBe(400);

    expect((await rest(r.base, "/v1/session/end", r.cfg.secret, {}, { "x-tabagent-session": "turn-1" })).status).toBe(200);
    expect(r.d.runIdFor(sid)).toEqual({});
    e.close();
  });

  it("RD12: an MCP-over-HTTP client's x-tabagent-run tags its session", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["recording"]);
    const sessions: string[] = [];
    e.onCommand = (m) => {
      sessions.push(m.session.id);
      return okEnvelope({ tabs: [] }, "tabs");
    };
    const t = new StreamableHTTPClientTransport(new URL(`${r.base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${r.cfg.secret}`, "x-tabagent-run": "ci:job-7" } } });
    const c = new Client({ name: "ci", version: "1" });
    await c.connect(t);
    await c.callTool({ name: "tabs", arguments: { action: "list" } });
    expect(r.d.runIdFor(sessions[0])).toEqual({ runId: "ci:job-7" });
    await c.close();
    e.close();
  });

  it("#199 RD12: a new run id on a session closes its open recording before the command; same run, no close", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["recording", "recording.close"]);
    const sessions: string[] = [];
    e.onCommand = (m) => {
      sessions.push(m.session.id);
      return okEnvelope({ tabs: [] }, "tabs");
    };
    const H = { "x-tabagent-session": "jarvis", "x-tabagent-run": "web:turn-1" };
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, H);
    const sid = sessions[0];
    const first = start({ sessionId: sid, startedAt: Date.now() });
    e.send(first);
    await new Promise((res) => setTimeout(res, 100));
    expect(r.d.recordings.get(first.recordingId)!.manifest.runId).toBe("web:turn-1");

    // Same run: nothing is closed.
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, H);
    expect(e.msgs.some((m) => m.type === "recording.close")).toBe(false);

    // The next run: recording.close reaches the extension before that run's command.
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { ...H, "x-tabagent-run": "web:turn-2" });
    expect(await e.next("recording.close")).toMatchObject({ type: "recording.close", sessionId: sid, reason: "run-change" });
    const close = e.msgs.findIndex((m) => m.type === "recording.close");
    const cmds = e.msgs.map((m, i) => (m.type === "command" ? i : -1)).filter((i) => i >= 0);
    expect(cmds.filter((i) => i > close)).toHaveLength(1);
    // Asked once per recording, even while the extension has not stopped it yet.
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { ...H, "x-tabagent-run": "web:turn-3" });
    expect(e.msgs.filter((m) => m.type === "recording.close")).toHaveLength(1);

    // The extension closes it (reason audited) and the new run's recording is tagged with the new run id.
    e.send({ type: "recording.stop", recordingId: first.recordingId, endedAt: first.startedAt + 1000, reason: "run-change" });
    const second = start({ sessionId: sid, startedAt: Date.now() });
    e.send(second);
    await new Promise((res) => setTimeout(res, 100));
    expect(r.d.recordings.get(first.recordingId)!.manifest.endedAt).toBeDefined();
    expect(r.d.recordings.get(second.recordingId)!.manifest.runId).toBe("web:turn-3");
    expect(readFileSync(join(r.home, "audit.jsonl"), "utf8")).toMatch(/"event":"recording.stopped".*"reason":"run-change"/);

    // An untagged recording is closed when the session's first run id arrives.
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { "x-tabagent-session": "later" });
    const later = sessions.at(-1)!;
    e.send(start({ sessionId: later }));
    await new Promise((res) => setTimeout(res, 100));
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { "x-tabagent-session": "later", "x-tabagent-run": "web:turn-9" });
    expect(await e.next("recording.close", (m) => m.sessionId === later)).toMatchObject({ reason: "run-change" });
    e.close();
  });

  it("#199: an extension without recording.close is never sent one", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["recording"]);
    const sessions: string[] = [];
    e.onCommand = (m) => {
      sessions.push(m.session.id);
      return okEnvelope({ tabs: [] }, "tabs");
    };
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { "x-tabagent-session": "s", "x-tabagent-run": "web:a" });
    e.send(start({ sessionId: sessions[0] }));
    await new Promise((res) => setTimeout(res, 100));
    await rest(r.base, "/v1/tabs", r.cfg.secret, { action: "list" }, { "x-tabagent-session": "s", "x-tabagent-run": "web:b" });
    await new Promise((res) => setTimeout(res, 50));
    expect(e.msgs.some((m) => m.type === "recording.close")).toBe(false);
    e.close();
  });

  it("#199 RD7: recording.config carries the idle window (default 2 minutes) and pushes changes", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["recording"]);
    expect((await e.next("recording.config")).idleCloseMs).toBe(120_000);
    const auth = { headers: { authorization: `Bearer ${r.cfg.secret}` } };
    expect(replayConfigCommand("replay.idleCloseMinutes", "5").code).toBe(0);
    await fetch(`${r.base}/v1/status`, auth);
    expect((await e.next("recording.config")).idleCloseMs).toBe(300_000);
    // The test-only seconds override (config file only).
    const cfg = loadConfig();
    cfg.replay = { ...cfg.replay, idleCloseSeconds: 3 };
    saveConfig(cfg);
    await fetch(`${r.base}/v1/status`, auth);
    expect((await e.next("recording.config")).idleCloseMs).toBe(3000);
    e.close();
  });

  it("ignores malformed recording messages", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["recording"]);
    e.send({ type: "recording.start", recordingId: "../../escape", sessionId: "s", label: "x", startedAt: 1, source: "session", maskingVersion: 1 });
    e.send({ type: "recording.step", recordingId: "r-0123456789abcdef" });
    await new Promise((res) => setTimeout(res, 100));
    expect(r.d.recordings.list()).toEqual([]);
    expect(existsSync(join(r.home, "escape"))).toBe(false);
    e.close();
  });
});

describe("tabagent recordings / config replay.*", () => {
  it("list, show, delete and prune", () => {
    tempHome();
    const dir = root();
    const s = new RecordingStore(dir);
    const st = start({ startedAt: Date.now() - 30 * DAY, runId: "web:1" });
    s.start(st);
    s.step(step(st.recordingId, { frame: jpeg("f") }));
    s.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: Date.now() - 30 * DAY + 1 });
    const st2 = start({ startedAt: Date.now() - DAY });
    s.start(st2);
    s.step(step(st2.recordingId, { notRecorded: "vault", url: "https://mail.google.com/x" }));
    s.stop({ type: "recording.stop", recordingId: st2.recordingId, endedAt: Date.now() - DAY + 1 });

    const list = recordingsCommand([], {}, { root: dir });
    expect(list.code).toBe(0);
    expect(list.out).toHaveLength(2);
    expect(list.out[0]).toContain(st2.recordingId);
    const json = recordingsCommand(["list"], { json: true, run: "web:1" }, { root: dir });
    expect(json.out).toHaveLength(1);
    const arr = JSON.parse(json.out[0]);
    expect(arr.map((r: { id: string }) => r.id)).toEqual([st.recordingId]);
    expect(arr[0]).toMatchObject({ runId: "web:1", steps: 1, frames: 1, upload: null, formatVersion: 1, dir: expect.stringContaining(st.recordingId) });
    expect(recordingsCommand(["list"], { session: "nope" }, { root: dir }).out[0]).toMatch(/No recordings/);

    const show = recordingsCommand(["show", st2.recordingId], {}, { root: dir });
    expect(show.out.join("\n")).toContain("not recorded: vault");
    expect(show.out.join("\n")).toContain("https://mail.google.com");
    expect(show.out.join("\n")).not.toContain("/x");
    expect(JSON.parse(recordingsCommand(["show", st.recordingId], { json: true }, { root: dir }).out[0]).steps).toHaveLength(1);
    expect(recordingsCommand(["show", "r-ffffffffffffffff"], {}, { root: dir }).code).toBe(1);
    expect(recordingsCommand(["show"], {}, { root: dir }).code).toBe(1);

    const dry = recordingsCommand(["prune"], { "dry-run": true, json: true }, { root: dir });
    expect(JSON.parse(dry.out[0])).toMatchObject({ dryRun: true, deleted: [st.recordingId] });
    expect(new RecordingStore(dir).list()).toHaveLength(2);
    expect(recordingsCommand(["prune"], {}, { root: dir }).out.at(-1)).toMatch(/^Deleted 1 recording /);
    expect(new RecordingStore(dir).list()).toHaveLength(1);

    expect(recordingsCommand(["delete", st2.recordingId], {}, { root: dir }).out[0]).toBe(`Deleted ${st2.recordingId}.`);
    expect(recordingsCommand(["delete", st2.recordingId], {}, { root: dir }).code).toBe(1);
    expect(recordingsCommand(["delete"], {}, { root: dir }).code).toBe(1);
    expect(recordingsCommand(["frobnicate"], {}, { root: dir }).code).toBe(1);
    expect(recordingsCommand([], {}, { root: dir }).out[0]).toMatch(/No recordings/);
  });

  it("list --json is one array in the RD12 shape, with run label, upload state and every recording of a run", () => {
    tempHome();
    const dir = root();
    const s = new RecordingStore(dir);
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) {
      const st = start({ startedAt: Date.now() - (i + 1) * 60_000, runId: i < 22 ? "web:turn-9" : undefined, runLabel: "Book a table", sessionId: `mcp:local:${i}` });
      s.start(st);
      s.step(step(st.recordingId, { frame: jpeg(`f${i}`) }));
      if (i > 0) s.stop({ type: "recording.stop", recordingId: st.recordingId, endedAt: st.startedAt + 1000 });
      ids.push(st.recordingId);
    }
    // R4's upload record next to manifest.json.
    const uploaded = s.list().find((r) => r.recordingId === ids[1])!;
    writeFileSync(join(uploaded.dir, "upload.json"), JSON.stringify({ state: "uploaded", s3Uri: "s3://b/tabagent/runs/web:turn-9/" + ids[1] + "/", bucket: "b", key: "k", at: "2026-11-28T10:00:00.000Z", bytes: 10 }));
    const failed = s.list().find((r) => r.recordingId === ids[2])!;
    writeFileSync(join(failed.dir, "upload.json"), JSON.stringify({ state: "failed", at: "2026-11-28T10:00:00.000Z", error: "denied" }));
    const junk = s.list().find((r) => r.recordingId === ids[3])!;
    writeFileSync(join(junk.dir, "upload.json"), "{not json");

    const run = JSON.parse(recordingsCommand(["list"], { run: "web:turn-9", json: true }, { root: dir }).out[0]);
    expect(run).toHaveLength(22); // a run is never cut at the human default of 20
    expect(run.map((r: { id: string }) => r.id)).toEqual(ids.slice(0, 22));
    const [live, up, fail2, bad] = run;
    expect(Object.keys(live).sort()).toEqual(["bytes", "dir", "formatVersion", "frames", "id", "maskFailed", "modes", "runId", "runLabel", "sessionId", "sessionLabel", "startedAt", "steps", "upload"].sort());
    expect(live).toMatchObject({ runId: "web:turn-9", runLabel: "Book a table", modes: ["steps"], steps: 1, frames: 1, maskFailed: false, upload: null, formatVersion: 1 });
    expect(live.endedAt).toBeUndefined();
    expect(typeof live.bytes).toBe("number");
    expect(up.endedAt).toMatch(/Z$/);
    expect(up.upload).toEqual({ state: "uploaded", s3Uri: `s3://b/tabagent/runs/web:turn-9/${ids[1]}/`, at: "2026-11-28T10:00:00.000Z" });
    expect(fail2.upload).toEqual({ state: "failed", at: "2026-11-28T10:00:00.000Z" });
    expect(bad.upload).toBeNull();

    expect(JSON.parse(recordingsCommand(["list"], { json: true }, { root: dir }).out[0])).toHaveLength(25);
    expect(JSON.parse(recordingsCommand(["list"], { json: true, n: "2" }, { root: dir }).out[0])).toHaveLength(2);
    expect(recordingsCommand(["list"], {}, { root: dir }).out).toHaveLength(20);
    expect(JSON.parse(recordingsCommand(["list"], { json: true, run: "web:none" }, { root: dir }).out[0])).toEqual([]);
    expect(JSON.parse(recordingsCommand(["list"], { json: true, session: "mcp:local:24" }, { root: dir }).out[0]).map((r: { runId?: string }) => r.runId)).toEqual([undefined]);
    // A malformed run id is an error, not an empty list.
    expect(recordingsCommand(["list"], { run: "../x", json: true }, { root: dir })).toMatchObject({ code: 1 });
    expect(recordingsCommand(["list"], { run: true }, { root: dir })).toMatchObject({ code: 1 });
  });

  it("a run label without a run id is not stored", () => {
    const s = new RecordingStore(root());
    const m = s.start(start({ runLabel: "orphan" }));
    expect(m.runLabel).toBeUndefined();
    expect(m.runId).toBeUndefined();
  });

  it("config replay.record / retentionDays / maxGB", () => {
    const home = tempHome();
    expect(configCommand(["replay.record", "always"]).out[0]).toMatch(/Recording: always/);
    expect(loadConfig().replay).toEqual({ record: "always" });
    expect(replayConfigCommand("replay.retentionDays", "3").out[1]).toBe("Retention: 3 days or 2.00 GB, whichever comes first.");
    expect(replayConfigCommand("replay.maxGB", "0.5").out[1]).toBe("Retention: 3 days or 512.0 MB, whichever comes first.");
    expect(replayConfigCommand("replay.maxGB", "default").code).toBe(0);
    expect(replayConfigCommand("replay.retentionDays", "default").code).toBe(0);
    expect(replayConfigCommand("replay.record", "off").out[0]).toMatch(/off unless/);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).replay).toEqual({ record: "off" });
    for (const [k, v] of [
      ["replay.record", "sometimes"],
      ["replay.retentionDays", "0"],
      ["replay.retentionDays", "1.5"],
      ["replay.maxGB", "0"],
      ["replay.maxGB", undefined],
      ["replay.unknown", "1"],
    ] as const)
      expect(replayConfigCommand(k, v).code).toBe(1);
  });

  it("#199 config replay.idleCloseMinutes <1-60>|default, and idleCloseMsOf", () => {
    const home = tempHome();
    const out = replayConfigCommand("replay.idleCloseMinutes", "10");
    expect(out.code).toBe(0);
    expect(out.out.join("\n")).toMatch(/Idle close: a recording closes after 10 minutes without a tool call/);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).replay).toEqual({ idleCloseMinutes: 10 });
    expect(replayConfigCommand("replay.idleCloseMinutes", "default").out.join("\n")).toMatch(/after 2 minutes/);
    expect(loadConfig().replay).toEqual({});
    for (const v of ["0", "61", "1.5", "abc", undefined]) {
      const bad = replayConfigCommand("replay.idleCloseMinutes", v);
      expect(bad.code).toBe(1);
      expect(bad.err.join("\n")).toContain("replay.idleCloseMinutes <1-60>|default");
    }
    // The setting the user can't type (seconds) is only for tests, and both are bounded.
    expect(idleCloseMsOf({})).toBe(120_000);
    expect(idleCloseMsOf({ replay: { idleCloseMinutes: 1 } })).toBe(60_000);
    expect(idleCloseMsOf({ replay: { idleCloseMinutes: 60 } })).toBe(3_600_000);
    expect(idleCloseMsOf({ replay: { idleCloseMinutes: 0 } })).toBe(120_000);
    expect(idleCloseMsOf({ replay: { idleCloseMinutes: 61 } })).toBe(120_000);
    expect(idleCloseMsOf({ replay: { idleCloseMinutes: 5, idleCloseSeconds: 3 } })).toBe(3000);
    expect(idleCloseMsOf({ replay: { idleCloseSeconds: 0.5 } })).toBe(120_000);
    expect(idleCloseMsOf({ replay: { idleCloseSeconds: 4000 } })).toBe(120_000);
  });
});
