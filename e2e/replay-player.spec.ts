// #176 RD12 exit: the built player bundle (packages/bridge/dist/replay-player/replay-player.js) renders a fixture
// recording on a bare HTML page with no other assets, reading presigned-style URLs from a fake S3 origin, under
// a strict CSP. No extension and no bridge: this is what a dashboard such as Jarvis does.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, expect, test, type Browser, type Page } from "@playwright/test";
import { MASKING_VERSION } from "../packages/protocol/src/index";
import { newRecordingId, RecordingStore } from "../packages/bridge/src/recordings";
import { imageProbe, near } from "./pixels";

const BUNDLE = join(process.cwd(), "packages/bridge/dist/replay-player/replay-player.js");
const DASH = "https://dash.example";
const S3 = "https://replays.s3.example";
const RED = [220, 30, 30] as const;
const BLUE = [30, 60, 220] as const;

let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch({ channel: "chromium" });
});
test.afterAll(async () => {
  await browser?.close();
});

/** A real JPEG of a solid colour (Chromium encodes it). */
async function jpegOf(page: Page, rgb: readonly [number, number, number]): Promise<string> {
  await page.setContent(`<body style="margin:0;background:rgb(${rgb.join(",")})"></body>`);
  return (await page.screenshot({ type: "jpeg", quality: 90 })).toString("base64");
}

/** A fixture recording written by the bridge's own store: two frames, a read-only step, a hostile URL. */
async function fixture(page: Page) {
  const root = mkdtempSync(join(tmpdir(), "tabagent-player-"));
  const s = new RecordingStore(root);
  const recordingId = newRecordingId();
  const t0 = Date.parse("2026-11-28T18:00:00Z");
  s.start({ type: "recording.start", recordingId, sessionId: "rest:jarvis:turn-1", label: "jarvis", startedAt: t0, source: "config", runId: "web:turn-1", runLabel: "Player fixture", maskingVersion: MASKING_VERSION });
  const base = { type: "recording.step" as const, recordingId, tabId: 1, outcome: "ok" as const, ms: 50 };
  s.step({ ...base, ts: t0 + 1000, url: "https://shop.example/", tool: "nav.goto", frame: await jpegOf(page, RED) });
  s.step({ ...base, ts: t0 + 1500, url: "https://shop.example/", tool: "page.text", frameSkipped: "read-only" });
  s.step({ ...base, ts: t0 + 2000, url: "https://shop.example/cart", tool: "act.click", action: "<img src=x onerror=window.__pwned=1>", frame: await jpegOf(page, BLUE) });
  s.stop({ type: "recording.stop", recordingId, endedAt: t0 + 3000 });
  return s.list()[0];
}

