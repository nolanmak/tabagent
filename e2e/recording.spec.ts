// #171 Session recording, steps mode (docs/specs/session-replay.md R1 exit): recording off writes nothing;
// recording on writes steps.jsonl and masked frames; password, card and data-tabagent-mask boxes are opaque
// in the JPEG (pixel test); a denylisted page gets a placeholder; the panel toggle, the badge and the
// bridge's replay.record work; agents cannot turn recording on; `tabagent recordings prune` deletes old ones.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { RecordingStore } from "../packages/bridge/src/recordings";
import { MASK_RGB } from "../packages/extension/src/pure/recording";
import { test, expect, Harness } from "./fixture";
import { imageProbe, near } from "./pixels";

test.describe.configure({ mode: "serial" });

const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const MAGENTA = [255, 0, 255] as const;
const PLACEHOLDER_GREY = [229, 231, 235] as const;

const store = (h: Harness) => new RecordingStore(join(h.home, "recordings"));
const recordingsOf = (h: Harness, label: string) => store(h).list().filter((r) => r.sessionLabel === label);
const cli = (h: Harness, args: string[]) => execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env, TABAGENT_HOME: h.home } }).toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setRecordSessions(h: Harness, on: boolean) {
  await h.sw.evaluate(async (v) => (globalThis as any).__tabagent.updateSettings({ recordSessions: v }), on);
}

/** The agent's tab as a Playwright page (to read where the fixture's fields are). */
function agentPage(h: Harness, marker: string): Page {
  const p = h.ctx.pages().find((x) => x.url().includes(marker));
  if (!p) throw new Error(`no page with ${marker}`);
  return p;
}

async function frameData(h: Harness, label: string, frame: string): Promise<string> {
  const rec = recordingsOf(h, label)[0];
  return `data:image/jpeg;base64,${readFileSync(join(rec.dir, frame)).toString("base64")}`;
}

test.afterAll(async ({ h }) => {
  await setRecordSessions(h, false);
});

