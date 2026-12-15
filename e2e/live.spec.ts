// #218 Live view outside the browser, L1 exit (docs/specs/live-view.md LV1-LV6): over REST a viewer token watches
// an agent session and gets masked frames of a hidden tab (pixel check: the password field is the mask colour)
// and step events with recording off; a denylisted origin is a placeholder with no title or path; nothing is
// captured with zero viewers; with live.enabled off the route answers 403 with a hint and settings.change can't
// turn it on; an agent token can't watch another principal's session; run= waits, then attaches; an extension
// disconnect emits offline and the stream resumes. LOT2: prints the p95 capture time.
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { MASK_RGB } from "../packages/extension/src/pure/recording";
import { test, expect, Harness } from "./fixture";
import { imageProbe, near } from "./pixels";

test.describe.configure({ mode: "serial" });

const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const MAGENTA = [255, 0, 255] as const;
const PLACEHOLDER_GREY = [229, 231, 235] as const;
const cli = (h: Harness, args: string[]) => execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env, TABAGENT_HOME: h.home } }).toString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Stream {
  status: number;
  body: any;
  events: { event: string; data: any }[];
  comments: string[];
  ended: Promise<void>;
  close(): void;
}
const open: Stream[] = [];

async function watch(h: Harness, token: string, query: string): Promise<Stream> {
  const ac = new AbortController();
  const res = await fetch(`http://127.0.0.1:${h.port}/v1/live?${query}`, { headers: { authorization: `Bearer ${token}`, "x-tabagent-client": "e2e-viewer" }, signal: ac.signal });
  const events: Stream["events"] = [];
  const comments: string[] = [];
  if (res.headers.get("content-type")?.startsWith("application/json")) return { status: res.status, body: await res.json(), events, comments, ended: Promise.resolve(), close: () => {} };
  let buf = "";
  const ended = (async () => {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.startsWith(":")) comments.push(block.slice(1).trim());
          else events.push({ event: /^event: (.*)$/m.exec(block)?.[1] ?? "message", data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") });
        }
      }
    } catch {
      /* aborted */
    }
  })();
  const s: Stream = { status: res.status, body: null, events, comments, ended, close: () => ac.abort() };
  open.push(s);
  return s;
}

async function get(h: Harness, token: string, path: string) {
  const r = await fetch(`http://127.0.0.1:${h.port}${path}`, { headers: { authorization: `Bearer ${token}` } });
  return { status: r.status, body: (await r.json()) as any };
}

const frames = (s: Stream) => s.events.filter((e) => e.event === "frame").map((e) => e.data);
const statuses = (s: Stream) => s.events.filter((e) => e.event === "status").map((e) => e.data);
const stats = (h: Harness) => h.sw.evaluate(() => (globalThis as any).__tabagent.liveStats()) as Promise<{ captures: number; n: number; p50: number; p95: number; max: number }>;

async function setLive(h: Harness, on: boolean) {
  cli(h, ["config", "live.enabled", on ? "on" : "off"]);
  // The bridge re-reads config.json on its next request (or within 5 s) and pushes live.config.
  await get(h, viewer, "/v1/live/sessions");
  await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.liveConfig().enabled), { timeout: 10_000 }).toBe(on);
}

async function sessionId(h: Harness, label: string): Promise<string> {
  let id = "";
  await expect
    .poll(async () => {
      id = (await get(h, viewer, "/v1/live/sessions")).body.sessions?.find((s: any) => s.label === label)?.sessionId ?? "";
      return id;
    })
    .not.toBe("");
  return id;
}

function agentPage(h: Harness, marker: string): Page {
  const p = h.ctx.pages().find((x) => x.url().includes(marker));
  if (!p) throw new Error(`no page with ${marker}`);
  return p;
}

/** A viewer token (`tabagent token create <name> --viewer`) and a plain agent token. */
let viewer = "";
let agentToken = "";

test.beforeAll(async ({ h }) => {
  viewer = cli(h, ["token", "create", "e2e-watcher", "--viewer"]).trim().split("\n")[0];
  agentToken = cli(h, ["token", "create", "e2e-agent"]).trim().split("\n")[0];
});

test.afterEach(() => {
  for (const s of open.splice(0)) s.close();
});

test.afterAll(async ({ h }) => {
  cli(h, ["config", "live.enabled", "off"]);
});

test("off by default: /v1/live is 403 with a hint, settings.change can't turn it on, nothing is captured", async ({ h }) => {
  await h.trustFixtures();
  const s = await watch(h, viewer, "follow=active");
  expect(s.status).toBe(403);
  expect(s.body.error.code).toBe("PERMISSION_DENIED");
  expect(s.body.error.hint).toContain("tabagent config live.enabled on");
  const c = await h.mcp({ label: "live-agent" });
  for (const key of ["live.enabled", "liveEnabled", "live.fps", "live.allowGmail", "live"]) {
    const r = await h.call(c, "settings.change", { changes: { [key]: true } });
    expect(r.isError, key).toBe(true);
    expect(r.text).toContain("PERMISSION_DENIED");
    expect(r.text).toContain("tabagent config live.enabled on");
  }
  expect((await watch(h, viewer, "follow=active")).status).toBe(403);
  expect((await stats(h)).captures).toBe(0);
  await c.close();
});

