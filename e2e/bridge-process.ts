import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const WATCH_PARENT = fileURLToPath(new URL("./bridge-parent.mjs", import.meta.url));

export function fixtureEnv(home: string, port: number, overrides?: Record<string, string>): Record<string, string> {
  return { ...process.env, ...overrides, TABAGENT_HOME: home, TABAGENT_PORT: String(port), TABAGENT_E2E_MANAGED: "1" };
}

export function spawnBridge(cli: string, home: string, port: number) {
  return spawn(process.execPath, ["--import", WATCH_PARENT, cli, "serve"], {
    env: fixtureEnv(home, port),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

const stopping = new WeakMap<ChildProcess, Promise<void>>();

export async function stopBridge(bridge: ChildProcess) {
  if (!bridge.pid || bridge.exitCode !== null || bridge.signalCode !== null) return;
  const pending = stopping.get(bridge);
  if (pending) return pending;

  const completion = new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(escalate);
      clearTimeout(deadline);
      bridge.off("exit", onExit);
      bridge.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onExit = () => finish();
    const onError = (error: Error) => finish(error);
    const escalate = setTimeout(() => bridge.kill("SIGKILL"), 2000);
    const deadline = setTimeout(() => finish(new Error(`Bridge PID ${bridge.pid} did not exit within 5 seconds`)), 5000);
    bridge.once("exit", onExit);
    bridge.once("error", onError);
    bridge.kill("SIGTERM");
  });
  stopping.set(bridge, completion);
  try {
    await completion;
  } finally {
    stopping.delete(bridge);
  }
}