test("recording off (the default): an agent flow writes nothing", async ({ h }) => {
  await h.trustFixtures();
  // Specs in one worker share a harness and its TABAGENT_HOME: recordings of earlier specs may be there already.
  const before = store(h).list().map((r) => r.recordingId);
  const c = await h.mcp({ label: "rec-off" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?off=1` });
  const snap = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /button "Change background"/) });
  await h.ok(c, "session.end");
  await sleep(300);
  expect(recordingsOf(h, "rec-off")).toEqual([]);
  expect(store(h).list().map((r) => r.recordingId)).toEqual(before);
  await c.close();
});

test("agents cannot turn recording on (settings.change is refused with a hint)", async ({ h }) => {
  const c = await h.mcp({ label: "rec-agent" });
  for (const key of ["recordSessions", "recording", "replay"]) {
    const r = await h.call(c, "settings.change", { changes: { [key]: true } });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("PERMISSION_DENIED");
    expect(r.text).toContain("side panel");
  }
  expect((await h.sw.evaluate(async () => (await (globalThis as any).__tabagent.getSettings()).recordSessions))).toBe(false);
  await c.close();
});

test("recording on: steps.jsonl and frames are written, and secret fields are opaque in the JPEG", async ({ h }) => {
  await h.trustFixtures();
  await setRecordSessions(h, true);
  const c = await h.mcp({ label: "rec-on" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?token=SECRET-TOKEN#frag` });
  const snap = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Note"/), text: "hello" });
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Password"/), text: "hunter2-typed" });
  await h.ok(c, "page.text");
  await sleep(700); // past the 2-per-second cap, so the last action surely gets a frame
  await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /button "Change background"/) });
  await h.ok(c, "session.end");

  await expect.poll(() => recordingsOf(h, "rec-on")[0]?.stepCount ?? 0).toBe(6);
  await expect.poll(() => !!store(h).get(recordingsOf(h, "rec-on")[0].recordingId)?.manifest.endedAt).toBe(true);
  const rec = store(h).get(recordingsOf(h, "rec-on")[0].recordingId)!;
  expect(rec.manifest).toMatchObject({ formatVersion: 1, sessionLabel: "rec-on", source: "setting", modes: ["steps"], maskingVersion: 1, maskFailed: false });
  const tools = rec.steps.map((s) => s.tool);
  expect(tools).toEqual(["nav.goto", "page.snapshot", "act.type", "act.type", "page.text", "act.click"]);
  // RD4: no query string or fragment anywhere.
  for (const s of rec.steps.filter((x) => x.tabId != null)) expect(s.url).toBe(`${h.A}/recording.html`);
  const all = readdirSync(rec.info.dir, { recursive: true }).map(String);
  const text = readFileSync(join(rec.info.dir, "steps.jsonl"), "utf8") + readFileSync(join(rec.info.dir, "manifest.json"), "utf8");
  expect(text).not.toContain("SECRET-TOKEN");
  expect(text).not.toContain("hunter2");
  expect(rec.steps.find((s) => s.tool === "page.text")).toMatchObject({ frameSkipped: "read-only" });
  expect(rec.steps.find((s) => s.tool === "page.text")!.frame).toBeUndefined();
  const click = rec.steps.find((s) => s.tool === "act.click")!;
  expect(click.frame).toMatch(/^frames\/\d{6}\.jpg$/);
  expect(all).toContain(click.frame!.replace("/", "/"));
  expect(click.masks).toBeGreaterThanOrEqual(3);

  // Pixel test: where the fields are on the page, scaled to the JPEG.
  const page = agentPage(h, "token=SECRET-TOKEN");
  const geo = await page.evaluate(() => {
    const r = (id: string) => {
      const b = document.getElementById(id)!.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2, right: b.right, top: b.top };
    };
    return { vw: innerWidth, pw: r("pw"), card: r("card"), secret: r("secret"), note: r("note"), control: r("control"), closed: r("closedhost") };
  });
  const img = await frameData(h, "rec-on", click.frame!);
  const probe0 = await imageProbe(page, img, [[0, 0]]);
  expect(probe0.width).toBeLessThanOrEqual(1280);
  const k = probe0.width / geo.vw;
  const at = (p: { x: number; y: number }): [number, number] => [Math.round(p.x * k), Math.round(p.y * k)];
  const { pixels } = await imageProbe(page, img, [at(geo.pw), at(geo.card), at(geo.secret), at(geo.control), at({ x: geo.note.right - 6, y: geo.note.top + 6 }), at(geo.closed)]);
  const [pw, card, secret, control, note, closed] = pixels;
  expect(near(pw, MASK_RGB), `password field pixel ${pw}`).toBe(true);
  expect(near(card, MASK_RGB), `card field pixel ${card}`).toBe(true);
  expect(near(secret, MASK_RGB), `data-tabagent-mask pixel ${secret}`).toBe(true);
  expect(near(closed, MASK_RGB), `closed shadow root password pixel ${closed}`).toBe(true);
  // The capture is real: unmasked parts keep their colour.
  expect(near(control, MAGENTA, 40), `control swatch pixel ${control}`).toBe(true);
  expect(near(note, MAGENTA, 40), `plain field pixel ${note}`).toBe(true);
  await c.close();
});

