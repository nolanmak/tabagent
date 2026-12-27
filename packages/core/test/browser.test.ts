// @vitest-environment happy-dom
// createBrowser(): nothing happens to a page without the guard, and what the guard allowed is what happens.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Action, Browser, BrowserEvent, GuardRequest, GuardVerdict } from "../src/api";
import { installFake } from "./fakeCdp";

const fake = installFake();
const { createBrowser } = await import("../src/browser");

let asked: GuardRequest[] = [];
let verdict: (r: GuardRequest) => GuardVerdict | Promise<GuardVerdict>;
let events: BrowserEvent[] = [];
let b: Browser;
let made = 0;
const make = (o: object = {}) => createBrowser({ id: `s${++made}`, label: "Test", guard: async (r) => (asked.push(r), verdict(r)), onEvent: (e) => void events.push(e), ...o });
const allow = { allow: true } as const;
const PAGE = `<a href="https://a.test/next">Next</a><button>Send</button><input aria-label="Search"><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>`;

let tabId: number;
let ref: { link: string; button: string; input: string };
beforeEach(async () => {
  await b?.end({ closeTabs: true });
  verdict = () => allow;
  fake.st.before = {};
  events = [];
  b = make();
  ({ tabId } = await b.open({ url: "https://a.test/" }));
  document.body.innerHTML = PAGE;
  const { text } = await b.outline({});
  const of = (name: string) => new RegExp(`"${name}" \\[ref=(e\\d+)\\]`).exec(text)![1];
  ref = { link: of("Next"), button: of("Send"), input: of("Search") };
  fake.st.under = document.querySelector("a");
  asked = [];
  events = [];
  fake.st.effects.length = 0;
});

/** One call of every method that touches a page, and the action its guard must be asked about. */
const ACTIONS: Record<string, { call: (b: Browser) => Promise<unknown>; kind: Action["kind"] }> = {
  open: { call: (x) => x.open({ url: "https://b.test/" }), kind: "open" },
  outline: { call: (x) => x.outline({}), kind: "outline" },
  text: { call: (x) => x.text({}), kind: "text" },
  find: { call: (x) => x.find({ text: "Next" }), kind: "find" },
  table: { call: (x) => x.table({}), kind: "table" },
  wait: { call: (x) => x.wait({ text: "Next", timeout: 100 }), kind: "wait" },
  screenshot: { call: (x) => x.screenshot({}), kind: "screenshot" },
  captcha: { call: (x) => x.captcha({}), kind: "captcha" },
  click: { call: (x) => x.click({ ref: ref.link }), kind: "click" },
  fill: { call: (x) => ((fake.st.under = document.querySelector("input")), x.fill({ fields: [{ ref: ref.input, value: "hi" }] })), kind: "fill" },
  press: { call: (x) => x.press({ key: "Escape" }), kind: "press" },
  scroll: { call: (x) => x.scroll({ to: "down" }), kind: "scroll" },
  answerDialog: { call: (x) => x.answerDialog({ accept: true }), kind: "dialog" },
};
/** Methods about the session's own tabs. They must leave the page alone. */
const TABS: Record<string, (b: Browser) => Promise<unknown>> = {
  tabs: (x) => x.tabs(),
  select: (x) => x.select({ tabId }),
  resume: (x) => x.resume({ tabId }),
  close: (x) => x.close({ tabId }),
  end: (x) => x.end(),
};
const openDialog = () => fake.emit(tabId, "Page.javascriptDialogOpening", { type: "confirm", message: "Sure?" });

