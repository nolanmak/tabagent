// #68 workflow capture: the locator evidence for one element. Agent capture (through the
// driver, by ref) and manual capture (the armed tab's event listener) both call this, so the
// same control yields the same evidence whichever source recorded it. It never reads a
// field's value.
import { fieldSensitivity } from "../pure/sensitive";
import { nameOf, norm, roleOf, textOf, type El } from "./index";

export type WorkflowTarget = { role: string; name: string; context?: string; text?: string; selector?: string; sensitive?: true; file?: true };

const MAX = 120;
const LANDMARKS = "form,[role=form],main,[role=main],nav,[role=navigation],aside,[role=complementary],section,[role=region],dialog,[role=dialog],fieldset,header,footer";
const HEADINGS = "h1,h2,h3,h4,h5,h6,[role=heading]";
const CONTROL = new Set(["input", "textarea", "select"]);

/** The nearest named landmark (or the nearest landmark's role) and the last heading before el inside it. */
function contextOf(el: El): string | undefined {
  let named: El | null = null;
  let fallback: { el: El; role: string } | null = null;
  for (let a = el.parentElement; a && !named; a = a.parentElement) {
    if (!a.matches(LANDMARKS)) continue;
    if (norm(nameOf(a))) named = a;
    else if (!fallback && roleOf(a) !== "generic") fallback = { el: a, role: roleOf(a) };
  }
  const container = named ?? fallback?.el ?? null;
  const label = named ? norm(nameOf(named)) : (fallback?.role ?? "");
  const headings = Array.from((container ?? el.ownerDocument).querySelectorAll(HEADINGS)).filter((h) => !!(h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
  const heading = headings.length ? textOf(headings[headings.length - 1]) : "";
  const out = [label, heading].filter(Boolean).join(" › ").slice(0, MAX);
  return out || undefined;
}

/** A stable fallback fingerprint: id, test id, or tag+name. Never classes, which restyles change. */
function selectorOf(el: El): string {
  const tag = el.tagName.toLowerCase();
  if (el.id) return /^[A-Za-z][\w-]*$/.test(el.id) ? `#${el.id}` : `[id=${JSON.stringify(el.id)}]`;
  const testId = el.getAttribute("data-testid");
  if (testId) return `[data-testid=${JSON.stringify(testId)}]`;
  const name = el.getAttribute("name");
  if (name) return `${tag}[name=${JSON.stringify(name)}]`;
  return tag;
}

function isSensitive(el: El, name: string): boolean {
  const tag = el.tagName.toLowerCase();
  if (tag !== "input" && tag !== "textarea") return false;
  const autocomplete = el.getAttribute("autocomplete") ?? "";
  if (autocomplete.toLowerCase().split(/\s+/).includes("one-time-code")) return true;
  return fieldSensitivity({ type: (el as HTMLInputElement).type, autocomplete, name: el.getAttribute("name"), id: el.id, label: name }) !== null;
}

export function workflowTarget(el: El): WorkflowTarget {
  const tag = el.tagName.toLowerCase();
  const name = norm(nameOf(el)).slice(0, MAX);
  const out: WorkflowTarget = { role: roleOf(el), name };
  const context = contextOf(el);
  if (context) out.context = context;
  if (!CONTROL.has(tag) && !(el as HTMLElement).isContentEditable) {
    const text = textOf(el).slice(0, MAX);
    if (text) out.text = text;
  }
  out.selector = selectorOf(el);
  if (isSensitive(el, name)) out.sensitive = true;
  if (tag === "input" && (el as HTMLInputElement).type === "file") out.file = true;
  return out;
}
