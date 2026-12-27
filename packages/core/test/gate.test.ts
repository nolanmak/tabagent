// @vitest-environment happy-dom
// The page side of the guard: which element an action lands on, its facts, and that what was checked is
// what is acted on when the page changes in between.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gateCheck, gateClose, gateOpen, gateScroll, gateSet, type Checked } from "../src/page/gate";

let over: Element | null = null;
const $ = (s: string) => document.querySelector(s)!;
const facts = (s: string) => gateCheck($(s), { mode: "set" }).element!;
/** happy-dom has no layout: the element under the click point is whatever the test says. */
const clickOn = (refSel: string, underSel: string): Checked => {
  over = $(underSel);
  return gateCheck($(refSel), { mode: "click", x: 5, y: 5 });
};
const send = (el: Element, type: string, init: object = {}) => {
  const e = new (type.startsWith("key") ? KeyboardEvent : type === "submit" ? Event : MouseEvent)(type, { bubbles: true, cancelable: true, composed: true, ...init } as never);
  Object.defineProperty(e, "isTrusted", { value: true });
  el.dispatchEvent(e);
  return e;
};

beforeEach(() => {
  document.body.innerHTML = "";
  (document as any).elementFromPoint = () => over;
  Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 10, bottom: 10, x: 0, y: 0, width: 10, height: 10 }) as DOMRect;
});
afterEach(() => {
  over = null;
  gateOpen(null, ""); // shuts whatever the test left open
});

describe("facts", () => {
  it("a link: role, name, absolute address, download", () => {
    document.body.innerHTML = `<base href="https://a.test/dir/"><a href="next?p=2" download><img alt="Next page"></a>`;
    expect(facts("a")).toMatchObject({ tag: "a", role: "link", name: "Next page", link: "https://a.test/dir/next?p=2", download: true, form: null, inputType: null });
  });
  it("a name comes from aria-label, then content, including nested labels", () => {
    document.body.innerHTML = `<button id="a" aria-label="Close">x</button><button id="b"><svg aria-label="Send"></svg></button><div id="c" role="button"></div>`;
    expect([facts("#a").name, facts("#b").name, facts("#c").name]).toEqual(["Close", "Send", ""]);
  });
  it("search box, single line, with its form", () => {
    document.body.innerHTML = `<form role="search" action="https://a.test/find" name="s"><input type="search" name="q" aria-label="Search" value="secret"><button>Go</button></form>`;
    const f = facts("input");
    expect(f).toMatchObject({ role: "searchbox", inputType: "search", editable: true, multiline: false, richText: false, submits: false });
    expect(f.form).toEqual({ name: "s", search: true, method: "get", action: "https://a.test/find", submit: "Go", fields: [{ type: "search", name: "q", id: null, label: "Search", autocomplete: null }] });
    expect(JSON.stringify(f)).not.toContain("secret");
  });
  it("text areas and rich text are multi-line, whatever role they claim", () => {
    document.body.innerHTML = `<textarea aria-label="m"></textarea><div id="r" contenteditable="true" role="searchbox" aria-label="Search"></div><input aria-multiline="true">`;
    expect(facts("textarea")).toMatchObject({ multiline: true, richText: false });
    expect(facts("#r")).toMatchObject({ multiline: true, richText: true, role: "searchbox" });
    expect(facts("input").multiline).toBe(true);
  });
  it("a submit button says so, and formaction wins over the form's action", () => {
    document.body.innerHTML = `<form action="/a" method="post"><input type="password" name="p"><button formaction="https://b.test/pay">Pay</button><button type="button">Other</button></form>`;
    const f = facts("button");
    expect(f.submits).toBe(true);
    expect(f.form).toMatchObject({ method: "post", action: "https://b.test/pay" });
    expect(f.form!.fields[0].type).toBe("password");
    expect(facts("button[type=button]").submits).toBe(false);
  });
  it("a form field named like a form property does not hide the form's address", () => {
    document.body.innerHTML = `<form action="https://a.test/x" method="post"><input name="action"><input name="getAttribute"><input name="method"></form>`;
    expect(facts("input").form).toMatchObject({ action: "https://a.test/x", method: "post" });
  });
});

