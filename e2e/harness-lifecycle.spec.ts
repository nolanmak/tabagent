import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { Harness } from "./harness";

function pidIsAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

test("the bridge exits when its harness worker is killed", async () => {
  test.skip(process.platform === "win32", "requires POSIX SIGKILL and PID probing");
  const home = mkdtempSync(join(tmpdir(), "tabagent-e2e-"));
  const cli = join(home, "serve.mjs");
  writeFileSync(cli, 'console.log("ready"); setInterval(() => {}, 1000);');
  const worker = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { spawnBridge } from ${JSON.stringify(new URL("./bridge-process.ts", import.meta.url).href)};
    const bridge = spawnBridge(process.argv[1], process.argv[2]);
    bridge.stdout.once("data", () => process.send(bridge.pid));
  `, cli, home], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(worker, "exit");
  let pid: number | undefined;
  try {
    const ready = await Promise.race([once(worker, "message"), exited.then(() => {
      throw new Error("Harness worker exited before its bridge was ready");
    })]);
    pid = ready[0] as number;
    worker.kill("SIGKILL");
    await exited;
    await expect.poll(() => pidIsAlive(pid!), { timeout: 5000 }).toBe(false);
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
