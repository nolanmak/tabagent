// #176 RD12: the published recording format (docs/recording-format.md, docs/schemas/*.schema.json) matches what
// the bridge really writes. Recordings made through RecordingStore (the same code the daemon runs) are checked
// against the schemas with every object closed, so a field written but not documented fails here. The e2e
// run-tagged flow checks the same schemas against a recording made by the real extension.
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FRAME_SKIPS, MASKING_VERSION, MOTION_KINDS, NOT_RECORDED_REASONS, RECORDING_FORMAT_VERSION, RECORDING_ID, RUN_ID, RUN_LABEL_MAX, type MotionEvent, type RecordingStep } from "@tabagent/protocol";
import { recordingsCommand } from "../src/commands";
import { newRecordingId, RecordingStore } from "../src/recordings";
import { FRAME_NAME } from "../src/replay-player/player";
import { validate } from "./json-schema";

const DOCS = join(__dirname, "../../../docs");
const schema = (n: string) => JSON.parse(readFileSync(join(DOCS, "schemas", n), "utf8"));
const MANIFEST = schema("recording-manifest.schema.json");
const STEP = schema("recording-step.schema.json");
const LIST = schema("recording-list.schema.json");
const MOTION = schema("recording-motion.schema.json");

/** #173: one event of every kind, with every field the recorder writes. */
const MOTION_EVENTS = (t0: number): MotionEvent[] => [
  { ts: t0 + 1, k: "f", url: "https://shop.example/cart", w: 1280, h: 720, sx: 0, sy: 40, doc: { i: 1, t: 9, c: [{ i: 2, t: 1, n: "html" }] } },
  { ts: t0 + 2, k: "m", c: [{ p: 2, c: [3, { i: 4, t: 3, x: "hi" }] }], a: [{ id: 2, a: { lang: "en" } }], x: [{ id: 4, v: "hello" }], ss: [{ id: 3, hash: "1x-abc" }] },
  { ts: t0 + 2, k: "c", hash: "1x-abc", css: "body{margin:0}", url: "https://cdn.example/site.css" },
  { ts: t0 + 2, k: "c", skip: "size", url: "https://cdn.example/huge.css" },
  { ts: t0 + 2, k: "r", url: "https://cdn.example/a.png", hash: "8-png", mime: "image/png", data: "iVBORw0KGgo=" },
  { ts: t0 + 2, k: "r", url: "https://cdn.example/copy.png", hash: "8-png" },
  { ts: t0 + 3, k: "i", id: 5, v: "•••" },
  { ts: t0 + 3, k: "i", id: 6, ch: true },
  { ts: t0 + 3, k: "i", id: 7, si: 2 },
  { ts: t0 + 4, k: "s", id: 1, x: 0, y: 120 },
  { ts: t0 + 5, k: "v", w: 1024, h: 700 },
  { ts: t0 + 6, k: "n", reason: "vault", url: "https://vault.example" },
  { ts: t0 + 7, k: "x", reason: "rate" },
];
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(tag)]).toString("base64");

