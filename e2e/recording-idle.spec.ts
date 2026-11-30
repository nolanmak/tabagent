// #199 Recording lifecycle without session.end (docs/specs/session-replay.md RD7, RD12). A REST client tags
// each turn with x-tabagent-run and never ends its session:
//  - its recording closes after the idle window (a short test-only window here; the user setting is in
//    minutes) and, with replay.s3.auto on and a stub `aws` on PATH, uploads; the session stays open and its
//    next call starts a new recording under the same run;
//  - a new run id on the same session closes the open recording right away, so each run has its own.
// The bridge runs in this process so the stub `aws` on this process's PATH is the one auto-upload runs.
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { RecordingStore } from "../packages/bridge/src/recordings";
import { Harness } from "./harness";

const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const AWS_STUB = join(process.cwd(), "packages/bridge/test/fixtures/aws-stub.cjs");
const stubDir = mkdtempSync(join(tmpdir(), "tabagent-e2e-aws-idle-"));
const prevPath = process.env.PATH;

const run = test.extend<{}, { h: Harness }>({
  h: [
    async ({}, use) => {
      copyFileSync(AWS_STUB, join(stubDir, "aws"));
      chmodSync(join(stubDir, "aws"), 0o755);
      process.env.PATH = `${stubDir}:${prevPath}`;
      const h = new Harness({ inProcess: async () => ({}) });
      try {
        await h.start();
        await use(h);
      } finally {
        await h.stop();
        process.env.PATH = prevPath;
      }
    },
    { scope: "worker", timeout: 60_000 },
  ],
});
run.describe.configure({ mode: "serial" });

const store = (h: Harness) => new RecordingStore(join(h.home, "recordings"));
const ofRun = (h: Harness, runId: string) =>
  store(h)
    .list()
    .filter((r) => r.runId === runId)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.recordingId.localeCompare(b.recordingId));
