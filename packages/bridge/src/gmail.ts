// #188 "Allow agents in Gmail" on the bridge side: config.json `gmail.allow`, set by
// `tabagent config gmail.allow on|off` or by the side panel toggle (gmail.set on the paired socket),
// and pushed to the extension (gmail.config) after welcome and whenever config.json changes.
import { loadConfig, saveConfig, type Config } from "./config";

export interface GmailConfigShape {
  /** true: mail.google.com is open to agents. Unset: the extension keeps its own (panel) value. */
  allow?: boolean;
}

/** The bridge's gmail.allow: true, false, or null when it is not set (or not a boolean). */
export function gmailAllowOf(cfg: Pick<Config, "gmail">): boolean | null {
  const a = cfg.gmail?.allow;
  return typeof a === "boolean" ? a : null;
}

/** Save gmail.allow; keeps every other config key. */
export function saveGmailAllow(allow: boolean): Config {
  const cfg = loadConfig();
  cfg.gmail = { ...(cfg.gmail ?? {}), allow };
  saveConfig(cfg);
  return cfg;
}

const USAGE = "Usage: tabagent config gmail.allow on|off";

/** `tabagent config gmail.allow on|off`. The running bridge tells the extension within a few seconds. */
export function gmailConfigCommand(key: string, value: string | undefined): { code: number; out: string[]; err: string[] } {
  if (key !== "gmail.allow" || (value !== "on" && value !== "off")) return { code: 1, out: [], err: [USAGE] };
  saveGmailAllow(value === "on");
  return {
    code: 0,
    out: [
      value === "on"
        ? "Gmail: on. Agents can open mail.google.com (read, write and reply). Every send still asks in the TabAgent side panel. Passwords, your Google account and password managers stay blocked."
        : "Gmail: off. Agents cannot open mail.google.com.",
      "The running bridge tells the extension within a few seconds; the side panel shows the change.",
    ],
    err: [],
  };
}
