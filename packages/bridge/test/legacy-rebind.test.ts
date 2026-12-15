// MP6a (#239): the pure rules for moving sessions off a legacy browser that reloaded as a newer build, and for
// dropping a stale legacy entry from the browser list.
import { describe, expect, it } from "vitest";
import { hideStaleLegacy, isLegacyBrowserId, LEGACY_STALE_MS, legacyRebindTarget, legacyStuckError } from "../src/legacyRebind";

const L = "legacy-abcdefghijklmnopabcdefghijklmnop";

describe("legacyRebindTarget", () => {
  it("exactly one non-legacy browser connected since the drop: that one", () => {
    expect(legacyRebindTarget({ since: ["work"], live: ["home", "work"] })).toEqual({ ok: true, id: "work", why: "only" });
    // One that connected since but is gone again does not count.
    expect(legacyRebindTarget({ since: ["work", "gone"], live: ["work"] })).toEqual({ ok: true, id: "work", why: "only" });
  });
  it("several since the drop: the owner default when it is connected, else ambiguous", () => {
    expect(legacyRebindTarget({ since: ["work", "home"], live: ["work", "home"] })).toEqual({ ok: false });
    expect(legacyRebindTarget({ since: ["work", "home"], live: ["work", "home"], defaultBrowser: "home" })).toEqual({ ok: true, id: "home", why: "default" });
    expect(legacyRebindTarget({ since: ["work", "home"], live: ["work"], defaultBrowser: "home" })).toEqual({ ok: true, id: "work", why: "only" });
  });
  it("none since the drop: only a connected default; never another legacy browser", () => {
    expect(legacyRebindTarget({ since: [], live: ["home"] })).toEqual({ ok: false });
    expect(legacyRebindTarget({ since: [], live: ["home"], defaultBrowser: "home" })).toEqual({ ok: true, id: "home", why: "default" });
    expect(legacyRebindTarget({ since: [L], live: [L] })).toEqual({ ok: false });
    expect(legacyRebindTarget({ since: [], live: [L], defaultBrowser: L })).toEqual({ ok: false });
  });
});

describe("legacyStuckError", () => {
  it("names the connected profiles and the exact fix", () => {
    const e = legacyStuckError(["me@work.com", "home"]);
    expect(e.message).toContain('"me@work.com", "home"');
    expect(e.hint).toContain("`tabagent profiles default <name>`");
    expect(e.hint).toContain("reconnect the TabAgent MCP server");
  });
});

describe("hideStaleLegacy", () => {
  const NOW = 1_800_000_000_000;
  const off = { id: L, connected: false, isDefault: false };
  it("hides a legacy entry offline longer than the limit", () => {
    expect(hideStaleLegacy(off, { offlineSince: NOW - LEGACY_STALE_MS - 1, bound: false, now: NOW })).toBe(true);
    expect(hideStaleLegacy(off, { offlineSince: NOW - LEGACY_STALE_MS, bound: false, now: NOW })).toBe(false);
  });
  it("keeps it while connected, the default, bound to a session, or of unknown age; never hides a real browser", () => {
    const old = NOW - 2 * LEGACY_STALE_MS;
    expect(hideStaleLegacy({ ...off, connected: true }, { offlineSince: old, bound: false, now: NOW })).toBe(false);
    expect(hideStaleLegacy({ ...off, isDefault: true }, { offlineSince: old, bound: false, now: NOW })).toBe(false);
    expect(hideStaleLegacy(off, { offlineSince: old, bound: true, now: NOW })).toBe(false);
    expect(hideStaleLegacy(off, { bound: false, now: NOW })).toBe(false);
    expect(hideStaleLegacy({ ...off, id: "aaaaaaaa-1111" }, { offlineSince: old, bound: false, now: NOW })).toBe(false);
  });
  it("isLegacyBrowserId", () => {
    expect(isLegacyBrowserId(L)).toBe(true);
    expect(isLegacyBrowserId("aaaaaaaa-1111-4111-8111-111111111111")).toBe(false);
  });
});
