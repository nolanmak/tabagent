// #189: session ordering, pinning, row stability, the filter and rename rules (pure/sessionOrder), and the
// Sessions rows that use them (pure/sessionsView).
import { describe, expect, it } from "vitest";
import { activeText, arrange, byActivity, filterCount, matchesQuery, renameButtonHtml, renameInputHtml, renameOutcome, stableOrder } from "../src/pure/sessionOrder";
import { sessionName, sessionRowHtml, sessionView } from "../src/pure/sessionsView";

const NOW = 1_800_000_000_000;

describe("byActivity", () => {
  it("newest activity first", () => {
    const rows = [
      { id: "a", activeAt: NOW - 3_000, pinned: false },
      { id: "b", activeAt: NOW - 1_000, pinned: false },
      { id: "c", activeAt: NOW - 2_000, pinned: false },
    ];
    expect(byActivity(rows).map((r) => r.id)).toEqual(["b", "c", "a"]);
  });

  it("running or awaiting approval stays pinned at the top, newest first among them", () => {
    const rows = [
      { id: "fresh", activeAt: NOW, pinned: false },
      { id: "busy-old", activeAt: NOW - 90_000, pinned: true },
      { id: "busy-new", activeAt: NOW - 10_000, pinned: true },
    ];
    expect(byActivity(rows).map((r) => r.id)).toEqual(["busy-new", "busy-old", "fresh"]);
  });

  it("ties keep their input order and the input is not mutated", () => {
    const rows = [
      { id: "x", activeAt: 5, pinned: false },
      { id: "y", activeAt: 5, pinned: false },
    ];
    expect(byActivity(rows).map((r) => r.id)).toEqual(["x", "y"]);
    expect(byActivity(rows)).not.toBe(rows);
  });
});

describe("stableOrder", () => {
  it("without a hold, the new sort wins", () => {
    expect(stableOrder(["a", "b", "c"], ["c", "a", "b"], false)).toEqual(["c", "a", "b"]);
  });
  it("with a hold (pointer over the list, composer open), rows keep their places; gone rows drop, new rows go last", () => {
    expect(stableOrder(["a", "b", "c"], ["c", "a", "b"], true)).toEqual(["a", "b", "c"]);
    expect(stableOrder(["a", "b", "c"], ["d", "c", "a"], true)).toEqual(["a", "c", "d"]);
  });
  it("the first render has nothing to hold", () => {
    expect(stableOrder(null, ["b", "a"], true)).toEqual(["b", "a"]);
  });
  it("arrange puts rows in that order", () => {
    expect(arrange([{ id: "a" }, { id: "b" }], ["b", "zz", "a"]).map((r) => r.id)).toEqual(["b", "a"]);
  });
});

describe("activeText", () => {
  it.each([
    [NOW - 5_000, "active just now"],
    [NOW - 2 * 60_000, "active 2m ago"],
    [NOW - 3 * 3_600_000, "active 3h ago"],
    [NOW - 2 * 86_400_000, "active 2d ago"],
    [NOW + 10_000, "active just now"],
    [0, ""],
  ])("%s -> %s", (at, text) => expect(activeText(at, NOW)).toBe(text));
});

describe("filter", () => {
  it("every word must appear in some field, case-insensitive; empty matches all", () => {
    expect(matchesQuery("", ["x"])).toBe(true);
    expect(matchesQuery("  ", ["x"])).toBe(true);
    expect(matchesQuery("TAX", ["Taxes 2026"])).toBe(true);
    expect(matchesQuery("tax code", ["Taxes", "/Users/me/code"])).toBe(true);
    expect(matchesQuery("tax gmail", ["Taxes", "/Users/me/code"])).toBe(false);
    expect(matchesQuery("x", [undefined, null, ""])).toBe(false);
  });
  it("count only while filtering", () => {
    expect(filterCount(2, 5, "")).toBe("");
    expect(filterCount(2, 5, "a")).toBe("2 of 5 sessions");
    expect(filterCount(1, 1, "a", "agent")).toBe("1 of 1 agent");
  });
});

describe("renameOutcome", () => {
  const cur = { userName: undefined, defaultName: "claude-code" };
  it("Enter with a new name saves it, trimmed and collapsed", () => {
    expect(renameOutcome("  Taxes   2026 ", cur)).toEqual({ kind: "save", name: "Taxes 2026" });
  });
  it("an empty value resets a renamed session, and changes nothing otherwise", () => {
    expect(renameOutcome("   ", { userName: "Taxes", defaultName: "claude-code" })).toEqual({ kind: "reset" });
    expect(renameOutcome("", cur)).toEqual({ kind: "cancel" });
  });
  it("the name already shown changes nothing", () => {
    expect(renameOutcome("claude-code", cur)).toEqual({ kind: "cancel" });
    expect(renameOutcome("Taxes", { userName: "Taxes", defaultName: "claude-code" })).toEqual({ kind: "cancel" });
  });
  it("names are cut to 80 characters", () => {
    const r = renameOutcome("x".repeat(200), cur);
    expect(r.kind === "save" && r.name.length).toBe(80);
  });
  it("pencil and input markup escape the key, label and value", () => {
    expect(renameButtonHtml('k"<', "a<b")).toContain('data-rename="k&quot;&lt;"');
    expect(renameButtonHtml("k", "a<b")).toContain('aria-label="Rename a&lt;b"');
    const input = renameInputHtml("k", '"><script>', "def<");
    expect(input).not.toContain("<script>");
    expect(input).toContain('maxlength="80"');
    expect(input).toContain('placeholder="def&lt;"');
  });
});

describe("Sessions rows (#189)", () => {
  const base = { id: "rest:local:default", label: "local", color: "purple", cap: "full", tabs: 1, tabIds: [7], active: 7, lastUsed: NOW - 120_000 };
  it("the stable key comes from the session id or the client label", () => {
    expect(sessionView(base, { 7: "Inbox" }).nameKey).toBe("session:rest:local:default");
    expect(sessionView({ ...base, id: "mcp-1a2b3c4d", label: "claude-code" }, {}).nameKey).toBe("client:claude-code");
  });
  it("a renamed session shows its name, with the client label kept in the meta line", () => {
    const v = sessionView(base, { 7: "Inbox" }, false, { names: { "session:rest:local:default": "Taxes" } });
    expect(sessionName(v)).toBe("Taxes");
    const html = sessionRowHtml(v, false, { now: NOW });
    expect(html).toContain(">Taxes<");
    expect(html).toContain("local");
    expect(html).toContain("active 2m ago");
    expect(html).toContain('data-rename="session:rest:local:default"');
    expect(html).toContain('aria-label="End session Taxes"');
  });
  it("activeAt overrides lastUsed; running marks the row", () => {
    const v = sessionView(base, {}, false, { running: true });
    const html = sessionRowHtml(v, false, { now: NOW, activeAt: NOW - 1_000 });
    expect(html).toContain("active just now");
    expect(html).toContain('class="session running"');
  });
  it("while renaming the input replaces the name and the pencil", () => {
    const html = sessionRowHtml(sessionView(base, {}), false, { editing: "draft" });
    expect(html).toContain('data-rename-input="session:rest:local:default"');
    expect(html).toContain('value="draft"');
    expect(html).not.toContain('data-rename="');
  });
});
