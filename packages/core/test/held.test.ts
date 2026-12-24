// Answers of up to 60,000 characters and the held copy behind their cursors.
import { describe, expect, it } from "vitest";
import { HeldCopies, PAGE_CHARS } from "../src/held";

const at = { tabId: 1, kind: "text", seq: 3 };
function all(h: HeldCopies, value: string) {
  const parts: string[] = [];
  let r = h.text(at, value);
  for (;;) {
    parts.push(r.text);
    if (!r.cursor) return parts;
    r = h.moreText(at, r.cursor);
  }
}

describe("held copies", () => {
  it("60,000 characters fit in one answer, with no cursor", () => {
    expect(PAGE_CHARS).toBe(60_000);
    expect(new HeldCopies().text(at, "x".repeat(60_000))).toEqual({ text: "x".repeat(60_000), cursor: null });
  });
  it("a longer text comes back whole over its parts, none over 60,000", () => {
    for (const v of ["x".repeat(150_001), "line of text\n".repeat(12_000), "\u{1F600}".repeat(50_000)]) {
      const parts = all(new HeldCopies(), v);
      expect(parts.length).toBeGreaterThan(1);
      expect(parts.every((p) => p.length <= 60_000)).toBe(true);
      expect(parts.join("")).toBe(v);
      expect(parts.every((p) => !/[\uD800-\uDBFF]$/.test(p))).toBe(true);
    }
  });
  it("a cursor can be used again", () => {
    const h = new HeldCopies();
    const { cursor } = h.text(at, "x".repeat(70_000));
    expect(h.moreText(at, cursor!)).toEqual(h.moreText(at, cursor!));
  });
  it("a cursor dies when the address changes, and belongs to its tab and its tool", () => {
    const h = new HeldCopies();
    const { cursor } = h.text(at, "x".repeat(70_000));
    for (const other of [{ ...at, seq: 4 }, { ...at, tabId: 2 }, { ...at, kind: "outline" }]) expect(() => h.moreText(other, cursor!)).toThrow(expect.objectContaining({ code: "REF_STALE" }));
    for (const bad of ["", "nonsense", `${cursor}9`, cursor!.replace(/\d+$/, "-1")]) expect(() => h.moreText(at, bad)).toThrow(expect.objectContaining({ code: "REF_STALE" }));
    h.dropTab(1);
    expect(() => h.moreText(at, cursor!)).toThrow(expect.objectContaining({ code: "REF_STALE" }));
  });
  it("rows and matches are cut between items, by their size as JSON", () => {
    const h = new HeldCopies();
    const rows = Array.from({ length: 3000 }, (_, i) => [String(i), "y".repeat(40)]);
    const got: unknown[] = [];
    let r = h.items(at, rows);
    for (;;) {
      expect(JSON.stringify(r.items).length).toBeLessThanOrEqual(60_000);
      got.push(...r.items);
      if (!r.cursor) break;
      r = h.moreItems(at, r.cursor);
    }
    expect(got).toEqual(rows);
  });
  it("one row over the limit is shortened, and says so", () => {
    const h = new HeldCopies();
    const r = h.items(at, [["a", "z".repeat(90_000)], ["b", "c"]]);
    const more = r.cursor ? h.moreItems(at, r.cursor).items : [];
    expect(JSON.stringify(r.items).length).toBeLessThanOrEqual(60_000);
    expect((r.items[0] as string[])[1].endsWith("…")).toBe(true);
    expect([...r.items, ...more].at(-1)).toEqual(["b", "c"]);
  });
  it("keeps a few copies, not all of them", () => {
    const h = new HeldCopies();
    const first = h.text(at, "x".repeat(70_000)).cursor!;
    for (let i = 0; i < 20; i++) h.text(at, "y".repeat(70_000));
    expect(() => h.moreText(at, first)).toThrow(expect.objectContaining({ code: "REF_STALE" }));
  });
});
