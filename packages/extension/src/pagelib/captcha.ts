// pagelib side of #61 CAPTCHA solving. Finding the widgets (humanCheck) is in the core package.
//
//   captchaCheckbox() vendor checkbox frames: the checkbox to give a trusted click.
//   captchaChallenge() vendor challenge frames: prompt text, tile grid or canvas, submit (vision path).
//   captchaInject()   page frames: write a solver token into the widget's response field(s).
import { classifyFrameUrl, fieldsOf, type Vendor } from "@nolmak/tabagent-core/page/captcha";
import { norm, textOf, walk, type El, type Ret } from "@nolmak/tabagent-core/page/index";

/** Write a solver token into the widget's response field(s). `self` = the widget (container or iframe). */
export function captchaInject(self: El | null, o: { vendor: Vendor; token: string }): Ret<{ written: number }> {
  if (!self || typeof o?.token !== "string" || !o.token) return { value: { written: 0 }, elements: [] };
  let fields = fieldsOf(self, o.vendor);
  if (!fields.length && o.vendor === "turnstile") {
    const inp = document.createElement("input");
    inp.type = "hidden";
    inp.name = self.getAttribute("data-response-field-name") || "cf-turnstile-response";
    self.appendChild(inp);
    fields = [inp];
  }
  for (const f of fields) {
    const proto = f.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const set = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (set) set.call(f, o.token);
    else f.value = o.token;
    if (f.tagName === "TEXTAREA") f.textContent = o.token;
    f.dispatchEvent(new Event("input", { bubbles: true }));
    f.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (o.vendor === "hcaptcha") {
    const fr = self.tagName === "IFRAME" ? self : self.querySelector("iframe[data-hcaptcha-widget-id], iframe");
    fr?.setAttribute("data-hcaptcha-response", o.token);
  }
  return { value: { written: fields.length }, elements: [] };
}

/** In a vendor checkbox frame: the checkbox, its state, and the frame's site key. */
export function captchaCheckbox(_self: El | null, href: string = location.href): Ret<{ vendor: Vendor; sitekey: string | null; checked: boolean; el: number } | null> {
  const hit = classifyFrameUrl(href);
  if (!hit || hit.role !== "widget" || hit.vendor === "arkose") return { value: null, elements: [] };
  let box: El | null = null;
  if (hit.vendor === "hcaptcha") box = document.querySelector("#checkbox");
  else if (hit.vendor === "recaptcha") box = document.querySelector("#recaptcha-anchor");
  else for (const el of walk(document)) if (el.matches('input[type="checkbox"], [role="checkbox"]')) box = el;
  if (!box) return { value: null, elements: [] };
  const checked = box.getAttribute("aria-checked") === "true" || (box as HTMLInputElement).checked === true;
  return { value: { vendor: hit.vendor, sitekey: hit.sitekey, checked, el: 0 }, elements: [box] };
}

export interface Challenge {
  vendor: Vendor;
  prompt: string;
  kind: "grid" | "canvas";
  rows?: number;
  cols?: number;
  tiles: { el: number }[];
  /** What to screenshot: the challenge view (grid) or the canvas. */
  area: { el: number };
  submit: { el: number } | null;
}

function gridShape(tiles: El[]): { rows: number; cols: number } {
  const tops = new Set(tiles.map((t) => Math.round(t.getBoundingClientRect().top)));
  const lefts = new Set(tiles.map((t) => Math.round(t.getBoundingClientRect().left)));
  if (tops.size * lefts.size === tiles.length) return { rows: tops.size, cols: lefts.size };
  const side = Math.round(Math.sqrt(tiles.length));
  return side * side === tiles.length ? { rows: side, cols: side } : { rows: 1, cols: tiles.length };
}

/** In a vendor challenge frame: what the vision provider needs for one round. */
export function captchaChallenge(_self: El | null, href: string = location.href): Ret<Challenge | null> {
  const hit = classifyFrameUrl(href);
  if (!hit || hit.role !== "challenge") return { value: null, elements: [] };
  const elements: El[] = [];
  const idx = (e: El) => elements.push(e) - 1;
  if (hit.vendor === "hcaptcha") {
    const promptEl = document.querySelector(".prompt-text, h2.prompt-text, .prompt-padding");
    const prompt = norm(promptEl ? textOf(promptEl) || promptEl.textContent : "").slice(0, 500);
    const tiles = Array.from(document.querySelectorAll(".task-image, .task-grid .task")).filter((t) => !t.parentElement?.closest(".task-image"));
    const submit = document.querySelector(".button-submit");
    const view = document.querySelector(".challenge-view, .challenge-container") ?? document.body;
    if (tiles.length >= 2) {
      const shape = gridShape(tiles);
      const area = idx(view);
      return { value: { vendor: "hcaptcha", prompt, kind: "grid", ...shape, tiles: tiles.map((t) => ({ el: idx(t) })), area: { el: area }, submit: submit ? { el: idx(submit) } : null }, elements };
    }
    const canvas = document.querySelector("canvas");
    if (!canvas) return { value: null, elements: [] };
    const area = idx(canvas);
    return { value: { vendor: "hcaptcha", prompt, kind: "canvas", tiles: [], area: { el: area }, submit: submit ? { el: idx(submit) } : null }, elements };
  }
  if (hit.vendor === "recaptcha") {
    const desc = document.querySelector(".rc-imageselect-desc, .rc-imageselect-desc-no-canonical, .rc-imageselect-instructions");
    const prompt = norm(desc ? desc.textContent : "").slice(0, 500);
    const tiles = Array.from(document.querySelectorAll("td.rc-imageselect-tile"));
    if (tiles.length < 2) return { value: null, elements: [] };
    const rows = document.querySelectorAll("table[class*='rc-imageselect-table'] tr").length || Math.round(Math.sqrt(tiles.length));
    const cols = Math.round(tiles.length / rows);
    const view = document.querySelector(".rc-imageselect-challenge, .rc-imageselect-payload") ?? document.body;
    const submit = document.querySelector("#recaptcha-verify-button");
    const area = idx(view);
    return { value: { vendor: "recaptcha", prompt, kind: "grid", rows, cols, tiles: tiles.map((t) => ({ el: idx(t) })), area: { el: area }, submit: submit ? { el: idx(submit) } : null }, elements };
  }
  return { value: null, elements: [] };
}

export const captchaApi = { captchaInject, captchaCheckbox, captchaChallenge };
