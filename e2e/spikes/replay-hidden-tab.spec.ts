// #171 / OT1 spike: does CDP Page.captureScreenshot return a fresh render of a tab that is not on screen
// (a background tab, a tab in a minimized window) without bringing it forward (D10)?
//
// Each case paints the hidden page green, captures, paints it red, captures again, through chrome.debugger
// in the extension's service worker (the path the recorder uses). The second capture must be red (a fresh
// render, not a cached frame), while the page stays hidden, the tab stays inactive, the window stays
// minimized and window focus does not move.
//
// Playwright attaches to every page and emulates focus, which makes background pages report "visible", so
// this spike starts the browser itself and talks CDP only to the extension's service worker: no page has a
// debugger attached except the one chrome.debugger attaches for the capture. Headless Chromium paints every
// tab, so it cannot answer OT1: the spike only runs headed (HEADED=1; SPIKE_CHROME=/path/to/chrome for
// Chrome stable) and is skipped in CI. Findings: docs/specs/session-replay.md, open thread OT1.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test } from "@playwright/test";
import { WebSocket } from "ws";
import { DEV_EXTENSION_ID } from "../../packages/protocol/src/index";

const EXT = join(dirname(fileURLToPath(import.meta.url)), "../../packages/extension/dist");
const HEADED = !!process.env.HEADED;

test.skip(!HEADED, "OT1 needs a headed browser (HEADED=1): headless Chromium never hides a tab");

let browser: ChildProcess;
let server: Server;
let ws: WebSocket;
let sw = "";
let site = "";
let seq = 0;
const waiting = new Map<number, (m: any) => void>();

function cdp(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return new Promise((resolve, reject) => waiting.set(id, (m) => (m.error ? reject(new Error(`${method}: ${m.error.message}`)) : resolve(m.result))));
}

/** Run an async function body in the extension service worker and return its value. */
async function inWorker<T>(body: string): Promise<T> {
  const r = await cdp("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true }, sw);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
  return r.result.value as T;
}

test.beforeAll(async () => {
  server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>ot1</title><body style='margin:0;height:100vh'><h1>OT1 probe</h1></body>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  site = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const profile = mkdtempSync(join(tmpdir(), "tabagent-ot1-"));
  const bin = process.env.SPIKE_CHROME ?? chromium.executablePath();
  browser = spawn(bin, [`--user-data-dir=${profile}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "about:blank"], { stdio: "ignore" });
  const portFile = join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 100));
  const [port, path] = readFileSync(portFile, "utf8").trim().split("\n");
  ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((r) => ws.once("open", r));
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    // Attaching pauses the worker's next script load until it is told to run.
    if (m.method === "Inspector.workerScriptLoaded") void cdp("Runtime.runIfWaitingForDebugger", {}, m.sessionId);
    if (m.id && waiting.has(m.id)) {
      waiting.get(m.id)!(m);
      waiting.delete(m.id);
    }
  });
  let target: any;
  for (let i = 0; i < 100 && !target; i++) {
    target = (await cdp("Target.getTargets")).targetInfos.find((t: any) => t.type === "service_worker" && t.url.includes(DEV_EXTENSION_ID));
    if (!target) await new Promise((r) => setTimeout(r, 100));
  }
  sw = (await cdp("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
});
test.afterAll(async () => {
  ws?.close();
  browser?.kill();
  server?.close();
});

interface Probe {
  /** [r, g, b] at one point of each capture: green, then red. */
  colours: number[][];
  active: boolean;
  windowState: string;
  focusedBefore: number | undefined;
  focusedAfter: number | undefined;
  /** document.visibilityState read without a debugger attached, right before the capture. */
  visibility: string;
}

function probe(where: "background" | "minimized"): Promise<Probe> {
  return inWorker<Probe>(`
    const u = ${JSON.stringify(site)}, w = ${JSON.stringify(where)};
    const focusedBefore = (await chrome.windows.getLastFocused().catch(() => undefined))?.id;
    let tabId, windowId;
    if (w === "minimized") {
      const win = await chrome.windows.create({ url: u, focused: false });
      windowId = win.id; tabId = win.tabs[0].id;
      await chrome.windows.update(windowId, { state: "minimized" });
    } else tabId = (await chrome.tabs.create({ url: u, active: false })).id;
    for (let i = 0; i < 50 && (await chrome.tabs.get(tabId)).status !== "complete"; i++) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 1500));
    const visibility = (await chrome.scripting.executeScript({ target: { tabId }, func: () => document.visibilityState }))[0].result;
    const target = { tabId };
    await chrome.debugger.attach(target, "1.3");
    const colours = [];
    try {
      for (const c of ["rgb(0, 200, 0)", "rgb(220, 0, 0)"]) {
        await chrome.debugger.sendCommand(target, "Runtime.evaluate", { expression: "document.body.style.background = " + JSON.stringify(c) });
        const shot = await chrome.debugger.sendCommand(target, "Page.captureScreenshot", { format: "png", fromSurface: true });
        const bmp = await createImageBitmap(await (await fetch("data:image/png;base64," + shot.data)).blob());
        const cv = new OffscreenCanvas(bmp.width, bmp.height);
        const ctx = cv.getContext("2d");
        ctx.drawImage(bmp, 0, 0);
        colours.push(Array.from(ctx.getImageData(5, Math.floor(bmp.height / 2), 1, 1).data).slice(0, 3));
      }
    } finally {
      await chrome.debugger.detach(target).catch(() => {});
    }
    const after = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(after.windowId);
    const focusedAfter = (await chrome.windows.getLastFocused().catch(() => undefined))?.id;
    if (windowId != null) await chrome.windows.remove(windowId); else await chrome.tabs.remove(tabId);
    return { colours, active: w === "background" ? !!after.active : false, windowState: win.state, focusedBefore, focusedAfter, visibility };
  `);
}

function expectFresh(r: Probe) {
  const [green, red] = r.colours;
  expect(green[1]).toBeGreaterThan(150);
  expect(green[0]).toBeLessThan(60);
  expect(red[0]).toBeGreaterThan(150);
  expect(red[1]).toBeLessThan(60);
}

test("OT1: a background tab captures a fresh render and stays in the background", async () => {
  const r = await probe("background");
  test.info().annotations.push({ type: "ot1", description: JSON.stringify({ headed: HEADED, ...r }) });
  expect(r.active).toBe(false);
  expect(r.visibility).toBe("hidden");
  expectFresh(r);
});

test("OT1: a tab in a minimized window captures a fresh render and the window stays minimized", async () => {
  const r = await probe("minimized");
  test.info().annotations.push({ type: "ot1", description: JSON.stringify({ headed: HEADED, ...r }) });
  expect(r.windowState).toBe("minimized");
  expect(r.visibility).toBe("hidden");
  expect(r.focusedAfter).toBe(r.focusedBefore);
  expectFresh(r);
});
