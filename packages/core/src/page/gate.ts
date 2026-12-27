// The page side of the guard. gateCheck() reads the facts of the element an action would land on;
// gateOpen() lets the action through only if they still hold, and then watches the real input events in
// the capture phase, before the page sees them. An event that reaches anything but the element that was
// checked, or that element with other facts, is stopped. So a page that swaps, moves, covers or rewrites
// the control between the check and the click gets no click.
//
// This runs in an isolated world: the page can change its DOM, but not these functions. Forms are read
// through Element.prototype, because a form field named "action" or "getAttribute" hides the form's own.
import type { ElementFacts, FieldFacts, FormFacts, ScrollTo } from "../api";
import { dialogNameOf, fieldLike, formOf, isFormControl, isSubmitControl } from "./forms";
import { closestDeep, deepActive, describeEl, hitTest, isDisabled, isEditable, isVisible, nameOf, norm, parentOf, roleOf, selectOptions, setValue, SKIP_WALK, textOf, type El } from "./index";

type Mode = "click" | "key" | "set" | "none";

export interface Checked {
  /** Hand it to gateOpen / gateSet / gateScroll. */
  id: string;
  /** This document's address. */
  href: string;
  element: ElementFacts | null;
  /** Equal for two checks exactly when the guard's answer to one covers the other. */
  print: string;
  /** Focus is inside a child frame: ask that frame. */
  inFrame?: boolean;
  hasFocus: boolean;
  /** The click point is no longer on the element the ref names. */
  covered?: string;
}

interface Gate {
  mode: Mode;
  /** The element the caller named, and the one that receives the action. */
  ref: El | null;
  el: El | null;
  form: El | null;
  print: string;
  linkless: string;
  used: boolean;
  seen: boolean;
  blocked: null | "before" | "link" | "partly";
  off(): void;
}

const NAME_MAX = 500;
const FIELDS_MAX = 60;
/**
 * A gate stops watching by itself, in case the background never closes it. Counted in ticks, not by the clock:
 * a page stopped by its own dialog does not tick, and the rest of the press is still to come.
 */
const OPEN_TICKS = 10;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const attr = (el: El, name: string) => Element.prototype.getAttribute.call(el, name);

const gates = new Map<string, Gate>();
let seq = 0;

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------
const CONTROL_ROLES = new Set(["button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider", "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem"]);

/** Name from content, as a screen reader builds it: text, picture alternatives, labels on icons. */
function contentName(root: El): string {
  let out = "";
  const visit = (n: Node) => {
    if (n.nodeType === 3) out += n.nodeValue ?? "";
    if (!(n instanceof Element)) return;
    const tag = n.tagName.toLowerCase();
    if (n !== root) {
      if (SKIP_WALK.has(tag) || attr(n, "aria-hidden") === "true") return;
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden") return;
      const own = norm(attr(n, "aria-label")) || (tag === "img" ? norm(attr(n, "alt")) : "");
      if (own) return void (out += ` ${own} `);
      if (tag === "svg") return void (out += ` ${norm(n.querySelector("title")?.textContent)} `);
      if (st.display !== "inline") out += " ";
    }
    if (n.tagName === "SLOT") {
      const given = (n as HTMLSlotElement).assignedNodes?.() ?? [];
      if (given.length) return given.forEach(visit);
    }
    Array.from((n.shadowRoot ?? n).childNodes).forEach(visit);
    if (n !== root) out += " ".repeat(getComputedStyle(n).display === "inline" ? 0 : 1);
  };
  visit(root);
  return norm(out);
}

function factName(el: El): string {
  const tag = el.tagName.toLowerCase();
  const own = tag === "input" || tag === "select" || tag === "textarea" || tag === "img" || norm(attr(el, "aria-label")) || attr(el, "aria-labelledby");
  // Only controls are named by their content; a plain box would otherwise be named by everything in it.
  const name = own ? nameOf(el) : (CONTROL_ROLES.has(roleOf(el)) ? contentName(el) : "") || norm(attr(el, "title"));
  return clip(name, NAME_MAX);
}

function isRich(el: El): boolean {
  return !!(el as HTMLElement).isContentEditable || !!closestDeep(el, '[contenteditable=""],[contenteditable="true"],[contenteditable="plaintext-only"]');
}

