// LV7 / L2: exercise the built CLI with the real bridge and masked extension capture.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { MASK_RGB } from "../packages/extension/src/pure/recording";
import { test, expect, Harness } from "./fixture";
import { imageProbe, near } from "./pixels";

const cli = join(process.cwd(), "packages/bridge/dist/cli.js");
const exec = promisify(execFile);

test("watch --once writes one Kitty image containing a masked PNG", async ({ h }) => {
  const env = { ...process.env, TABAGENT_HOME: h.home, TABAGENT_PORT: String(h.port) };
  const run = "web:live-watch-fixture";
  await h.trustFixtures({ recordSessions: false, recordMotion: false });
  const agent = await h.mcp({ label: "live-watch-fixture", env: { TABAGENT_RUN_ID: run } });
  try {
    await h.ok(agent, "nav.goto", { url: `${h.A}/recording.html?watch=once` });
    const snap = await h.ok(agent, "page.snapshot");
    await h.ok(agent, "act.type", { ref: Harness.ref(snap.text, /textbox "Password"/), text: "fixture-password" });
    const page = h.ctx.pages().find((p) => p.url().includes("watch=once"))!;
    const geo = await page.locator("#pw").evaluate((el) => {
      const field = el.getBoundingClientRect();
      return { width: innerWidth, x: field.left + field.width / 2, y: field.top + field.height / 2 };
    });
    await exec(process.execPath, [cli, "config", "live.enabled", "on"], { env });
    await expect.poll(async () => {
      const list = await exec(process.execPath, [cli, "watch", "--list"], { env }).catch(() => undefined);
      return list?.stdout;
    }, { timeout: 10_000 }).toContain("live-watch-fixture");

    const { stdout } = await exec(process.execPath, [cli, "watch", "--run", run, "--once", "--format", "kitty"], {
      env, timeout: 10_000, maxBuffer: 3_000_000,
    });
    const chunks = [...stdout.matchAll(/\x1b_G([^\x1b;]+)(?:;([A-Za-z0-9+/=]+))?\x1b\\/g)];
    expect(chunks.map(([sequence]) => sequence).join("")).toBe(stdout);
    expect(chunks[0][1]).toBe("a=d,d=i,i=1");
    expect(chunks[1][1]).toMatch(/^a=T,f=100,i=1,q=2,C=1,c=\d+,r=\d+,m=[01]$/);
    for (const [, params, data] of chunks.slice(1, -1)) {
      expect(params).toMatch(/m=1$/);
      expect(data).toHaveLength(4096);
    }
    expect(chunks.at(-1)![1]).toMatch(/m=0$/);
    const data = chunks.slice(1).map((chunk) => chunk[2]).join("");
    const png = Buffer.from(data, "base64");
    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    const scale = png.readUInt32BE(16) / geo.width;
    const { pixels } = await imageProbe(page, `data:image/png;base64,${data}`, [
      [Math.round(geo.x * scale), Math.round(geo.y * scale)],
    ]);
    expect(near(pixels[0], MASK_RGB)).toBe(true);
  } finally {
    await agent.close();
    await exec(process.execPath, [cli, "config", "live.enabled", "off"], { env });
  }
});
