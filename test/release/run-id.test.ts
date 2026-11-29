// #176 RD12 against the built CLI: TABAGENT_RUN_ID is validated before anything reaches the bridge, and a valid
// one (with a non-ASCII label) is sent as headers the bridge accepts. Lives here, after `npm run build`, because
// it needs this branch's dist/cli.js.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLI, freePort, requireBuilt, tempHome } from "./helpers";

const run = promisify(execFile);
let serve: ChildProcess | undefined;
let env: Record<string, string>;

beforeAll(async () => {
  requireBuilt(CLI);
  const port = await freePort();
  env = { ...(process.env as Record<string, string>), TABAGENT_HOME: tempHome(), TABAGENT_PORT: String(port) };
  serve = spawn(process.execPath, [CLI, "serve"], { env, stdio: "ignore" });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const ok = await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.ok, () => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("bridge did not start");
});
afterAll(() => serve?.kill("SIGTERM"));

describe("TABAGENT_RUN_ID (RD12)", () => {
  it("a malformed id stops `tabagent mcp` and tool calls; a valid one reaches the bridge", async () => {
    const bad = { ...env, TABAGENT_RUN_ID: "web turn/1" };
    const tool = await run(process.execPath, [CLI, "nav.goto", "--json", '{"url":"http://x.test"}'], { env: bad }).catch((e) => e);
    expect(tool.code).toBe(1);
    expect(tool.stderr).toMatch(/^BAD_REQUEST: TABAGENT_RUN_ID: Run ids are/);
    const mcp = await run(process.execPath, [CLI, "mcp"], { env: bad, timeout: 10_000 }).catch((e) => e);
    expect(mcp.code).toBe(1);
    expect(mcp.stderr).toMatch(/TABAGENT_RUN_ID/);
    // A valid id passes validation and the bridge accepts its headers (it answers NO_EXTENSION, not BAD_REQUEST).
    const ok = await run(process.execPath, [CLI, "nav.goto", "--json", '{"url":"http://x.test"}'], { env: { ...env, TABAGENT_RUN_ID: "web:1", TABAGENT_RUN_LABEL: "Café ☕" } }).catch((e) => e);
    expect(ok.stderr).toMatch(/^NO_EXTENSION/);
  });
});
