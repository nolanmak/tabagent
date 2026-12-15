// #224 `tabagent extension reload`: the CLI asks the real extension to reload itself from disk, it reconnects to
// the bridge, and the CLI reports the build id now on disk. The extension loads from a temp copy of dist/ so this
// spec can change files under it without touching the folder other specs load.
import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test as base, expect } from "@playwright/test";
import { buildIdOf } from "../packages/protocol/src/index";
import { Harness } from "./harness";

const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const DIST = join(process.cwd(), "packages/extension/dist");
const run = promisify(execFile);

const test = base.extend<{}, { w: { h: Harness; ext: string } }>({
  w: [
    async ({}, use) => {
      const ext = mkdtempSync(join(tmpdir(), "tabagent-ext-"));
      cpSync(DIST, ext, { recursive: true });
      const h = new Harness({ extDir: ext });
      await h.start();
      await developerMode(h);
      await use({ h, ext });
      await h.stop();
    },
    { scope: "worker", timeout: 60_000 },
  ],
});
test.describe.configure({ mode: "serial" });

/**
 * Turn on Developer mode, as anyone who loads an unpacked build has it. Without it, Chrome unloads an unpacked
 * extension on chrome.runtime.reload() instead of loading it again (seen with --load-extension in this harness).
 */
async function developerMode(h: Harness) {
  const p = await h.ctx.newPage();
  try {
    await p.goto("chrome://extensions");
    const on = await p.evaluate(async () => {
      const dp = (globalThis as any).chrome.developerPrivate;
      await dp.updateProfileConfiguration({ inDeveloperMode: true });
      return (await dp.getProfileConfiguration()).inDeveloperMode;
    });
    if (on !== true) throw new Error("could not turn on Developer mode");
  } finally {
    await p.close();
  }
}

const cli = async (h: Harness, args: string[], env: Record<string, string> = {}) => {
  try {
    const r = await run(process.execPath, [CLI, ...args], { env: { ...process.env, TABAGENT_HOME: h.home, ...env } });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e: any) {
    return { code: e.code as number, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
};

test("tabagent extension version shows the build id on disk", async ({ w }) => {
  const onDisk = buildIdOf(JSON.parse(readFileSync(join(w.ext, "manifest.json"), "utf8")).version_name);
  expect(onDisk).toMatch(/^[0-9a-f]{10}$/);
  const r = await cli(w.h, ["extension", "version", "--json"]);
  expect(r.code).toBe(0);
  const list = JSON.parse(r.stdout);
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ buildId: onDisk, reload: true });
});

test("tabagent extension reload loads the new files from disk and reports the new build id", async ({ w }) => {
  const { h, ext } = w;
  const before = buildIdOf(JSON.parse(readFileSync(join(ext, "manifest.json"), "utf8")).version_name);
  // A "rebuild" on disk: new code in the worker and a new build id in the manifest.
  appendFileSync(join(ext, "background.js"), '\nglobalThis.__e2eReloadMarker = "rebuilt";\n');
  const m = JSON.parse(readFileSync(join(ext, "manifest.json"), "utf8"));
  m.version_name = `${m.version} build e2e-rebuilt-1`;
  writeFileSync(join(ext, "manifest.json"), JSON.stringify(m, null, 2));

  const newWorker = h.ctx.waitForEvent("serviceworker", { timeout: 20_000 });
  const t0 = Date.now();
  const r = await cli(h, ["extension", "reload"]);
  expect(r.stderr).toBe("");
  expect(r.code).toBe(0);
  const v0 = m.version.replace(/\./g, "\\.");
  expect(r.stdout.trim()).toMatch(new RegExp(`^Reloaded TabAgent in "[^"]+": ${v0} build e2e-rebuilt-1 \\(was ${v0} build ${before}\\)$`));
  expect(Date.now() - t0).toBeLessThan(15_000);

  h.sw = await newWorker;
  expect(await h.sw.evaluate(() => (globalThis as any).__e2eReloadMarker)).toBe("rebuilt");
  // The reloaded extension is paired and usable without anyone touching it.
  await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.status()), { timeout: 15_000 }).toBe("connected");
  const v = JSON.parse((await cli(h, ["extension", "version", "--json"])).stdout);
  expect(v[0].buildId).toBe("e2e-rebuilt-1");
  const c = await h.mcp({ label: "after-reload" });
  const tabs = await h.call(c, "tabs", { action: "list" });
  expect(tabs.isError, tabs.text).toBe(false);

  const audit = readFileSync(join(h.home, "audit.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((l) => l.event === "extension.reloaded");
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ caller: "local", data: { outcome: "reloaded", fromBuildId: before, toBuildId: "e2e-rebuilt-1" } });
});

test("an agent token cannot reload the extension, and no MCP tool can", async ({ w }) => {
  const { h } = w;
  const tok = (await cli(h, ["token", "create", "--name", "e2e-agent", "--caps", "full"])).stdout.trim();
  expect(tok.length).toBeGreaterThan(10);
  const r = await fetch(`http://127.0.0.1:${h.port}/v1/extension/reload`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: "{}" });
  expect(r.status).toBe(403);
  const c = await h.mcp({ token: tok, label: "agent" });
  const { tools } = await c.listTools();
  expect(tools.some((t) => /extension|reload_ext/i.test(t.name))).toBe(false);
});
