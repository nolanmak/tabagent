// #188 "Allow agents in Gmail" on the bridge: `tabagent config gmail.allow on|off`, gmail.config pushed to
// a Gmail-capable extension after welcome and when config.json changes, and gmail.set from the paired
// socket (the panel toggle) saved as gmail.allow.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, saveConfig } from "../src/config";
import { configCommand, helpText } from "../src/commands";
import type { Daemon } from "../src/daemon";
import { gmailAllowOf, gmailConfigCommand } from "../src/gmail";
import { FakeExt, pairedExt, startDaemon, tempHome } from "./helpers";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("tabagent config gmail.allow", () => {
  it("on / off write gmail.allow and keep the rest of config.json; anything else is a usage error", () => {
    const home = tempHome();
    const before = loadConfig();
    expect(gmailAllowOf(before)).toBeNull();
    const on = configCommand(["gmail.allow", "on"]);
    expect(on.code).toBe(0);
    expect(on.out[0]).toMatch(/Gmail: on/);
    expect(on.out[0]).toMatch(/send still asks/);
    expect(on.out[0]).toMatch(/Passwords, your Google account and password managers stay blocked/);
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(raw.gmail).toEqual({ allow: true });
    expect(raw.secret).toBe(before.secret);
    expect(configCommand(["gmail.allow", "off"]).out[0]).toMatch(/Gmail: off/);
    expect(gmailAllowOf(loadConfig())).toBe(false);
    for (const [k, v] of [
      ["gmail.allow", "yes"],
      ["gmail.allow", undefined],
      ["gmail.other", "on"],
    ] as const) {
      const r = gmailConfigCommand(k, v);
      expect(r.code).toBe(1);
      expect(r.err[0]).toMatch(/gmail\.allow on\|off/);
    }
  });
  it("is in the help text", () => {
    expect(helpText()).toContain("tabagent config gmail.allow on|off");
  });
  it("gmailAllowOf treats anything but a boolean as not set", () => {
    expect(gmailAllowOf({})).toBeNull();
    expect(gmailAllowOf({ gmail: {} })).toBeNull();
    expect(gmailAllowOf({ gmail: { allow: "on" as never } })).toBeNull();
    expect(gmailAllowOf({ gmail: { allow: true } })).toBe(true);
  });
});

describe("daemon wiring", () => {
  let d: Daemon | undefined;
  afterEach(async () => {
    await d?.stop();
    d = undefined;
  });

  it("advertises gmail; pushes gmail.config (null when unset) after welcome and again when the CLI changes it", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["gmail"]);
    expect(e.msgs.find((m) => m.type === "welcome").features).toContain("gmail");
    expect((await e.next("gmail.config")).allow).toBeNull();
    configCommand(["gmail.allow", "on"]);
    const cfg = loadConfig();
    await fetch(`${r.base}/v1/status`, { headers: { authorization: `Bearer ${cfg.secret}` } });
    expect((await e.next("gmail.config")).allow).toBe(true);
    e.close();
  });

  it("an extension without the feature gets no gmail.config", async () => {
    const r = await startDaemon();
    d = r.d;
    const plain = await pairedExt(r.d);
    await sleep(50);
    expect(plain.msgs.some((m) => m.type === "gmail.config")).toBe(false);
    plain.close();
  });

  it("gmail.set from the paired extension is saved as gmail.allow and the next connect gets it", async () => {
    const r = await startDaemon();
    d = r.d;
    const e = await pairedExt(r.d, undefined, ["gmail"]);
    await e.next("gmail.config");
    e.send({ type: "gmail.set", allow: true });
    await sleep(100);
    expect(gmailAllowOf(loadConfig())).toBe(true);
    e.close();
    await sleep(50);
    const again = new FakeExt(r.d.port);
    expect((await again.hello({ secret: r.cfg.secret, features: ["gmail"] })).type).toBe("welcome");
    expect((await again.next("gmail.config")).allow).toBe(true);
    // A malformed gmail.set changes nothing.
    again.send({ type: "gmail.set", allow: "off" });
    await sleep(100);
    expect(gmailAllowOf(loadConfig())).toBe(true);
    again.send({ type: "gmail.set", allow: false });
    await sleep(100);
    expect(gmailAllowOf(loadConfig())).toBe(false);
    again.close();
  });

  it("keeps a hand-edited gmail.allow when other config changes", async () => {
    const r = await startDaemon();
    d = r.d;
    const cfg = loadConfig();
    cfg.gmail = { allow: true };
    saveConfig(cfg);
    const e = await pairedExt(r.d, undefined, ["gmail"]);
    await fetch(`${r.base}/v1/status`, { headers: { authorization: `Bearer ${cfg.secret}` } });
    expect((await e.next("gmail.config", (m) => m.allow === true)).allow).toBe(true);
    e.close();
  });
});
