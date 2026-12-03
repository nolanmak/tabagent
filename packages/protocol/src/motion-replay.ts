// #173 Motion playback (docs/specs/session-replay.md RD8): rebuild a recorded page inside a sandboxed iframe
// at any moment of the recording. Shared by the extension's Replay page and the standalone replay-player.js.
//
// The iframe is `sandbox="allow-same-origin"` without allow-scripts, so nothing in it can ever run, and its
// srcdoc carries a CSP meta (motionCsp) that also forbids script, connections, frames, forms and <base>.
// allow-same-origin only lets this page build the DOM through contentDocument. Every attribute and text
// from the file goes through cleanAttrs/cleanText again (a recording is untrusted), a recorded <script>
// becomes an inert <script type="text/x-tabagent-inert"> with no content, and placeholders are grey boxes.
//
// No imports beyond ./motion (zod-free): bundled into replay-player.js.
import { assetDataUrl, CHILDLESS_TAGS, cleanAttrs, cleanCss, cleanText, inlineAssetsAttrs, inlineAssetsCss, MOTION_LIMITS, motionCsp, offlineAttrs, offlineCss, PLACEHOLDER_TAGS, type MotionLine, type MotionRef, type SNode } from "./motion";

const NS: Record<string, string> = { svg: "http://www.w3.org/2000/svg", math: "http://www.w3.org/1998/Math/MathML" };
const XLINK = "http://www.w3.org/1999/xlink";
const PLACEHOLDER_STYLE = "background:repeating-linear-gradient(45deg,#d1d5db 0 10px,#e5e7eb 10px 20px)!important;";
/** Marks a grey placeholder in the rebuilt page (tests look for it). */
export const PLACEHOLDER_ATTR = "data-tabagent-placeholder";
const VALID_TAG = /^[A-Za-z][A-Za-z0-9._-]*$/;
/** Marks a `<style>` rebuilt from a stylesheet link's captured text (its value is the text's hash). */
export const SHEET_ATTR = "data-tabagent-sheet";
const SHEET_HASH = /^[A-Za-z0-9-]{1,64}$/;

/** Builds and updates one recorded document inside a given Document (the replay iframe's). */
export class MotionDom {
  private nodes = new Map<number, Node>();
  w = 0;
  h = 0;
  url = "";

  /** `resources: false` (the default) keeps every network URL out of the rebuilt page, not only out of its CSP. */
  constructor(
    private doc: Document,
    private o: { resources?: boolean; sheets?: ReadonlyMap<string, string>; assets?: ReadonlyMap<string, string> } = {},
  ) {}

  private static none: ReadonlyMap<string, string> = new Map();
  /** <style> text nodes already cleaned (and inlined). */
  private cleaned = new WeakSet<Node>();
  /** Captured images and fonts by recorded URL, as data: URLs. */
  private get assets(): ReadonlyMap<string, string> {
    return this.o.assets ?? MotionDom.none;
  }

  /** CSS as shown: captured resources inlined, then offline when resources are off. */
  private css(t: string): string {
    const c = inlineAssetsCss(t, this.assets);
    return this.o.resources ? c : offlineCss(c);
  }

  /** Captured text of a stylesheet link (R3 amended), sanitised again; offline when resources are off. */
  private sheetCss(hash: unknown): string | null {
    if (typeof hash !== "string" || !SHEET_HASH.test(hash)) return null;
    const css = this.o.sheets?.get(hash);
    if (typeof css !== "string") return null;
    return this.css(cleanCss(css, undefined, MOTION_LIMITS.maxSheetBytes));
  }

  /** A stylesheet link rebuilt as an inline <style> holding its captured text; keeps the link's media. */
  private sheetEl(id: number, hash: string, css: string, media: unknown): Element {
    const st = this.doc.createElement("style");
    st.setAttribute(SHEET_ATTR, hash);
    this.sheetMedia(st, media);
    st.textContent = css;
    this.nodes.set(id, st);
    return st;
  }

  private sheetMedia(el: Element, media: unknown) {
    const m = typeof media === "string" ? cleanAttrs("style", [["media", media]]).media : undefined;
    if (m) el.setAttribute("media", m);
    else el.removeAttribute("media");
  }

