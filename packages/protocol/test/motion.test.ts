// #173 Motion format and sanitising rules (docs/specs/session-replay.md RD3, RD4, RD8). Both the page recorder
// and the players run every attribute and text through these, so each rule is a table row here.
import { describe, expect, it } from "vitest";
import {
  BridgeToExtSchema,
  cleanAttrs,
  cleanCss,
  cleanSrcset,
  cleanText,
  ExtToBridgeSchema,
  MOTION_CHUNK_PATH,
  MOTION_LIMITS,
  MOTION_MASK,
  motionChunkName,
  motionCsp,
  motionMoment,
  offlineAttrs,
  offlineCss,
  motionPageUrl,
  parseMotionText,
  RecordingConfigSchema,
  RecordingMotionSchema,
  RecordingSummarySchema,
  resourceUrl,
} from "../src/index";

const BASE = "https://shop.example/cart/index.html?session=abc";

describe("resourceUrl: query strings, fragments and credentials never kept; script URLs never", () => {
  it.each([
    ["img/a.png?sig=SECRET#x", BASE, "https://shop.example/cart/img/a.png"],
    ["https://cdn.example/a.css?X-Amz-Signature=SECRET", BASE, "https://cdn.example/a.css"],
    ["//cdn.example/b.js", BASE, "https://cdn.example/b.js"],
    ["https://user:pw@cdn.example/c.png", BASE, "https://cdn.example/c.png"],
    ["#icon-cart", BASE, "#icon-cart"],
    ["data:image/png;base64,iVBORw0KGgo=", BASE, "data:image/png;base64,iVBORw0KGgo="],
    ["data:font/woff2;base64,d09GMgAB", BASE, "data:font/woff2;base64,d09GMgAB"],
    ["data:text/html,<script>alert(1)</script>", BASE, null],
    ["javascript:alert(1)", BASE, null],
    [" JaVaScRiPt:alert(1)", BASE, null],
    ["\u0001javascript:alert(1)", BASE, null],
    ["vbscript:msgbox(1)", BASE, null],
    ["blob:https://shop.example/123", BASE, null],
    ["file:///etc/passwd", BASE, null],
    ["mailto:a@b.example", BASE, null],
    ["", BASE, null],
    ["relative.png", undefined, null],
  ])("%s -> %s", (v, base, want) => expect(resourceUrl(v, base)).toBe(want));

  it("long data: URLs and long fragments are dropped", () => {
    expect(resourceUrl(`data:image/png;base64,${"A".repeat(MOTION_LIMITS.maxDataUrl)}`)).toBeNull();
    expect(resourceUrl(`#${"a".repeat(300)}`)).toBeNull();
  });
});

