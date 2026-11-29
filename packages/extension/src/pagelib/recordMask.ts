// #171 RD3: which parts of a page a recorded frame must cover, read in the page (isolated world) right
// before and after each capture. Read-only: nothing is added to or changed in the page, so page scripts
// see no mutation and nothing reflows (OT2). The service worker paints the boxes onto the captured image
// before it leaves the extension.

/** Mark any element with this attribute to keep it out of recordings. */
export const RECORD_MASK_ATTR = "data-tabagent-mask";

const CARD_NAME = /card|cc-?num|ccnum|cvv|cvc|csc|security.?code/i;
const SECRET_NAME = /pass(word|wd|code|phrase)?\b|passwd|pwd|\botp\b|one.?time|2fa|mfa|totp|ssn|social.?sec|iban|routing|account.?num/i;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Password inputs, credit-card and one-time-code autocomplete fields, inputs whose name or id says card,
 * password or code, elements marked data-tabagent-mask, and fields TabAgent filled for sign-in (`filled`).
 */
export function isRecordMasked(el: Element, filled: (el: Element) => boolean = () => false): boolean {
  return filled(el) || maskedByAttributes(el.tagName, (n) => el.getAttribute(n));
}

/**
 * The attribute part of the rule, on a tag name and an attribute reader, so the worker can apply it to CDP
 * DOM nodes too (inside closed shadow roots, which a page-side walk cannot enter).
 */
export function maskedByAttributes(tagName: string, attr: (name: string) => string | null): boolean {
  if (attr(RECORD_MASK_ATTR) !== null) return true;
  const tag = tagName.toLowerCase();
  if (tag !== "input" && tag !== "textarea" && tag !== "select") return false;
  const type = (attr("type") ?? "").toLowerCase();
  if (tag === "input" && ["hidden", "submit", "button", "reset", "image", "checkbox", "radio", "range", "color", "file"].includes(type)) return false;
  if (type === "password") return true;
  const ac = (attr("autocomplete") ?? "").toLowerCase().split(/\s+/);
  if (ac.some((t) => t.startsWith("cc-") || t === "one-time-code" || t === "current-password" || t === "new-password")) return true;
  const names = `${attr("name") ?? ""} ${attr("id") ?? ""}`;
  return CARD_NAME.test(names) || SECRET_NAME.test(names);
}

/** A CDP DOM.Node (from DOM.getDocument with pierce). */
export interface CdpNode {
  nodeType: number;
  nodeName?: string;
  localName?: string;
  backendNodeId: number;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: (CdpNode & { shadowRootType?: string })[];
  contentDocument?: CdpNode;
  frameId?: string;
}

/**
 * Masked elements inside closed shadow roots, by the frame id of the document they are in. `rootFrameId` is
 * the frame of `root`; documents of child frames are attributed to their own frame ids.
 */
export function closedShadowMasks(root: CdpNode, rootFrameId: string): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const walk = (n: CdpNode, frameId: string, closed: boolean) => {
    if (closed && n.nodeType === 1) {
      const a = n.attributes ?? [];
      const attr = (name: string) => {
        for (let i = 0; i < a.length; i += 2) if (a[i].toLowerCase() === name) return a[i + 1];
        return null;
      };
      if (maskedByAttributes(n.localName ?? n.nodeName ?? "", attr)) out.set(frameId, [...(out.get(frameId) ?? []), n.backendNodeId]);
    }
    for (const c of n.children ?? []) walk(c, frameId, closed);
    for (const s of n.shadowRoots ?? []) walk(s, frameId, closed || s.shadowRootType === "closed");
    if (n.contentDocument) walk(n.contentDocument, n.frameId ?? frameId, false);
  };
  walk(root, rootFrameId, false);
  return out;
}

/** Every element under `root`, through open shadow roots. */
function* deep(root: Node): Generator<Element> {
  const stack: Node[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    const kids: Element[] = [];
    if (n.nodeType === 1) {
      const el = n as Element;
      if (el !== root) yield el;
      if (el.shadowRoot) kids.push(...Array.from(el.shadowRoot.children));
    }
    if (n.nodeType === 1 || n.nodeType === 9 || n.nodeType === 11) kids.push(...Array.from((n as ParentNode).children));
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
}

/**
 * Viewport rects (CSS px, this frame) of everything to mask, plus `extra` elements; empty boxes are skipped.
 * `vw`/`vh` are the window's inner size, which is what a viewport screenshot covers (scrollbars included).
 */
export function recordMaskRects(root: Document | Element, filled: (el: Element) => boolean, extra: Element[] = []): { rects: Rect[]; vw: number; vh: number } {
  const out: Rect[] = [];
  const seen = new Set<Element>();
  const add = (el: Element) => {
    if (seen.has(el) || !el.isConnected) return;
    seen.add(el);
    let r: { left: number; top: number; width: number; height: number } = el.getBoundingClientRect();
    if (el.hasAttribute(RECORD_MASK_ATTR) && el.firstChild) {
      // A marked container also covers what it shows outside its own box: overflowing children, or all of
      // them when it has no box (display: contents).
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      const c = range.getBoundingClientRect();
      if (c.width > 0 && c.height > 0) {
        if (!(r.width > 0 && r.height > 0)) r = c;
        else {
          const left = Math.min(r.left, c.left);
          const top = Math.min(r.top, c.top);
          r = { left, top, width: Math.max(r.left + r.width, c.left + c.width) - left, height: Math.max(r.top + r.height, c.top + c.height) - top };
        }
      }
    }
    if (r.width > 0 && r.height > 0) out.push({ x: r.left, y: r.top, w: r.width, h: r.height });
  };
  for (const el of deep(root)) if (isRecordMasked(el, filled)) add(el);
  for (const el of extra) if (el) add(el);
  const win = (root.ownerDocument ?? (root as Document)).defaultView;
  return { rects: out, vw: win?.innerWidth ?? 0, vh: win?.innerHeight ?? 0 };
}