  /** m.ss: a link's text arrived after the link: swap the link for its inline <style>. */
  private attachSheet(id: number, hash: unknown) {
    const n = this.nodes.get(id);
    const css = this.sheetCss(hash);
    if (!n || n.nodeType !== 1 || css == null) return;
    const el = n as Element;
    const tag = el.localName.toLowerCase();
    if (tag === "style" && el.hasAttribute(SHEET_ATTR)) {
      el.setAttribute(SHEET_ATTR, hash as string);
      el.textContent = css;
      return;
    }
    if (tag !== "link") return;
    const st = this.sheetEl(id, hash as string, css, el.getAttribute("media"));
    el.parentNode?.replaceChild(st, el);
  }

  /** Text for a text node under `parentTag`: sanitised again, and offline CSS when resources are off. */
  private text(v: string, parentTag?: string): string {
    const t = cleanText(v, { parentTag });
    return parentTag === "style" ? this.css(t) : t;
  }

  /** A full snapshot: replace the document element, then restore window scroll. */
  full(ev: Extract<MotionLine, { k: "f" }>) {
    this.nodes.clear();
    this.w = ev.w;
    this.h = ev.h;
    this.url = ev.url;
    const d = this.doc;
    if (ev.doc && typeof ev.doc === "object") this.nodes.set(ev.doc.i, d);
    const html = (ev.doc?.c ?? []).map((c) => (c.t === 1 ? this.build(c) : (this.mapOnly(c), null))).find((n): n is Element => !!n && n.nodeType === 1);
    const root = html ?? d.createElement("html");
    if (d.documentElement) d.removeChild(d.documentElement);
    d.appendChild(root);
    this.scrollWin(ev.sx, ev.sy);
  }

  apply(ev: MotionLine) {
    switch (ev.k) {
      case "m":
        for (const a of ev.a ?? []) this.setAttrs(a.id, a.a);
        for (const c of ev.c ?? []) this.children(c.p, c.c);
        for (const x of ev.x ?? []) {
          const n = this.nodes.get(x.id);
          if (n && n.nodeType === 3) {
            (n as Text).data = this.text(x.v, (n.parentNode as Element | null)?.localName?.toLowerCase());
            this.cleaned.add(n);
          }
        }
        for (const s of Array.isArray(ev.ss) ? ev.ss : []) if (s && typeof s.id === "number") this.attachSheet(s.id, s.hash);
        return;
      case "i": {
        const el = this.nodes.get(ev.id);
        if (el && el.nodeType === 1) this.control(el as Element, ev);
        return;
      }
      case "s": {
        const n = this.nodes.get(ev.id);
        if (n === this.doc) this.scrollWin(ev.x, ev.y);
        else if (n && n.nodeType === 1) {
          (n as Element).scrollLeft = Number(ev.x) || 0;
          (n as Element).scrollTop = Number(ev.y) || 0;
        }
        return;
      }
      case "v":
        this.w = Number(ev.w) || this.w;
        this.h = Number(ev.h) || this.h;
        return;
    }
  }

  private scrollWin(x: unknown, y: unknown) {
    try {
      this.doc.defaultView?.scrollTo(Number(x) || 0, Number(y) || 0);
    } catch {
      /* no window (unit tests) */
    }
  }

  private mapOnly(s: SNode) {
    if (s && typeof s.i === "number") this.nodes.set(s.i, this.doc.createComment(""));
  }

