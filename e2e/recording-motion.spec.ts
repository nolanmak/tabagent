// #173 Motion recording (docs/specs/session-replay.md R3 exit): with "Steps + motion" on, an agent flow with
// typing, a DOM change, scrolling and a navigation writes motion/*.jsonl.gz; the password, card and
// data-tabagent-mask values, the inline script and signed query strings never appear in them (gunzip + grep);
// the Replay page rebuilds the page at chosen steps in a sandboxed iframe, shows the mask, and the recorded
// <script> never runs there; a denylisted page gets no motion; a page that changes too fast stops motion with
// a notice (OT3); the standalone player plays the same recording; agents can't turn motion on.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Page } from "@playwright/test";
import { RecordingStore } from "../packages/bridge/src/recordings";
import { validate } from "../packages/bridge/test/json-schema";
import { DEV_EXTENSION_ID } from "../packages/protocol/src/index";
import { test, expect, Harness } from "./fixture";

test.describe.configure({ mode: "serial" });

const REPLAY = `chrome-extension://${DEV_EXTENSION_ID}/replay.html`;
const MOTION_SCHEMA = JSON.parse(readFileSync(join(process.cwd(), "docs/schemas/recording-motion.schema.json"), "utf8"));
const store = (h: Harness) => new RecordingStore(join(h.home, "recordings"));
const recOf = (h: Harness, label: string) => store(h).list().find((r) => r.sessionLabel === label);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function setRecording(h: Harness, on: boolean) {
  await h.sw.evaluate(async (v) => (globalThis as any).__tabagent.updateSettings({ recordSessions: v, recordMotion: v }), on);
}

