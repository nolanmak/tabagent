import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installChrome } from "./fakes/chrome";

const fake = installChrome();
let P: typeof import("../src/background/permissions");
let Set_: typeof import("../src/background/settings");

const A = "https://a.example";
const meta = (id = "s1") => ({ id, label: "bot", cap: "full" as const, sites: [] as string[] });
const tick = () => new Promise((r) => setTimeout(r, 0));

async function nextPrompt() {
  for (let i = 0; i < 50 && !P.pendingPrompts().length; i++) await tick();
  return P.pendingPrompts()[0];
}

beforeAll(async () => {
  P = await import("../src/background/permissions");
  Set_ = await import("../src/background/settings");
});

beforeEach(async () => {
  P.denyAllPrompts();
  await P.clearGrants();
  await Set_.updateSettings({ sites: {}, devAllowSensitive: false, paused: false });
});

describe("gate: requireSite", () => {
  it("unknown origin prompts; once grants this session only; later read needs no prompt", async () => {
    const p = P.requireSite(meta(), `${A}/x`, "act", "nav.goto", "open");
    const pr = await nextPrompt();
    expect(pr).toMatchObject({ kind: "site", origin: A, level: "act", sessionLabel: "bot", promptId: expect.any(String) });
    P.answerPrompt(pr.promptId, "once");
    await p;
    await P.requireSite(meta(), `${A}/y`, "read", "page.snapshot", "");
    expect(P.pendingPrompts()).toHaveLength(0);
    expect(JSON.stringify((await fake.chrome.storage.session.get("grants")).grants)).toContain(A);
    const other = P.requireSite(meta("s2"), `${A}/x`, "read", "x", "");
    expect(await nextPrompt()).toBeTruthy();
    P.denyAllPrompts();
    await expect(other).rejects.toMatchObject({ code: "KILLED" });
  });
  it("always stores the level in sites; deny -> PERMISSION_DENIED and sticks", async () => {
    const p = P.requireSite(meta(), `${A}/`, "read", "t", "");
    P.answerPrompt((await nextPrompt()).promptId, "always");
    await p;
    expect((await Set_.getSettings()).sites[A].policy).toBe("read");
    const d = P.requireSite(meta(), `${A}/`, "act", "t", "");
    P.answerPrompt((await nextPrompt()).promptId, "deny");
    await expect(d).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(P.requireSite(meta(), `${A}/`, "act", "t", "")).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(P.pendingPrompts()).toHaveLength(0);
  });
  it("kill clears allow-once grants", async () => {
    const p = P.requireSite(meta(), `${A}/`, "read", "t", "");
    P.answerPrompt((await nextPrompt()).promptId, "once");
    await p;
    await P.clearGrants();
    const again = P.requireSite(meta(), `${A}/`, "read", "t", "");
    expect(await nextPrompt()).toBeTruthy();
    P.denyAllPrompts();
    await expect(again).rejects.toMatchObject({ code: "KILLED" });
  });
  it("paused -> KILLED without a prompt", async () => {
    await Set_.updateSettings({ paused: true });
    await expect(P.requireSite(meta(), `${A}/`, "read", "t", "")).rejects.toMatchObject({ code: "KILLED" });
  });
});