  private build(s: SNode): Node {
    const d = this.doc;
    let node: Node;
    if (s.t === 3) node = d.createTextNode(typeof s.x === "string" ? s.x : "");
    else if (s.t === 1 && typeof s.n === "string") {
      const tag = s.n;
      const space = s.ns ? NS[s.ns] : undefined;
      let el: Element;
      const lower = tag.toLowerCase();
      if (lower === "link" && !space) {
        const css = this.sheetCss(s.ss);
        if (css != null) return this.sheetEl(s.i, s.ss as string, css, s.a?.media);
      }
      try {
        el = space ? d.createElementNS(space, VALID_TAG.test(tag) ? tag : "g") : d.createElement(VALID_TAG.test(tag) ? lower : "span");
      } catch {
        el = d.createElement("span");
      }
      node = el;
      this.nodes.set(s.i, el);
      if (lower === "script") {
        // Inert even if something ever allowed script here: an unknown type never executes.
        el.setAttribute("type", "text/x-tabagent-inert");
      } else {
        this.writeAttrs(el, s.a ?? {});
        if (!CHILDLESS_TAGS.has(lower)) for (const c of Array.isArray(s.c) ? s.c : []) if (c && typeof c === "object") el.appendChild(this.build(c));
        if (lower === "style") this.styleText(el);
        if (s.sh && typeof s.sh === "object") {
          try {
            const root = (el as HTMLElement).attachShadow({ mode: "open" });
            this.nodes.set(s.sh.i, root);
            for (const c of Array.isArray(s.sh.c) ? s.sh.c : []) if (c && typeof c === "object") root.appendChild(this.build(c));
          } catch {
            /* not a valid shadow host here */
          }
        }
        this.control(el, s);
        if (s.sx || s.sy) {
          const sx = Number(s.sx) || 0;
          const sy = Number(s.sy) || 0;
          // Scroll once the element is in the document and laid out.
          queueMicrotask(() => {
            el.scrollLeft = sx;
            el.scrollTop = sy;
          });
        }
      }
      return el;
    } else node = d.createComment("");
    if (typeof s.i === "number") this.nodes.set(s.i, node);
    return node;
  }

  /** Re-clean the text of a <style> (CSS urls; offline when resources are off). */
  private styleText(el: Element) {
    // Each text node once: cleaning again would drop the large data: URLs captured resources became.
    for (const c of Array.from(el.childNodes))
      if (c.nodeType === 3 && !this.cleaned.has(c)) {
        (c as Text).data = this.text((c as Text).data, "style");
        this.cleaned.add(c);
      }
  }

  private writeAttrs(el: Element, attrs: Record<string, string>) {
    const tag = el.localName.toLowerCase();
    const cleaned = cleanAttrs(tag, Object.entries(attrs ?? {}).filter(([, v]) => typeof v === "string"));
    const inlined = inlineAssetsAttrs(cleaned, this.assets);
    const clean = this.o.resources ? inlined : offlineAttrs(inlined);
    for (const [n, v] of Object.entries(clean)) {
      try {
        if (n.toLowerCase() === "xlink:href") el.setAttributeNS(XLINK, "xlink:href", v);
        else el.setAttribute(n, v);
      } catch {
        /* an attribute name this document refuses */
      }
    }
    if (PLACEHOLDER_TAGS.has(tag)) {
      el.setAttribute(PLACEHOLDER_ATTR, tag);
      el.setAttribute("style", `${clean.style ? `${clean.style};` : ""}${PLACEHOLDER_STYLE}`);
      if (tag === "iframe" || tag === "frame") el.setAttribute("sandbox", "");
    }
  }

  private setAttrs(id: number, attrs: Record<string, string>) {
    const el = this.nodes.get(id);
    if (!el || el.nodeType !== 1) return;
    const e = el as Element;
    if (e.localName.toLowerCase() === "script") return;
    // An inlined stylesheet link: only its media can change here.
    if (e.hasAttribute(SHEET_ATTR)) return this.sheetMedia(e, attrs?.media);
    for (const a of Array.from(e.attributes)) e.removeAttribute(a.name);
    this.writeAttrs(e, attrs && typeof attrs === "object" ? attrs : {});
  }

  private children(parentId: number, refs: MotionRef[]) {
    const p = this.nodes.get(parentId) as (Node & ParentNode) | undefined;
    if (!p || (p.nodeType !== 1 && p.nodeType !== 9 && p.nodeType !== 11)) return;
    if (p.nodeType === 1 && CHILDLESS_TAGS.has((p as Element).localName.toLowerCase())) return;
    const want: Node[] = [];
    for (const r of Array.isArray(refs) ? refs : []) {
      if (typeof r === "number") {
        const n = this.nodes.get(r);
        if (n && n !== p && n.nodeType !== 9) want.push(n);
      } else if (r && typeof r === "object") {
        if (p.nodeType === 9 && r.t !== 1) {
          this.mapOnly(r);
          continue;
        }
        want.push(this.build(r));
      }
    }
    if (p.nodeType === 9) {
      // A document keeps one element: the recorded <html>.
      const html = want.find((n) => n.nodeType === 1);
      if (html && this.doc.documentElement !== html) {
        if (this.doc.documentElement) this.doc.removeChild(this.doc.documentElement);
        this.doc.appendChild(html);
      }
      return;
    }
    const keep = new Set(want);
    for (const c of Array.from(p.childNodes)) if (!keep.has(c)) p.removeChild(c);
    want.forEach((n, i) => {
      if (n.contains(p)) return; // never make a cycle out of a malformed file
      const at = p.childNodes[i] ?? null;
      if (at !== n) p.insertBefore(n, at);
    });
    if (p.nodeType === 1 && (p as Element).localName.toLowerCase() === "style") this.styleText(p as Element);
  }

