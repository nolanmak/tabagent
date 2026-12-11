import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, test } from "@playwright/test";
import { stopBridge } from "./bridge-process";
import { Harness } from "./harness";
import { authServer } from "./fixtures/auth/server";

const CLI = fileURLToPath(new URL("../packages/bridge/dist/cli.js", import.meta.url));
const TREE = fileURLToPath(new URL("./stubs/agent-tree.mjs", import.meta.url));

async function isListening(port: number) {
  try {
    await fetch(`http://127.0.0.1:${port}/v1/health`, { signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

function pidIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

test("the auth fixture closes even when a client leaves a request open", async () => {
  const fixture = await authServer();
  const socket = createConnection(fixture.port, "127.0.0.1");
  const socketClosed = once(socket, "close");
  const requestStarted = once(fixture.server, "request");
  socket.write("POST /auth/signup HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\nemail=");
  let closing: Promise<void> | undefined;
  try {
    await requestStarted;
    let stopped = false;
    closing = fixture.close().then(() => { stopped = true; });
    await expect.poll(() => stopped, { timeout: 1_000 }).toBe(true);
  } finally {
    socket.destroy();
    await socketClosed;
    await (closing ?? fixture.close());
  }
});

test("the bridge exits when its harness worker is killed", async () => {
  test.skip(process.platform === "win32", "requires POSIX SIGKILL and PID probing");
  const home = mkdtempSync(join(tmpdir(), "tabagent-e2e-"));
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = (reservation.address() as { port: number }).port;
  reservation.close();
  await once(reservation, "close");
  writeFileSync(join(home, "config.json"), JSON.stringify({ port }));
  const worker = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { spawnBridge } from ${JSON.stringify(new URL("./bridge-process.ts", import.meta.url).href)};
    const bridge = spawnBridge(process.argv[1], process.argv[2], Number(process.argv[3]));
    bridge.stdout.once("data", () => process.send(bridge.pid));
  `, CLI, home, String(port)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(worker, "exit");
  let pid: number | undefined;
  try {
    const ready = await Promise.race([once(worker, "message"), exited.then(() => {
      throw new Error("Harness worker exited before its bridge was ready");
    })]);
    pid = ready[0] as number;
    await expect.poll(() => isListening(port)).toBe(true);
    worker.kill("SIGKILL");
    await exited;
    await expect.poll(async () => ({
      alive: pidIsAlive(pid!),
      listening: await isListening(port),
    }), { timeout: 7000 }).toEqual({ alive: false, listening: false });
  } finally {
    worker.kill("SIGKILL");
    await exited;
    if (pid !== undefined && pidIsAlive(pid)) process.kill(pid, "SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
});

test("stop waits for a stubborn bridge to exit and removes its home", async () => {
  test.skip(process.platform === "win32", "requires a catchable SIGTERM");
  const h = new Harness();
  h.home = mkdtempSync(join(tmpdir(), "tabagent-e2e-"));
  h.bridge = spawn(process.execPath, ["-e", `
    process.on("SIGTERM", () => {});
    console.log("ready");
    setInterval(() => {}, 1000);
  `], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(h.bridge, "exit");
  try {
    await once(h.bridge.stdout!, "data");
    await h.stop();
    expect(h.bridge.signalCode).toBe("SIGKILL");
    expect(existsSync(h.home)).toBe(false);
  } finally {
    h.bridge.kill("SIGKILL");
    await exited;
    rmSync(h.home, { recursive: true, force: true });
  }
});

test("normal stop removes the browser profile as well as the bridge home", async () => {
  const h = new Harness();
  let profileRoot: string | undefined;
  try {
    await h.start();
    const page = await h.ctx.newPage();
    await page.goto("chrome://version/");
    profileRoot = dirname(await page.locator("#profile_path").innerText());
    expect(existsSync(profileRoot)).toBe(true);
    await h.stop();
    expect(existsSync(h.home)).toBe(false);
    expect(existsSync(profileRoot)).toBe(false);
  } finally {
    await h.stop();
    if (profileRoot) rmSync(profileRoot, { recursive: true, force: true });
  }
});

test("managed MCP proxies recover from an outage without spawning their own bridge", async () => {
  const h = new Harness();
  let inboxAttempts = 0;
  // A non-bridge listener makes attempted detached spawns fail safely during the outage.
  const outage = createHttpServer((req, res) => {
    if (req.url === "/v1/inbox") inboxAttempts++;
    if (req.method === "POST") return res.destroy();
    res.writeHead(503, { "content-type": "application/json" }).end("{}");
  });
  try {
    await h.start();
    const { secret } = JSON.parse(readFileSync(join(h.home, "config.json"), "utf8"));
    const inboxRegistrations = async () => {
      const res = await fetch(`http://127.0.0.1:${h.port}/v1/status`, { headers: { authorization: `Bearer ${secret}` } });
      return (await res.json()).restSessions;
    };
    const established = await h.mcp({ env: { TABAGENT_HOME: join(h.home, "unused"), TABAGENT_PORT: "-1", TABAGENT_E2E_MANAGED: "0" } });
    await expect.poll(inboxRegistrations).toBe(1);
    expect((await h.call(established, "settings.get", {})).isError).toBe(false);
    await stopBridge(h.bridge);
    outage.listen(h.port, "127.0.0.1");
    await once(outage, "listening");
    // The established client retries independently even without another tool call.
    await expect.poll(() => inboxAttempts).toBeGreaterThan(0);
    const offline = await h.call(established, "settings.get", {});
    expect(offline.isError).toBe(true);
    expect(offline.text).toContain("Cannot reach the TabAgent bridge");
    const wrapped = await h.connectMcp(new Client({ name: "wrapped-offline", version: "1" }), new StdioClientTransport({
      command: process.execPath,
      args: [TREE, "npm", "--profile", "full"],
      env: h.cliEnv({ TA_NODE: process.execPath, TA_CLI: CLI }),
    }));
    expect(existsSync(join(h.home, "bridge.log"))).toBe(false);

    outage.closeAllConnections();
    await new Promise<void>((resolve) => outage.close(() => resolve()));
    await h.restartBridge();
    await expect.poll(inboxRegistrations, { timeout: 10_000 }).toBe(2);
    for (const client of [established, wrapped]) {
      expect((await h.call(client, "settings.get", {})).isError).toBe(false);
    }
  } finally {
    outage.closeAllConnections();
    await new Promise<void>((resolve) => outage.close(() => resolve()));
    await h.stop();
  }
});

test("failed in-process setup restores the worker environment and closes the fixture listeners", async () => {
  const previousHome = process.env.TABAGENT_HOME;
  const previousPort = process.env.TABAGENT_PORT;
  const setupError = new Error("fixture setup failed");
  const h = new Harness({ inProcess: async () => {
    expect(process.env.TABAGENT_HOME).toBe(h.home);
    expect(process.env.TABAGENT_PORT).toBe(String(h.port));
    throw setupError;
  } });
  await expect(h.start()).rejects.toBe(setupError);
  expect(process.env.TABAGENT_HOME).toBe(previousHome);
  expect(process.env.TABAGENT_PORT).toBe(previousPort);
  expect(h.servers.every((server) => !server.listening)).toBe(true);
  expect(existsSync(h.home)).toBe(false);
});

test("final stop fences a pending in-process start and rejects overlapping owners", async () => {
  const previousHome = process.env.TABAGENT_HOME;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let resume!: () => void;
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  const h = new Harness({ inProcess: async () => {
    enter();
    await resumed;
    return {};
  } });
  const other = new Harness({ inProcess: async () => ({}) });
  const starting = h.start();
  const rejectedStart = expect(starting).rejects.toThrow("Harness teardown has started");
  try {
    await entered;
    await expect(h.start()).rejects.toThrow("already started");
    await expect(other.start()).rejects.toThrow("owns this worker");
    expect(process.env.TABAGENT_HOME).toBe(h.home);
    const stop = h.stop();
    expect(h.stop()).toBe(stop);
    resume();
    await rejectedStart;
    await stop;
    expect(process.env.TABAGENT_HOME).toBe(previousHome);
    expect(existsSync(h.home)).toBe(false);
  } finally {
    resume();
    await Promise.allSettled([starting, rejectedStart, h.stop(), other.stop()]);
  }
});

test("a timed-out in-process stop retains the home and closes the late daemon", async () => {
  const oldHome = process.env.TABAGENT_HOME;
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  let resume!: () => void;
  const resumed = new Promise<void>((resolve) => { resume = resolve; });
  const h = new Harness({ inProcess: async () => ({
    auth: {
      start: async () => { enter(); await resumed; },
      stop: async () => {},
    },
  }) });
  const starting = h.start().catch((error: unknown) => error);
  try {
    await entered; // Daemon.start has bound the listener and reached auth startup.
    expect(await isListening(h.port)).toBe(true);
    await expect(h.stop()).rejects.toThrow("Harness teardown failed");
    expect(h.servers.every((server) => !server.listening)).toBe(true);
    expect(existsSync(h.home)).toBe(true);
    expect(process.env.TABAGENT_HOME).toBe(h.home);

    resume();
    const startupError = await starting;
    expect(startupError).toBeInstanceOf(AggregateError);
    await expect.poll(() => isListening(h.port)).toBe(false);
    await expect.poll(() => process.env.TABAGENT_HOME).toBe(oldHome);
  } finally {
    resume();
    await starting;
    if (h.home && !(await isListening(h.port))) rmSync(h.home, { recursive: true, force: true });
  }
});

test("final stop wins a restart race without affecting another harness", async () => {
  const h = new Harness();
  const other = new Harness();
  try {
    await h.start();
    await other.start();
    const original = h.bridge;
    const restarting = expect(h.restartBridge()).rejects.toThrow("Harness teardown has started");
    const duplicate = expect(h.restartBridge()).rejects.toThrow("restart is already in progress");
    await Promise.all([h.stop(), restarting, duplicate]);
    expect(h.bridge).toBe(original);
    expect(await isListening(h.port)).toBe(false);
    expect(existsSync(h.home)).toBe(false);
    expect(await isListening(other.port)).toBe(true);
  } finally {
    await Promise.all([h.stop(), other.stop()]);
  }
});
