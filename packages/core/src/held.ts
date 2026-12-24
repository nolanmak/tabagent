// Long answers (pure). An answer holds up to 60,000 characters; the rest waits in a held copy that a cursor
// points into. A copy belongs to one tab, one tool and one address of that tab.
import { taErr } from "./taErr";

export const PAGE_CHARS = 60_000;
const KEEP = 8;

export interface Where {
  tabId: number;
  kind: string;
  /** The tab's addressSeq when the copy was read. */
  seq: number;
}

interface Copy extends Where {
  value: string | unknown[];
}

const size = (x: unknown) => JSON.stringify(x).length;

/** An item too big for any answer: its longest strings are shortened, ending in "…". */
function shorten(item: unknown, max: number): unknown {
  if (size(item) <= max || !Array.isArray(item)) return item;
  const cells = item.map(String);
  while (size(cells) > max) {
    const i = cells.reduce((best, c, j) => (c.length > cells[best].length ? j : best), 0);
    // Thousands of short cells: nothing left to shorten, so the row loses its end.
    if (cells[i].length < 20) cells.splice(-Math.ceil(cells.length / 10));
    else cells[i] = `${cells[i].slice(0, Math.floor(cells[i].length / 2))}…`;
  }
  return cells;
}

export class HeldCopies {
  private copies = new Map<string, Copy>();
  // A cursor from before a worker restart must not match a copy made after it.
  private prefix = crypto.randomUUID().slice(0, 8);
  private n = 0;

  constructor(private max = PAGE_CHARS) {}

  private hold(w: Where, value: Copy["value"]): string {
    const id = `${this.prefix}-${++this.n}`;
    this.copies.set(id, { ...w, value });
    for (const old of this.copies.keys()) {
      if (this.copies.size <= KEEP) break;
      this.copies.delete(old);
    }
    return id;
  }

  private find(w: Where, cursor: string): { id: string; copy: Copy; from: number } {
    const m = /^([0-9a-f]{8}-\d+)\.(\d+)$/.exec(cursor);
    const copy = m && this.copies.get(m[1]);
    const from = m ? Number(m[2]) : 0;
    if (!copy || copy.tabId !== w.tabId || copy.kind !== w.kind || copy.seq !== w.seq || from >= copy.value.length)
      throw taErr("REF_STALE", "This cursor is no longer good: the page changed its address, or the answer is too old", "Read the page again, without a cursor.");
    return { id: m[1], copy, from };
  }

  private cutText(id: string, s: string, from: number) {
    let end = Math.min(s.length, from + this.max);
    if (end < s.length) {
      const nl = s.lastIndexOf("\n", end - 1) + 1;
      if (nl > from + this.max / 2) end = nl;
      else if (/[\uD800-\uDBFF]/.test(s[end - 1])) end--;
    }
    return { text: s.slice(from, end), cursor: end < s.length ? `${id}.${end}` : null };
  }

  private cutItems(id: string, all: unknown[], from: number) {
    const items: unknown[] = [];
    let used = 2; // the brackets
    let i = from;
    for (; i < all.length; i++) {
      const item = shorten(all[i], this.max - 2);
      const n = size(item) + (items.length ? 1 : 0);
      if (items.length && used + n > this.max) break;
      used += n;
      items.push(item);
    }
    return { items, cursor: i < all.length ? `${id}.${i}` : null };
  }

  text(w: Where, value: string) {
    if (value.length <= this.max) return { text: value, cursor: null };
    return this.cutText(this.hold(w, value), value, 0);
  }
  moreText(w: Where, cursor: string) {
    const { id, copy, from } = this.find(w, cursor);
    return this.cutText(id, copy.value as string, from);
  }
  items(w: Where, value: unknown[]) {
    const first = this.cutItems("", value, 0);
    if (!first.cursor) return first;
    return { items: first.items, cursor: this.hold(w, value) + first.cursor };
  }
  moreItems(w: Where, cursor: string) {
    const { id, copy, from } = this.find(w, cursor);
    return this.cutItems(id, copy.value as unknown[], from);
  }

  dropTab(tabId: number) {
    for (const [id, c] of this.copies) if (c.tabId === tabId) this.copies.delete(id);
  }
}