test("the player bundle plays a fixture recording on a bare HTML page from presigned URLs", async () => {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  const page = await ctx.newPage();
  const rec = await fixture(page);
  const sig = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef";
  const presigned = (name: string) => `${S3}/tabagent/runs/web:turn-1/${rec.recordingId}/${name}?${sig}`;
  const html = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${DASH}; img-src ${S3}; connect-src ${S3}; style-src 'unsafe-inline'">
<title>Replay</title><div id="replay"></div>
<script src="${DASH}/replay-player.js"></script>
<script src="${DASH}/app.js"></script>`;
  const app = `window.player = TabAgentReplay.mount(document.getElementById("replay"), {
    manifestUrl: ${JSON.stringify(presigned("manifest.json"))},
    stepsUrl: ${JSON.stringify(presigned("steps.jsonl"))},
    frameUrl: (name) => ${JSON.stringify(`${S3}/tabagent/runs/web:turn-1/${rec.recordingId}/`)} + name + ${JSON.stringify(`?${sig}`)},
  }).then((p) => (window.ctl = p), (e) => (window.mountError = String(e)));`;
  const requests: string[] = [];
  await ctx.route(`${DASH}/**`, (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/index.html") return route.fulfill({ contentType: "text/html", body: html });
    if (u.pathname === "/replay-player.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync(BUNDLE, "utf8") });
    if (u.pathname === "/app.js") return route.fulfill({ contentType: "text/javascript", body: app });
    return route.fulfill({ status: 404, body: "" });
  });
  await ctx.route(`${S3}/**`, (route) => {
    const u = new URL(route.request().url());
    requests.push(u.pathname + u.search);
    const cors = { "access-control-allow-origin": DASH };
    // Like S3 with a presigned URL: no signature, no object.
    if (u.searchParams.get("X-Amz-Signature") !== "deadbeef") return route.fulfill({ status: 403, headers: cors, body: "AccessDenied" });
    const name = decodeURIComponent(u.pathname).split(`/${rec.recordingId}/`)[1];
    const type = name.endsWith(".jpg") ? "image/jpeg" : name.endsWith(".json") ? "application/json" : "text/plain";
    return route.fulfill({ status: 200, headers: cors, contentType: type, body: readFileSync(join(rec.dir, name)) });
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));

  await page.goto(`${DASH}/index.html`);
  await page.waitForFunction(() => (window as any).ctl || (window as any).mountError);
  expect(await page.evaluate(() => (window as any).mountError)).toBeUndefined();

  const host = page.locator("#replay");
  await expect(host.locator(".tar-step")).toHaveCount(3);
  await expect(host.locator(".tar-title")).toHaveText("Player fixture");
  // #187: the session label under the run label, the run id in the meta line with the full id in title=.
  await expect(host.locator(".tar-sub")).toHaveText("jarvis");
  await expect(host.locator(".tar-run")).toHaveText("run web:turn-1");
  await expect(host.locator(".tar-run")).toHaveAttribute("title", "web:turn-1");
  const img = host.locator("img.tar-frame");
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBeGreaterThan(0);

  // Pixel check of what is on screen (decoded on a separate page, outside the dashboard's CSP).
  const probe = await browser.newPage();
  const colourOnScreen = async () => {
    const shot = (await img.screenshot()).toString("base64");
    return (await imageProbe(probe, `data:image/png;base64,${shot}`, [[20, 20]])).pixels[0];
  };
  expect(near(await colourOnScreen(), RED, 40)).toBe(true);
  await host.getByRole("button", { name: "Next step" }).click(); // read-only: still the red frame, dimmed
  await expect(host.locator(".tar-caption")).toContainText("read-only");
  const [r, g, b] = await colourOnScreen();
  expect(r - Math.max(g, b), `dimmed red ${[r, g, b]}`).toBeGreaterThan(60);
  await expect(img).toHaveClass(/tar-stale/);
  await host.getByRole("button", { name: "Jump to next action" }).click();
  await expect(host.locator(".tar-pos")).toHaveText("3 / 3");
  await expect.poll(async () => near(await colourOnScreen(), BLUE, 40)).toBe(true);
  // Recorded markup is shown as text and never runs.
  await expect(host.locator(".tar-caption")).toContainText("act.click (<img src=x onerror=window.__pwned=1>)");
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();

  // Scrubber and play.
  await host.locator(".tar-scrub").fill("0");
  await expect(host.locator(".tar-pos")).toHaveText("1 / 3");
  await host.getByRole("button", { name: "Play" }).click();
  await expect(host.locator(".tar-pos")).toHaveText("3 / 3", { timeout: 10_000 });

  // Every S3 request carried the signature; nothing else was fetched.
  expect(requests.length).toBeGreaterThanOrEqual(4);
  for (const r of requests) expect(r).toContain("X-Amz-Signature=deadbeef");
  expect(errors).toEqual([]);

  // Phone width: no horizontal overflow.
  await page.setViewportSize({ width: 360, height: 740 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await probe.close();
  await ctx.close();
});

test("a URL without a valid signature shows the error in the element instead of a broken player", async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await ctx.route(`${DASH}/**`, (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === "/replay-player.js") return route.fulfill({ contentType: "text/javascript", body: readFileSync(BUNDLE, "utf8") });
    return route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><div id="r"></div><script src="${DASH}/replay-player.js"></script><script>
        TabAgentReplay.mount(document.getElementById("r"), { manifestUrl: "${S3}/m.json", stepsUrl: "${S3}/s.jsonl" }).catch((e) => (window.err = String(e)));
      </script>`,
    });
  });
  await ctx.route(`${S3}/**`, (route) => route.fulfill({ status: 403, headers: { "access-control-allow-origin": DASH }, body: "AccessDenied" }));
  await page.goto(`${DASH}/index.html`);
  await page.waitForFunction(() => (window as any).err);
  await expect(page.locator("#r .tar-status")).toHaveText(/Could not load the recording: HTTP 403/);
  await ctx.close();
});