test("a viewer token gets masked frames of a hidden agent tab and step events, with recording off; no viewers, no captures", async ({ h }) => {
  await h.trustFixtures();
  await setLive(h, true);
  const c = await h.mcp({ label: "live-a" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?live=1&token=SECRET-TOKEN#frag` });
  const snap = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Password"/), text: "hunter2-live" });
  // Live view is on, but nobody watches yet: nothing is captured.
  await sleep(1200);
  expect((await stats(h)).captures).toBe(0);
  expect(await h.sw.evaluate(() => (globalThis as any).__tabagent.liveSubscribed())).toEqual([]);

  // Put the agent tab in the background behind another tab. (Headless Chromium under Playwright paints every
  // tab and reports it "visible"; e2e/spikes/replay-hidden-tab.spec.ts covers truly hidden tabs headed.)
  const agent = agentPage(h, "live=1");
  const cover = await h.ctx.newPage();
  await cover.goto(`${h.A}/article.html`);
  await cover.bringToFront();
  const agentTabActive = (label: string) =>
    h.sw.evaluate(async (l) => {
      const s = (globalThis as any).__tabagent.listSessions().find((x: any) => x.label === l);
      return (await chrome.tabs.get(s.active ?? s.tabIds[0])).active;
    }, label);
  await expect.poll(() => agentTabActive("live-a")).toBe(false);

  const id = await sessionId(h, "live-a");
  expect(await h.sw.evaluate((sid) => (globalThis as any).__tabagent.recordingFor(sid), id)).toBe(false);
  const s = await watch(h, viewer, `session=${encodeURIComponent(id)}`);
  expect(s.status).toBe(200);
  await expect.poll(() => frames(s).length, { timeout: 15_000 }).toBeGreaterThan(0);
  const f = frames(s)[0];
  expect(f).toMatchObject({ origin: h.A, path: "/recording.html", title: "Recording fixture", format: "jpeg" });
  expect(JSON.stringify(s.events)).not.toContain("SECRET-TOKEN");
  expect(JSON.stringify(s.events)).not.toContain("hunter2");

  // Pixel test: the password field is the mask colour; an unmasked swatch keeps its colour.
  const geo = await agent.evaluate(() => {
    const r = (id: string) => {
      const b = document.getElementById(id)!.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    };
    return { vw: innerWidth, pw: r("pw"), card: r("card"), control: r("control") };
  });
  const img = `data:image/jpeg;base64,${f.data}`;
  const k = f.w / geo.vw;
  const at = (p: { x: number; y: number }): [number, number] => [Math.round(p.x * k), Math.round(p.y * k)];
  const { pixels } = await imageProbe(cover, img, [at(geo.pw), at(geo.card), at(geo.control)]);
  expect(near(pixels[0], MASK_RGB), `password pixel ${pixels[0]}`).toBe(true);
  expect(near(pixels[1], MASK_RGB), `card pixel ${pixels[1]}`).toBe(true);
  expect(near(pixels[2], MAGENTA, 40), `control pixel ${pixels[2]}`).toBe(true);
  // Watching never brings the tab forward.
  expect(await agentTabActive("live-a")).toBe(false);

  // Steps: tool and action kind only.
  await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /button "Change background"/) });
  await expect.poll(() => s.events.filter((e) => e.event === "step").length).toBeGreaterThan(0);
  expect(s.events.find((e) => e.event === "step")!.data).toMatchObject({ tool: "act.click", action: "click", outcome: "ok" });
  // The changed page arrives as a new frame.
  await expect.poll(() => frames(s).length, { timeout: 10_000 }).toBeGreaterThan(1);
  expect(await h.sw.evaluate(() => (globalThis as any).__tabagent.activeRecordings())).toEqual([]);

  // LOT2: keep watching for a while and report the capture times.
  await sleep(8_000);
  const st = await stats(h);
  console.log(`LOT2 live capture (ms): n=${st.n} p50=${st.p50} p95=${st.p95} max=${st.max}`);
  test.info().annotations.push({ type: "LOT2", description: `n=${st.n} p50=${st.p50}ms p95=${st.p95}ms max=${st.max}ms` });
  expect(st.n).toBeGreaterThan(5);

  // The last viewer leaving stops the loop.
  s.close();
  await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.liveSubscribed())).toEqual([]);
  const after = (await stats(h)).captures;
  await sleep(1500);
  expect((await stats(h)).captures).toBe(after);
  await cover.close();
  await c.close();
});