test("OT2: capturing a masked frame changes nothing a page script can see (no DOM mutation, no layout shift)", async ({ h }) => {
  await h.trustFixtures();
  await setRecordSessions(h, true);
  const c = await h.mcp({ label: "rec-ot2" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?ot2=1` });
  const page = agentPage(h, "ot2=1");
  await sleep(700);
  const probe = () => page.evaluate(() => ({ mut: (window as any).__mut as number, shift: (window as any).__shift as number }));
  const before = await probe();
  await h.ok(c, "page.snapshot");
  // The step is written only once the capture finished, so probing after it lands covers the whole capture.
  await expect.poll(() => recordingsOf(h, "rec-ot2")[0]?.stepCount ?? 0).toBe(2);
  const after = await probe();
  const snap = store(h).get(recordingsOf(h, "rec-ot2")[0].recordingId)!.steps[1];
  expect(snap.tool).toBe("page.snapshot");
  expect(snap.frame).toBeDefined();
  expect(snap.masks).toBeGreaterThanOrEqual(3);
  expect(after).toEqual(before);
  await c.close();
});

test("iframes: a password field inside a frame (also a CSS-scaled one) is masked, and a denied-origin frame is covered whole", async ({ h }) => {
  await h.setPolicies({ [h.A]: "full", [h.B]: "deny" }, { devAllowSensitive: true, paused: false });
  await setRecordSessions(h, true);
  try {
    const c = await h.mcp({ label: "rec-frames" });
    await h.ok(c, "nav.goto", { url: `${h.A}/recording-frames.html?cross=${encodeURIComponent(h.B)}` });
    await h.ok(c, "nav.wait", { for: "networkidle" });
    const page = agentPage(h, "recording-frames.html");
    await page.frameLocator("#same").locator("#fpw").waitFor();
    await page.frameLocator("#scaled").locator("#fpw").waitFor();
    await sleep(700);
    await h.ok(c, "page.snapshot");
    await expect.poll(() => recordingsOf(h, "rec-frames")[0]?.stepCount ?? 0).toBeGreaterThanOrEqual(3);
    const snap = store(h).get(recordingsOf(h, "rec-frames")[0].recordingId)!.steps.filter((s) => s.tool === "page.snapshot").at(-1)!;
    expect(snap.frame).toBeDefined();
    const geo = await page.evaluate(() => {
      const r = (el: Element) => {
        const b = el.getBoundingClientRect();
        return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
      };
      const same = document.getElementById("same") as HTMLIFrameElement;
      const scaled = document.getElementById("scaled") as HTMLIFrameElement;
      const sb = scaled.getBoundingClientRect();
      const k = sb.width / scaled.offsetWidth;
      const inner = r(scaled.contentDocument!.getElementById("fpw")!);
      return { vw: innerWidth, cross: r(document.getElementById("cross")!), framePw: r(same.contentDocument!.getElementById("fpw")!), sameBox: same.getBoundingClientRect().toJSON(), scaledPw: { x: sb.left + inner.x * k, y: sb.top + inner.y * k } };
    });
    const pw = { x: geo.framePw.x + geo.sameBox.left, y: geo.framePw.y + geo.sameBox.top };
    const img = await frameData(h, "rec-frames", snap.frame!);
    const k = (await imageProbe(page, img, [[0, 0]])).width / geo.vw;
    const { pixels } = await imageProbe(page, img, [
      [Math.round(pw.x * k), Math.round(pw.y * k)],
      [Math.round(geo.cross.x * k), Math.round(geo.cross.y * k)],
      [Math.round(geo.scaledPw.x * k), Math.round(geo.scaledPw.y * k)],
    ]);
    expect(near(pixels[2], MASK_RGB), `scaled frame password pixel ${pixels[2]}`).toBe(true);
    expect(near(pixels[0], MASK_RGB), `frame password pixel ${pixels[0]}`).toBe(true);
    expect(near(pixels[1], MASK_RGB), `denied frame pixel ${pixels[1]}`).toBe(true);
    await c.close();
  } finally {
    await h.trustFixtures();
  }
});

test("a denylisted page gets a placeholder frame and only its origin is kept", async ({ h }) => {
  await h.trustFixtures();
  await setRecordSessions(h, true);
  const before = await h.sw.evaluate(async () => (await (globalThis as any).__tabagent.getSettings()).denylist);
  await h.sw.evaluate(async (d) => (globalThis as any).__tabagent.updateSettings({ denylist: [...d, "127.0.0.1"] }), before);
  try {
    const c = await h.mcp({ label: "rec-deny" });
    await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?deny=1&cross=${encodeURIComponent(h.B)}` });
    const snap = await h.ok(c, "page.snapshot");
    await sleep(700);
    await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /link "Go to the other site"/) });
    await expect.poll(() => recordingsOf(h, "rec-deny")[0]?.stepCount ?? 0).toBeGreaterThanOrEqual(3);
    const rec = store(h).get(recordingsOf(h, "rec-deny")[0].recordingId)!;
    const click = rec.steps.find((s) => s.tool === "act.click")!;
    expect(click.notRecorded).toBe("denylisted");
    // Only the origin of a page that is never recorded (no path).
    expect(click.url).toBe(h.B);
    const page = h.ctx.pages()[0];
    const { pixels } = await imageProbe(page, await frameData(h, "rec-deny", click.frame!), [[4, 4]]);
    expect(near(pixels[0], PLACEHOLDER_GREY, 12), `placeholder pixel ${pixels[0]}`).toBe(true);
    await c.close();
  } finally {
    await h.sw.evaluate(async (d) => (globalThis as any).__tabagent.updateSettings({ denylist: d }), before);
  }
});

