// @vitest-environment happy-dom
// #68: agent and manual capture describe a target with the same in-page function, so the same
// control yields the same locator evidence whichever source recorded it.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authWall, workflowTarget } from "../src/pagelib/workflowTarget";

function load(html: string) {
  document.open();
  document.write(html);
  document.close();
}
const PORTAL = `
<header><nav aria-label="Primary"><a href="/">Home</a></nav></header>
<main>
  <h1>Reports</h1>
  <form aria-label="Report search">
    <label>Search <input id="q" type="search" name="q"></label>
    <label for="report">Report</label>
    <select id="report" name="report"><option value="q3">Q3</option><option value="q4">Q4</option></select>
    <label>Access code <input id="otp" autocomplete="one-time-code" name="code"></label>
    <label>Password <input id="pw" type="password" name="p"></label>
    <label>Card <input id="cc" autocomplete="cc-number" name="x"></label>
    <label>Attach <input id="file" type="file" name="f"></label>
  </form>
  <section aria-label="Downloads"><h2>Monthly</h2><button class="btn primary" data-testid="dl">Download CSV</button></section>
</main>`;

const el = (sel: string) => document.querySelector(sel)!;

describe("workflowTarget locator evidence (#68)", () => {
  it("records role, accessible name, landmark/heading context and a selector fingerprint", () => {
    load(PORTAL);
    expect(workflowTarget(el("#q"))).toEqual({ role: "searchbox", name: "Search", context: "Report search", selector: "#q" });
    expect(workflowTarget(el("#report"))).toEqual({ role: "combobox", name: "Report", context: "Report search", selector: "#report" });
    expect(workflowTarget(el('[data-testid="dl"]'))).toEqual({ role: "button", name: "Download CSV", context: "Downloads › Monthly", text: "Download CSV", selector: '[data-testid="dl"]' });
  });

  it("is deterministic: the same control in an equivalent document gives identical evidence", () => {
    load(PORTAL);
    const first = [workflowTarget(el("#q")), workflowTarget(el("#report")), workflowTarget(el('[data-testid="dl"]'))];
    load(PORTAL.replace('class="btn primary"', 'class="btn-v2 accent"'));
    expect([workflowTarget(el("#q")), workflowTarget(el("#report")), workflowTarget(el('[data-testid="dl"]'))]).toEqual(first);
  });

  it("never carries a typed value and flags password, one-time-code and card fields as sensitive", () => {
    load(PORTAL);
    (el("#q") as HTMLInputElement).value = "widgets";
    (el("#otp") as HTMLInputElement).value = "123456";
    expect(JSON.stringify(workflowTarget(el("#q")))).not.toContain("widgets");
    expect(workflowTarget(el("#otp"))).toMatchObject({ name: "Access code", sensitive: true });
    expect(workflowTarget(el("#pw"))).toMatchObject({ sensitive: true });
    expect(workflowTarget(el("#cc"))).toMatchObject({ sensitive: true });
    expect(JSON.stringify(workflowTarget(el("#otp")))).not.toContain("123456");
    expect(workflowTarget(el("#q")).sensitive).toBeUndefined();
  });

  it("marks a file input so replay can stop before an upload", () => {
    load(PORTAL);
    expect(workflowTarget(el("#file"))).toMatchObject({ role: "button", file: true });
  });

  it("falls back to the landmark role when no label or heading exists, and bounds long text", () => {
    load(`<main><button>${"x".repeat(400)}</button></main>`);
    const t = workflowTarget(el("button"));
    expect(t.context).toBe("main");
    expect(t.name.length).toBeLessThanOrEqual(120);
    expect(t.text!.length).toBeLessThanOrEqual(120);
    expect(t.selector).toBe("button");
  });
});

describe("authWall: replay stops on sign-in, MFA and passkey pages (#69)", () => {
  // happy-dom has no layout: give every rendered element a box; display:none still hides it.
  beforeEach(() => {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => ({ x: 0, y: 0, top: 0, left: 0, right: 100, bottom: 20, width: 100, height: 20, toJSON: () => ({}) }) as DOMRect);
  });
  afterEach(() => vi.restoreAllMocks());
  const fixture = (n: string) => readFileSync(join(__dirname, "../../../e2e/fixtures", n), "utf8").replace(/<script[\s\S]*?<\/script>/gi, "");
  it("recognises a password sign-in page", () => {
    load(fixture("auth/login.html"));
    expect(authWall()).toBe("login");
  });
  it("recognises an identifier-first sign-in step", () => {
    load(fixture("auth/two-step.html"));
    expect(authWall()).toBe("login");
  });
  it("recognises a one-time-code step by autocomplete or by its label", () => {
    load(`<form><label>Verification code <input name="c" inputmode="numeric"></label><button>Verify</button></form>`);
    expect(authWall()).toBe("mfa");
    load(`<form><input autocomplete="one-time-code" aria-label="Code"></form>`);
    expect(authWall()).toBe("mfa");
  });
  it("recognises a passkey or phone-approval prompt", () => {
    load(`<main><p>Use your passkey to continue</p></main>`);
    expect(authWall()).toBe("passkey");
  });
  it("ignores ordinary pages and hidden password fields", () => {
    load(PORTAL.replace(/<label>Password[^]*?<\/label>/, "").replace(/<label>Access code[^]*?<\/label>/, ""));
    expect(authWall()).toBeNull();
    load(`<main><h1>Reports</h1><input type="password" style="display:none"><button>Download</button></main>`);
    expect(authWall()).toBeNull();
  });
});