const absolute = (raw: string | null) => {
  try {
    return new URL(raw ?? "", document.baseURI).href;
  } catch {
    return raw ?? "";
  }
};

function linkOf(el: El): El | null {
  for (let a: El | null = el; a; a = parentOf(a)) {
    const tag = a.tagName.toLowerCase();
    if ((tag === "a" || tag === "area") && (attr(a, "href") ?? attr(a, "xlink:href")) !== null) return a;
  }
  return null;
}

/** The form a control belongs to as the browser sees it (form="id" included), else the one around it. */
const owningForm = (el: El): El | null => ((el as HTMLInputElement).form instanceof Element ? ((el as HTMLInputElement).form as El) : formOf(el));

const inForm = (form: El, sel: string): El[] => Array.from(Element.prototype.querySelectorAll.call(form, sel));

function defaultButton(form: El): El | null {
  return inForm(form, "button,input").find((b) => isSubmitControl(b) && !isDisabled(b)) ?? null;
}

function formFacts(form: El, submitter: El | null): FormFacts {
  const button = defaultButton(form);
  // The button that will submit decides where to: its formaction and formmethod win over the form's own.
  const by = submitter ?? button;
  const over = (name: string) => (by ? attr(by, `form${name}`) : null) ?? attr(form, name);
  const method = (over("method") ?? "").toLowerCase();
  return {
    name: clip(norm(attr(form, "aria-label")) || norm(attr(form, "name")) || norm(attr(form, "id")), NAME_MAX),
    search: attr(form, "role") === "search" || !!closestDeep(form, "search,[role=search]"),
    method: ["post", "dialog"].includes(method) ? method : "get",
    action: absolute(over("action")),
    submit: button ? factName(button) : null,
    fields: inForm(form, "input,select,textarea,[contenteditable],[role]")
      .filter(isFormControl)
      .slice(0, FIELDS_MAX)
      .map((f): FieldFacts => {
        const d = fieldLike(f);
        return { type: d.type ?? "", name: d.name ?? null, id: d.id ?? null, label: d.label ?? null, autocomplete: d.autocomplete ?? null };
      }),
  };
}

function factsOf(el: El, enclosing: El[]): ElementFacts {
  const tag = el.tagName.toLowerCase();
  const richText = isRich(el);
  const link = linkOf(el);
  const form = owningForm(el);
  const submits = !!form && isSubmitControl(el);
  return {
    tag,
    role: roleOf(el),
    name: factName(el),
    text: clip(textOf(el), 300),
    inputType: tag === "input" ? ((el as HTMLInputElement).type || "text").toLowerCase() : null,
    editable: isEditable(el) || richText,
    multiline: tag === "textarea" || richText || attr(el, "aria-multiline") === "true",
    richText,
    autocomplete: attr(el, "autocomplete"),
    link: link ? absolute(attr(link, "href") ?? attr(link, "xlink:href")) : null,
    download: !!link && attr(link, "download") !== null,
    submits,
    form: form ? formFacts(form, submits ? el : null) : null,
    dialog: dialogNameOf(el) ?? (closestDeep(el, 'dialog,[role="dialog"],[role="alertdialog"],[role="menu"]') ? "" : null),
    enclosing: enclosing.map((e) => ({ role: roleOf(e), name: factName(e) })),
  };
}

// ---------------------------------------------------------------------------
// Which element an action lands on
// ---------------------------------------------------------------------------
function isControl(el: El): boolean {
  const tag = el.tagName.toLowerCase();
  if (["button", "input", "select", "textarea", "summary"].includes(tag)) return true;
  return CONTROL_ROLES.has(roleOf(el)) || (tag === "a" && linkOf(el) === el);
}

/** What a click on `hit` works: the innermost control around it, and the controls around that one. */
function landing(hit: El, ref: El | null): { el: El; enclosing: El[] } {
  const found: El[] = [];
  for (let a: El | null = hit; a; a = parentOf(a)) {
    const switched = a.tagName === "LABEL" ? ((a as HTMLLabelElement).control as El | null) : null;
    const c = switched ?? (isControl(a) ? a : null);
    if (c && !found.includes(c)) found.push(c);
  }
  if (found.length) return { el: found[0], enclosing: found.slice(1) };
  for (let a: El | null = hit; a; a = parentOf(a)) if (a === ref) return { el: ref, enclosing: [] };
  return { el: hit, enclosing: [] };
}

