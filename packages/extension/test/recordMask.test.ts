// @vitest-environment happy-dom
// #171 RD3: which fields a recorded frame covers, read in the page without changing it.
import { describe, expect, it } from "vitest";
import { closedShadowMasks, isRecordMasked, maskedByAttributes, recordMaskRects, RECORD_MASK_ATTR } from "../src/pagelib/recordMask";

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

describe("marked containers without a box", () => {
  it("cover their contents (display: contents)", () => {
    document.body.innerHTML = `<div id="m" data-tabagent-mask><span>SECRET</span></div>`;
    const m = document.getElementById("m")!;
    m.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const orig = document.createRange.bind(document);
    document.createRange = () => {
      const r = orig();
      r.getBoundingClientRect = () => ({ left: 5, top: 6, width: 70, height: 20, right: 75, bottom: 26, x: 5, y: 6, toJSON() {} }) as DOMRect;
      return r;
    };
    try {
      expect(recordMaskRects(document, () => false).rects).toEqual([{ x: 5, y: 6, w: 70, h: 20 }]);
    } finally {
      document.createRange = orig;
    }
  });
});

describe("closedShadowMasks (CDP nodes)", () => {
  const input = (id: number, attrs: string[]) => ({ nodeType: 1, localName: "input", backendNodeId: id, attributes: attrs });
  it("finds masked fields inside closed shadow roots only, attributed to their frame", () => {
    const root = {
      nodeType: 9,
      backendNodeId: 1,
      children: [
        input(2, ["type", "password"]), // light DOM: the page-side walk covers it
        {
          nodeType: 1,
          localName: "x-login",
          backendNodeId: 3,
          shadowRoots: [{ nodeType: 11, backendNodeId: 4, shadowRootType: "closed", children: [input(5, ["type", "password"]), input(6, ["name", "email"]), { nodeType: 1, localName: "div", backendNodeId: 7, attributes: ["data-tabagent-mask", ""] }] }],
        },
        { nodeType: 1, localName: "x-open", backendNodeId: 8, shadowRoots: [{ nodeType: 11, backendNodeId: 9, shadowRootType: "open", children: [input(10, ["autocomplete", "cc-number"])] }] },
        {
          nodeType: 1,
          localName: "iframe",
          backendNodeId: 11,
          frameId: "child",
          contentDocument: { nodeType: 9, backendNodeId: 12, children: [{ nodeType: 1, localName: "x-pay", backendNodeId: 13, shadowRoots: [{ nodeType: 11, backendNodeId: 14, shadowRootType: "closed", children: [input(15, ["AUTOCOMPLETE", "cc-csc"])] }] }] },
        },
      ],
    };
    expect(Object.fromEntries(closedShadowMasks(root, "main"))).toEqual({ main: [5, 7], child: [15] });
  });

  it("maskedByAttributes applies the same rule as isRecordMasked", () => {
    expect(maskedByAttributes("INPUT", (n) => (n === "type" ? "password" : null))).toBe(true);
    expect(maskedByAttributes("input", () => null)).toBe(false);
    expect(maskedByAttributes("span", (n) => (n === "data-tabagent-mask" ? "" : null))).toBe(true);
  });
});