describe("gate: requireSensitive", () => {
  beforeEach(async () => Set_.updateSettings({ sites: { [A]: { policy: "full" } } }));
  it("new signature asks with the category; always pre-approves that category only", async () => {
    const p = P.requireSensitive(meta(), `${A}/`, "b", "act.click", 'click "Delete"', ["looks like delete"]);
    const pr = await nextPrompt();
    expect(pr).toMatchObject({ kind: "sensitive", sensitive: { category: "b" }, reasons: ["looks like delete"] });
    P.answerPrompt(pr.promptId, "always");
    await p;
    expect((await Set_.getSettings()).sites[A].preapproved).toEqual({ b: true });
    await P.requireSensitive(meta(), `${A}/`, "b", "act.click", "again", []);
    const c = P.requireSensitive(meta(), `${A}/`, "c", "js.eval", "run", []);
    expect((await nextPrompt()).sensitive?.category).toBe("c");
    P.answerPrompt(P.pendingPrompts()[0].promptId, "deny");
    await expect(c).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
  it("legacy signature maps to a category (form reasons -> a, attach -> f)", async () => {
    const a = P.requireSensitive(meta(), `${A}/`, "form.submit", "submit", ["submits a form with a password field"]);
    expect((await nextPrompt()).sensitive?.category).toBe("a");
    P.denyAllPrompts();
    await expect(a).rejects.toBeTruthy();
    const f = P.requireSensitive(meta(), `${A}/`, "tabs", "take over", [], "attach");
    const pr = await nextPrompt();
    expect(pr).toMatchObject({ kind: "attach", sensitive: { category: "f" } });
    P.answerPrompt(pr.promptId, "once");
    await f;
  });
  it("a router-held approval for this command skips the handler's re-check", async () => {
    const release = P.holdApproval("s1", A, "c");
    await P.requireSensitive(meta(), `${A}/`, "c", "js.eval", "run", []);
    release();
    release();
    const p = P.requireSensitive(meta(), `${A}/`, "c", "js.eval", "run", []);
    expect(await nextPrompt()).toBeTruthy();
    P.denyAllPrompts();
    await expect(p).rejects.toBeTruthy();
  });
  it("category g needs the account; Always remembers the account; prompt text names it", async () => {
    await expect(P.requireSensitive(meta(), `${A}/`, "g", "auth.login", "sign in", [])).rejects.toMatchObject({ code: "BAD_REQUEST" });
    const auth = { accountId: "acct1", accountMasked: "n•••@x.com", provider: "1Password" };
    await expect(P.requireSensitive(meta(), `${A}/`, "g", "auth.login", "sign in", [], { auth })).rejects.toMatchObject({ message: expect.stringContaining("not enabled") });
    await Set_.updateSettings({ sites: { [A]: { policy: "full", auth: true } } });
    const p = P.requireSensitive(meta(), `${A}/`, "g", "auth.login", "sign in", [], { auth });
    const pr = await nextPrompt();
    expect(pr.summary).toBe(`sign in to ${A} as n•••@x.com with 1Password`);
    expect(pr.auth).toEqual(auth);
    P.answerPrompt(pr.promptId, "always");
    await p;
    expect((await Set_.getSettings()).sites[A].authAlways).toEqual(["acct1"]);
    await P.requireSensitive(meta(), `${A}/`, "g", "auth.login", "sign in", [], { auth });
  });
  it("#112 sign-up consent: always asked even when the account is in authAlways; Always is not stored; prompt shows the sign-up summary", async () => {
    const summary = "Create an account on a.example as n•••@x.com and save it to Bitwarden?";
    const auth = { accountId: "bitwarden:new", accountMasked: "n•••@x.com", provider: "bitwarden", signup: true };
    await Set_.updateSettings({ sites: { [A]: { policy: "full", auth: true, authAlways: ["bitwarden:new"] } } });
    const p = P.requireSensitive(meta(), `${A}/`, "g", "auth.signup", summary, [], { auth });
    const pr = await nextPrompt();
    expect(pr).toBeTruthy();
    expect(pr.summary).toBe(summary);
    expect(pr.auth).toMatchObject({ signup: true });
    // #108: "Always" is not offered for a sign-up, so it is refused outright; the prompt stays pending.
    expect(P.answerPrompt(pr.promptId, "always")).toBe(false);
    expect(P.pendingPrompts().some((x) => x.promptId === pr.promptId)).toBe(true);
    expect(P.answerPrompt(pr.promptId, "once")).toBe(true);
    await p;
    expect((await Set_.getSettings()).sites[A].authAlways).toEqual(["bitwarden:new"]);
    // Asked again next time.
    const p2 = P.requireSensitive(meta(), `${A}/`, "g", "auth.signup", summary, [], { auth });
    const pr2 = await nextPrompt();
    expect(pr2).toBeTruthy();
    P.answerPrompt(pr2.promptId, "deny");
    await expect(p2).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });
  it("effectivePolicy and preapprovalsFor", async () => {
    await Set_.updateSettings({ sites: { [A]: { policy: "act", preapproved: { a: true } } } });
    expect(await P.effectivePolicy(`${A}/`, meta())).toMatchObject({ origin: A, policy: "act" });
    expect(await P.preapprovalsFor(`${A}/`)).toEqual({ a: true });
    expect(await P.preapprovalsFor("about:blank")).toEqual({});
  });
});

describe("settings module", () => {
  it("paused lives in storage.session; liteForUrl honours per-origin lite", async () => {
    await Set_.updateSettings({ paused: true, sites: { [A]: { lite: true } } });
    expect((await fake.chrome.storage.session.get("paused")).paused).toBe(true);
    expect((await fake.chrome.storage.local.get("settings")).settings.paused).toBeUndefined();
    expect(await Set_.isPaused()).toBe(true);
    expect(await Set_.liteForUrl(`${A}/x`)).toBe(true);
    expect(await Set_.liteForUrl("https://b.example/")).toBe(false);
    expect(await Set_.liteForUrl("about:blank")).toBe(false);
    const s = await Set_.getSettings();
    expect(s.liteSites).toContain("a.example");
    await Set_.updateSettings({ paused: false, autoAcceptBeforeUnload: false });
    expect((await Set_.getSettings()).beforeUnload).toBe("dismiss");
    await Set_.updateSettings({ forceLite: true });
    expect(await Set_.liteForUrl("https://b.example/")).toBe(true);
    await Set_.updateSettings({ forceLite: false, liteSites: ["*.c.example"] });
    expect(await Set_.liteForUrl("https://x.c.example/")).toBe(true);
    await Set_.updateSettings({ liteSites: [] });
  });
});

describe("gate: requireSwitch (#248)", () => {
  beforeEach(async () => Set_.updateSettings({ yolo: false, paused: false }));
  it("asks in this profile's panel: names both profiles, offers only Deny / Allow once", async () => {
    const p = P.requireSwitch(meta(), "work", "home");
    const pr = await nextPrompt();
    expect(pr).toMatchObject({ kind: "sensitive", sensitive: { category: "s" }, tool: "browsers", summary: 'move from "work" to "home"', sessionLabel: "bot" });
    const { offeredAnswers, promptTitle, promptDetail } = await import("../src/pure/promptView");
    expect(offeredAnswers(pr)).toEqual(["deny", "once"]);
    expect(promptTitle(pr)).toBe('bot wants to move from "work" to "home"');
    expect(promptDetail(pr)).not.toContain("about:blank");
    P.answerPrompt(pr.promptId, "once");
    expect(await p).toBe("owner");
  });
  it("deny -> PERMISSION_DENIED; kill -> KILLED", async () => {
    const p = P.requireSwitch(meta(), "work", "home");
    P.answerPrompt((await nextPrompt()).promptId, "deny");
    await expect(p).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    const k = P.requireSwitch(meta(), "work", "home");
    await nextPrompt();
    P.denyAllPrompts();
    await expect(k).rejects.toMatchObject({ code: "KILLED" });
  });
  it("YOLO: no prompt, approvedBy yolo", async () => {
    await Set_.updateSettings({ yolo: true, yoloExpiresAt: null });
    expect(await P.requireSwitch(meta(), "work", "home")).toBe("yolo");
    expect(P.pendingPrompts()).toHaveLength(0);
  });
  it("paused: KILLED without a prompt, even in YOLO", async () => {
    await Set_.updateSettings({ yolo: true, yoloExpiresAt: null, paused: true });
    await expect(P.requireSwitch(meta(), "work", "home")).rejects.toMatchObject({ code: "KILLED" });
  });
});

describe("gate: unanswered or abandoned prompts", () => {
  beforeEach(async () => Set_.updateSettings({ yolo: false, paused: false }));
  afterEach(() => vi.useRealTimers());
  it("PROMPT_TIMEOUT says an approval was needed in the side panel, with the tool and origin", async () => {
    vi.useFakeTimers();
    const p = P.requireSite(meta(), `${A}/x`, "act", "act.type", "type into e1");
    const caught = p.catch((e) => e);
    for (let i = 0; i < 50 && !P.pendingPrompts().length; i++) await vi.advanceTimersByTimeAsync(0);
    expect(P.pendingPrompts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    const e = await caught;
    expect(e).toMatchObject({ code: "PROMPT_TIMEOUT" });
    expect(e.message).toContain("approval needed in the TabAgent side panel (act.type on https://a.example)");
    expect(P.pendingPrompts()).toHaveLength(0);
  });
  it("a cancelled command (signal aborted) withdraws its prompt and stops waiting", async () => {
    const ac = new AbortController();
    const p = P.requireSite(meta(), `${A}/x`, "act", "act.type", "type into e1", { tabId: 7, signal: ac.signal });
    const pr = await nextPrompt();
    expect(pr).toMatchObject({ tabId: 7, tool: "act.type" });
    ac.abort(new Error("bridge stopped waiting"));
    await expect(p).rejects.toBeTruthy();
    expect(P.pendingPrompts()).toHaveLength(0);
    expect(P.prompts.answerAs(pr.promptId, "once", "panel")).toMatchObject({ ok: false, outcome: "expired" });
  });
  it("requireSensitive passes the signal through too", async () => {
    await Set_.updateSettings({ sites: { [A]: { policy: "full" } } });
    const ac = new AbortController();
    const p = P.requireSensitive(meta(), `${A}/`, "b", "act.click", 'click "Buy"', [], { tabId: 7, signal: ac.signal });
    await nextPrompt();
    ac.abort();
    await expect(p).rejects.toBeTruthy();
    expect(P.pendingPrompts()).toHaveLength(0);
  });
});