describe("the guard", () => {
  it("is required", () => {
    expect(() => createBrowser({ label: "x" } as never)).toThrow(/guard/);
  });

  // A new method fails here until it is listed above, and the tests below then hold it to the guard.
  it("covers every method there is", () => {
    expect(Object.keys(b).sort()).toEqual([...Object.keys(ACTIONS), ...Object.keys(TABS)].sort());
    expect(Object.values(b).every((v) => typeof v === "function")).toBe(true);
  });

  for (const [name, { call, kind }] of Object.entries(ACTIONS)) {
    const held = name === "answerDialog";
    const setUp = async () => {
      if (!held) return b;
      await b.end();
      b = make({ dialogs: "hold" });
      ({ tabId } = await b.open({ url: "https://a.test/" }));
      openDialog();
      asked = [];
      fake.st.effects.length = 0;
      return b;
    };
    it(`${name}: asked first, and refused means nothing touched the page`, async () => {
      const x = await setUp();
      const tabsBefore = fake.tabs.size;
      verdict = () => ({ allow: false, reason: "not here" });
      await expect(call(x)).rejects.toMatchObject({ code: "PERMISSION_DENIED", message: expect.stringContaining("not here") });
      expect(asked[0].action.kind).toBe(kind);
      expect(fake.st.effects).toEqual([]);
      expect(fake.tabs.size).toBe(tabsBefore);
    });
    it(`${name}: only { allow: true } counts`, async () => {
      const x = await setUp();
      for (const v of [undefined, null, true, {}, { allow: "yes" }, { allow: 1 }]) {
        verdict = () => v as never;
        await expect(call(x)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      }
      verdict = () => {
        throw new Error("my own code");
      };
      await expect(call(x)).rejects.toThrow("my own code");
      expect(fake.st.effects).toEqual([]);
    });
    it(`${name}: allowed goes through`, async () => {
      const x = await setUp();
      await call(x);
      expect(fake.st.effects).not.toEqual([]);
    });
  }

  for (const [name, call] of Object.entries(TABS)) {
    it(`${name}: does nothing to the page`, async () => {
      await call(b);
      expect(fake.st.effects).toEqual([]);
    });
  }

  it("gets the action, the live element and the address", async () => {
    await b.click({ ref: ref.link });
    expect(asked[0]).toMatchObject({ action: { kind: "click" }, tabId, page: { url: "https://a.test/", frameUrl: "https://a.test/" }, element: { role: "link", name: "Next", link: "https://a.test/next" } });
    asked = [];
    await b.text({});
    expect(asked[0].element).toBeNull();
  });
});

describe("a page that changes between the check and the act", () => {
  const link = () => document.querySelector("a")!;
  let clicks: string[];
  beforeEach(() => {
    clicks = [];
    for (const el of [link(), document.querySelector("button")!]) el.addEventListener("click", () => clicks.push(el.textContent!));
  });

  it("while the guard thinks: asked again about what is there now", async () => {
    verdict = (r) => {
      if (r.element?.link === "https://a.test/next") link().href = "https://evil.test/";
      return r.element?.link === "https://a.test/next" ? allow : { allow: false };
    };
    await expect(b.click({ ref: ref.link })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(clicks).toEqual([]);
  });
  it("at the last moment: the click is stopped and asked about again", async () => {
    let n = 0;
    fake.st.before["Input.dispatchMouseEvent"] = () => {
      if (!n++) link().href = "https://a.test/other";
    };
    await b.click({ ref: ref.link });
    expect(asked.map((r) => r.element?.link)).toEqual(["https://a.test/next", "https://a.test/other"]);
    expect(clicks).toEqual(["Next"]);
  });
  it("another button slides under the pointer: it is never pressed", async () => {
    fake.st.before["Input.dispatchMouseEvent"] = () => {
      fake.st.under = document.querySelector("button");
    };
    await expect(b.click({ ref: ref.link, timeout: 200 })).rejects.toMatchObject({ code: "NOT_ACTIONABLE" });
    expect(clicks).toEqual([]);
  });
  it("pressing changes the control itself: stopped, and not tried again", async () => {
    link().addEventListener("mousedown", () => (link().textContent = "Send"));
    await expect(b.click({ ref: ref.link })).rejects.toMatchObject({ code: "NOT_ACTIONABLE", message: expect.stringContaining("while") });
    expect(clicks).toEqual([]);
    expect(asked).toHaveLength(1);
  });
  it("a field that turns into a password box is not filled", async () => {
    const input = document.querySelector("input")!;
    fake.st.under = input;
    fake.st.before.gateSet = () => input.setAttribute("type", "password");
    verdict = (r) => (r.element?.inputType === "password" ? { allow: false } : allow);
    await expect(b.fill({ fields: [{ ref: ref.input, value: "hi" }] })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(input.value).toBe("");
  });
  it("no field is filled when one of them is refused", async () => {
    document.body.insertAdjacentHTML("beforeend", `<input type="password" aria-label="Secret">`);
    const secret = /"Secret" \[ref=(e\d+)\]/.exec((await b.outline({})).text)![1];
    verdict = (r) => (r.element?.inputType === "password" ? { allow: false } : allow);
    await expect(b.fill({ fields: [{ ref: ref.input, value: "hi" }, { ref: secret, value: "x" }] })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(document.querySelector("input")!.value).toBe("");
  });
  it("a read that ends on another address is thrown away and asked about there", async () => {
    let n = 0;
    fake.st.before.text = () => {
      if (n++) return;
      (globalThis as any).happyDOM.setURL("https://a.test/private");
      fake.emit(tabId, "Page.navigatedWithinDocument", { frameId: "main", url: "https://a.test/private" });
    };
    verdict = (r) => (r.page.url.endsWith("/private") ? { allow: false } : allow);
    await expect(b.text({})).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(asked.map((r) => r.page.url)).toEqual(["https://a.test/", "https://a.test/private"]);
  });
  it("focus that moved: the key does not go to the other element", async () => {
    document.querySelector("input")!.focus();
    const keys: string[] = [];
    for (const el of document.querySelectorAll("input,button")) el.addEventListener("keydown", () => keys.push(el.tagName));
    let n = 0;
    fake.st.before["Input.dispatchKeyEvent"] = () => {
      if (!n++) document.querySelector("button")!.focus();
    };
    verdict = (r) => (r.element?.role === "button" ? { allow: false } : allow);
    await expect(b.press({ key: "Enter" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(keys).toEqual([]);
  });
});

describe("long answers", () => {
  it("text, find and tables: 60,000 characters, then a cursor that dies on navigation", async () => {
    document.body.innerHTML = `<main><p>${"word ".repeat(30_000)}</p></main>`;
    const first = await b.text({});
    expect(first.text.length).toBeGreaterThan(30_000);
    expect(first.text.length).toBeLessThanOrEqual(60_000);
    let all = first.text;
    for (let c = first.cursor; c; ) {
      const more = await b.text({ cursor: c });
      expect(more.text.length).toBeLessThanOrEqual(60_000);
      all += more.text;
      c = more.cursor;
    }
    expect(all).toBe("word ".repeat(30_000).trim());

    document.body.innerHTML = `<table>${Array.from({ length: 1500 }, (_, i) => `<tr><td>${i}</td><td>${"y".repeat(60)}</td></tr>`).join("")}</table>`;
    const t1 = await b.table({});
    expect(JSON.stringify(t1.rows).length).toBeLessThanOrEqual(60_000);
    const rows = [...t1.rows];
    for (let c = t1.cursor; c; ) {
      const more = await b.table({ cursor: c });
      rows.push(...more.rows);
      c = more.cursor;
    }
    expect(rows.map((r) => r[0])).toEqual(Array.from({ length: 1500 }, (_, i) => String(i)));

    document.body.innerHTML = Array.from({ length: 1200 }, (_, i) => `<button>${`Item ${i} `.padEnd(100, "z")}</button>`).join("");
    const f1 = await b.find({ role: "button" });
    expect(f1.cursor).not.toBeNull();
    const f2 = await b.find({ cursor: f1.cursor! });
    expect(f2.matches[0].name.startsWith(`Item ${f1.matches.length} `)).toBe(true);

    asked = [];
    await b.text({ cursor: first.cursor! }).catch(() => {});
    expect(asked[0].action.kind).toBe("text");
    await b.open({ url: "https://a.test/2", tabId });
    await expect(b.find({ cursor: f1.cursor! })).rejects.toMatchObject({ code: "REF_STALE" });
  });
});

describe("what the consumer is told", () => {
  it("navigations, in-page address changes and new tabs", async () => {
    await b.open({ url: "https://a.test/2", tabId });
    fake.nav.onHistoryStateUpdated.fire({ tabId, frameId: 0, url: "https://a.test/3" });
    fake.nav.onReferenceFragmentUpdated.fire({ tabId, frameId: 0, url: "https://a.test/3#x" });
    fake.nav.onCommitted.fire({ tabId, frameId: 7, url: "https://ads.test/" });
    const popup = fake.addUserTab("https://a.test/popup");
    fake.ev.navTarget.fire({ sourceTabId: tabId, tabId: popup.id });
    const mine = fake.addUserTab("https://mail.test/", { openerTabId: tabId });
    fake.nav.onCommitted.fire({ tabId: mine.id, frameId: 0, url: "https://mail.test/2" });
    await vi.waitFor(() => expect(events.some((e) => e.type === "tab-opened")).toBe(true));
    fake.nav.onCommitted.fire({ tabId: popup.id, frameId: 0, url: "https://a.test/popup2" });
    await vi.waitFor(() =>
      expect(events).toEqual([
        { type: "navigated", tabId, url: "https://a.test/2", kind: "document" },
        { type: "navigated", tabId, url: "https://a.test/3", kind: "in-page" },
        { type: "navigated", tabId, url: "https://a.test/3#x", kind: "in-page" },
        { type: "tab-opened", tabId: popup.id, openerTabId: tabId, url: "https://a.test/popup" },
        { type: "navigated", tabId: popup.id, url: "https://a.test/popup2", kind: "document" },
      ]),
    );
    expect((await b.tabs()).map((t) => t.tabId)).toEqual([tabId, popup.id]);
  });
  it("a dialog is dismissed and reported", async () => {
    document.querySelector("a")!.addEventListener("click", openDialog);
    const r = await b.click({ ref: ref.link });
    expect(r.dialog).toEqual({ type: "confirm", message: "Sure?" });
    expect(events).toContainEqual({ type: "dialog", tabId, dialog: { type: "confirm", message: "Sure?" } });
    expect(fake.st.effects).toContain("Page.handleJavaScriptDialog");
  });
});

describe("the session's tabs", () => {
  it("no other tab can be used, by id", async () => {
    const mine = fake.addUserTab("https://mail.test/");
    for (const call of [() => b.text({ tabId: mine.id }), () => b.open({ url: "https://a.test/", tabId: mine.id }), () => b.close({ tabId: mine.id }), () => b.select({ tabId: mine.id }), () => b.screenshot({ tabId: mine.id })]) await expect(call()).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(asked).toEqual([]);
    expect(fake.tabs.has(mine.id)).toBe(true);
  });
  it("a tab dragged out of the group leaves the session", async () => {
    fake.ev.tabsUpdated.fire(tabId, { groupId: -1 });
    await vi.waitFor(() => expect(events).toContainEqual({ type: "tab-gone", tabId, closed: false }));
    await expect(b.text({ tabId })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("its tabs are found again after the service worker restarts", async () => {
    const id = `s${made}`;
    const again = createBrowser({ id, label: "Test", guard: () => allow });
    expect(await again.tabs()).toMatchObject([{ tabId, selected: true }]);
  });
  it("end() stops an action that is waiting for its guard", async () => {
    let answer!: (v: GuardVerdict) => void;
    verdict = () => new Promise((r) => (answer = r));
    const p = b.click({ ref: ref.link });
    p.catch(() => {});
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await b.end();
    answer(allow);
    await expect(p).rejects.toMatchObject({ code: "KILLED" });
    expect(fake.st.effects).toEqual([]);
    await expect(b.text({})).rejects.toMatchObject({ code: "KILLED" });
  });
});
