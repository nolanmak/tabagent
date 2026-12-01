// `tabagent status` and `tabagent profiles` with several Chrome profiles (docs/specs/multi-profile.md).
import { describe, expect, it } from "vitest";
import { profilesCommand, statusLines } from "../src/commands";

const base = { bridgeVersion: "1.0.0", protocolVersion: 1, extension: true, extensionVersion: "0.2.0", paired: true, mcpSessions: 0, restSessions: 2 };
const work = { id: "aaaaaaaa-1111-4111-8111-111111111111", name: "work@x.com", connected: true, isDefault: true, tabCount: 12 };
const home = { id: "bbbbbbbb-2222-4222-8222-222222222222", name: "Home", connected: true, isDefault: false, tabCount: 3 };

describe("statusLines", () => {
  it("one browser: today's single Extension line", () => {
    const out = statusLines({ ...base, browsers: [{ ...work, isDefault: false }] }, 47615);
    expect(out).toContain("Extension: connected (v0.2.0)");
    expect(out.join("\n")).not.toMatch(/Chrome profiles/);
  });
  it("an old bridge without browsers: today's lines", () => {
    expect(statusLines(base, 47615)).toContain("Extension: connected (v0.2.0)");
  });
  it("several browsers: one line each, default marked, offline ones shown", () => {
    const out = statusLines({ ...base, browsers: [work, home, { id: "cccccccc-3", name: "Old", connected: false, isDefault: false, tabCount: null }] }, 47615).join("\n");
    expect(out).toContain("Chrome profiles: 2 connected");
    expect(out).toMatch(/\* work@x\.com\s+aaaaaaaa\s+connected, 12 tabs, default/);
    expect(out).toMatch(/ {2}Home\s+bbbbbbbb\s+connected, 3 tabs/);
    expect(out).toMatch(/Old\s+cccccccc\s+not connected/);
  });
  it("not connected: shows the pairing code", () => {
    const out = statusLines({ ...base, extension: false, pairCode: "ABC-DEF", browsers: [] }, 47615);
    expect(out.join("\n")).toContain("Pairing code: ABC-DEF");
  });
});

describe("profilesCommand", () => {
  it("lists browsers", async () => {
    const o = await profilesCommand([], {}, async () => ({ ok: true, browsers: [work, home] }));
    expect(o.code).toBe(0);
    expect(o.out.join("\n")).toContain("work@x.com");
    expect(o.out.join("\n")).toContain("Home");
  });
  it("no browsers yet", async () => {
    const o = await profilesCommand(["list"], {}, async () => ({ ok: true, browsers: [] }));
    expect(o.out.join("\n")).toMatch(/No Chrome profile/);
  });
  it("default <name> posts it; --clear clears it", async () => {
    const calls: any[] = [];
    const api = async (path: string, method?: string, body?: unknown) => {
      calls.push([path, method, body]);
      return { ok: true, defaultBrowser: body && (body as any).browser ? work.id : null, browsers: [work, home] };
    };
    expect((await profilesCommand(["default", "work@x.com"], {}, api)).out.join(" ")).toMatch(/Default Chrome profile: work@x.com/);
    expect(calls[0]).toEqual(["/v1/browsers/default", "POST", { browser: "work@x.com" }]);
    expect((await profilesCommand(["default"], { clear: true }, api)).out.join(" ")).toMatch(/No default/);
    expect(calls[1]).toEqual(["/v1/browsers/default", "POST", { browser: null }]);
  });
  it("errors and usage", async () => {
    const bad = await profilesCommand(["default", "nope"], {}, async () => ({ ok: false, error: { code: "NOT_FOUND", message: 'No Chrome profile "nope"' } }));
    expect(bad.code).toBe(1);
    expect(bad.err.join(" ")).toContain("NOT_FOUND");
    expect((await profilesCommand(["default"], {}, async () => ({}))).code).toBe(1);
    expect((await profilesCommand(["bogus"], {}, async () => ({}))).code).toBe(1);
  });
});