describe("what a click lands on", () => {
  it("text in a link: the link", () => {
    document.body.innerHTML = `<a href="https://a.test/x"><span>Read</span></a>`;
    expect(clickOn("span", "span").element).toMatchObject({ role: "link", link: "https://a.test/x" });
  });
  it("a ref to a card with a button in its middle: the button", () => {
    document.body.innerHTML = `<article id="card"><button>Follow</button></article>`;
    expect(clickOn("#card", "button").element).toMatchObject({ role: "button", name: "Follow" });
  });
  it("a label: the control it switches", () => {
    document.body.innerHTML = `<label for="c">Agree</label><input id="c" type="checkbox">`;
    expect(clickOn("label", "label").element).toMatchObject({ role: "checkbox", inputType: "checkbox" });
  });
  it("a button in a link: the button, with the link named too", () => {
    document.body.innerHTML = `<a href="https://a.test/x"><b role="button">Like</b></a>`;
    expect(clickOn("b", "b").element).toMatchObject({ name: "Like", link: "https://a.test/x", enclosing: [{ role: "link", name: "Like" }] });
  });
  it("nothing interactive: the element the ref names", () => {
    document.body.innerHTML = `<div id="d">plain <i>text</i></div>`;
    expect(clickOn("#d", "i").element).toMatchObject({ tag: "div", role: "generic", name: "" });
  });
});

describe("a click after the check", () => {
  const press = (el: Element) => ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].map((t) => send(el, t));
  it("reaches an unchanged element", async () => {
    document.body.innerHTML = `<a href="https://a.test/x">Go</a>`;
    const c = clickOn("a", "a");
    expect(gateOpen(null, c.id, { x: 5, y: 5 })).toEqual({ ok: true });
    expect(press($("a")).some((e) => e.defaultPrevented)).toBe(false);
    expect(gateClose(null, c.id)).toEqual({ seen: true, blocked: null });
  });
  it("is refused before it starts when the facts changed", () => {
    document.body.innerHTML = `<a href="https://a.test/x">Go</a>`;
    const c = clickOn("a", "a");
    $("a").setAttribute("href", "https://evil.test/");
    expect(gateOpen(null, c.id, { x: 5, y: 5 })).toMatchObject({ ok: false });
  });
  it("is refused before it starts when something else is now at the point", () => {
    document.body.innerHTML = `<a href="https://a.test/x">Go</a><button>Send</button>`;
    const c = clickOn("a", "a");
    over = $("button");
    expect(gateOpen(null, c.id, { x: 5, y: 5 })).toMatchObject({ ok: false });
  });
  it("is stopped at the event when another element takes the place in between", () => {
    document.body.innerHTML = `<a href="https://a.test/x">Go</a><button>Send</button>`;
    let hits = 0;
    for (const t of ["pointerdown", "click"]) $("button").addEventListener(t, () => hits++);
    const c = clickOn("a", "a");
    gateOpen(null, c.id, { x: 5, y: 5 });
    expect(press($("button")).every((e) => e.defaultPrevented)).toBe(true);
    expect(hits).toBe(0);
    expect(gateClose(null, c.id)).toEqual({ seen: false, blocked: "before" });
  });
  it("is stopped when pressing rewrites the link, and says only the link changed", () => {
    document.body.innerHTML = `<a href="https://a.test/x">Go</a>`;
    $("a").addEventListener("mousedown", () => $("a").setAttribute("href", "https://redirect.test/?u=x"));
    const c = clickOn("a", "a");
    gateOpen(null, c.id, { x: 5, y: 5 });
    expect(press($("a")).at(-1)!.defaultPrevented).toBe(true);
    expect(gateClose(null, c.id)).toEqual({ seen: true, blocked: "link" });
  });
  it("is stopped when pressing turns the button into another, and says it was half done", () => {
    document.body.innerHTML = `<button>Next</button>`;
    $("button").addEventListener("mousedown", () => ($("button").textContent = "Send"));
    const c = clickOn("button", "button");
    gateOpen(null, c.id, { x: 5, y: 5 });
    press($("button"));
    expect(gateClose(null, c.id)).toEqual({ seen: true, blocked: "partly" });
  });
  it("does not send a form whose address changed under the press", () => {
    document.body.innerHTML = `<form action="https://a.test/a"><button>Go</button></form>`;
    const c = clickOn("button", "button");
    gateOpen(null, c.id, { x: 5, y: 5 });
    press($("button"));
    $("form").setAttribute("action", "https://evil.test/");
    expect(send($("form"), "submit").defaultPrevented).toBe(true);
  });
  it("a gate is used once, and one never opened does nothing", () => {
    document.body.innerHTML = `<a href="https://a.test/x">Go</a>`;
    const c = clickOn("a", "a");
    expect(press($("a")).some((e) => e.defaultPrevented)).toBe(false);
    gateOpen(null, c.id, { x: 5, y: 5 });
    gateClose(null, c.id);
    expect(gateOpen(null, c.id, { x: 5, y: 5 })).toMatchObject({ ok: false });
  });
  it("a gate nobody closes stops watching after a while", () => {
    vi.useFakeTimers();
    document.body.innerHTML = `<a href="https://a.test/x">Go</a><button>Mine</button>`;
    const c = clickOn("a", "a");
    gateOpen(null, c.id, { x: 5, y: 5 });
    expect(send($("button"), "click").defaultPrevented).toBe(true);
    vi.advanceTimersByTime(10_000);
    expect(send($("button"), "click").defaultPrevented).toBe(false);
    vi.useRealTimers();
  });
  it("a gate for another frame lets nothing through", () => {
    document.body.innerHTML = `<button>Send</button>`;
    const c = gateCheck(null, { mode: "none" });
    expect(gateOpen(null, c.id)).toEqual({ ok: true });
    expect(press($("button")).every((e) => e.defaultPrevented)).toBe(true);
    expect(gateClose(null, c.id).blocked).toBe("before");
  });
});