function at(x: number, y: number): El | null {
  let hit: El | null = document.elementFromPoint(x, y);
  while (hit?.shadowRoot) {
    const inner: El | null = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit;
}

function focused(): El | null {
  const a = deepActive();
  return !a || a === document.body || a === document.documentElement ? null : a;
}
const isFrame = (el: El | null) => el?.tagName === "IFRAME" || el?.tagName === "FRAME";

function prints(facts: ElementFacts | null) {
  // Text around a control (counters, clocks) may change without changing what the control is.
  const { text: _text, ...rest } = facts ?? { text: "" };
  const print = (x: object) => JSON.stringify([location.href, x]);
  return { print: print(rest), linkless: print({ ...rest, link: null }) };
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------
export function gateCheck(self: El | null, o: { mode: Mode; x?: number; y?: number }): Checked {
  const id = `g${++seq}`;
  const base = { id, href: location.href, hasFocus: document.hasFocus?.() ?? false };
  let el = o.mode === "key" ? focused() : self;
  let enclosing: El[] = [];
  if (o.mode === "key" && isFrame(el)) return { ...base, element: null, print: "", inFrame: true };
  if (o.mode === "click" && self) {
    const hit = o.x === undefined ? self : at(o.x, o.y!);
    const reach = o.x === undefined ? { ok: true } : hitTest(self, o.x, o.y!);
    if (!hit || !reach.ok) return { ...base, element: null, print: "", covered: hit ? describeEl(hit) : "nothing" };
    ({ el, enclosing } = landing(hit, self));
  }
  const element = el ? factsOf(el, enclosing) : null;
  const p = prints(element);
  gates.set(id, { mode: o.mode, ref: self, el, form: el ? owningForm(el) : null, ...p, used: false, seen: false, blocked: null, off: () => {} });
  // Checks that came to nothing are forgotten.
  for (const [k, g] of gates) {
    if (gates.size <= 40) break;
    g.off();
    gates.delete(k);
  }
  return { ...base, element, print: p.print };
}

const changed = (why: string) => ({ ok: false as const, why });

/** Whether `el`, reached now, is still the element and the facts that were checked. */
function same(g: Gate, el: El | null, enclosing: El[]): "yes" | "link" | "no" {
  if (el !== g.el) return "no";
  const p = prints(el ? factsOf(el, enclosing) : null);
  return p.print === g.print ? "yes" : p.linkless === g.linkless ? "link" : "no";
}

const POINTER = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "dblclick", "contextmenu"];
const KEYS = ["keydown", "keypress"];

function judge(g: Gate, e: Event): "yes" | "link" | "no" | "skip" {
  if (g.mode === "none") return "no";
  const target = e.composedPath()[0];
  const hit = target instanceof Element ? target : null;
  if (e.type === "submit") {
    // Another form is the page's own doing, not this action's.
    if (hit !== g.form) return "skip";
    return g.el ? same(g, g.el, g.mode === "click" ? landing(g.el, g.ref).enclosing : []) : "no";
  }
  if (KEYS.includes(e.type)) return g.mode === "key" ? same(g, focused(), []) : "skip";
  if (g.mode === "key") {
    if (e.type !== "click" || !hit) return "skip";
    // Enter or Space presses the focused control, or the form's default button, which the facts name.
    if (hit === g.el || (g.form && isSubmitControl(hit) && owningForm(hit) === g.form)) return g.el?.isConnected ? same(g, g.el, []) : "no";
    return landing(hit, null).el === g.el ? same(g, g.el, []) : "no";
  }
  if (!hit) return "no";
  const l = landing(hit, g.ref);
  return same(g, l.el, l.enclosing);
}

/** Let the checked action through, once. `point` is where the click will go, in this frame. */
export function gateOpen(_self: unknown, id: string, point?: { x: number; y: number }): { ok: true } | { ok: false; why: string } {
  // One gate is open at a time: one the background never closed must not stop this action's events.
  for (const other of gates.values()) other.off();
  const g = gates.get(id);
  if (!g || g.used) return changed("the page was replaced");
  g.used = true;
  if (g.mode === "click") {
    const hit = point ? at(point.x, point.y) : null;
    if (!hit || !g.ref || !hitTest(g.ref, point!.x, point!.y).ok) return changed("something else is at the click point");
    const l = landing(hit, g.ref);
    if (same(g, l.el, l.enclosing) !== "yes") return changed("the element changed");
  } else if (g.mode === "key" && same(g, focused(), []) !== "yes") return changed("the focus moved");
  const types = [...POINTER, ...KEYS, "submit"];
  const on = (e: Event) => {
    if (!e.isTrusted) return;
    // Once stopped, the rest of the same press is stopped with it.
    const v = g.blocked && e.type !== "submit" ? "no" : judge(g, e);
    if (v === "skip") return;
    if (v === "yes") return void (g.seen = true);
    g.blocked ??= !g.seen ? "before" : v === "link" ? "link" : "partly";
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  for (const t of types) window.addEventListener(t, on, { capture: true, passive: false });
  let left = OPEN_TICKS;
  const timer = setInterval(() => --left <= 0 && g.off(), 1_000);
  g.off = () => {
    clearInterval(timer);
    types.forEach((t) => window.removeEventListener(t, on, { capture: true }));
  };
  return { ok: true };
}

/** What came of it. `seen`: the page got at least the first event. A gate lost with its document reads as seen. */
export function gateClose(_self: unknown, id: string): { seen: boolean; blocked: Gate["blocked"] } {
  const g = gates.get(id);
  if (!g) return { seen: true, blocked: null };
  g.off();
  gates.delete(id);
  return { seen: g.seen, blocked: g.blocked };
}

/** Fill the checked field. The check, the focus and the change are one step the page cannot get between. */
export function gateSet(_self: unknown, id: string, value: string): { ok: true } | { ok: false; why: string } | { ok: false; error: string } {
  const g = gates.get(id);
  gates.delete(id);
  if (!g || !g.el) return changed("the page was replaced");
  const still = () => g.el!.isConnected && isVisible(g.el!) && !isDisabled(g.el!) && same(g, g.el, []) === "yes";
  if (!still()) return changed("the field changed");
  (g.el as HTMLElement).focus();
  if (!still()) return changed("the field changed when it got the focus");
  if (g.el instanceof HTMLSelectElement) {
    const r = selectOptions(g.el, [value]);
    return "error" in r && r.error ? { ok: false, error: r.error } : { ok: true };
  }
  if (!isEditable(g.el)) return { ok: false, error: "not a field that takes text" };
  setValue(g.el, value);
  return { ok: true };
}

/** The element that scrolls when the page does: the document, or the big pane an app scrolls instead. */
function pageScroller(): El {
  const root = document.scrollingElement ?? document.documentElement;
  if (root.scrollHeight > root.clientHeight + 1) return root;
  for (let a = at(innerWidth / 2, innerHeight / 2); a; a = parentOf(a)) if (scrolls(a)) return a;
  return root;
}
function scrolls(el: El): boolean {
  return el.scrollHeight > el.clientHeight + 1 && /auto|scroll|overlay/.test(getComputedStyle(el).overflowY);
}

export interface ScrollState {
  top: number;
  height: number;
  count: number;
}
const scrollers = new Map<string, El>();
const stateOf = (el: El): ScrollState => ({ top: Math.round(el.scrollTop), height: el.scrollHeight, count: el.getElementsByTagName("*").length });

export function gateScroll(_self: unknown, id: string, to: ScrollTo): { ok: true; before: ScrollState } | { ok: false; why: string } {
  const g = gates.get(id);
  gates.delete(id);
  if (!g) return changed("the page was replaced");
  if (g.el && (!g.el.isConnected || same(g, g.el, []) !== "yes")) return changed("the element changed");
  let el = g.el;
  while (el && !scrolls(el)) el = parentOf(el);
  el ??= pageScroller();
  const before = stateOf(el);
  scrollers.clear();
  scrollers.set(id, el);
  const step = Math.max(1, Math.round(el.clientHeight * 0.85));
  const top = { down: el.scrollTop + step, up: el.scrollTop - step, top: 0, bottom: el.scrollHeight }[to];
  el.scrollTo({ top, behavior: "instant" as ScrollBehavior });
  return { ok: true, before };
}
/** Where that scroll has got to. */
export function scrollState(_self: unknown, id: string): ScrollState | null {
  const el = scrollers.get(id);
  return el?.isConnected ? stateOf(el) : null;
}

export const here = () => ({ href: location.href });