describe("cleanSrcset and cleanCss", () => {
  it("srcset keeps descriptors, strips queries, drops script candidates", () => {
    expect(cleanSrcset("a.png?s=1 1x, b.png?s=2 2x", BASE)).toBe("https://shop.example/cart/a.png 1x, https://shop.example/cart/b.png 2x");
    expect(cleanSrcset("a.png 1x,javascript:x 2x", BASE)).toBe("https://shop.example/cart/a.png 1x");
    // A comma inside a URL belongs to it (HTML srcset parsing): one candidate.
    expect(cleanSrcset("a.png,b.png 2x", BASE)).toBe("https://shop.example/cart/a.png,b.png 2x");
    expect(cleanSrcset("", BASE)).toBe("");
  });

  it("url() and @import lose their query; script URLs and old script hooks are neutralised", () => {
    expect(cleanCss("a{background:url('/i.png?t=SECRET')}", BASE)).toBe('a{background:url("https://shop.example/i.png")}');
    expect(cleanCss('@import "x.css?token=SECRET";', BASE)).toBe('@import "https://shop.example/cart/x.css";');
    expect(cleanCss("a{background:url(javascript:alert(1))}", BASE)).not.toMatch(/javascript/i);
    expect(cleanCss("a{width:expression(alert(1))}", BASE)).not.toMatch(/expression\(/);
    expect(cleanCss("a{-moz-binding:url(x.xml)}", BASE)).not.toMatch(/-moz-binding/);
    expect(cleanCss("x".repeat(MOTION_LIMITS.maxText + 10)).length).toBe(MOTION_LIMITS.maxText);
  });
});

describe("cleanAttrs", () => {
  const attrs = (o: Record<string, string>) => Object.entries(o) as [string, string][];
  it.each([
    ["img", { src: "a.png?sig=1", onerror: "alert(1)", ONLOAD: "x", alt: "cart" }, { src: "https://shop.example/cart/a.png", alt: "cart" }],
    ["a", { href: "javascript:alert(1)", target: "_blank", class: "x" }, { class: "x" }],
    ["a", { href: "/p?id=1#t", ping: "https://track.example" }, { href: "https://shop.example/p" }],
    ["div", { "data-x": "javascript:alert(1)", title: "ok" }, { title: "ok" }],
    ["script", { src: "a.js", type: "module" }, {}],
    ["base", { href: "https://evil.example/" }, {}],
    ["meta", { "http-equiv": "refresh", content: "0;url=https://evil.example" }, {}],
    ["meta", { name: "viewport", content: "width=device-width" }, { name: "viewport", content: "width=device-width" }],
    ["link", { rel: "stylesheet", href: "s.css?v=SECRET", integrity: "sha384-x", crossorigin: "anonymous" }, { rel: "stylesheet", href: "https://shop.example/cart/s.css" }],
    ["link", { rel: "preload", href: "s.js", as: "script" }, { rel: "preload", as: "script" }],
    ["iframe", { src: "https://other.example/", srcdoc: "<script>", width: "300", allow: "camera", class: "f" }, { width: "300", class: "f" }],
    ["video", { src: "v.mp4", poster: "p.jpg", style: "width:10px" }, { style: "width:10px" }],
    ["input", { type: "hidden", name: "csrf", value: "TOKEN" }, { type: "hidden", name: "csrf" }],
    ["input", { type: "password", value: "hunter2" }, { type: "password" }],
    ["input", { type: "text", value: "visible" }, { type: "text", value: "visible" }],
    ["form", { action: "/login?next=x", method: "post" }, { action: "https://shop.example/login", method: "post" }],
    ["svg", { viewBox: "0 0 10 10", "xlink:href": "#a" }, { viewBox: "0 0 10 10", "xlink:href": "#a" }],
    ["div", { "bad name": "x", "1x": "y", nonce: "n" }, {}],
    ["div", { style: "background:url(x.png?q=1)" }, { style: 'background:url("https://shop.example/cart/x.png")' }],
  ] as [string, Record<string, string>, Record<string, string>][])("<%s %j>", (tag, input, want) => expect(cleanAttrs(tag, attrs(input), BASE)).toEqual(want));

  it("a masked element keeps only layout attributes (no value, title, aria-label, data-*)", () => {
    expect(cleanAttrs("input", attrs({ type: "text", value: "4242", "aria-label": "Card 4242", title: "4242", "data-v": "4242", class: "c", style: "width:1px" }), BASE, { masked: true })).toEqual({ type: "text", class: "c", style: "width:1px" });
  });

  it("very long values are dropped", () => {
    expect(cleanAttrs("div", attrs({ title: "x".repeat(MOTION_LIMITS.maxAttrValue + 1) }), BASE)).toEqual({});
  });
});

describe("text, page URLs, chunks, CSP", () => {
  it("cleanText masks non-blank text, cleans CSS, cuts long text", () => {
    expect(cleanText("account 1234", { masked: true })).toBe(MOTION_MASK);
    expect(cleanText("  \n ", { masked: true })).toBe("  \n ");
    expect(cleanText("a{background:url(x.png?q=1)}", { parentTag: "style", base: BASE })).toBe('a{background:url("https://shop.example/cart/x.png")}');
    expect(cleanText("y".repeat(MOTION_LIMITS.maxText + 5)).length).toBe(MOTION_LIMITS.maxText);
  });

  it("motionMoment: a step shows the page up to 700 ms after it, never past halfway to the next", () => {
    expect(motionMoment(1000, 5000)).toBe(1700);
    expect(motionMoment(1000, 1200)).toBe(1100);
    expect(motionMoment(1000)).toBe(1700);
    expect(motionMoment(1000, 900)).toBe(1000);
    expect(motionMoment(1000, Number.POSITIVE_INFINITY)).toBe(1700);
  });

  it("motionPageUrl keeps origin and path only", () => {
    expect(motionPageUrl("https://u:p@shop.example/a/b?token=1#x")).toBe("https://shop.example/a/b");
    expect(motionPageUrl("about:blank")).toBe("about:");
    expect(motionPageUrl("not a url")).toBe("");
  });

  it("chunk names", () => {
    expect(motionChunkName(1)).toBe("motion/000001.jsonl.gz");
    expect(MOTION_CHUNK_PATH.test(motionChunkName(42))).toBe(true);
    for (const bad of ["motion/1.jsonl.gz", "motion/../x", "frames/000001.jpg", "motion/000001.jsonl"]) expect(MOTION_CHUNK_PATH.test(bad)).toBe(false);
  });

  it("parseMotionText keeps well-formed lines only", () => {
    const t = ['{"ts":1,"tab":2,"k":"v","w":3,"h":4}', "", '{"ts":1,"k":"v"}', '{"ts":"1","tab":2,"k":"v"}', '{"ts":1,"tab":2,"k":"zz"}', '{"ts":1,"tab"'].join("\n");
    expect(parseMotionText(t)).toEqual([{ ts: 1, tab: 2, k: "v", w: 3, h: 4 }]);
  });

  it("the replay CSP forbids script, connections, frames, forms and base; network only for images/styles/fonts when allowed", () => {
    for (const res of [true, false]) {
      const c = motionCsp(res);
      for (const d of ["default-src 'none'", "script-src 'none'", "connect-src 'none'", "frame-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'", "media-src 'none'"]) expect(c).toContain(d);
      expect(c.includes("https:")).toBe(res);
    }
  });
});

describe("offline replays (page resources off)", () => {
  it("offlineCss empties network url() and drops network @import", () => {
    expect(offlineCss("a{background:url('https://t.example/p.gif')} b{background:url(data:image/png;base64,AA)} c{fill:url(#g)}")).toBe("a{background:url(\"\")} b{background:url(data:image/png;base64,AA)} c{fill:url(#g)}");
    expect(offlineCss('@import url(https://x.example/a.css); @import "//x.example/b.css"; @import "local.css"; a{}')).toBe('  @import "local.css"; a{}');
  });

  it("offlineAttrs drops network URLs in any attribute, keeps the rest", () => {
    expect(offlineAttrs({ src: "https://a.example/x.png", srcset: "https://a.example/b.png 2x", href: "#x", alt: "a", style: "background:url(//a.example/y.gif)", "data-x": "http://a.example/" })).toEqual({ href: "#x", alt: "a", style: 'background:url("")' });
  });
});

describe("wire schemas", () => {
  const rid = "r-0123456789abcdef";
  it("recording.motion carries events of known kinds, within limits", () => {
    expect(RecordingMotionSchema.safeParse({ type: "recording.motion", recordingId: rid, tabId: 3, events: [{ ts: 1, k: "f", doc: {} }] }).success).toBe(true);
    expect(RecordingMotionSchema.safeParse({ type: "recording.motion", recordingId: rid, tabId: 3, events: [] }).success).toBe(false);
    expect(RecordingMotionSchema.safeParse({ type: "recording.motion", recordingId: rid, tabId: 3, events: [{ ts: 1, k: "q" }] }).success).toBe(false);
    expect(RecordingMotionSchema.safeParse({ type: "recording.motion", recordingId: "../x", tabId: 3, events: [{ ts: 1, k: "v" }] }).success).toBe(false);
    expect(RecordingMotionSchema.safeParse({ type: "recording.motion", recordingId: rid, tabId: 3, events: Array.from({ length: MOTION_LIMITS.maxEventsPerMessage + 1 }, () => ({ ts: 1, k: "v" })) }).success).toBe(false);
    expect(ExtToBridgeSchema.safeParse({ type: "recording.motionChunk", id: "1", recordingId: rid, chunk: "motion/000001.jsonl.gz" }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "recording.motionChunk", id: "1", recordingId: rid, chunk: "../manifest.json" }).success).toBe(false);
    expect(BridgeToExtSchema.safeParse({ type: "recording.motionCapped", recordingId: rid, reason: "size" }).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "recording.motionChunked", id: "1", ok: true, data: "H4sI" }).success).toBe(true);
  });

  it("recording.config may say replay.motion; summaries may carry motion", () => {
    expect(RecordingConfigSchema.parse({ type: "recording.config", record: "off", motion: true }).motion).toBe(true);
    const sum = { recordingId: rid, sessionId: "s", sessionLabel: "l", startedAt: "x", modes: ["steps", "motion"], stepCount: 1, frameCount: 0, maskFailed: false, bytes: 1, active: false };
    expect(RecordingSummarySchema.parse({ ...sum, motion: { chunks: 2, events: 9, bytes: 100, capped: "size" } }).motion).toEqual({ chunks: 2, events: 9, bytes: 100, capped: "size" });
    expect(RecordingSummarySchema.parse(sum).motion).toBeUndefined();
  });
});
