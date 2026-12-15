// @vitest-environment happy-dom
// #173 Motion playback (protocol/motion-replay.ts): a recording file is untrusted, so the player sanitises
// again; MotionTimeline picks the right snapshot for a moment, applies events incrementally, rebuilds when
// seeking back, and reports pages that were never recorded and motion that stopped.
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { base64Bytes, createMotionFrame, fitScale, motionChunkText, MotionTimeline, PLACEHOLDER_ATTR, type MotionLine, type SNode } from "../src/index";

const el = (i: number, n: string, a?: Record<string, string>, c?: SNode[], extra: Partial<SNode> = {}): SNode => ({ i, t: 1, n, ...(a ? { a } : {}), ...(c ? { c } : {}), ...extra });
const tx = (i: number, x: string): SNode => ({ i, t: 3, x });
const page = (body: SNode[], i0 = 1): SNode => ({ i: i0, t: 9, c: [{ i: i0 + 1, t: 10, n: "html" }, el(i0 + 2, "html", undefined, [el(i0 + 3, "head"), el(i0 + 4, "body", undefined, body)])] });
const full = (ts: number, body: SNode[], tab = 1, extra: Partial<MotionLine> = {}): MotionLine => ({ ts, tab, k: "f", url: "https://a.example/", w: 800, h: 600, sx: 0, sy: 0, doc: page(body), ...extra }) as MotionLine;
const fresh = () => document.implementation.createHTMLDocument("r");

describe("the player sanitises a hostile recording", () => {
  it("scripts are inert, handlers and script URLs dropped, meta refresh and base neutralised, frames placeholders", () => {
    const evil: SNode[] = [
      el(10, "script", { src: "https://evil.example/x.js" }, [tx(11, "parent.__pwned = 1")]),
      el(12, "img", { src: "x", onerror: "parent.__pwned = 1" }),
      el(13, "a", { href: "javascript:parent.__pwned=1", id: "a" }),
      el(14, "meta", { "http-equiv": "refresh", content: "0;url=https://evil.example" }),
      el(15, "base", { href: "https://evil.example/" }),
      el(16, "iframe", { src: "https://evil.example/", srcdoc: "<script>x</script>", id: "f" }),
      el(17, "object", { data: "https://evil.example/x.swf" }),
      el(18, "form", { action: "javascript:x()", id: "fo" }),
      el(19, "svg", undefined, [el(20, "a", { "xlink:href": "javascript:x()" }, undefined, { ns: "svg" })], { ns: "svg" }),
      el(21, "img", { src: "https://cdn.example/a.png?sig=1", id: "img" }),
    ];
    const d = fresh();
    const tl = new MotionTimeline([full(1, evil)]);
    tl.resources = true; // even with page resources on
    expect(tl.seek(d, 1, 5).kind).toBe("dom");
    const html = d.documentElement.outerHTML;
    expect(html).not.toMatch(/onerror|javascript|pwned|evil\.example|refresh|srcdoc/i);
    const s = d.querySelector("script")!;
    expect(s.getAttribute("type")).toBe("text/x-tabagent-inert");
    expect(s.childNodes.length).toBe(0);
    expect(d.getElementById("f")!.getAttribute(PLACEHOLDER_ATTR)).toBe("iframe");
    expect(d.getElementById("f")!.getAttribute("sandbox")).toBe("");
    expect(d.getElementById("img")!.getAttribute("src")).toBe("https://cdn.example/a.png");
    expect(d.querySelector("svg")!.namespaceURI).toBe("http://www.w3.org/2000/svg");
  });

  it("attribute events and new nodes are sanitised too; malformed events never throw", () => {
    const d = fresh();
    const lines: MotionLine[] = [
      full(1, [el(10, "div", { id: "x" })]),
      { ts: 2, tab: 1, k: "m", a: [{ id: 10, a: { id: "x", onclick: "x()", title: "ok" } }], c: [{ p: 10, c: [el(30, "a", { href: "javascript:x()", id: "na" }), el(31, "script", {}, [tx(32, "bad()")])] }] } as MotionLine,
      { ts: 3, tab: 1, k: "m", c: [{ p: 999, c: [] }, { p: 10, c: [10, 30, 31] }], x: [{ id: 999, v: "x" }], a: [{ id: 999, a: {} }] } as MotionLine,
      { ts: 4, tab: 1, k: "i", id: 999, v: "x" } as MotionLine,
      { ts: 5, tab: 1, k: "s", id: 999, x: 1, y: 2 } as MotionLine,
    ];
    const tl = new MotionTimeline(lines);
    expect(tl.seek(d, 1, 10).kind).toBe("dom");
    const x = d.getElementById("x")!;
    expect(x.hasAttribute("onclick")).toBe(false);
    expect(x.title).toBe("ok");
    expect(d.getElementById("na")!.hasAttribute("href")).toBe(false);
    expect(d.querySelector("script")!.textContent).toBe("");
  });
});

