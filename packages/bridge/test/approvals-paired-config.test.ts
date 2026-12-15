// Stage 0a: the `approvals` block of config.json (paired phones, the public tailnet name, the Discord
// webhook and the machine label) and the `tabagent config approvals.*` keys.
import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { beforeEach, describe, expect, it } from "vitest";
import { readApprovalsConfig, validateNotifyUrl, validatePhoneName, validatePublicName, writeApprovalsConfig, type PairedPhone } from "../src/approvals/phones";
import { configCommand } from "../src/commands";
import { configPath, loadConfig, saveConfig } from "../src/config";
import { tempHome } from "./helpers";

const phone = (name: string, over: Partial<PairedPhone> = {}): PairedPhone => ({
  name,
  credentialId: `cred-${name}`,
  publicKey: "spki",
  signCount: 0,
  rpId: "mini.example.ts.net",
  backupEligible: true,
  createdAt: "2026-12-14T00:00:00.000Z",
  ...over,
});

beforeEach(() => {
  tempHome();
  loadConfig();
});

describe("approvals config", () => {
  it("defaults: no public name, no webhook, the hostname as label, no phones", () => {
    expect(readApprovalsConfig()).toEqual({ publicName: null, notify: null, machineLabel: hostname(), phones: [] });
  });
  it("round-trips phones and keeps the rest of config.json", () => {
    writeApprovalsConfig((a) => ({ ...a, phones: [phone("iphone")] }));
    const raw = JSON.parse(readFileSync(configPath(), "utf8"));
    expect(raw.secret).toBeTruthy();
    expect(readApprovalsConfig().phones).toEqual([phone("iphone")]);
  });
  it("drops invalid stored values instead of trusting them", () => {
    const raw = JSON.parse(readFileSync(configPath(), "utf8"));
    raw.approvals = { publicName: "http://x", notify: "http://discord.com/api/webhooks/1/a", machineLabel: 5, phones: [phone("ok"), { name: "broken" }, "x"] };
    writeFileSync(configPath(), JSON.stringify(raw));
    const a = readApprovalsConfig();
    expect(a.publicName).toBeNull();
    expect(a.notify).toBeNull();
    expect(a.machineLabel).toBe(hostname());
    expect(a.phones.map((p) => p.name)).toEqual(["ok"]);
  });
  it("a long-lived Config snapshot never writes back an old phone list (a revoked phone stays revoked)", () => {
    const snapshot = loadConfig(); // e.g. the running daemon's this.cfg
    writeApprovalsConfig((a) => ({ ...a, phones: [phone("iphone")] }));
    const withPhone = loadConfig();
    writeApprovalsConfig((a) => ({ ...a, phones: [] }));
    saveConfig(withPhone);
    expect(readApprovalsConfig().phones).toEqual([]);
    saveConfig(snapshot);
    expect(readApprovalsConfig().phones).toEqual([]);
  });
});

describe("validators", () => {
  it("public name: a DNS name (the passkey RP ID), lowercased; never an IP, URL or port", () => {
    expect(validatePublicName("Nols-Mac-Mini.tailfdbc7f.ts.net")).toBe("nols-mac-mini.tailfdbc7f.ts.net");
    for (const bad of ["", "localhost", "100.92.185.37", "https://mini.ts.net", "mini.ts.net:443", "mini..ts.net", "-a.ts.net", "a b.ts.net"]) expect(() => validatePublicName(bad)).toThrow();
  });
  it("notify: https only (the post leaves the tailnet)", () => {
    expect(validateNotifyUrl("https://discord.com/api/webhooks/1/abc")).toBe("https://discord.com/api/webhooks/1/abc");
    for (const bad of ["http://discord.com/api/webhooks/1/abc", "http://127.0.0.1:47625/x", "ftp://x", "nope"]) expect(() => validateNotifyUrl(bad)).toThrow();
  });
  it("phone names: 1-40 plain characters", () => {
    expect(validatePhoneName(" Nolan's iPhone ")).toBe("Nolan's iPhone");
    for (const bad of ["", " ", "x".repeat(41), "a\nb", "<b>"]) expect(() => validatePhoneName(bad)).toThrow();
  });
});

describe("tabagent config approvals.*", () => {
  it("sets and clears the public name, and prints the tailscale serve command", () => {
    const o = configCommand(["approvals.publicName", "nols-mac-mini.tailfdbc7f.ts.net"]);
    expect(o.code).toBe(0);
    expect(o.out.join("\n")).toContain("tailscale serve --bg --https=443 http://127.0.0.1:47617");
    expect(readApprovalsConfig().publicName).toBe("nols-mac-mini.tailfdbc7f.ts.net");
    expect(configCommand(["approvals.publicName", "off"]).code).toBe(0);
    expect(readApprovalsConfig().publicName).toBeNull();
    expect(configCommand(["approvals.publicName", "100.1.2.3"]).code).toBe(1);
  });
  it("sets the webhook (https only) and the machine label", () => {
    expect(configCommand(["approvals.notify", "http://discord.com/x"]).code).toBe(1);
    expect(configCommand(["approvals.notify", "https://discord.com/api/webhooks/1/abc"]).code).toBe(0);
    expect(configCommand(["approvals.machineLabel", "Mac mini"]).code).toBe(0);
    expect(readApprovalsConfig()).toMatchObject({ notify: "https://discord.com/api/webhooks/1/abc", machineLabel: "Mac mini" });
    expect(configCommand(["approvals.machineLabel", "default"]).code).toBe(0);
    expect(configCommand(["approvals.notify", "off"]).code).toBe(0);
    expect(readApprovalsConfig()).toMatchObject({ notify: null, machineLabel: hostname() });
  });
  it("phones cannot be set through tabagent config", () => {
    expect(configCommand(["approvals.phones", "[]"]).code).toBe(1);
  });
  it("config show hides the webhook URL (anyone holding it can post to the channel)", () => {
    configCommand(["approvals.notify", "https://discord.com/api/webhooks/1/secretpart"]);
    const shown = configCommand(["show"]).out.join("\n");
    expect(shown).not.toContain("secretpart");
    expect(shown).toContain("(set)");
  });
});