  private control(el: Element, s: { v?: unknown; ch?: unknown; si?: unknown }) {
    const tag = el.localName.toLowerCase();
    try {
      if (typeof s.v === "string" && (tag === "input" || tag === "textarea")) (el as HTMLInputElement).value = s.v;
      if (typeof s.ch === "boolean" && tag === "input") (el as HTMLInputElement).checked = s.ch;
      if (typeof s.si === "number" && tag === "select") (el as HTMLSelectElement).selectedIndex = s.si;
    } catch {
      /* e.g. a file input */
    }
  }
}

/** What the motion view shows at a moment. */
export type MotionView =
  | { kind: "dom"; w: number; h: number; url: string }
  | { kind: "none" }
  | { kind: "notRecorded"; reason: string; url: string }
  | { kind: "stopped"; reason: string };

/** A motion recording's events by tab, in time order, and the state of one rebuilt document. */
export class MotionTimeline {
  private byTab = new Map<number, MotionLine[]>();
  /** Captured stylesheet text by hash, from every `c` line of the recording (any tab, any time). */
  private sheets = new Map<string, string>();
  /** Captured images and fonts: recorded URL -> data: URL, from every `r` line of the recording. */
  private assets = new Map<string, string>();
  private dom: MotionDom | null = null;
  private domDoc: Document | null = null;
  private cur = { tab: NaN, anchor: -1, applied: -1 };
  private domRes = false;
  /** Load page images, styles and fonts from the network. Off by default; changing it rebuilds on the next seek. */
  resources = false;

  constructor(lines: MotionLine[] = []) {
    this.set(lines);
  }

  /** Replace the events (a recording that grew); the shown document is rebuilt on the next seek. */
  set(lines: MotionLine[]) {
    this.byTab.clear();
    this.sheets.clear();
    this.assets.clear();
    const data = new Map<string, string>();
    const urls: [string, string][] = [];
    for (const l of lines) {
      if (l.k === "r") {
        if (typeof l.url === "string" && typeof l.hash === "string") urls.push([l.url, l.hash]);
        const d = assetDataUrl(l.mime, l.data);
        if (d && typeof l.hash === "string") data.set(l.hash, d);
        continue;
      }
      if (l.k === "c") {
        if ("css" in l && typeof l.hash === "string" && typeof l.css === "string") this.sheets.set(l.hash, l.css);
        continue;
      }
      let a = this.byTab.get(l.tab);
      if (!a) this.byTab.set(l.tab, (a = []));
      a.push(l);
    }
    for (const [url, hash] of urls) {
      const d = data.get(hash);
      if (d) this.assets.set(url, d);
    }
    for (const a of this.byTab.values()) a.sort((x, y) => x.ts - y.ts);
    this.cur = { tab: NaN, anchor: -1, applied: -1 };
  }

  tabs(): number[] {
    return [...this.byTab.keys()];
  }

  get size(): number {
    let n = 0;
    for (const a of this.byTab.values()) n += a.length;
    return n;
  }

  /** The first stop event of a tab (motion fell back to steps only), if any. */
  stopOf(tab: number): string | null {
    const e = this.byTab.get(tab)?.find((x) => x.k === "x");
    return e && e.k === "x" ? e.reason : null;
  }

