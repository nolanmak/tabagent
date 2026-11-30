// #171 / OT1 spike: does CDP Page.captureScreenshot return a fresh render of a tab that is not on screen
// (a background tab, a tab in a minimized window, a window covered by another window) without bringing it
// forward (D10)? #207 adds the covered window, Linux and the recorder's own capture path.
//
// Each case paints the hidden page green, captures, paints it red, captures again. The second capture must
// be red (a fresh render, not a cached frame), while the page stays hidden, the tab stays inactive, the
// window stays minimized and window focus does not move. Every case runs twice: once through
// chrome.debugger straight from the extension's service worker, and once through the recorder's masked
// capture (background/recordCapture.ts, with #207's nudge), the way a recording step takes its frame.
//
// Playwright attaches to every page and emulates focus, which makes background pages report "visible", so
// this spike starts the browser itself and talks CDP only to the browser and the extension's service worker
// (over --remote-debugging-pipe, which also lets it load the extension into Chrome stable, where
// --load-extension no longer works). Headless Chromium paints every tab, so it cannot answer OT1: the spike
// only runs headed (HEADED=1; SPIKE_CHROME=/path/to/chrome for Chrome stable; on Linux set DISPLAY, and
// SPIKE_ARGS=--no-sandbox for Playwright's Chromium where AppArmor blocks its sandbox) and is
// skipped in CI. It loads a copy of the built extension whose default bridge port is a closed one, so it
// never talks to a bridge already running on the machine. Findings: docs/specs/session-replay.md, OT1.
import { spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { chromium, expect, test } from "@playwright/test";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "../../packages/extension/dist");
const HEADED = !!process.env.HEADED;

test.skip(!HEADED, "OT1 needs a headed browser (HEADED=1): headless Chromium never hides a tab");

let browser: ChildProcess;
let server: Server;
let toChrome: Writable;
let sw = "";
let site = "";
let seq = 0;
let product = "";
const temp: string[] = [];
const waiting = new Map<number, (m: any) => void>();

function cdp(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
  const id = ++seq;
  toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
  return new Promise((resolve, reject) => waiting.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result))));
}

/** Run an async function body in the extension service worker and return its value. */
async function inWorker<T>(body: string): Promise<T> {
  const r = await cdp("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true }, sw);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value as T;
}

/** A free TCP port that nothing listens on once this returns. */
function closedPort(): Promise<number> {
  const s = createServer();
  return new Promise((r) =>
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => r(port));
    }),
  );
}