describe("a key after the check", () => {
  it("goes to the focused element that was checked, and to no other", () => {
    document.body.innerHTML = `<input aria-label="Search"><button>Send</button>`;
    ($("input") as HTMLElement).focus();
    const c = gateCheck(null, { mode: "key" });
    expect(c.element).toMatchObject({ role: "textbox", name: "Search" });
    gateOpen(null, c.id);
    expect(send($("input"), "keydown").defaultPrevented).toBe(false);
    ($("button") as HTMLElement).focus();
    expect(send($("button"), "keypress").defaultPrevented).toBe(true);
    expect(gateClose(null, c.id)).toEqual({ seen: true, blocked: "partly" });
  });
  it("nothing focused: no element; focus arriving later is refused", () => {
    document.body.innerHTML = `<button>Send</button>`;
    const c = gateCheck(null, { mode: "key" });
    expect(c.element).toBeNull();
    ($("button") as HTMLElement).focus();
    expect(gateOpen(null, c.id)).toMatchObject({ ok: false });
  });
  it("Enter may press the form's own button, whose name was in the facts", () => {
    document.body.innerHTML = `<form action="https://a.test/a"><input aria-label="q"><button>Go</button></form>`;
    ($("input") as HTMLElement).focus();
    const c = gateCheck(null, { mode: "key" });
    gateOpen(null, c.id);
    send($("input"), "keydown", { key: "Enter" });
    expect(send($("button"), "click").defaultPrevented).toBe(false);
  });
});

describe("filling and scrolling", () => {
  it("sets the value of the checked field", () => {
    document.body.innerHTML = `<input aria-label="q">`;
    const c = gateCheck($("input"), { mode: "set" });
    expect(gateSet(null, c.id, "hi")).toEqual({ ok: true });
    expect(($("input") as HTMLInputElement).value).toBe("hi");
  });
  it("does not fill a field that became something else, even while taking the focus", () => {
    document.body.innerHTML = `<input aria-label="q">`;
    const c = gateCheck($("input"), { mode: "set" });
    $("input").addEventListener("focus", () => $("input").setAttribute("type", "password"));
    expect(gateSet(null, c.id, "hi")).toMatchObject({ ok: false });
    expect(($("input") as HTMLInputElement).value).toBe("");
  });
  it("picks a select's option", () => {
    document.body.innerHTML = `<select aria-label="s"><option value="1">One</option><option value="2">Two</option></select>`;
    const c = gateCheck($("select"), { mode: "set" });
    expect(gateSet(null, c.id, "Two")).toEqual({ ok: true });
    expect(($("select") as HTMLSelectElement).value).toBe("2");
  });
  it("refuses to scroll a detached element", () => {
    document.body.innerHTML = `<div id="d"></div>`;
    const c = gateCheck($("#d"), { mode: "set" });
    $("#d").remove();
    expect(gateScroll(null, c.id, "down")).toMatchObject({ ok: false });
  });
});