test("a denylisted origin is a placeholder with the origin only (no title or path)", async ({ h }) => {
  await h.trustFixtures();
  await setLive(h, true);
  const before = await h.sw.evaluate(async () => (await (globalThis as any).__tabagent.getSettings()).denylist);
  const c = await h.mcp({ label: "live-deny" });
  try {
    await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?deny=1&cross=${encodeURIComponent(h.B)}` });
    const snap = await h.ok(c, "page.snapshot");
    await h.sw.evaluate(async (d) => (globalThis as any).__tabagent.updateSettings({ denylist: [...d, "127.0.0.1"] }), before);
    await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /link "Go to the other site"/) });
    const s = await watch(h, viewer, `session=${encodeURIComponent(await sessionId(h, "live-deny"))}`);
    await expect.poll(() => frames(s).length, { timeout: 15_000 }).toBeGreaterThan(0);
    const f = frames(s)[0];
    expect(f).toMatchObject({ origin: h.B, path: "", title: "" });
    expect(statuses(s)).toContainEqual({ seq: expect.any(Number), state: "placeholder", reason: "denylisted" });
    const { pixels } = await imageProbe(h.ctx.pages()[0], `data:image/jpeg;base64,${f.data}`, [[4, 4]]);
    expect(near(pixels[0], PLACEHOLDER_GREY, 12), `placeholder pixel ${pixels[0]}`).toBe(true);
  } finally {
    await h.sw.evaluate(async (d) => (globalThis as any).__tabagent.updateSettings({ denylist: d }), before);
    await c.close();
  }
});

test("an agent token can't watch another principal's session (S5)", async ({ h }) => {
  await h.trustFixtures();
  await setLive(h, true);
  const c = await h.mcp({ label: "live-owner" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?owner=1` });
  const id = await sessionId(h, "live-owner");
  const s = await watch(h, agentToken, `session=${encodeURIComponent(id)}`);
  expect(s.status).toBe(403);
  expect(s.body.error.hint).toContain("--viewer");
  expect((await get(h, agentToken, "/v1/live/sessions")).body.sessions).toEqual([]);
  await c.close();
});

test("run= waits, then attaches to the session tagged with the run", async ({ h }) => {
  await h.trustFixtures();
  await setLive(h, true);
  const s = await watch(h, viewer, "run=e2e-live-run");
  await expect.poll(() => statuses(s)[0]?.state).toBe("waiting");
  const c = await h.mcp({ label: "live-run", env: { TABAGENT_RUN_ID: "e2e-live-run" } });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?run=1` });
  await expect.poll(() => frames(s).length, { timeout: 15_000 }).toBeGreaterThan(0);
  expect(frames(s)[0]).toMatchObject({ origin: h.A, path: "/recording.html" });
  await c.close();
});

test("an extension disconnect emits offline and the stream resumes on reconnect", async ({ h }) => {
  await h.trustFixtures();
  await setLive(h, true);
  const c = await h.mcp({ label: "live-offline" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?offline=1` });
  const s = await watch(h, viewer, `session=${encodeURIComponent(await sessionId(h, "live-offline"))}`);
  await expect.poll(() => frames(s).length, { timeout: 15_000 }).toBeGreaterThan(0);
  await h.sw.evaluate(() => (globalThis as any).__tabagent.dropBridge());
  await expect.poll(() => statuses(s).some((x) => x.state === "offline"), { timeout: 10_000 }).toBe(true);
  const at = s.events.length;
  await h.sw.evaluate(() => (globalThis as any).__tabagent.connect());
  await expect.poll(() => s.events.slice(at).some((e) => e.event === "frame"), { timeout: 20_000 }).toBe(true);
  await c.close();
});

test("the panel: \"Allow live view outside the browser\" writes the bridge config, and a watched row says Live: 1 viewer", async ({ h }) => {
  await h.trustFixtures();
  await setLive(h, false);
  const c = await h.mcp({ label: "live-panel" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?panel=1` });
  const panel = await h.openPanel();
  try {
    await Harness.openSection(panel, "settings");
    await expect(panel.locator("#liveGroup")).toBeVisible();
    const box = panel.locator("#liveEnabled");
    await expect(box).not.toBeChecked();
    await box.check();
    await expect.poll(() => JSON.parse(cli(h, ["config", "show"])).live?.enabled).toBe(true);
    await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.liveConfig().enabled)).toBe(true);
    const s = await watch(h, viewer, `session=${encodeURIComponent(await sessionId(h, "live-panel"))}`);
    expect(s.status).toBe(200);
    await Harness.openSection(panel, "sessions");
    const row = panel.locator("li.session", { has: panel.locator(".session-label", { hasText: "live-panel" }) });
    await expect(row.locator(".live-viewers")).toHaveText("Live: 1 viewer");
    s.close();
    await expect(row.locator(".live-viewers")).toHaveCount(0);
    await panel.reload();
    await Harness.openSection(panel, "settings");
    await panel.locator("#liveEnabled").uncheck();
    await expect.poll(() => JSON.parse(cli(h, ["config", "show"])).live?.enabled).toBe(false);
  } finally {
    await panel.close();
    await c.close();
  }
});

test("turning live view off ends the stream with end{disabled}", async ({ h }) => {
  await h.trustFixtures();
  await setLive(h, true);
  const s = await watch(h, viewer, "follow=active");
  expect(s.status).toBe(200);
  await setLive(h, false);
  await s.ended;
  expect(s.events.at(-1)).toMatchObject({ event: "end", data: { reason: "disabled" } });
  expect(await h.sw.evaluate(() => (globalThis as any).__tabagent.liveSubscribed())).toEqual([]);
});