test.beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>ot1</title><body style='margin:0;height:100vh'><h1>OT1 probe</h1></body>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  site = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  // The built extension, pointed at a closed port instead of the default bridge port.
  const ext = mkdtempSync(join(tmpdir(), "tabagent-ot1-ext-"));
  temp.push(ext);
  cpSync(EXT, ext, { recursive: true });
  const bg = join(ext, "background.js");
  const src = readFileSync(bg, "utf8");
  expect(src).toMatch(/DEFAULT_PORT = \d+/);
  writeFileSync(bg, src.replace(/DEFAULT_PORT = \d+/, `DEFAULT_PORT = ${await closedPort()}`));
  const profile = mkdtempSync(join(tmpdir(), "tabagent-ot1-"));
  temp.push(profile);
  const bin = process.env.SPIKE_CHROME ?? chromium.executablePath();
  const args = [`--user-data-dir=${profile}`, "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", "--window-position=0,0", "--window-size=700,500", ...(process.env.SPIKE_ARGS?.split(" ").filter(Boolean) ?? []), "about:blank"];
  browser = spawn(bin, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  toChrome = browser.stdio[3] as Writable;
  let buf = "";
  (browser.stdio[4] as Readable).on("data", (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf("\0")) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      // Attaching pauses the worker's next script load until it is told to run.
      if (m.method === "Inspector.workerScriptLoaded") void cdp("Runtime.runIfWaitingForDebugger", {}, m.sessionId);
      if (m.id && waiting.has(m.id)) {
        waiting.get(m.id)!(m);
        waiting.delete(m.id);
      }
    }
  });
  product = (await cdp("Browser.getVersion")).product;
  const { id } = await cdp("Extensions.loadUnpacked", { path: ext });
  // The worker may restart while it starts up (an evaluation then never answers): find it and attach again
  // until its extension APIs and test hooks answer.
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    const target = (await cdp("Target.getTargets")).targetInfos.find((t: any) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${id}/`));
    if (target) {
      sw = (await cdp("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
      const check = inWorker<boolean>("return typeof chrome.windows?.getAll === 'function' && !!globalThis.__tabagent?.recordFrame").catch(() => false);
      ready = await Promise.race([check, new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]);
    }
    if (!ready) await new Promise((r) => setTimeout(r, 250));
  }
  expect(ready).toBe(true);
});
test.afterAll(async () => {
  browser?.kill();
  server?.close();
  await new Promise((r) => setTimeout(r, 500));
  for (const d of temp) rmSync(d, { recursive: true, force: true });
});

type Where = "background" | "minimized" | "covered";
type Path = "debugger" | "recorder";

interface Probe {
  /** [r, g, b] at one point of each capture: green, then red. */
  colours: number[][];
  /** How long each capture took (ms). */
  ms: number[];
  active: boolean;
  windowState: string;
  focusedBefore: number | undefined;
  focusedAfter: number | undefined;
  /** document.visibilityState read without a debugger attached, right before the capture. */
  visibility: string;
}

function probe(where: Where, path: Path): Promise<Probe> {
  return inWorker<Probe>(`
    const u = ${JSON.stringify(site)}, w = ${JSON.stringify(where)}, path = ${JSON.stringify(path)};
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const focusedBefore = (await chrome.windows.getLastFocused().catch(() => undefined))?.id;
    let tabId, windowId, cover;
    if (w === "background") tabId = (await chrome.tabs.create({ url: u, active: false })).id;
    else {
      const win = await chrome.windows.create({ url: u, focused: false, left: 720, top: 0, width: 600, height: 450 });
      windowId = win.id; tabId = win.tabs[0].id;
      if (w === "minimized") await chrome.windows.update(windowId, { state: "minimized" });
      else {
        await sleep(800);
        // A second window on top of the first one, covering all of it.
        cover = (await chrome.windows.create({ url: "about:blank", focused: false, left: 700, top: 0, width: 650, height: 500 })).id;
      }
    }
    for (let i = 0; i < 50 && (await chrome.tabs.get(tabId)).status !== "complete"; i++) await sleep(100);
    await sleep(1500);
    const visibility = (await chrome.scripting.executeScript({ target: { tabId }, func: () => document.visibilityState }))[0].result;
    async function pixel(b64, mime) {
      const bmp = await createImageBitmap(await (await fetch("data:" + mime + ";base64," + b64)).blob());
      const cv = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = cv.getContext("2d");
      ctx.drawImage(bmp, 0, 0);
      return Array.from(ctx.getImageData(5, Math.floor(bmp.height / 2), 1, 1).data).slice(0, 3);
    }
    const colours = [], ms = [];
    const target = { tabId };
    if (path === "debugger") await chrome.debugger.attach(target, "1.3");
    else {
      // The recorder attaches the debugger on its first capture, and Chrome's "started debugging" bar then
      // resizes the viewport between the two mask reads (mask-failed, by design). A step on a live session
      // finds the debugger already attached, so warm up once before measuring.
      await globalThis.__tabagent.recordFrame(tabId, u).catch(() => {});
      await sleep(500);
    }
    try {
      for (const c of ["rgb(0, 200, 0)", "rgb(220, 0, 0)"]) {
        if (path === "debugger") await chrome.debugger.sendCommand(target, "Runtime.evaluate", { expression: "document.body.style.background = " + JSON.stringify(c) });
        else await chrome.scripting.executeScript({ target: { tabId }, func: (c) => void (document.body.style.background = c), args: [c] });
        const t0 = Date.now();
        if (path === "debugger") {
          const shot = await chrome.debugger.sendCommand(target, "Page.captureScreenshot", { format: "png", fromSurface: true });
          ms.push(Date.now() - t0);
          colours.push(await pixel(shot.data, "image/png"));
        } else {
          const shot = await globalThis.__tabagent.recordFrame(tabId, u);
          ms.push(Date.now() - t0);
          if (!shot.data) throw new Error("no frame: " + JSON.stringify(shot));
          colours.push(await pixel(shot.data, "image/jpeg"));
        }
      }
    } finally {
      await chrome.debugger.detach(target).catch(() => {});
    }
    const after = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(after.windowId);
    const focusedAfter = (await chrome.windows.getLastFocused().catch(() => undefined))?.id;
    if (cover != null) await chrome.windows.remove(cover);
    if (windowId != null) await chrome.windows.remove(windowId); else await chrome.tabs.remove(tabId);
    return { colours, ms, active: w === "background" ? !!after.active : false, windowState: win.state, focusedBefore, focusedAfter, visibility };
  `);
}

function expectFresh(r: Probe) {
  const [green, red] = r.colours;
  expect(green[1]).toBeGreaterThan(150);
  expect(green[0]).toBeLessThan(60);
  expect(red[0]).toBeGreaterThan(150);
  expect(red[1]).toBeLessThan(60);
}

for (const path of ["debugger", "recorder"] as const) {
  test(`OT1 (${path}): a background tab captures a fresh render and stays in the background`, async () => {
    const r = await probe("background", path);
    test.info().annotations.push({ type: "ot1", description: JSON.stringify({ product, platform: process.platform, path, ...r }) });
    expect(r.active).toBe(false);
    expect(r.visibility).toBe("hidden");
    expectFresh(r);
  });

  test(`OT1 (${path}): a tab in a minimized window captures a fresh render and the window stays minimized`, async () => {
    const r = await probe("minimized", path);
    test.info().annotations.push({ type: "ot1", description: JSON.stringify({ product, platform: process.platform, path, ...r }) });
    expect(r.windowState).toBe("minimized");
    expect(r.visibility).toBe("hidden");
    expect(r.focusedAfter).toBe(r.focusedBefore);
    expectFresh(r);
  });

  // #207: Chrome on macOS hides a fully covered window (occlusion tracking); on Linux X11 it stays
  // "visible". Either way the capture must be fresh and the covered window must stay where it is.
  test(`OT1 (${path}): a window covered by another window captures a fresh render`, async () => {
    const r = await probe("covered", path);
    test.info().annotations.push({ type: "ot1", description: JSON.stringify({ product, platform: process.platform, path, ...r }) });
    expect(r.windowState).toBe("normal");
    expect(r.focusedAfter).toBe(r.focusedBefore);
    expectFresh(r);
  });
}
