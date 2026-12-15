// #218 live view (docs/specs/live-view.md LV4) on the bridge side: config.json `live.enabled`, `live.fps` and
// `live.allowGmail`, set by `tabagent config live.*` or by the panel toggle (live.set on the paired socket), and
// pushed to the extension (live.config) after welcome and whenever config.json changes. Agents have no path to
// any of them: settings.change refuses the keys, and live.set travels only on the paired extension socket.
import { LIVE_LIMITS } from "@tabagent/protocol";
import { loadConfig, saveConfig, type Config } from "./config";

export interface LiveSettings {
  enabled: boolean;
  fps: number;
  allowGmail: boolean;
  /** Sensitive fields shown in the live view (never in recordings). */
  unmasked: boolean;
}

/** The effective live settings: off, 2 fps and no Gmail unless the user set them. */
export function liveSettingsOf(cfg: Pick<Config, "live">): LiveSettings {
  const l = cfg.live ?? {};
  const fps = Number(l.fps);
  return {
    enabled: l.enabled === true,
    fps: Number.isInteger(fps) && fps >= LIVE_LIMITS.fpsMin && fps <= LIVE_LIMITS.fpsMax ? fps : LIVE_LIMITS.fpsDefault,
    allowGmail: l.allowGmail === true,
    unmasked: l.unmasked === true,
  };
}

/** Save live.enabled (the panel toggle); keeps every other config key. */
export function saveLiveEnabled(enabled: boolean): Config {
  const cfg = loadConfig();
  cfg.live = { ...(cfg.live ?? {}), enabled };
  saveConfig(cfg);
  return cfg;
}

const USAGE = "Usage: tabagent config live.enabled on|off | live.fps <1-5>|default | live.allowGmail on|off | live.unmasked on|off";

/** `tabagent config live.*`. The running bridge picks the change up within a few seconds. */
export function liveConfigCommand(key: string, value: string | undefined): { code: number; out: string[]; err: string[] } {
  const cfg = loadConfig();
  const live = { ...(cfg.live ?? {}) };
  if (key === "live.enabled" || key === "live.allowGmail" || key === "live.unmasked") {
    if (value !== "on" && value !== "off") return { code: 1, out: [], err: [USAGE] };
    if (key === "live.enabled") live.enabled = value === "on";
    else if (key === "live.allowGmail") live.allowGmail = value === "on";
    else live.unmasked = value === "on";
  } else if (key === "live.fps") {
    if (value === "default") delete live.fps;
    else {
      const n = Number(value);
      if (!value || !Number.isInteger(n) || n < LIVE_LIMITS.fpsMin || n > LIVE_LIMITS.fpsMax) return { code: 1, out: [], err: [USAGE] };
      live.fps = n;
    }
  } else return { code: 1, out: [], err: [USAGE] };
  cfg.live = live;
  saveConfig(cfg);
  const s = liveSettingsOf(cfg);
  return {
    code: 0,
    out: [
      s.enabled
        ? `Live view: on. Your CLI token, viewer tokens (tabagent token create <name> --viewer) and each client for its own sessions can watch agent tabs at GET /v1/live, masked like recordings, at most ${s.fps} frame${s.fps === 1 ? "" : "s"} per second.`
        : "Live view: off. GET /v1/live answers 403.",
      s.allowGmail ? "Gmail: shown live when agents are also allowed in Gmail." : "Gmail: never shown live (a placeholder instead).",
      s.unmasked
        ? "Sensitive fields: shown live, unmasked (card numbers, addresses, passwords on screen); recordings stay masked."
        : "Sensitive fields: masked in the live view (a page that cannot be masked shows a placeholder).",
      "The running bridge picks this up within a few seconds.",
    ],
    err: [],
  };
}