const cli = (h: Harness, args: string[]) => execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env, TABAGENT_HOME: h.home } }).toString();
const audit = (h: Harness) =>
  readFileSync(join(h.home, "audit.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

/** One REST call on the "jarvis" session, tagged with a run id. Never calls /v1/session/end. */
async function call(h: Harness, runId: string, tool: string, params: Record<string, unknown>) {
  const r = await fetch(`http://127.0.0.1:${h.port}/v1/call/${tool}`, {
    method: "POST",
    headers: { authorization: `Bearer ${h.daemon.cfg.secret}`, "content-type": "application/json", "x-tabagent-session": "jarvis", "x-tabagent-run": runId },
    body: JSON.stringify({ params }),
  });
  const body = (await r.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body;
}

run("#199: a run-tagged REST flow that never ends its session gets a closed, uploaded recording after the idle window", async ({ h }) => {
  await h.trustFixtures();
  cli(h, ["config", "replay.record", "always"]);
  cli(h, ["config", "replay.s3.bucket", "e2e-replays"]);
  cli(h, ["config", "replay.s3.auto", "on"]);
  // Test-only: a 3-second window (config file only; `tabagent config` takes whole minutes).
  const cfgPath = join(h.home, "config.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  writeFileSync(cfgPath, JSON.stringify({ ...cfg, replay: { ...cfg.replay, idleCloseSeconds: 3 } }));
  // Any authenticated request re-reads config.json and pushes recording.config to the extension.
  await fetch(`http://127.0.0.1:${h.port}/v1/status`, { headers: { authorization: `Bearer ${h.daemon.cfg.secret}` } });

  const RUN = "web:turn_idle-1";
  await call(h, RUN, "nav.goto", { url: `${h.A}/recording.html?idle=1` });
  await call(h, RUN, "page.text", {});
  await expect.poll(() => ofRun(h, RUN)[0]?.stepCount ?? 0).toBe(2);
  expect(ofRun(h, RUN)[0].endedAt).toBeUndefined();

  // No more calls: the extension closes it after ~3 s, and replay.s3.auto uploads it.
  await expect.poll(() => ofRun(h, RUN)[0]?.endedAt ?? "", { timeout: 15_000 }).not.toBe("");
  const first = ofRun(h, RUN)[0];
  const upload = join(first.dir, "upload.json");
  await expect.poll(() => (existsSync(upload) ? JSON.parse(readFileSync(upload, "utf8")).state : ""), { timeout: 15_000 }).toBe("uploaded");
  expect(JSON.parse(readFileSync(upload, "utf8")).s3Uri).toBe(`s3://e2e-replays/tabagent/runs/${RUN}/${first.recordingId}/`);
  expect(existsSync(join(stubDir, "s3", "e2e-replays", "tabagent", "runs", RUN, first.recordingId, "manifest.json"))).toBe(true);
  expect(audit(h).find((e) => e.event === "recording.stopped" && e.data?.recordingId === first.recordingId)?.data.reason).toBe("idle");

  // The session stayed open: its next call starts a new recording under the same run.
  await call(h, RUN, "page.text", {});
  await expect.poll(() => ofRun(h, RUN).length).toBe(2);
  const again = ofRun(h, RUN)[1];
  expect(again.recordingId).not.toBe(first.recordingId);
  expect(again.sessionId).toBe(first.sessionId);
  expect(again.endedAt).toBeUndefined();
});

run("#199: a second run id on the same session closes the first run's recording when the second starts", async ({ h }) => {
  const A = "web:turn_idle-1";
  const B = "web:turn_idle-2";
  // The previous test left run A's second recording open; keep it active, then move straight to run B.
  await call(h, A, "page.text", {});
  const openA = ofRun(h, A).at(-1)!;
  expect(openA.endedAt).toBeUndefined();
  await call(h, B, "nav.goto", { url: `${h.A}/recording.html?idle=2` });
  await expect.poll(() => ofRun(h, B).length).toBe(1);
  const b = ofRun(h, B)[0];
  // Closed by the run change, not by the 3 s idle sweep: it ended before run B's recording started.
  await expect.poll(() => store(h).get(openA.recordingId)?.manifest.endedAt ?? "").not.toBe("");
  const endedA = store(h).get(openA.recordingId)!.manifest.endedAt!;
  expect(Date.parse(endedA)).toBeLessThanOrEqual(Date.parse(b.startedAt));
  expect(audit(h).find((e) => e.event === "recording.stopped" && e.data?.recordingId === openA.recordingId)?.data.reason).toBe("run-change");
  expect(b.sessionId).toBe(openA.sessionId);
  expect(b.endedAt).toBeUndefined();
  expect(store(h).get(b.recordingId)!.steps.map((s) => s.runId)).toEqual([B]);
  // Each run has its own recordings: every one of A's is closed now, and B has one.
  expect(ofRun(h, A).length).toBeGreaterThanOrEqual(2);
  expect(ofRun(h, A).every((r) => !!r.endedAt)).toBe(true);
  // And B's closes on idle too.
  await expect.poll(() => ofRun(h, B)[0]?.endedAt ?? "", { timeout: 15_000 }).not.toBe("");
});

// #203: every call that completes while its session records writes a step, even when its frame capture
// cannot finish. A fresh run-tagged REST session whose first call is nav.goto to a page that loads slowly
// (3 s server delay) and then keeps its main thread busy, so the capture stalls past the router's hook
// cut-off; the client ends the session right after the call answers. The recording still starts with the
// nav.goto step (no frame, and why), written before the stop.
run("#203: a slow first nav.goto whose capture stalls still gets its step before the session ends", async ({ h }) => {
  await h.trustFixtures();
  cli(h, ["config", "replay.record", "always"]);
  await fetch(`http://127.0.0.1:${h.port}/v1/status`, { headers: { authorization: `Bearer ${h.daemon.cfg.secret}` } });
  const RUN = "web:turn_lost-step";
  const headers = { authorization: `Bearer ${h.daemon.cfg.secret}`, "content-type": "application/json", "x-tabagent-session": "jarvis-lost-step", "x-tabagent-run": RUN };
  const r = await fetch(`http://127.0.0.1:${h.port}/v1/call/nav.goto`, { method: "POST", headers, body: JSON.stringify({ params: { url: `${h.A}/slow/recording-slow.html?ms=3000&busy=7000` } }) });
  const body = (await r.json()) as any;
  expect(body.ok, JSON.stringify(body)).toBe(true);
  const end = await fetch(`http://127.0.0.1:${h.port}/v1/session/end`, { method: "POST", headers, body: "{}" });
  expect(end.status).toBe(200);

  await expect.poll(() => ofRun(h, RUN)[0]?.endedAt ?? "", { timeout: 20_000 }).not.toBe("");
  const rec = ofRun(h, RUN);
  expect(rec).toHaveLength(1);
  const steps = store(h).get(rec[0].recordingId)!.steps;
  expect(steps.map((s) => s.tool)).toEqual(["nav.goto"]);
  expect(steps[0]).toMatchObject({ outcome: "ok", url: `${h.A}/slow/recording-slow.html`, runId: RUN });
  // The capture could not finish in its budget: the step says so instead of carrying a picture.
  expect(steps[0].frame).toBeUndefined();
  expect(steps[0].frameSkipped).toBe("capture-failed");
  expect(audit(h).find((e) => e.event === "recording.stopped" && e.data?.recordingId === rec[0].recordingId)?.data.steps).toBe(1);
});
