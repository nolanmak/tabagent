import type { LiveConfig } from "@tabagent/protocol";
import { loadConfig, saveConfig, type Config } from "./config";

export function liveConfigOf(cfg: Config): LiveConfig {
  const fps = cfg.live?.fps;
  return {
    type: "live.config",
    enabled: cfg.live?.enabled === true,
    fps: typeof fps === "number" && Number.isInteger(fps) && fps >= 1 && fps <= 5 ? fps : 2,
    allowGmail: cfg.live?.allowGmail === true,
  };
}

export function saveLiveConfig(patch: Config["live"]) {
  const cfg = loadConfig();
  cfg.live = { ...cfg.live, ...patch };
  saveConfig(cfg);
  return cfg.live;
}

export function liveConfigCommand(key: string, value?: string) {
  if (key === "live.fps" && value && /^[1-5]$/.test(value)) saveLiveConfig({ fps: Number(value) });
  else if ((key === "live.enabled" || key === "live.allowGmail") && (value === "on" || value === "off")) {
    saveLiveConfig({ [key.slice(5)]: value === "on" });
  } else {
    return { code: 1, out: [], err: ["Usage: tabagent config live.enabled|live.allowGmail on|off, or tabagent config live.fps 1–5"] };
  }
  return { code: 0, out: [`${key} = ${value}`], err: [] };
}
