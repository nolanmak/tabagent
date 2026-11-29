// #172 Replay page (docs/specs/session-replay.md R2 exit): record a fixture flow with recording on, open
// replay.html, step through the list, scrub, play at 4x, jump by action and by keyboard, open at a step and by
// session; the Sessions row links to it; the panel's Recordings list opens and deletes it; no horizontal
// overflow in the 320 px panel or a narrow replay window. Reads go through the paired socket only.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { RecordingStore } from "../packages/bridge/src/recordings";
import { DEV_EXTENSION_ID } from "../packages/protocol/src/index";
import { test, expect, Harness } from "./fixture";

test.describe.configure({ mode: "serial" });

const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const REPLAY = `chrome-extension://${DEV_EXTENSION_ID}/replay.html`;
const store = (h: Harness) => new RecordingStore(join(h.home, "recordings"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setRecordSessions(h: Harness, on: boolean) {
  await h.sw.evaluate(async (v) => (globalThis as any).__tabagent.updateSettings({ recordSessions: v }), on);
}

async function noHorizontalScroll(p: Page) {
  const { scrollWidth, clientWidth } = await p.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

const current = (p: Page) => p.locator("#steps .rp-step.current");

let recordingId = "";

test.afterAll(async ({ h }) => {
  await setRecordSessions(h, false);
});

test("record a fixture flow, then open, step, scrub, play and jump in the Replay page", async ({ h }) => {
  await h.trustFixtures();
  await setRecordSessions(h, true);
  const c = await h.mcp({ label: "replay-e2e" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?replay=1` });
  const snap = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Note"/), text: "hello" });
  await h.ok(c, "page.text");
  await sleep(700); // past the 2-per-second frame cap
  await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /button "Change background"/) });

  // While recording: the Sessions row links to the session's replay.
  const panel = await h.openPanel();
  await panel.setViewportSize({ width: 320, height: 900 });
  const row = panel.locator("#sessions li.session", { hasText: "replay-e2e" });
  await expect(row.locator("a.rec-replay")).toBeVisible({ timeout: 10_000 });
  expect(await row.locator("a.rec-replay").getAttribute("href")).toMatch(/^replay\.html\?session=/);
  await noHorizontalScroll(panel);

  await h.ok(c, "session.end");
  await c.close();
  await expect.poll(() => store(h).list().find((r) => r.sessionLabel === "replay-e2e")?.endedAt ?? "", { timeout: 10_000 }).not.toBe("");
  const rec = store(h).list().find((r) => r.sessionLabel === "replay-e2e")!;
  recordingId = rec.recordingId;
  expect(rec.stepCount).toBe(5);

  const p = await h.ctx.newPage();
  await p.setViewportSize({ width: 1200, height: 800 });
  await p.goto(`${REPLAY}?recording=${recordingId}`);
  await expect(p.locator("#title")).toHaveText("replay-e2e");
  const steps = p.locator("#steps .rp-step");
  await expect(steps).toHaveCount(5);
  await expect(steps.locator(".rp-title")).toHaveText(["Go to page", "Snapshot", "Type", "Read text", "Click"]);
  await expect(p.locator("#meta")).toContainText("5 steps");
  // Opens on step 1 with its picture, fetched through the worker (a data URL, never a file or http URL).
  await expect(current(p)).toHaveAttribute("data-seq", "1");
  await expect.poll(async () => (await p.locator("#frame").getAttribute("src")) ?? "").toMatch(/^data:image\/jpeg;base64,/);
  await expect(p.locator("#caption")).toContainText("Step 1 · Go to page");
  await noHorizontalScroll(p);

  // Click a read-only step: no picture of its own, so the tab's last picture shows, dimmed, with why.
  await steps.nth(3).click();
  await expect(current(p)).toHaveAttribute("data-seq", "4");
  await expect(p.locator("#caption")).toContainText("No picture for read-only steps; showing step");
  await expect(p.locator("#frameBox")).toHaveClass(/stale/);
  expect(new URL(p.url()).searchParams.get("step")).toBe("4");

  // Keyboard: ← / → step, Shift+→ jumps to the next action, Home / End.
  await p.keyboard.press("ArrowLeft");
  await expect(current(p)).toHaveAttribute("data-seq", "3");
  await p.keyboard.press("ArrowRight");
  await expect(current(p)).toHaveAttribute("data-seq", "4");
  await p.keyboard.press("Home");
  await expect(current(p)).toHaveAttribute("data-seq", "1");
  await p.keyboard.press("Shift+ArrowRight");
  await expect(current(p)).toHaveAttribute("data-seq", "2");
  await p.locator("#nextAction").click();
  await expect(current(p)).toHaveAttribute("data-seq", "3");
  await p.locator("#nextAction").click();
  await expect(current(p)).toHaveAttribute("data-seq", "5");
  await expect(p.locator("#nextAction")).toBeDisabled();
  await p.locator("#prevAction").click();
  await expect(current(p)).toHaveAttribute("data-seq", "3");
  await p.locator("#prevStep").click();
  await expect(current(p)).toHaveAttribute("data-seq", "2");
  await p.locator("#nextStep").click();
  await expect(current(p)).toHaveAttribute("data-seq", "3");

  // Scrub: the start shows step 1, the end shows the last step.
  const scrub = async (where: "min" | "max") =>
    p.locator("#scrubber").evaluate((el: HTMLInputElement, w) => {
      el.value = w === "min" ? el.min : el.max;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }, where);
  await scrub("max");
  await expect(current(p)).toHaveAttribute("data-seq", "5");
  await scrub("min");
  await expect(current(p)).toHaveAttribute("data-seq", "1");

  // Play at 4x (Space) runs to the end and stops.
  await p.locator("#speedBtn").click();
  await p.locator("#speedBtn").click();
  await expect(p.locator("#speedBtn")).toHaveText("4×");
  await p.keyboard.press(" ");
  await expect(p.locator("#playBtn")).toHaveAttribute("aria-pressed", "true");
  await expect(current(p)).toHaveAttribute("data-seq", "5", { timeout: 10_000 });
  await expect(p.locator("#playBtn")).toHaveAttribute("aria-pressed", "false", { timeout: 10_000 });
  await p.locator("#speedBtn").click();
  await expect(p.locator("#speedBtn")).toHaveText("1×");

  // Narrow window: steps stack under the frame, nothing scrolls sideways.
  await p.setViewportSize({ width: 360, height: 780 });
  await noHorizontalScroll(p);
  await expect(p.locator("#frame")).toBeVisible();
  await p.close();
  await panel.close();
});

test("open at a step, open a session's newest recording, and an unknown recording", async ({ h }) => {
  const p = await h.ctx.newPage();
  await p.goto(`${REPLAY}?recording=${recordingId}&step=3`);
  await expect(current(p)).toHaveAttribute("data-seq", "3");
  await expect(p.locator("#caption")).toContainText("Step 3 · Type");

  const sessionId = store(h).get(recordingId)!.manifest.sessionId;
  await p.goto(`${REPLAY}?session=${encodeURIComponent(sessionId)}`);
  await expect(p.locator("#title")).toHaveText("replay-e2e");
  await expect.poll(() => new URL(p.url()).searchParams.get("recording")).toBe(recordingId);

  await p.goto(`${REPLAY}?recording=r-00000000deadbeef`);
  await expect(p.locator("#notice")).toContainText("deleted");
  await expect(p.locator("#controls")).toBeHidden();
  // Upload to S3 (#174): the bridge advertises recording.upload; with no bucket configured (or no AWS CLI)
  // the refusal shows inline, and nothing was forced.
  await p.goto(`${REPLAY}?recording=${recordingId}`);
  await expect(p.locator("#steps .rp-step")).toHaveCount(5);
  expect(await h.sw.evaluate(() => (globalThis as any).__tabagent.bridgeFeatures())).toContain("recording.upload");
  await expect(p.locator("#uploadBtn")).toBeVisible();
  // The worker's harness home is shared with earlier specs; make sure no bucket is set whatever ran before.
  execFileSync(process.execPath, [CLI, "config", "replay.s3.bucket", "off"], { env: { ...process.env, TABAGENT_HOME: h.home } });
  await p.locator("#uploadBtn").click();
  await expect(p.locator("#uploadNote")).toContainText(/Upload failed \((BAD_REQUEST|UNSUPPORTED)\)/, { timeout: 20_000 });
  await expect(p.locator("#uploadNote")).toHaveClass(/err/);
  await expect(p.locator("#uploadBtn")).toHaveText("Upload to S3");
  await noHorizontalScroll(p);
  await p.close();
});

test("the panel's Recordings list opens a replay and deletes a recording (two clicks)", async ({ h }) => {
  const panel = await h.openPanel();
  await panel.setViewportSize({ width: 320, height: 900 });
  const box = panel.locator("#recordingsBox");
  await expect(box).toBeVisible();
  await box.locator("summary").click();
  const item = panel.locator(`#recordings li.recording[data-recording="${recordingId}"]`);
  await expect(item).toBeVisible({ timeout: 10_000 });
  await expect(panel.locator("#recordings .rec-session").first()).toBeVisible();
  await expect(item.locator(".rec-meta")).toContainText("5 steps");
  await noHorizontalScroll(panel);

  const [replay] = await Promise.all([h.ctx.waitForEvent("page", (pg) => pg.url().startsWith(REPLAY)), item.locator("a.rec-open").click()]);
  await expect(replay.locator("#steps .rp-step")).toHaveCount(5);
  await replay.close();

  await item.locator("button[data-rec-delete]").click();
  await expect(item.locator("button[data-confirm]")).toHaveText("Delete?");
  await item.locator("button[data-confirm]").click();
  await expect(panel.locator("#recordingsNotice")).toHaveText("Recording deleted.");
  await expect(item).toHaveCount(0);
  expect(store(h).list().find((r) => r.recordingId === recordingId)).toBeUndefined();
  await panel.close();
});

// #187: a run-tagged recording (TABAGENT_RUN_LABEL / TABAGENT_RUN_ID) is titled by its run label, with the
// session label under it and the run id in the meta line, on the Replay page and in the Recordings list; a
// long label and id never scroll the 320 px panel or a narrow replay window sideways.
test("a run-tagged recording shows its run label and run id on the Replay page and in the Recordings list", async ({ h }) => {
  const RUN_ID = `web:qa-${"0123456789abcdef".repeat(7)}`;
  const RUN_LABEL = `Replay QA ${"long label ".repeat(12)}`.trim();
  await h.trustFixtures();
  await setRecordSessions(h, true);
  let runRec = "";
  try {
    const c = await h.mcp({ label: "replay-run-e2e", env: { TABAGENT_RUN_ID: RUN_ID, TABAGENT_RUN_LABEL: RUN_LABEL } });
    await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?run187=1` });
    await h.ok(c, "page.snapshot");
    await h.ok(c, "session.end");
    await c.close();
    await expect.poll(() => store(h).list().find((r) => r.sessionLabel === "replay-run-e2e")?.endedAt ?? "", { timeout: 10_000 }).not.toBe("");
    const rec = store(h).list().find((r) => r.sessionLabel === "replay-run-e2e")!;
    expect(rec).toMatchObject({ runId: RUN_ID, runLabel: RUN_LABEL });
    runRec = rec.recordingId;
  } finally {
    await setRecordSessions(h, false);
  }

  const p = await h.ctx.newPage();
  await p.setViewportSize({ width: 1200, height: 800 });
  await p.goto(`${REPLAY}?recording=${runRec}`);
  await expect(p.locator("#title")).toHaveText(RUN_LABEL);
  await expect(p.locator("#subtitle")).toHaveText("replay-run-e2e");
  await expect(p.locator("#subtitle")).toBeVisible();
  const run = p.locator("#meta .rp-run");
  await expect(run).toHaveAttribute("title", RUN_ID);
  await expect(run).toContainText("run web:qa-");
  await expect(run).toContainText("…");
  await expect(p.locator("#meta")).toContainText("2 steps");
  expect(await p.title()).toBe(`${RUN_LABEL} · Replay · TabAgent`);
  await noHorizontalScroll(p);
  await p.setViewportSize({ width: 360, height: 780 });
  await noHorizontalScroll(p);
  await expect(run).toBeVisible();
  await p.close();

  const panel = await h.openPanel();
  await panel.setViewportSize({ width: 320, height: 900 });
  const box = panel.locator("#recordingsBox");
  await expect(box).toBeVisible();
  if (!(await box.evaluate((d) => (d as HTMLDetailsElement).open))) await box.locator("summary").click();
  const item = panel.locator(`#recordings li.recording[data-recording="${runRec}"]`);
  await expect(item).toBeVisible({ timeout: 10_000 });
  await expect(item.locator(".rec-title")).toHaveText(RUN_LABEL);
  await expect(item.locator(".rec-run")).toHaveAttribute("title", RUN_ID);
  await expect(item.locator(".rec-run")).toContainText("run web:qa-");
  await expect(item.locator(".rec-meta")).toContainText("2 steps");
  await noHorizontalScroll(panel);
  await panel.close();
});