/** A recording with every optional field the bridge can write. */
function realRecording(dir: string, over: { runId?: string; runLabel?: string; end?: boolean } = {}) {
  const s = new RecordingStore(dir);
  const recordingId = newRecordingId();
  const t0 = Date.parse("2026-11-28T18:00:00Z");
  s.start({ type: "recording.start", recordingId, sessionId: "rest:jarvis:turn-42", label: "jarvis", startedAt: t0, source: "config", maskingVersion: MASKING_VERSION, ...(over.runId ? { runId: over.runId } : {}), ...(over.runLabel ? { runLabel: over.runLabel } : {}) });
  const st = (o: Partial<RecordingStep>): RecordingStep => ({ type: "recording.step", recordingId, ts: t0 + 1000, tabId: 3, url: "https://shop.example/cart?token=x#y", tool: "act.click", outcome: "ok", ms: 20, ...o });
  s.step(st({ tool: "nav.goto", frame: jpeg("a") }));
  s.step(st({ tool: "page.snapshot", frame: jpeg("a") })); // dedupe: points at the first file
  s.step(st({ tool: "act.type", action: "type", frame: jpeg("b"), masks: 3 }));
  s.step(st({ tool: "page.text", frameSkipped: "read-only" }));
  s.step(st({ tool: "act.click", outcome: "error", errorCode: "REF_STALE", frameSkipped: "rate" }));
  s.step(st({ tool: "act.click", outcome: "denied" }));
  s.step(st({ tool: "nav.goto", url: "https://vault.example/x", notRecorded: "vault", frame: jpeg("placeholder") }));
  s.step(st({ tool: "act.click", notRecorded: "mask-failed", frame: jpeg("mf") }));
  s.step(st({ tool: "tabs", action: "list", tabId: null }));
  s.motion({ type: "recording.motion", recordingId, tabId: 3, events: MOTION_EVENTS(t0) });
  if (over.end !== false) s.stop({ type: "recording.stop", recordingId, endedAt: t0 + 60_000 });
  const info = s.list().find((r) => r.recordingId === recordingId)!;
  return {
    info,
    manifest: JSON.parse(readFileSync(join(info.dir, "manifest.json"), "utf8")),
    steps: readFileSync(join(info.dir, "steps.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)),
    motion: readdirSync(join(info.dir, "motion"))
      .sort()
      .flatMap((f) => gunzipSync(readFileSync(join(info.dir, "motion", f))).toString("utf8").trim().split("\n").map((l) => JSON.parse(l))),
  };
}

describe("docs/schemas match the files the bridge writes (RD12)", () => {
  it("manifest.json and every steps.jsonl line validate, closed, with and without a run id", () => {
    for (const over of [{ runId: "web:42", runLabel: "Book a table" }, {}, { runId: "ci:job_7", end: false }]) {
      const r = realRecording(mkdtempSync(join(tmpdir(), "tabagent-fmt-")), over);
      expect(validate(MANIFEST, r.manifest, { strict: true })).toEqual([]);
      expect(r.steps).toHaveLength(9);
      for (const line of r.steps) expect(validate(STEP, line, { strict: true })).toEqual([]);
      if (over.runId) expect(r.steps.every((l) => l.runId === over.runId)).toBe(true);
    }
  });

  it("#173 every motion line validates, closed, and the schema names every field the recorder writes", () => {
    const r = realRecording(mkdtempSync(join(tmpdir(), "tabagent-fmt-")));
    expect(r.motion).toHaveLength(MOTION_EVENTS(0).length);
    for (const line of r.motion) expect(validate(MOTION, line, { strict: true })).toEqual([]);
    const seen = new Set(r.motion.flatMap((l) => Object.keys(l)));
    for (const k of Object.keys(MOTION.properties)) expect(seen, `motion never wrote ${k}`).toContain(k);
    expect(MOTION.properties.k.enum).toEqual([...MOTION_KINDS]);
    expect(validate(MOTION, { ts: 1, tab: 1, k: "q" })[0]).toMatch(/not in/);
  });

  it("the manifest and the step schema together cover every optional field (so the strict check means something)", () => {
    const r = realRecording(mkdtempSync(join(tmpdir(), "tabagent-fmt-")), { runId: "web:42", runLabel: "L" });
    const seen = new Set(r.steps.flatMap((l) => Object.keys(l)));
    for (const k of Object.keys(STEP.properties)) expect(seen, `steps never wrote ${k}`).toContain(k);
    const reserved = new Set(["agent"]);
    for (const k of Object.keys(MANIFEST.properties)) if (!reserved.has(k)) expect(Object.keys(r.manifest), `manifest never wrote ${k}`).toContain(k);
  });

  it("`tabagent recordings list --json` validates, closed, including upload states", () => {
    const dir = mkdtempSync(join(tmpdir(), "tabagent-fmt-"));
    const a = realRecording(dir, { runId: "web:42", runLabel: "Book a table" });
    realRecording(dir, { end: false });
    const c = realRecording(dir, { runId: "web:42" });
    writeFileSync(join(a.info.dir, "upload.json"), JSON.stringify({ state: "uploaded", s3Uri: `s3://b/tabagent/runs/web:42/${a.info.recordingId}/`, bucket: "b", key: "k", at: "2026-11-28T18:05:00.000Z", bytes: 1 }));
    writeFileSync(join(c.info.dir, "upload.json"), JSON.stringify({ state: "failed", s3Uri: `s3://b/tabagent/runs/web:42/${c.info.recordingId}/`, at: "2026-11-28T18:05:00.000Z", error: "AccessDenied" }));
    const all = JSON.parse(recordingsCommand(["list"], { json: true }, { root: dir }).out[0]);
    expect(all).toHaveLength(3);
    expect(validate(LIST, all, { strict: true })).toEqual([]);
    const run = JSON.parse(recordingsCommand(["list"], { json: true, run: "web:42" }, { root: dir }).out[0]);
    expect(run.map((x: { id: string }) => x.id).sort()).toEqual([a.info.recordingId, c.info.recordingId].sort());
    expect(validate(LIST, run, { strict: true })).toEqual([]);
  });

  it("the checker rejects what the schemas forbid", () => {
    const r = realRecording(mkdtempSync(join(tmpdir(), "tabagent-fmt-")), { runId: "web:1" });
    const { formatVersion: _f, ...noVersion } = r.manifest;
    expect(validate(MANIFEST, noVersion)).toEqual(["$: missing formatVersion"]);
    expect(validate(MANIFEST, { ...r.manifest, formatVersion: 2 })[0]).toMatch(/formatVersion: expected 1/);
    expect(validate(MANIFEST, { ...r.manifest, runId: "a b" })[0]).toMatch(/runId: does not match/);
    expect(validate(MANIFEST, { ...r.manifest, startedAt: "yesterday" })[0]).toMatch(/not a date-time/);
    expect(validate(MANIFEST, { ...r.manifest, extra: 1 })).toEqual([]); // open for readers
    expect(validate(MANIFEST, { ...r.manifest, extra: 1 }, { strict: true })).toEqual(["$: unexpected property extra"]);
    expect(validate(STEP, { ...r.steps[0], frame: "../../etc/passwd" })[0]).toMatch(/frame: does not match/);
    expect(validate(STEP, { ...r.steps[0], tabId: "3" })[0]).toMatch(/tabId: type string/);
    expect(validate(STEP, { ...r.steps[0], outcome: "maybe" })[0]).toMatch(/outcome/);
    expect(validate(LIST, [{ upload: { state: "lost" } }]).some((e) => /oneOf/.test(e))).toBe(true);
  });

  it("the schemas use the protocol's own constants", () => {
    expect(MANIFEST.properties.formatVersion.const).toBe(RECORDING_FORMAT_VERSION);
    expect(new RegExp(MANIFEST.properties.recordingId.pattern).source).toBe(RECORDING_ID.source);
    expect(new RegExp(MANIFEST.properties.runId.pattern).source).toBe(RUN_ID.source);
    expect(STEP.properties.runId.pattern).toBe(MANIFEST.properties.runId.pattern);
    expect(LIST.items.properties.runId.pattern).toBe(MANIFEST.properties.runId.pattern);
    expect(MANIFEST.properties.runLabel.maxLength).toBe(RUN_LABEL_MAX);
    expect(STEP.properties.notRecorded.enum).toEqual([...NOT_RECORDED_REASONS]);
    expect([...STEP.properties.frameSkipped.enum].sort()).toEqual([...FRAME_SKIPS].sort());
    expect(new RegExp(STEP.properties.frame.pattern).source).toBe(FRAME_NAME.source);
  });

  it("docs/recording-format.md names every schema field and links every schema", () => {
    const doc = readFileSync(join(DOCS, "recording-format.md"), "utf8");
    for (const k of [...Object.keys(MANIFEST.properties), ...Object.keys(STEP.properties), ...Object.keys(LIST.items.properties)]) expect(doc, k).toContain(`\`${k}\``);
    for (const k of Object.keys(MOTION.properties)) expect(doc, k).toContain(`\`${k}\``);
    for (const f of ["recording-manifest.schema.json", "recording-step.schema.json", "recording-list.schema.json", "recording-motion.schema.json"]) expect(doc).toContain(`schemas/${f}`);
    expect(doc).toContain("TABAGENT_RUN_ID");
    expect(doc).toContain("x-tabagent-run");
  });
});