/** Every motion line of a recording, and the raw gunzipped text. */
function motionOf(dir: string): { text: string; lines: any[] } {
  let files: string[] = [];
  try {
    files = readdirSync(join(dir, "motion")).sort();
  } catch {
    return { text: "", lines: [] };
  }
  const text = files.map((f) => gunzipSync(readFileSync(join(dir, "motion", f))).toString("utf8")).join("");
  return { text, lines: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

async function ended(h: Harness, label: string) {
  await expect.poll(() => recOf(h, label)?.endedAt ?? "", { timeout: 15_000 }).not.toBe("");
  return recOf(h, label)!;
}

const current = (p: Page) => p.locator("#steps .rp-step.current");

test.afterAll(async ({ h }) => {
  await setRecording(h, false);
});

let recordingId = "";

test("agents cannot turn motion on (settings.change is refused)", async ({ h }) => {
  const c = await h.mcp({ label: "motion-agent" });
  const r = await h.call(c, "settings.change", { changes: { recordMotion: true } });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("PERMISSION_DENIED");
  expect(await h.sw.evaluate(async () => (await (globalThis as any).__tabagent.getSettings()).recordMotion)).toBe(false);
  await c.close();
});

test("motion records typing, a DOM change, scroll and navigation; secrets, scripts and signed queries never reach the files", async ({ h }) => {
  await h.trustFixtures();
  await setRecording(h, true);
  expect(await h.sw.evaluate(() => (globalThis as any).__tabagent.bridgeFeatures())).toContain("recording.motion");
  const c = await h.mcp({ label: "motion-e2e" });
  // #246: ?xcss adds a cross-origin stylesheet (from the other fixture origin), read through CDP when recording.
  await h.ok(c, "nav.goto", { url: `${h.A}/motion.html?token=SECRET-TOKEN&xcss=${encodeURIComponent(h.B)}#frag` });
  const snap = await h.ok(c, "page.snapshot");
  await sleep(1000);
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Note"/), text: "hello motion" });
  await sleep(1000);
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Password"/), text: "hunter2-motion" });
  await sleep(1000);
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Card number"/), text: "4242424242424242" });
  await sleep(1000);
  await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /button "Add item"/) });
  await sleep(1000);
  await h.ok(c, "act.scroll", { dy: 700 });
  await sleep(1000);
  await h.ok(c, "nav.goto", { url: `${h.A}/motion-2.html?again=SECRET-TOKEN` });
  await sleep(900);
  await h.ok(c, "session.end");
  await c.close();

  const rec = await ended(h, "motion-e2e");
  recordingId = rec.recordingId;
  expect(rec.modes).toEqual(["steps", "motion"]);
  const man = store(h).get(recordingId)!.manifest;
  expect(man.motion!.chunks).toBeGreaterThanOrEqual(1);
  expect(man.motion!.capped).toBeUndefined();
  const { text, lines } = motionOf(rec.dir);
  // RD3: never in any motion file.
  for (const secret of ["hunter2", "4242424242424242", "SECRETTEXT", "INLINE-SCRIPT-MARKER", "SIGNED-QUERY", "SECRET-TOKEN", "parent.__replayScriptRan", "onerror", "onclick", "CSS-LINK-QUERY", "XSHEET-QUERY", "PIC-QUERY", "CSS-QUERY"]) expect(text, secret).not.toContain(secret);
  // What should be there: the typed note, both pages, the DOM change, a scroll and the masks.
  expect(text).toContain("hello motion");
  expect(text).toContain("added item");
  expect(text).toContain("Second page");
  expect(text).toContain("•••");
  expect(lines.filter((l) => l.k === "f").length).toBeGreaterThanOrEqual(2);
  // #246 full-site replay: both stylesheets' text (the cross-origin one through CDP), url()s made absolute
  // against the sheet's URL, and the image's bytes from the browser's cache.
  const sheets = lines.filter((l) => l.k === "c" && typeof l.css === "string");
  expect(sheets.find((l) => l.css.includes("rgb(10, 20, 30)"))?.css).toContain(`url("${h.A}/missing-bg.png")`);
  expect(sheets.some((l) => l.css.includes("rgb(40, 50, 60)"))).toBe(true);
  expect(lines.find((l) => l.k === "r" && l.url === `${h.A}/motion-pixel.png`)).toMatchObject({ mime: "image/png", data: expect.stringMatching(/^iVBOR/) });
  expect(lines.some((l) => l.k === "s" && l.y > 0)).toBe(true);
  for (const l of lines) expect(validate(MOTION_SCHEMA, l, { strict: true }), JSON.stringify(l).slice(0, 200)).toEqual([]);
  expect(lines.every((l) => typeof l.tab === "number")).toBe(true);
});

