// D5: the panel names this Chrome profile only when several are connected (docs/specs/multi-profile.md).
import { describe, expect, it } from "vitest";
import { connectedText, profileSettingsHtml, profileTagHtml } from "../src/pure/profileView";
import { sessionRowHtml, type SessionView } from "../src/pure/sessionsView";

const badge = { name: "work@x.com", connected: 2, isDefault: false };

describe("profileView", () => {
  it("connectedText: today's word with one profile; the name and count with several", () => {
    expect(connectedText(null)).toBe("Connected");
    expect(connectedText(badge)).toBe("Connected as work@x.com · 2 profiles");
  });
  it("profileTagHtml escapes and is empty without a name", () => {
    expect(profileTagHtml(undefined)).toBe("");
    expect(profileTagHtml("<b>")).toContain("&lt;b&gt;");
    expect(profileTagHtml("Home")).toMatch(/class="profile-tag"/);
  });
  it("settings: name, label box, email button, default and reset", () => {
    const html = profileSettingsHtml({ browserId: "aaaaaaaa-1111", name: "Profile aaaaaaaa", label: null, emailOn: false, supported: true, list: null });
    expect(html).toContain("Profile aaaaaaaa");
    expect(html).toContain('data-profile-email="on"');
    expect(html).toContain("data-profile-reset");
    expect(html).not.toContain("data-profile-default"); // only with several connected
    const multi = profileSettingsHtml({
      browserId: "a",
      name: "me@x.com",
      label: "Work",
      emailOn: true,
      supported: true,
      list: { self: "a", browsers: [
        { id: "a", name: "me@x.com", connected: true, isDefault: false, tabCount: 1 },
        { id: "b", name: "home", connected: true, isDefault: true, tabCount: 1 },
      ] },
    });
    expect(multi).toContain('data-profile-email="off"');
    expect(multi).toContain('value="Work"');
    expect(multi).toContain('data-profile-default="set"');
    const isDefault = profileSettingsHtml({ browserId: "b", name: "home", label: null, emailOn: false, supported: true, list: { self: "b", browsers: [
      { id: "a", name: "x", connected: true, isDefault: false, tabCount: 1 },
      { id: "b", name: "home", connected: true, isDefault: true, tabCount: 1 },
    ] } });
    expect(isDefault).toContain('data-profile-default="clear"');
  });
  it("settings: nothing on a bridge without the browsers feature", () => {
    expect(profileSettingsHtml({ browserId: "a", name: "x", label: null, emailOn: false, supported: false, list: null })).toBe("");
  });
});

describe("session rows (D5)", () => {
  const s: SessionView = { id: "s1", nameKey: "k", label: "claude-code", cap: "act", color: "blue", tabList: [], lastUsed: 0 } as unknown as SessionView;
  it("show the profile only when given one", () => {
    expect(sessionRowHtml(s)).not.toContain("profile-tag");
    expect(sessionRowHtml(s, false, { profile: "work" })).toContain('class="profile-tag"');
  });
});