test("the panel's per-session Record button: red dot, REC badge, and switching it off stops the recording", async ({ h }) => {
  await h.trustFixtures();
  await setRecordSessions(h, false);
  const c = await h.mcp({ label: "rec-toggle" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?toggle=1` });
  expect(recordingsOf(h, "rec-toggle")).toEqual([]);
  const panel = await h.openPanel();
  try {
    await Harness.openSection(panel, "sessions");
    const row = panel.locator("li.session", { has: panel.locator(".session-label", { hasText: "rec-toggle" }) });
    const btn = row.locator("button[data-record]");
    await expect(btn).toHaveAttribute("aria-pressed", "false");
    await btn.click();
    await expect(btn).toHaveAttribute("aria-pressed", "true");
    await expect(row.locator(".rec-dot")).toBeVisible();
    await expect.poll(async () => (await h.sw.evaluate(() => (globalThis as any).__tabagent.badge())).text).toBe("REC");
    await h.ok(c, "page.snapshot");
    await expect.poll(() => recordingsOf(h, "rec-toggle")[0]?.stepCount ?? 0).toBe(1);
    expect(store(h).get(recordingsOf(h, "rec-toggle")[0].recordingId)!.manifest.source).toBe("session");
    await btn.click();
    await expect(btn).toHaveAttribute("aria-pressed", "false");
    await expect(row.locator(".rec-dot")).toHaveCount(0);
    await expect.poll(() => !!recordingsOf(h, "rec-toggle")[0]?.endedAt).toBe(true);
    await expect.poll(async () => (await h.sw.evaluate(() => (globalThis as any).__tabagent.badge())).text).not.toBe("REC");
    await h.ok(c, "page.snapshot");
    await sleep(300);
    expect(recordingsOf(h, "rec-toggle")).toHaveLength(1);
    expect(recordingsOf(h, "rec-toggle")[0].stepCount).toBe(1);
  } finally {
    await panel.close();
    await c.close();
  }
});

test("bridge replay.record always records without the panel; `tabagent recordings prune` deletes old recordings", async ({ h }) => {
  await h.trustFixtures();
  await setRecordSessions(h, false);
  expect(cli(h, ["config", "replay.record", "always"])).toContain("Recording: always");
  try {
    const c = await h.mcp({ label: "rec-always" });
    await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?always=1` });
    // The bridge re-reads its config every few seconds and tells the extension.
    await expect
      .poll(
        async () => {
          await h.ok(c, "page.snapshot");
          return recordingsOf(h, "rec-always").length;
        },
        { timeout: 20_000, intervals: [1000] },
      )
      .toBe(1);
    expect(store(h).get(recordingsOf(h, "rec-always")[0].recordingId)!.manifest.source).toBe("config");
    await h.ok(c, "session.end");
    await c.close();
  } finally {
    cli(h, ["config", "replay.record", "off"]);
  }
  await expect.poll(() => !!recordingsOf(h, "rec-always")[0]?.endedAt).toBe(true);

  // Make one recording 30 days old; the default retention is 14 days.
  const old = recordingsOf(h, "rec-always")[0];
  const mp = join(old.dir, "manifest.json");
  const m = JSON.parse(readFileSync(mp, "utf8"));
  const past = new Date(Date.now() - 30 * 86_400_000).toISOString();
  writeFileSync(mp, JSON.stringify({ ...m, startedAt: past, endedAt: past }));
  const before = store(h).list().length;
  const dry = JSON.parse(cli(h, ["recordings", "prune", "--dry-run", "--json"]));
  expect(dry.deleted).toEqual([old.recordingId]);
  expect(store(h).list()).toHaveLength(before);
  const pruned = JSON.parse(cli(h, ["recordings", "prune", "--json"]));
  expect(pruned.deleted).toEqual([old.recordingId]);
  expect(store(h).list()).toHaveLength(before - 1);
  const listed = JSON.parse(cli(h, ["recordings", "list", "--json"]));
  expect(listed.map((r: any) => r.id)).not.toContain(old.recordingId);
});

// #176 RD12 exit: a run-tagged agent flow produces a recording listed under that run, its files match the
// published schemas, and (with R4) it uploads under runs/<runId>/.
const RUN = "web:e2e_turn-176";
const SCHEMAS = join(process.cwd(), "docs/schemas");
const AWS_STUB = join(process.cwd(), "packages/bridge/test/fixtures/aws-stub.cjs");

