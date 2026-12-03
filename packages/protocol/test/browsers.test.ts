import { describe, expect, it } from "vitest";
import {
  AGENT_GRANT_CODES,
  BROWSER_SWITCH_FEATURE,
  browserDisplayName,
  BrowsersListSchema,
  BrowsersSetDefaultSchema,
  BrowserUpdateSchema,
  BridgeToExtSchema,
  ExtToBridgeSchema,
  getTool,
  HelloSchema,
  PROTOCOL_VERSION,
  resolveBrowser,
  toolsForProfiles,
  validateParams,
} from "@tabagent/protocol";

const ID = "0b7c1f4e-8f2a-4d3b-9e5c-1a2b3c4d5e6f";

describe("hello carries browser identity (MP2, MP8, MP10)", () => {
  it("accepts browserId, browserName and tabCount", () => {
    const h = HelloSchema.parse({ type: "hello", protocolVersion: PROTOCOL_VERSION, extensionVersion: "1", browserId: ID, browserName: "work", tabCount: 3 });
    expect(h).toMatchObject({ browserId: ID, browserName: "work", tabCount: 3 });
  });
  it("still accepts a legacy hello without them", () => {
    expect(HelloSchema.safeParse({ type: "hello", protocolVersion: PROTOCOL_VERSION, extensionVersion: "1" }).success).toBe(true);
  });
  it("rejects a malformed browserId", () => {
    expect(HelloSchema.safeParse({ type: "hello", protocolVersion: PROTOCOL_VERSION, extensionVersion: "1", browserId: "x y" }).success).toBe(false);
    expect(HelloSchema.safeParse({ type: "hello", protocolVersion: PROTOCOL_VERSION, extensionVersion: "1", browserId: "short" }).success).toBe(false);
  });
});

describe("browsers messages", () => {
  it("browser.update, browsers.setDefault and browsers.list are in the wire unions", () => {
    expect(ExtToBridgeSchema.safeParse({ type: "browser.update", browserName: "Personal", tabCount: 2 }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "browsers.setDefault", id: "r1", browserId: ID }).success).toBe(true);
    expect(BrowsersSetDefaultSchema.safeParse({ type: "browsers.setDefault", id: "r1", browserId: null }).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "browsers.list", self: ID, browsers: [{ id: ID, name: "w", connected: true, isDefault: false, tabCount: null }] }).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "browsers.defaultSet", id: "r1", ok: true }).success).toBe(true);
    expect(BrowsersListSchema.safeParse({ type: "browsers.list", self: ID, browsers: [{ id: ID }] }).success).toBe(false);
  });
  it("browser.update trims names and refuses empty ones", () => {
    expect(BrowserUpdateSchema.parse({ type: "browser.update", browserName: "  Work  " }).browserName).toBe("Work");
    expect(BrowserUpdateSchema.safeParse({ type: "browser.update", browserName: "   " }).success).toBe(false);
  });
  it("OTHER_PROFILE is a grant code", () => {
    expect(AGENT_GRANT_CODES).toContain("OTHER_PROFILE");
  });
});

describe("browserDisplayName (D1 order)", () => {
  it("label, else email, else Profile <short id>", () => {
    // A label the user typed wins over the account email (#227: the email is now asked for at pairing).
    expect(browserDisplayName({ email: "a@b.com", label: "Work", browserId: ID })).toBe("Work");
    expect(browserDisplayName({ email: "a@b.com", label: "  ", browserId: ID })).toBe("a@b.com");
    expect(browserDisplayName({ email: "", label: " Work ", browserId: ID })).toBe("Work");
    expect(browserDisplayName({ browserId: ID })).toBe("Profile 0b7c1f4e");
  });
});

describe("resolveBrowser (MP4)", () => {
  const known = [
    { id: ID, name: "work" },
    { id: "9f8e7d6c-0000-4000-8000-000000000000", name: "Personal" },
  ];
  it("exact id, unique prefix, then case-insensitive name", () => {
    expect(resolveBrowser(ID, known)).toEqual({ ok: true, id: ID });
    expect(resolveBrowser("9f8e", known)).toEqual({ ok: true, id: known[1].id });
    expect(resolveBrowser("PERSONAL", known)).toEqual({ ok: true, id: known[1].id });
  });
  it("unknown names are NOT_FOUND and list the known ones", () => {
    const r = resolveBrowser("home", known);
    expect(r).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(!r.ok && r.message).toContain('"work"');
  });
  it("ambiguous names are BAD_REQUEST and list the ids", () => {
    const r = resolveBrowser("dup", [
      { id: "aaaaaaaa-1", name: "dup" },
      { id: "bbbbbbbb-2", name: "Dup" },
    ]);
    expect(r).toMatchObject({ ok: false, code: "BAD_REQUEST" });
    expect(!r.ok && r.message).toContain("aaaaaaaa-1");
  });
  it("short prefixes never match ids", () => {
    expect(resolveBrowser("9f8", known).ok).toBe(false);
  });
});

describe("registry", () => {
  it("browsers is a bridge tool in core with no params", () => {
    const t = getTool("browsers")!;
    expect(t).toMatchObject({ handledBy: "bridge", level: "none" });
    expect(toolsForProfiles("core").map((x) => x.name)).toContain("browsers");
    expect(validateParams(t, {})).toEqual({});
  });
  it("tabs takes an optional profile", () => {
    const t = getTool("tabs")!;
    expect(validateParams(t, { action: "new", profile: "work" })).toMatchObject({ profile: "work" });
    expect(() => validateParams(t, { action: "new", profile: 7 })).toThrow();
  });
});

describe("profile switch (#248)", () => {
  it("browsers takes an optional action list | switch and a profile", () => {
    const t = getTool("browsers")!;
    expect(validateParams(t, {})).toEqual({});
    expect(validateParams(t, { action: "switch", profile: "home" })).toEqual({ action: "switch", profile: "home" });
    expect(() => validateParams(t, { action: "jump" })).toThrow();
    expect(t.handledBy).toBe("bridge");
    expect(t.profiles).toContain("core");
  });
  it("the ask, answer and release messages are on the wire unions", () => {
    const ask = { type: "browser.switch.ask", id: "q1", session: { id: "s", label: "bot", cap: "full", sites: [] }, from: { id: "a", name: "work" }, to: { id: "b", name: "home" } };
    expect(BridgeToExtSchema.safeParse(ask).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "session.release", sessionId: "s" }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "browser.switch.answer", id: "q1", ok: true, approvedBy: "yolo" }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "browser.switch.answer", id: "q1", ok: false, error: { code: "PERMISSION_DENIED", message: "no" } }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "browser.switch.answer", id: "q1", ok: true, approvedBy: "anyone" }).success).toBe(false);
    expect(BROWSER_SWITCH_FEATURE).toBe("browsers.switch");
  });
});