  /**
   * Show tab `tab` as it was at time `ts` in `doc`. With no snapshot yet at `ts`, the first one before
   * `lookahead` is used (the page right after a step is captured a moment after the step line).
   */
  seek(doc: Document | null, tab: number | null | undefined, ts: number, lookahead?: number): MotionView {
    if (tab == null) return { kind: "none" };
    const ev = this.byTab.get(tab);
    if (!ev?.length) return { kind: "none" };
    let target = -1;
    for (let i = 0; i < ev.length && ev[i].ts <= ts; i++) target = i;
    const isAnchor = (e: MotionLine) => e.k === "f" || e.k === "n" || e.k === "x";
    let anchor = -1;
    for (let i = target; i >= 0; i--)
      if (isAnchor(ev[i])) {
        anchor = i;
        break;
      }
    if (anchor < 0 && lookahead != null) {
      const j = ev.findIndex((e, i) => i > target && isAnchor(e) && e.ts < lookahead);
      if (j >= 0) target = anchor = j;
    }
    if (anchor < 0) return { kind: "none" };
    const a = ev[anchor];
    if (a.k === "n") return { kind: "notRecorded", reason: a.reason, url: a.url };
    if (a.k === "x") return { kind: "stopped", reason: a.reason };
    if (!doc) return { kind: "dom", w: (a as { w: number }).w, h: (a as { h: number }).h, url: (a as { url: string }).url };
    if (!this.dom || this.domDoc !== doc || this.domRes !== this.resources || this.cur.tab !== tab || this.cur.anchor !== anchor || this.cur.applied > target) {
      this.domRes = this.resources;
      this.dom = new MotionDom(doc, { resources: this.resources, sheets: this.sheets, assets: this.assets });
      this.domDoc = doc;
      this.dom.full(a as Extract<MotionLine, { k: "f" }>);
      this.cur = { tab, anchor, applied: anchor };
    }
    for (let i = this.cur.applied + 1; i <= target; i++) {
      try {
        this.dom.apply(ev[i]);
      } catch {
        /* one malformed event never stops playback */
      }
    }
    this.cur.applied = Math.max(this.cur.applied, target);
    return { kind: "dom", w: this.dom.w, h: this.dom.h, url: this.dom.url };
  }
}

/**
 * Text of a motion chunk: gunzipped when it starts with the gzip magic bytes (a server may already have
 * decoded it), else read as UTF-8. Needs DecompressionStream (every current browser and Node 18+).
 */
export async function motionChunkText(bytes: Uint8Array): Promise<string> {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const DS = (globalThis as { DecompressionStream?: typeof DecompressionStream }).DecompressionStream;
    if (!DS) throw new Error("This browser can't unpack motion (no DecompressionStream)");
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DS("gzip"));
    return new Response(stream).text();
  }
  return new TextDecoder().decode(bytes);
}

/** base64 -> bytes. */
export function base64Bytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Fit a recorded viewport (w x h CSS px) into a box: the scale, never above 1. */
export function fitScale(w: number, h: number, boxW: number, boxH: number): number {
  if (!(w > 0) || !(h > 0)) return 1;
  return Math.max(0.05, Math.min(1, boxW > 0 ? boxW / w : 1, boxH > 0 ? boxH / h : 1));
}

/**
 * The replay iframe: sandboxed without allow-scripts, CSP'd by a meta in its srcdoc, no referrer, not
 * focusable or clickable. Insert `frame` into the page; `ready` resolves once its empty document can be
 * handed to MotionTimeline.seek.
 */
export function createMotionFrame(doc: Document, o: { resources: boolean; title?: string }): { frame: HTMLIFrameElement; ready: Promise<HTMLIFrameElement> } {
  const f = doc.createElement("iframe");
  f.setAttribute("sandbox", "allow-same-origin");
  f.setAttribute("referrerpolicy", "no-referrer");
  f.setAttribute("tabindex", "-1");
  f.setAttribute("title", o.title ?? "Recorded page (replay)");
  f.setAttribute("data-tabagent-motion", "");
  f.style.pointerEvents = "none";
  f.style.border = "0";
  f.style.background = "#fff";
  f.srcdoc = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${motionCsp(o.resources)}"><meta name="referrer" content="no-referrer"></head><body></body></html>`;
  const ready = new Promise<HTMLIFrameElement>((resolve) => f.addEventListener("load", () => resolve(f), { once: true }));
  return { frame: f, ready };
}