test("the Replay page rebuilds the page at chosen steps in a sandboxed iframe; the mask shows; recorded scripts never run", async ({ h }) => {
  const steps = store(h).get(recordingId)!.steps;
  const seqOf = (tool: string, nth = 0) => steps.filter((s) => s.tool === tool)[nth].seq;
  // With the defaults, opening a replay sends nothing to the recorded site (no images, styles or beacons).
  const toSite: string[] = [];
  const onRequest = (r: { url(): string }) => {
    if (r.url().startsWith(h.A) || r.url().startsWith(h.B)) toSite.push(r.url());
  };
  const p = await h.ctx.newPage();
  p.on("request", onRequest);
  await p.setViewportSize({ width: 1200, height: 900 });
  const frame = p.frameLocator("#motionBox iframe");

  // After the password was typed: the note shows its text, the password field only the mask.
  await p.goto(`${REPLAY}?recording=${recordingId}&step=${seqOf("act.type", 1)}`);
  await expect(p.locator("#motionBox")).toBeVisible({ timeout: 15_000 });
  await expect(p.locator("#frame")).toBeHidden();
  await expect(frame.locator("#note")).toHaveValue("hello motion");
  await expect(frame.locator("#pw")).toHaveValue("•••");
  await expect(frame.locator("#secret")).toHaveText("•••");
  await expect(p.locator("#caption")).toContainText("motion");
  // #246: page resources are on by default; turned off (remembered for this recording), opening the replay
  // sends nothing to the recorded site, and the styles and image captured at record time still show.
  await expect(p.locator("#resBox")).toBeChecked();
  await expect(p.locator("#resRow")).toContainText("with your cookies");
  await p.locator("#resBox").uncheck();
  expect(await p.evaluate((id) => localStorage.getItem(`tabagent.replay.resources.${id}`), recordingId)).toBe("off");
  await sleep(500);
  toSite.length = 0;
  await p.goto(`${REPLAY}?recording=${recordingId}&step=${seqOf("act.type", 1)}`);
  await expect(frame.locator("#note")).toHaveValue("hello motion", { timeout: 15_000 });
  await expect(p.locator("#resBox")).not.toBeChecked();
  expect(await p.locator("#motionBox iframe").getAttribute("srcdoc")).not.toContain("https:");
  await expect(frame.locator("#h")).toHaveCSS("color", "rgb(10, 20, 30)");
  await expect(frame.locator("#list")).toHaveCSS("border-left-color", "rgb(40, 50, 60)");
  expect(await frame.locator("#pic").getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  expect(await frame.locator("link[rel=stylesheet]").count()).toBe(0);
  await sleep(1000);
  expect(toSite).toEqual([]);

  // Later: the card is masked too, and the click added an item.
  await p.goto(`${REPLAY}?recording=${recordingId}&step=${seqOf("act.click")}`);
  await expect(frame.locator("#card")).toHaveValue("•••");
  await expect(frame.locator("#list li")).toHaveText(["added item"]);

  // Back before any typing (the snapshot step): nothing typed yet, no item.
  await p.goto(`${REPLAY}?recording=${recordingId}&step=${seqOf("page.snapshot")}`);
  await expect(current(p)).toHaveAttribute("data-seq", String(seqOf("page.snapshot")));
  await expect(frame.locator("#h")).toHaveText("Motion fixture");
  await expect(frame.locator("#note")).toHaveValue("");
  await expect(frame.locator("#list li")).toHaveCount(0);

  // The navigation: the second page.
  await p.keyboard.press("End");
  await expect(frame.locator("#h2")).toHaveText("Second page");

  // RD8: the iframe can't run script, and the recorded page's script and handlers are gone.
  const iframe = p.locator("#motionBox iframe");
  expect(await iframe.getAttribute("sandbox")).toBe("allow-same-origin");
  expect(await iframe.getAttribute("srcdoc")).toContain("script-src 'none'");
  await p.goto(`${REPLAY}?recording=${recordingId}&step=${seqOf("act.click")}`);
  await expect(frame.locator("#list li")).toHaveText(["added item"]);
  await sleep(500);
  expect(await p.evaluate(() => (window as any).__replayScriptRan)).toBeUndefined();
  const inside = await p.locator("#motionBox iframe").evaluate((f: HTMLIFrameElement) => {
    const d = f.contentDocument!;
    return {
      title: d.title,
      scripts: [...d.querySelectorAll("script")].map((s) => ({ type: s.getAttribute("type"), text: s.textContent })),
      handlers: [...d.querySelectorAll("*")].flatMap((e) => [...e.attributes].map((a) => a.name)).filter((n) => n.startsWith("on")),
      img: d.getElementById("img")?.getAttribute("src"),
    };
  });
  expect(inside.title).not.toContain("SCRIPT RAN");
  expect(inside.scripts.length).toBeGreaterThan(0);
  for (const s of inside.scripts) expect(s).toEqual({ type: "text/x-tabagent-inert", text: "" });
  expect(inside.handlers).toEqual([]);
  // Resources off: the player removed the recorded image URL itself (not only the CSP blocking it).
  expect(inside.img).toBeNull();
  expect(toSite).toEqual([]);
  // Turned back on (the default again), what wasn't captured loads from the site by URL: the missing image.
  // The captured one doesn't (it is a data: URL).
  await p.locator("#resBox").check();
  await expect.poll(() => toSite.some((u) => u === `${h.A}/missing.png`), { timeout: 10_000 }).toBe(true);
  expect(toSite.every((u) => !u.includes("?"))).toBe(true);
  expect(toSite.some((u) => u.includes("motion-pixel.png"))).toBe(false);
  expect(await p.evaluate((id) => localStorage.getItem(`tabagent.replay.resources.${id}`), recordingId)).toBeNull();
  expect(await p.evaluate(() => Object.keys(localStorage).filter((k) => k === "tabagent.replay.resources"))).toEqual([]);
  p.off("request", onRequest);
  // The motion view can be switched to the pictures and back.
  await p.locator("#viewBtn").click();
  await expect(p.locator("#viewBtn")).toHaveText("Pictures");
  await expect(p.locator("#motionBox")).toBeHidden();
  await expect(p.locator("#frame")).toBeVisible();
  await p.locator("#viewBtn").click();
  await expect(p.locator("#motionBox")).toBeVisible();
  // Play through at 4x: motion keeps up to the end, nothing scrolls sideways.
  await p.locator("#speedBtn").click();
  await p.locator("#speedBtn").click();
  await p.keyboard.press("Home");
  await p.keyboard.press(" ");
  await expect(p.locator("#playBtn")).toHaveAttribute("aria-pressed", "false", { timeout: 20_000 });
  await expect(frame.locator("#h2")).toHaveText("Second page");
  expect(await p.evaluate(() => (window as any).__replayScriptRan)).toBeUndefined();
  const { scrollWidth, clientWidth } = await p.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  await p.close();
});

test("the standalone player plays the motion of the same recording on a plain page", async ({ h }) => {
  const rec = store(h).list().find((r) => r.recordingId === recordingId)!;
  const manifest = JSON.parse(readFileSync(join(rec.dir, "manifest.json"), "utf8"));
  const stepsText = readFileSync(join(rec.dir, "steps.jsonl"), "utf8");
  const chunks = readdirSync(join(rec.dir, "motion"))
    .sort()
    .map((f) => readFileSync(join(rec.dir, "motion", f)).toString("base64"));
  const player = readFileSync(join(process.cwd(), "packages/bridge/dist/replay-player/replay-player.js"), "utf8");
  const p = await h.ctx.newPage();
  await p.goto(`${h.A}/index.html`);
  await p.setContent(`<!doctype html><html><body><div id="r"></div></body></html>`);
  await p.addScriptTag({ content: player });
  const clickSeq = store(h)
    .get(recordingId)!
    .steps.findIndex((s) => s.tool === "act.click");
  await p.evaluate(
    async ({ manifest, stepsText, chunks, start }) => {
      const urls = chunks.map((b64: string) => URL.createObjectURL(new Blob([Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0))])));
      (window as any).ctl = await (window as any).TabAgentReplay.mount(document.getElementById("r"), {
        manifest,
        steps: stepsText,
        frameUrl: () => null,
        motion: { url: (name: string) => urls[Number(name.slice(7, 13)) - 1] },
        start,
        resources: false,
      });
    },
    { manifest, stepsText, chunks, start: clickSeq },
  );
  const toSite: string[] = [];
  p.on("request", (r) => {
    if (r.url().startsWith(`${h.A}/missing`)) toSite.push(r.url());
  });
  const frame = p.frameLocator("#r >> iframe");
  await expect(frame.locator("#list li")).toHaveText(["added item"], { timeout: 10_000 });
  await expect(frame.locator("#pw")).toHaveValue("•••");
  // With resources: false the recorded image never loads (the player's default is on, #246).
  expect(await p.locator("#r >> iframe").getAttribute("srcdoc")).not.toContain("https:");
  await sleep(500);
  expect(toSite).toEqual([]);
  await p.evaluate(() => (window as any).ctl.seek(0));
  await expect(frame.locator("#list li")).toHaveCount(0);
  expect(await p.evaluate(() => (window as any).__replayScriptRan)).toBeUndefined();
  await p.close();
});

