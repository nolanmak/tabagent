// #219 `tabagent watch`, L2 exit (docs/specs/live-view.md LV7): against a real fixture session with live view on,
// `tabagent watch --list --json` lists it and `tabagent watch --once --format kitty` prints one valid kitty
// graphics sequence (a=T, f=100, image id 1, cell sizing, 4096-byte chunks) whose payload is a PNG of the masked
// frame: the password and card fields are the mask colour, a plain swatch keeps its colour.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { MASK_RGB } from "../packages/extension/src/pure/recording";
import { test, expect, Harness } from "./fixture";
import { imageProbe, near } from "./pixels";

test.describe.configure({ mode: "serial" });

const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const MAGENTA = [255, 0, 255] as const;
const run = promisify(execFile);
const cli = async (h: Harness, args: string[], env: Record<string, string> = {}) =>
  (await run(process.execPath, [CLI, ...args], { env: { ...process.env, TABAGENT_HOME: h.home, ...env }, maxBuffer: 64 * 1024 * 1024 })).stdout;

/** A kitty graphics sequence as its APC commands; fails if anything else is in between. */
function kittyCommands(s: string): { keys: Record<string, string>; payload: string }[] {
  const out: { keys: Record<string, string>; payload: string }[] = [];
  const re = /\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g;
  let m: RegExpExecArray | null;
  let at = 0;
  while ((m = re.exec(s))) {
    expect(m.index, "nothing between kitty commands").toBe(at);
    at = m.index + m[0].length;
    out.push({ keys: Object.fromEntries(m[1].split(",").map((kv) => kv.split("=") as [string, string])), payload: m[2] ?? "" });
  }
  expect(at, "output is only kitty commands").toBe(s.length);
  return out;
}

test.afterAll(async ({ h }) => {
  await cli(h, ["config", "live.enabled", "off"]);
});

test("tabagent watch --once --format kitty prints a kitty sequence carrying a PNG of the masked frame", async ({ h }) => {
  await h.trustFixtures();
  await cli(h, ["config", "live.enabled", "on"]);
  // The bridge re-reads config.json on its next request (or within 5 s) and pushes live.config.
  await expect
    .poll(
      async () => {
        await cli(h, ["watch", "--list", "--json"]).catch(() => "");
        return h.sw.evaluate(() => (globalThis as any).__tabagent.liveConfig().enabled);
      },
      { timeout: 15_000 },
    )
    .toBe(true);

  const c = await h.mcp({ label: "watch-kitty" });
  await h.ok(c, "nav.goto", { url: `${h.A}/recording.html?watch=1` });
  const snap = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.type", { ref: Harness.ref(snap.text, /textbox "Password"/), text: "hunter2-watch" });

  let id = "";
  await expect
    .poll(async () => {
      const rows = JSON.parse(await cli(h, ["watch", "--list", "--json"])) as { sessionId: string; label?: string }[];
      id = rows.find((r) => r.label === "watch-kitty")?.sessionId ?? "";
      return id;
    })
    .not.toBe("");

  const out = await cli(h, ["watch", "--once", "--format", "kitty", "--session", id], { COLUMNS: "100", LINES: "40" });
  expect(out.endsWith("\n")).toBe(true);
  expect(out).not.toContain("hunter2");
  const cmds = kittyCommands(out.slice(0, -1));
  expect(cmds[0].keys).toMatchObject({ a: "T", f: "100", i: "1", q: "2" });
  expect(Number(cmds[0].keys.c)).toBeGreaterThan(0);
  expect(Number(cmds[0].keys.c)).toBeLessThanOrEqual(100);
  expect(Number(cmds[0].keys.r)).toBeGreaterThan(0);
  expect(Number(cmds[0].keys.r)).toBeLessThanOrEqual(38);
  expect(cmds.map((x) => x.keys.m)).toEqual([...cmds.slice(1).map(() => "1"), "0"]);
  for (const x of cmds) expect(x.payload.length).toBeLessThanOrEqual(4096);
  const b64 = cmds.map((x) => x.payload).join("");
  const png = Buffer.from(b64, "base64");
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // Pixel test on the PNG: masked fields are the mask colour, the plain swatch is not.
  const agent = h.ctx.pages().find((p) => p.url().includes("watch=1"))!;
  const geo = await agent.evaluate(() => {
    const r = (id: string) => {
      const b = document.getElementById(id)!.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    };
    return { vw: innerWidth, pw: r("pw"), card: r("card"), control: r("control") };
  });
  const probe = await h.ctx.newPage();
  const { width } = await imageProbe(probe, `data:image/png;base64,${b64}`, [[0, 0]]);
  const k = width / geo.vw;
  const at = (p: { x: number; y: number }): [number, number] => [Math.round(p.x * k), Math.round(p.y * k)];
  const { pixels } = await imageProbe(probe, `data:image/png;base64,${b64}`, [at(geo.pw), at(geo.card), at(geo.control)]);
  expect(near(pixels[0], MASK_RGB), `password pixel ${pixels[0]}`).toBe(true);
  expect(near(pixels[1], MASK_RGB), `card pixel ${pixels[1]}`).toBe(true);
  expect(near(pixels[2], MAGENTA, 40), `control pixel ${pixels[2]}`).toBe(true);
  await probe.close();
  await c.close();
});

test("tabagent watch --once with live view off fails with the hint", async ({ h }) => {
  await cli(h, ["config", "live.enabled", "off"]);
  await expect
    .poll(
      async () => {
        await cli(h, ["watch", "--list", "--json"]).catch(() => "");
        return h.sw.evaluate(() => (globalThis as any).__tabagent.liveConfig().enabled);
      },
      { timeout: 15_000 },
    )
    .toBe(false);
  const err = await cli(h, ["watch", "--once", "--format", "text"]).then(
    () => null,
    (e: { code: number; stderr: string }) => e,
  );
  expect(err?.code).toBe(1);
  expect(err?.stderr).toContain("PERMISSION_DENIED");
  expect(err?.stderr).toContain("tabagent config live.enabled on");
});
