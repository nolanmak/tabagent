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
  if (el.hasAttribute(RECORD_MASK_ATTR)) return true;
  if (filled(el)) return true;
  const tag = el.tagName.toLowerCase();
  if (tag !== "input" && tag !== "textarea" && tag !== "select") return false;
  const type = (el.getAttribute("type") ?? "").toLowerCase();
  if (tag === "input" && ["hidden", "submit", "button", "reset", "image", "checkbox", "radio", "range", "color", "file"].includes(type)) return false;
  if (type === "password") return true;
  const ac = (el.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
  if (ac.some((t) => t.startsWith("cc-") || t === "one-time-code" || t === "current-password" || t === "new-password")) return true;
  const names = `${el.getAttribute("name") ?? ""} ${el.id ?? ""}`;
  return CARD_NAME.test(names) || SECRET_NAME.test(names);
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
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) out.push({ x: r.left, y: r.top, w: r.width, h: r.height });
  };
  for (const el of deep(root)) if (isRecordMasked(el, filled)) add(el);
  for (const el of extra) if (el) add(el);
  const win = (root.ownerDocument ?? (root as Document)).defaultView;
  return { rects: out, vw: win?.innerWidth ?? 0, vh: win?.innerHeight ?? 0 };
}
