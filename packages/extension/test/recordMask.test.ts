// @vitest-environment happy-dom
// #171 RD3: which fields a recorded frame covers, read in the page without changing it.
import { describe, expect, it } from "vitest";
import { isRecordMasked, recordMaskRects, RECORD_MASK_ATTR } from "../src/pagelib/recordMask";

function el(html: string): Element {
  const d = document.createElement("div");
  d.innerHTML = html;
  return d.firstElementChild!;
}

describe("isRecordMasked", () => {
  it.each([
    ['<input type="password">', true],
    ['<input type="PASSWORD">', true],
    ['<input autocomplete="cc-number">', true],
    ['<input autocomplete="billing cc-csc">', true],
    ['<input autocomplete="cc-exp">', true],
    ['<input autocomplete="one-time-code" inputmode="numeric">', true],
    ['<input autocomplete="current-password" type="text">', true],
    ['<input name="cardNumber">', true],
    ['<input id="cvv">', true],
    ['<input name="user_password" type="text">', true],
    ['<input name="otp">', true],
    ['<input name="ssn">', true],
    ['<textarea name="passphrase"></textarea>', true],
    [`<div ${RECORD_MASK_ATTR}>balance</div>`, true],
    [`<section ${RECORD_MASK_ATTR}=""><p>x</p></section>`, true],
    ['<input name="email" type="email">', false],
    ['<input name="search">', false],
    ['<input type="checkbox" name="password-remember">', false],
    ['<input type="hidden" name="password">', false],
    ['<button name="password">Show</button>', false],
    ["<p>password: hunter2</p>", false],
  ])("%s -> %s", (html, want) => expect(isRecordMasked(el(html))).toBe(want));

  it("fields TabAgent filled for sign-in are masked whatever they look like (DA2)", () => {
    const user = el('<input name="username">');
    expect(isRecordMasked(user)).toBe(false);
    expect(isRecordMasked(user, (e) => e === user)).toBe(true);
  });
});

describe("recordMaskRects", () => {
  it("returns boxes for masked fields (through open shadow roots) and extra elements, never changing the page", () => {
    document.body.innerHTML = `<input id="pw" type="password"><input id="n" name="note"><div id="host"></div><input id="u" name="username">`;
    const host = document.getElementById("host")!;
    host.attachShadow({ mode: "open" }).innerHTML = `<input id="inner" autocomplete="cc-number">`;
    const inner = host.shadowRoot!.getElementById("inner")!;
    const box = (x: number) => () => ({ left: x, top: 10, width: 100, height: 20, right: x + 100, bottom: 30, x, y: 10, toJSON() {} }) as DOMRect;
    document.getElementById("pw")!.getBoundingClientRect = box(1);
    inner.getBoundingClientRect = box(2);
    document.getElementById("u")!.getBoundingClientRect = box(3);
    document.getElementById("n")!.getBoundingClientRect = box(4);
    const before = document.body.innerHTML;
    let mutations = 0;
    new MutationObserver((l) => (mutations += l.length)).observe(document, { subtree: true, childList: true, attributes: true });
    const u = document.getElementById("u")!;
    const r = recordMaskRects(document, () => false, [u, u]);
    expect(r.rects.map((b) => b.x).sort()).toEqual([1, 2, 3]);
    expect(r.rects[0]).toEqual({ x: 1, y: 10, w: 100, h: 20 });
    expect(r.vw).toBe(window.innerWidth);
    expect(r.vh).toBe(window.innerHeight);
    expect(document.body.innerHTML).toBe(before);
    expect(mutations).toBe(0);
  });

  it("skips elements with no box (hidden) and disconnected extras", () => {
    document.body.innerHTML = `<input id="pw" type="password">`;
    const gone = document.createElement("input");
    expect(recordMaskRects(document, () => false, [gone]).rects).toEqual([]);
  });
});
