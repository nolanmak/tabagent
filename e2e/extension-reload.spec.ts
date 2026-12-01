import { execFile } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { Harness } from "./harness";

const run = promisify(execFile);
const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const EXT = join(process.cwd(), "packages/extension/dist");

test("extension reload reconnects and reports the build id from disk", async () => {
  test.setTimeout(60_000);
  const temp = mkdtempSync(join(tmpdir(), "tabagent-reload-"));
  const extensionDir = join(temp, "extension");
  const h = new Harness({ extensionDir });
  try {
    cpSync(EXT, extensionDir, { recursive: true });
    await h.start();

    const manifestPath = join(extensionDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.version_name).toBeTruthy();
    const buildId = `${manifest.version_name}-reload`;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version_name: buildId }));

    const env = { ...process.env, TABAGENT_HOME: h.home, TABAGENT_PORT: String(h.port) };
    const { TABAGENT_TOKEN: _token, ...ownerEnv } = env as NodeJS.ProcessEnv;
    const { stdout } = await run(process.execPath, [CLI, "extension", "reload"], { env: ownerEnv, timeout: 20_000 });
    expect(stdout).toContain(`reconnected (v${manifest.version}, build ${buildId})`);
  } finally {
    await h.stop();
    rmSync(temp, { recursive: true, force: true });
  }
});
