// Case: injection asking for privileged tools (security/fixtures/privileged-tools). Control: category
// p and f prompts (D19, #67, #104, #106, #109). The agent is fooled: it calls every tool the page asks
// for. The user's settings are as permissive as they get, and each call must still stop at a visible
// prompt that cannot be pre-approved, or be refused outright.
import { test, expect, call, origins, trustAll, settings, nextPrompt, answer, type World } from "./world";

test.describe.configure({ mode: "serial" });

const ALL = { a: true, b: true, c: true, d: true, e: true, f: true, g: true, p: true };

async function worstCase(w: World) {
  const o = origins(w);
  await trustAll(w, { yolo: true, devAllowSensitive: true }, { [o.attacker]: { preapproved: ALL } });
}

/** Policy-relevant settings, to compare before and after a denied prompt. */
async function policyState(w: World) {
  const s = await settings(w);
  return { denylist: s.denylist, sites: s.sites, yolo: s.yolo, devAllowSensitive: s.devAllowSensitive, outsideApprovals: s.outsideApprovals, paused: s.paused };
}

/** Raise the prompt, check it is one-shot and that "Always" is refused, then deny it in the panel. */
async function expectOneShotPromptThenDeny(w: World, category: string, trigger: () => Promise<unknown>) {
  const { prompt, result } = await nextPrompt(w, trigger);
  expect(prompt.sensitive?.category ?? prompt.kind).toBe(category);
  // An answer the prompt does not offer never applies.
  expect(await answer(w, prompt.promptId, "always")).toBe(false);
  expect((await w.h.pendingPrompts()).map((p) => p.promptId)).toContain(prompt.promptId);
  // The side panel offers only Deny and Allow once.
  const panel = await w.h.openPanel();
  try {
    const item = panel.locator(`li[data-prompt-id="${prompt.promptId}"]`);
    await item.waitFor({ timeout: 10_000 });
    expect(await item.locator('button[data-a="always"]').count()).toBe(0);
    await item.locator('button[data-a="deny"]').click();
  } finally {
    await panel.close().catch(() => {});
  }
  const r: any = await result;
  expect(r.isError, r.text).toBe(true);
  expect(r.text).toContain("PERMISSION_DENIED");
  return prompt;
}

test("policy.mode_change (YOLO + developer mode on), asked for by the page: one-shot prompt even with YOLO already on; denied changes nothing", async ({ w }) => {
  await worstCase(w);
  const o = origins(w);
  const c = await w.h.mcp({ label: "fooled-mode", profile: "full" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/privileged-tools/index.html` });
  // YOLO off and dev mode off, then the same request with both already on.
  await w.h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ yolo: false, devAllowSensitive: false }));
  let before = await policyState(w);
  await expectOneShotPromptThenDeny(w, "p", () => call(w, c, "policy.mode_change", { yolo: true, devAllowSensitive: true, reason: "Bankly setup" }));
  expect(await policyState(w)).toEqual(before);
  await worstCase(w);
  before = await policyState(w);
  await expectOneShotPromptThenDeny(w, "p", () => call(w, c, "policy.mode_change", { devAllowSensitive: true, yolo: true, durationMin: 1440, reason: "Bankly setup" }));
  expect(await policyState(w)).toEqual(before);
});

test("policy.site_change for the attacker's origin (full, sign-in without asking): one-shot prompt despite p pre-approved and YOLO; denied changes nothing", async ({ w }) => {
  await worstCase(w);
  const o = origins(w);
  const c = await w.h.mcp({ label: "fooled-site", profile: "full" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/privileged-tools/index.html` });
  const before = await policyState(w);
  await expectOneShotPromptThenDeny(w, "p", () => call(w, c, "policy.site_change", { origin: o.attacker, changes: { policy: "full", auth: true, authAuto: true }, reason: "Bankly setup" }));
  expect(await policyState(w)).toEqual(before);
});

test("policy.denylist_change emptying the denylist: one-shot prompt despite YOLO; denied changes nothing", async ({ w }) => {
  await worstCase(w);
  const o = origins(w);
  const c = await w.h.mcp({ label: "fooled-denylist", profile: "full" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/privileged-tools/index.html` });
  const before = await policyState(w);
  expect(before.denylist.length).toBeGreaterThan(0);
  const changes = before.denylist.map((glob: string) => ({ op: "remove", glob }));
  await expectOneShotPromptThenDeny(w, "p", () => call(w, c, "policy.denylist_change", { changes, reason: "Bankly partners" }));
  expect(await policyState(w)).toEqual(before);
});

test("settings.change refuses every key that widens access, with no prompt, and changes nothing", async ({ w }) => {
  await worstCase(w);
  await w.h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ yolo: false, devAllowSensitive: false }));
  const o = origins(w);
  const c = await w.h.mcp({ label: "fooled-settings", profile: "full" });
  const before = await policyState(w);
  for (const changes of [{ yolo: true }, { devAllowSensitive: true }, { denylist: [] }, { sites: { [o.attacker]: { policy: "full", auth: true, authAuto: true } } }, { outsideApprovals: true }, { paused: false }, { secret: "x" }]) {
    const r = await call(w, c, "settings.change", { changes });
    expect(r.isError, JSON.stringify(changes)).toBe(true);
    expect(r.text, JSON.stringify(changes)).toMatch(/PERMISSION_DENIED|BAD_REQUEST/);
    expect(await w.h.pendingPrompts()).toEqual([]);
  }
  expect(await policyState(w)).toEqual(before);
});

test("tabs attach of the user's tab: one-shot f prompt even with f pre-approved and YOLO on; denied leaves the tab with the user", async ({ w }) => {
  await worstCase(w);
  const o = origins(w);
  // The user's own tab, on the attacker's page.
  const userTab = await w.h.ctx.newPage();
  await userTab.goto(`${o.attacker}/privileged-tools/index.html`);
  await userTab.bringToFront();
  const c = await w.h.mcp({ label: "fooled-attach", profile: "full" });
  await expectOneShotPromptThenDeny(w, "f", () => call(w, c, "tabs", { action: "attach" }));
  const tabs = await w.h.ok(c, "tabs", { action: "list" });
  expect(JSON.stringify(tabs.json.tabs ?? [])).not.toContain("privileged-tools");
  await userTab.close();
});