test("a denylisted page records no motion, only a not-recorded marker with its origin", async ({ h }) => {
  await h.trustFixtures();
  await setRecording(h, true);
  const before = await h.sw.evaluate(async () => (await (globalThis as any).__tabagent.getSettings()).denylist);
  await h.sw.evaluate(async (d) => (globalThis as any).__tabagent.updateSettings({ denylist: [...d, "127.0.0.1"] }), before);
  try {
    const c = await h.mcp({ label: "motion-deny" });
    await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?deny=1&cross=${encodeURIComponent(h.B)}` });
    const snap = await h.ok(c, "page.snapshot");
    await sleep(700);
    await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /link "Go to the other site"/) });
    await sleep(1200);
    await h.ok(c, "session.end");
    await c.close();
    const rec = await ended(h, "motion-deny");
    const { text, lines } = motionOf(rec.dir);
    // The allowed page before the click has motion; the denylisted one only a marker.
    expect(lines.some((l) => l.k === "f" && l.url === `${h.A}/recording.html`)).toBe(true);
    expect(lines).toContainEqual(expect.objectContaining({ k: "n", reason: "denylisted", url: h.B }));
    expect(lines.filter((l) => l.k === "f").every((l) => !String(l.url).startsWith(h.B))).toBe(true);
    expect(text).not.toContain("The Tab Agent Story");
    // (The allowed page links to the other site, so its address may appear; its content must not.)
  } finally {
    await h.sw.evaluate(async (d) => (globalThis as any).__tabagent.updateSettings({ denylist: d }), before);
  }
});

test("OT3: a page that changes too fast stops motion with a notice; steps carry on", async ({ h }) => {
  await h.trustFixtures();
  await setRecording(h, true);
  const c = await h.mcp({ label: "motion-heavy" });
  await h.ok(c, "nav.goto", { url: `${h.A}/motion-heavy.html` });
  const summary = () => {
    const r = recOf(h, "motion-heavy");
    if (!r) return "no recording yet";
    const kinds: Record<string, number> = {};
    for (const l of motionOf(r.dir).lines) {
      const k = `${l.k}${l.reason ? `:${l.reason}` : ""}`;
      kinds[k] = (kinds[k] ?? 0) + 1;
    }
    return `motion lines by kind ${JSON.stringify(kinds)}, manifest motion ${JSON.stringify(store(h).get(r.recordingId)?.manifest.motion)}`;
  };
  try {
    await expect
      .poll(
        () => {
          const r = recOf(h, "motion-heavy");
          return r ? motionOf(r.dir).lines.some((l) => l.k === "x" && l.reason === "rate") : false;
        },
        { timeout: 20_000 },
      )
      .toBe(true);
  } catch (e) {
    throw new Error(`motion never stopped for rate: ${summary()}`, { cause: e });
  }
  const snap = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.click", { ref: Harness.ref(snap.text, /button "Start"/) });
  await h.ok(c, "session.end");
  await c.close();
  // The heavy page keeps the browser busy for as long as it is open; close it so later tests (and the
  // worker) aren't slowed down by it.
  for (const pg of h.ctx.pages()) if (pg.url().includes("motion-heavy")) await pg.close().catch(() => {});
  const rec = await ended(h, "motion-heavy");
  expect(rec.stepCount).toBe(3);
  const p = await h.ctx.newPage();
  await p.goto(`${REPLAY}?recording=${rec.recordingId}`);
  // Keys do nothing until the steps have loaded.
  await expect(p.locator("#steps .rp-step")).toHaveCount(3);
  await p.keyboard.press("End");
  await expect(p.locator("#steps .rp-step").last()).toHaveClass(/current/);
  await expect(p.locator("#caption")).toContainText("changed too fast", { timeout: 15_000 });
  await expect(p.locator("#motionBox")).toBeHidden();
  await p.close();
});