test("RD12: a run-tagged flow (TABAGENT_RUN_ID) is listed under its run, and its files match docs/schemas", async ({ h }) => {
  await h.trustFixtures();
  await setRecordSessions(h, true);
  try {
    const c = await h.mcp({ label: "rec-run", env: { TABAGENT_RUN_ID: RUN, TABAGENT_RUN_LABEL: "Café turn ☕" } });
    await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?run=1` });
    const snap = await h.ok(c, "page.snapshot");
    await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Password"/), text: "hunter2-run" });
    await h.ok(c, "page.text");
    await h.ok(c, "session.end");
    await c.close();
    // An untagged session in the same bridge stays out of the run.
    const other = await h.mcp({ label: "rec-norun" });
    await h.ok(other, "nav.goto", { url: `${h.A}/recording.html?norun=1` });
    await h.ok(other, "session.end");
    await other.close();
  } finally {
    await setRecordSessions(h, false);
  }
  await expect.poll(() => recordingsOf(h, "rec-run")[0]?.endedAt ?? "").not.toBe("");
  await expect.poll(() => recordingsOf(h, "rec-norun")[0]?.stepCount ?? 0).toBe(1);

  const listed = JSON.parse(cli(h, ["recordings", "list", "--run", RUN, "--json"]));
  expect(listed).toHaveLength(1);
  const r = listed[0];
  expect(r).toMatchObject({ runId: RUN, runLabel: "Café turn ☕", sessionLabel: "rec-run", modes: ["steps"], steps: 4, upload: null, formatVersion: 1 });
  expect(r.dir).toBe(recordingsOf(h, "rec-run")[0].dir);
  const all = JSON.parse(cli(h, ["recordings", "list", "--json"]));
  expect(all.find((x: any) => x.sessionLabel === "rec-norun").runId).toBeUndefined();

  const rec = store(h).get(r.id)!;
  expect(rec.manifest).toMatchObject({ runId: RUN, runLabel: "Café turn ☕" });
  expect(rec.steps.map((s) => s.runId)).toEqual([RUN, RUN, RUN, RUN]);
  const { validate } = await import("../packages/bridge/test/json-schema");
  const schema = (n: string) => JSON.parse(readFileSync(join(SCHEMAS, n), "utf8"));
  expect(validate(schema("recording-manifest.schema.json"), JSON.parse(readFileSync(join(r.dir, "manifest.json"), "utf8")), { strict: true })).toEqual([]);
  for (const l of readFileSync(join(r.dir, "steps.jsonl"), "utf8").trim().split("\n")) expect(validate(schema("recording-step.schema.json"), JSON.parse(l), { strict: true })).toEqual([]);
  expect(validate(schema("recording-list.schema.json"), all, { strict: true })).toEqual([]);
  expect(readFileSync(join(r.dir, "steps.jsonl"), "utf8")).not.toContain("hunter2");

  // A bad run id never starts an untagged session silently.
  let stderr = "";
  try {
    execFileSync(process.execPath, [CLI, "nav.goto", "--json", `{"url":"${h.A}/recording.html"}`], { env: { ...process.env, TABAGENT_HOME: h.home, TABAGENT_RUN_ID: "not a run id" }, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    stderr = String((e as { stderr?: Buffer }).stderr ?? "");
  }
  expect(stderr).toMatch(/BAD_REQUEST: TABAGENT_RUN_ID/);
});

test("RD12: the run-tagged recording uploads under <prefix>/runs/<runId>/ (stub aws, needs R4)", async ({ h }) => {
  test.skip(!existsSync(AWS_STUB), "R4 (#174) S3 upload is not on this branch yet");
  const r = JSON.parse(cli(h, ["recordings", "list", "--run", RUN, "--json"]))[0];
  const stubDir = mkdtempSync(join(tmpdir(), "tabagent-e2e-aws-"));
  copyFileSync(AWS_STUB, join(stubDir, "aws"));
  chmodSync(join(stubDir, "aws"), 0o755);
  const env = { ...process.env, TABAGENT_HOME: h.home, PATH: `${stubDir}:${process.env.PATH}` };
  execFileSync(process.execPath, [CLI, "config", "replay.s3.bucket", "e2e-replays"], { env });
  try {
    execFileSync(process.execPath, [CLI, "recordings", "upload", r.id], { env });
    const key = join(stubDir, "s3", "e2e-replays", "tabagent", "runs", RUN, r.id);
    for (const f of ["manifest.json", "steps.jsonl"]) expect(existsSync(join(key, f))).toBe(true);
    const after = JSON.parse(execFileSync(process.execPath, [CLI, "recordings", "list", "--run", RUN, "--json"], { env }).toString())[0];
    expect(after.upload).toMatchObject({ state: "uploaded", s3Uri: `s3://e2e-replays/tabagent/runs/${RUN}/${r.id}/` });
  } finally {
    // The harness home is shared by the worker: later specs expect no bucket (and must never reach a real aws).
    execFileSync(process.execPath, [CLI, "config", "replay.s3.bucket", "off"], { env });
  }
});
