import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const WATCH_PARENT = fileURLToPath(new URL("./bridge-parent.mjs", import.meta.url));

export function spawnBridge(cli: string, home: string) {
  return spawn(process.execPath, ["--import", WATCH_PARENT, cli, "serve"], {
    env: { ...process.env, TABAGENT_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export async function stopBridge(bridge: ChildProcess) {
  if (!bridge.pid || bridge.exitCode !== null || bridge.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => bridge.kill("SIGKILL"), 1000);
    bridge.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    bridge.kill("SIGTERM");
  });
}