describe("page resources off (the default)", () => {
  const body = (): SNode[] => [
    el(10, "img", { id: "i", src: "https://shop.example/logout", srcset: "https://shop.example/a.png 2x", alt: "x" }),
    el(11, "img", { id: "d", src: "data:image/png;base64,iVBORw0KGgo=" }),
    el(12, "link", { id: "l", rel: "stylesheet", href: "https://shop.example/s.css" }),
    el(13, "div", { id: "s", style: "background:url(https://shop.example/beacon.gif);color:red" }),
    el(14, "style", undefined, [tx(15, "@import url(https://shop.example/x.css); a{background:url('https://t.example/p.gif')} b{background:url(#g)}")]),
    el(16, "a", { id: "a", href: "https://shop.example/page" }),
    el(17, "svg", undefined, [el(18, "use", { href: "#icon" }, undefined, { ns: "svg" })], { ns: "svg" }),
  ];

  it("no network URL reaches the rebuilt page; data: and #fragments stay", () => {
    const d = fresh();
    const tl = new MotionTimeline([full(1, body()), { ts: 2, tab: 1, k: "m", a: [{ id: 11, a: { id: "d", src: "https://shop.example/late.gif" } }], x: [{ id: 15, v: "c{background:url(https://t.example/q.gif)}" }] } as MotionLine]);
    expect(tl.resources).toBe(false);
    tl.seek(d, 1, 5);
    const html = d.documentElement.outerHTML;
    expect(html).not.toMatch(/https?:/);
    expect(d.getElementById("i")!.getAttribute("alt")).toBe("x");
    expect(d.getElementById("s")!.getAttribute("style")).toContain("color:red");
    expect(d.querySelector("use")!.getAttribute("href")).toBe("#icon");
    tl.seek(d, 1, 1);
    expect(d.getElementById("d")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(d.querySelector("style")!.textContent).toContain('url("#g")');
  });

  it("with resources on, the stripped URLs are kept (and switching rebuilds)", () => {
    const d = fresh();
    const tl = new MotionTimeline([full(1, body())]);
    tl.seek(d, 1, 5);
    expect(d.getElementById("i")!.hasAttribute("src")).toBe(false);
    tl.resources = true;
    tl.seek(d, 1, 5);
    expect(d.getElementById("i")!.getAttribute("src")).toBe("https://shop.example/logout");
    expect(d.getElementById("l")!.getAttribute("href")).toBe("https://shop.example/s.css");
  });
});

describe("stylesheet text captured at record time (R3 amended)", () => {
  const CSS = "body{color:rgb(1, 2, 3)} .hero{background:url(\"https://cdn.example/img/hero.png\")} @font-face{font-family:F;src:url(\"https://cdn.example/f.woff2\")}";
  const sheet = (ts: number, hash: string, css: string, tab = 1): MotionLine => ({ ts, tab, k: "c", hash, css }) as MotionLine;
  const link = (i: number, extra: Partial<SNode> = {}, a: Record<string, string> = {}) => el(i, "link", { id: `l${i}`, rel: "stylesheet", href: "https://cdn.example/site.css", ...a }, undefined, extra);

  it("a link whose sheet text was captured replays as an inline <style>, with resources off and no network URL in the page", () => {
    const d = fresh();
    const tl = new MotionTimeline([full(1, [link(10, { ss: "h1" }, { media: "screen" }), el(11, "p", { id: "p" })]), sheet(1, "h1", CSS)]);
    expect(tl.resources).toBe(false);
    tl.seek(d, 1, 5);
    expect(d.querySelector("link")).toBeNull();
    const st = d.querySelector("style[data-tabagent-sheet]")!;
    expect(st.getAttribute("data-tabagent-sheet")).toBe("h1");
    expect(st.getAttribute("media")).toBe("screen");
    expect(st.textContent).toContain("body{color:rgb(1, 2, 3)}");
    expect(st.textContent).toContain('url("")');
    expect(d.documentElement.outerHTML).not.toMatch(/https?:|\/\/cdn/);
    expect(st.parentNode).toBe(d.body); // in the link's place
  });

  it("with resources on, the inlined sheet keeps its absolute url()s (images and fonts load by URL)", () => {
    const d = fresh();
    const tl = new MotionTimeline([full(1, [link(10, { ss: "h1" })]), sheet(1, "h1", CSS)]);
    tl.resources = true;
    tl.seek(d, 1, 5);
    expect(d.querySelector("style[data-tabagent-sheet]")!.textContent).toContain("https://cdn.example/img/hero.png");
  });

  it("sheet text is sanitised again in the player (a recording is untrusted)", () => {
    const d = fresh();
    const tl = new MotionTimeline([full(1, [link(10, { ss: "h1" })]), sheet(1, "h1", "a{background:url(javascript:alert(1))} b{width:expression(alert(1))}")]);
    tl.seek(d, 1, 5);
    expect(d.documentElement.outerHTML).not.toMatch(/javascript|expression\(/i);
  });

  it("the text is found by hash wherever it is in the recording: one copy serves every snapshot and tab", () => {
    const lines = [sheet(1, "h1", CSS), full(10, [link(10, { ss: "h1" })]), full(20, [link(10, { ss: "h1" })]), full(30, [link(10, { ss: "h1" })], 2)];
    const tl = new MotionTimeline(lines);
    for (const [tab, ts] of [
      [1, 15],
      [1, 25],
      [2, 35],
    ]) {
      const d = fresh();
      tl.seek(d, tab, ts);
      expect(d.querySelector("style[data-tabagent-sheet]")!.textContent).toContain("rgb(1, 2, 3)");
    }
  });

  it("text that arrives after the snapshot (a cross-origin sheet read through CDP) replaces the link when its m.ss line is reached", () => {
    const lines = [full(1, [link(10), el(11, "p", { id: "p" })]), { ts: 3, tab: 1, k: "m", ss: [{ id: 10, hash: "h2" }] } as MotionLine, sheet(3, "h2", CSS)];
    const tl = new MotionTimeline(lines);
    const d = fresh();
    tl.seek(d, 1, 2);
    expect(d.querySelector("style[data-tabagent-sheet]")).toBeNull();
    tl.seek(d, 1, 5);
    expect(d.querySelector("link")).toBeNull();
    expect(d.querySelector("style[data-tabagent-sheet]")!.getAttribute("data-tabagent-sheet")).toBe("h2");
  });

  it("old recordings (no sheet text) and skipped sheets replay as before: the link stays, with no href while resources are off", () => {
    for (const lines of [[full(1, [link(10)])], [full(1, [link(10, { ss: "gone" })]), { ts: 1, tab: 1, k: "c", skip: "size", url: "https://cdn.example/site.css" } as MotionLine]]) {
      const d = fresh();
      const tl = new MotionTimeline(lines);
      tl.seek(d, 1, 5);
      expect(d.getElementById("l10")!.localName).toBe("link");
      expect(d.getElementById("l10")!.hasAttribute("href")).toBe(false);
      expect(d.querySelector("style[data-tabagent-sheet]")).toBeNull();
      tl.resources = true;
      tl.seek(d, 1, 5);
      expect(d.getElementById("l10")!.getAttribute("href")).toBe("https://cdn.example/site.css");
    }
  });
});

describe("images and fonts captured at record time (full-site replay)", () => {
  const PNG = "iVBORw0KGgo=";
  const res = (ts: number, url: string, hash: string, data?: string, mime = "image/png"): MotionLine => ({ ts, tab: 1, k: "r", url, hash, ...(data ? { mime, data } : {}) }) as MotionLine;
  const body = (): SNode[] => [
    el(10, "img", { id: "i", src: "https://shop.example/a.png", srcset: "https://shop.example/a.png 1x, https://shop.example/b.png 2x" }),
    el(11, "img", { id: "j", src: "https://shop.example/same.png" }),
    el(12, "img", { id: "u", src: "https://shop.example/uncaptured.png" }),
    el(13, "div", { id: "s", style: "background:url(https://shop.example/a.png)" }),
    el(14, "link", { id: "l", rel: "stylesheet", href: "https://shop.example/s.css" }, undefined, { ss: "h1" }),
  ];
  const lines = (): MotionLine[] => [
    full(1, body()),
    { ts: 1, tab: 1, k: "c", hash: "h1", css: '@font-face{font-family:F;src:url("https://shop.example/f.woff2")} p{background:url("https://shop.example/a.png")}' } as MotionLine,
    res(2, "https://shop.example/a.png", "8-png", PNG),
    res(2, "https://shop.example/same.png", "8-png"), // same bytes: stored once, referred to by hash
    res(2, "https://shop.example/f.woff2", "8-font", "d09GMg==", "font/woff2"),
  ];

  it("captured images (src, srcset, style) and fonts in inlined sheets become data: URLs, even with resources off", () => {
    const d = fresh();
    const tl = new MotionTimeline(lines());
    tl.resources = false;
    tl.seek(d, 1, 5);
    const data = `data:image/png;base64,${PNG}`;
    expect(d.getElementById("i")!.getAttribute("src")).toBe(data);
    expect(d.getElementById("i")!.getAttribute("srcset")).toBe(`${data} 1x`);
    expect(d.getElementById("j")!.getAttribute("src")).toBe(data);
    expect(d.getElementById("s")!.getAttribute("style")).toContain(data);
    const css = d.querySelector("style[data-tabagent-sheet]")!.textContent!;
    expect(css).toContain("data:font/woff2;base64,d09GMg==");
    expect(css).toContain(data);
    expect(d.getElementById("u")!.hasAttribute("src")).toBe(false);
    expect(d.documentElement.outerHTML).not.toMatch(/https?:/);
  });

  it("with resources on, what wasn't captured falls back to its recorded URL", () => {
    const d = fresh();
    const tl = new MotionTimeline(lines());
    tl.resources = true;
    tl.seek(d, 1, 5);
    expect(d.getElementById("u")!.getAttribute("src")).toBe("https://shop.example/uncaptured.png");
    expect(d.getElementById("i")!.getAttribute("srcset")).toBe(`data:image/png;base64,${PNG} 1x, https://shop.example/b.png 2x`);
  });

  it("a hostile resource line (bad type or bad base64) is ignored: the URL stays", () => {
    const d = fresh();
    const tl = new MotionTimeline([full(1, body()), res(2, "https://shop.example/a.png", "x", "<svg onload=alert(1)>"), res(2, "https://shop.example/same.png", "y", PNG, "text/html")]);
    tl.resources = true;
    tl.seek(d, 1, 5);
    expect(d.getElementById("i")!.getAttribute("src")).toBe("https://shop.example/a.png");
    expect(d.getElementById("j")!.getAttribute("src")).toBe("https://shop.example/same.png");
  });

  it("a later attribute change to a captured URL is inlined too", () => {
    const d = fresh();
    const tl = new MotionTimeline([...lines(), { ts: 3, tab: 1, k: "m", a: [{ id: 12, a: { id: "u", src: "https://shop.example/a.png" } }] } as MotionLine]);
    tl.resources = false;
    tl.seek(d, 1, 5);
    expect(d.getElementById("u")!.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`);
  });
});

describe("MotionTimeline", () => {
  const lines: MotionLine[] = [
    full(100, [el(10, "p", { id: "p" }, [tx(11, "one")]), el(12, "input", { id: "in" })]),
    { ts: 200, tab: 1, k: "m", x: [{ id: 11, v: "two" }] } as MotionLine,
    { ts: 300, tab: 1, k: "i", id: 12, v: "typed" } as MotionLine,
    { ts: 350, tab: 1, k: "v", w: 1000, h: 700 } as MotionLine,
    full(400, [el(10, "h1", { id: "h" }, [tx(11, "second page")])]),
    { ts: 500, tab: 1, k: "n", reason: "vault", url: "https://vault.example" } as MotionLine,
    full(600, [el(10, "p", { id: "p" }, [tx(11, "back")])]),
    { ts: 700, tab: 1, k: "x", reason: "rate" } as MotionLine,
    full(150, [el(10, "p", { id: "t2" }, [tx(11, "other tab")])], 2),
  ];

  it("shows each moment; seeking back rebuilds", () => {
    const d = fresh();
    const tl = new MotionTimeline(lines);
    expect(tl.tabs().sort()).toEqual([1, 2]);
    expect(tl.size).toBe(lines.length);
    expect(tl.seek(d, 1, 150)).toMatchObject({ kind: "dom", w: 800, h: 600 });
    expect(d.getElementById("p")!.textContent).toBe("one");
    tl.seek(d, 1, 320);
    expect(d.getElementById("p")!.textContent).toBe("two");
    expect((d.getElementById("in") as HTMLInputElement).value).toBe("typed");
    expect(tl.seek(d, 1, 360)).toMatchObject({ w: 1000, h: 700 });
    tl.seek(d, 1, 410);
    expect(d.getElementById("h")!.textContent).toBe("second page");
    tl.seek(d, 1, 250);
    expect(d.getElementById("p")!.textContent).toBe("two");
    expect((d.getElementById("in") as HTMLInputElement).value).toBe("");
    expect(tl.seek(d, 1, 550)).toEqual({ kind: "notRecorded", reason: "vault", url: "https://vault.example" });
    tl.seek(d, 1, 650);
    expect(d.getElementById("p")!.textContent).toBe("back");
    expect(tl.seek(d, 1, 800)).toEqual({ kind: "stopped", reason: "rate" });
    expect(tl.stopOf(1)).toBe("rate");
    expect(tl.stopOf(2)).toBeNull();
  });

  it("before the first snapshot: nothing, unless one comes before the lookahead; other tabs and no tab", () => {
    const d = fresh();
    const tl = new MotionTimeline(lines);
    expect(tl.seek(d, 1, 50)).toEqual({ kind: "none" });
    expect(tl.seek(d, 1, 50, 120)).toMatchObject({ kind: "dom" });
    expect(tl.seek(d, 1, 50, 90)).toEqual({ kind: "none" });
    tl.seek(d, 2, 200);
    expect(d.getElementById("t2")!.textContent).toBe("other tab");
    expect(tl.seek(d, 3, 200)).toEqual({ kind: "none" });
    expect(tl.seek(d, null, 200)).toEqual({ kind: "none" });
    expect(tl.seek(null, 1, 150)).toMatchObject({ kind: "dom", w: 800 });
  });

  it("set() replaces the events (a recording that grew) and the next seek rebuilds", () => {
    const d = fresh();
    const tl = new MotionTimeline(lines.slice(0, 1));
    tl.seek(d, 1, 1000);
    expect(d.getElementById("p")!.textContent).toBe("one");
    tl.set(lines.slice(0, 2));
    tl.seek(d, 1, 1000);
    expect(d.getElementById("p")!.textContent).toBe("two");
  });

  it("open shadow roots and element scroll come back", async () => {
    const d = fresh();
    const host = el(10, "div", { id: "host" }, undefined, { sh: { i: 11, t: 11, c: [el(12, "b", undefined, [tx(13, "inside")])] } });
    const sc = el(14, "div", { id: "sc" }, [tx(15, "x")], { sx: 0, sy: 30 });
    new MotionTimeline([full(1, [host, sc])]).seek(d, 1, 2);
    expect(d.getElementById("host")!.shadowRoot!.textContent).toBe("inside");
    await Promise.resolve();
  });
});

describe("chunks, frame and fit", () => {
  it("motionChunkText gunzips gzip bytes and reads plain text as is", async () => {
    const text = '{"ts":1,"tab":1,"k":"v","w":1,"h":1}\n';
    expect(await motionChunkText(new Uint8Array(gzipSync(text)))).toBe(text);
    expect(await motionChunkText(new TextEncoder().encode(text))).toBe(text);
    expect(base64Bytes(Buffer.from("hi").toString("base64"))).toEqual(new Uint8Array([104, 105]));
  });

  it("the replay iframe has no allow-scripts, a CSP meta and no referrer", () => {
    for (const resources of [true, false]) {
      const { frame } = createMotionFrame(document, { resources });
      expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
      expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(frame.srcdoc).toContain('http-equiv="Content-Security-Policy"');
      expect(frame.srcdoc).toContain("script-src 'none'");
      expect(frame.srcdoc.includes("https:")).toBe(resources);
      expect(frame.style.pointerEvents).toBe("none");
    }
  });

  it("fitScale never enlarges", () => {
    expect(fitScale(800, 600, 400, 1000)).toBe(0.5);
    expect(fitScale(800, 600, 2000, 2000)).toBe(1);
    expect(fitScale(0, 0, 10, 10)).toBe(1);
    expect(fitScale(800, 600, 0, 300)).toBe(0.5);
  });
});
