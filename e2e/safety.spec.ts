import { readFileSync } from "node:fs";
import { join } from "node:path";
import WebSocket from "ws";
import { test, expect, Harness } from "./fixture";

test.describe.configure({ mode: "serial" });

const settings = (h: Harness) => h.sw.evaluate(async () => (globalThis as any).__tabagent.getSettings());

test("#12 unknown site asks: deny sticks for the session, once, always", async ({ h }) => {
  await h.setPolicies({}, { paused: false, devAllowSensitive: false });
  const c = await h.mcp({ label: "asker" });
  const d = await h.answerPrompt("deny", () => h.call(c, "nav.goto", { url: `${h.A}/index.html` }));
  expect(d.title).toContain(`asker wants to act on ${h.A}`);
  expect((d.result as any).text).toContain("PERMISSION_DENIED");
  // Deny = this session + origin: no second prompt
  const again = await h.call(c, "nav.goto", { url: `${h.A}/index.html` });
  expect(again.text).toContain("PERMISSION_DENIED");
  expect(await h.pendingPrompts()).toHaveLength(0);

  const c2 = await h.mcp({ label: "onceer" });
  const o = await h.answerPrompt("once", () => h.ok(c2, "nav.goto", { url: `${h.A}/index.html` }));
  expect((o.result as any).json.title).toBe("Fixtures home");
  // once covers lower levels for this session: no prompt for read
  await h.ok(c2, "page.snapshot");
  expect((await settings(h)).sites[h.A]).toBeUndefined();
  // a higher level asks again; Always stores exactly the requested level
  await h.setPolicies({}, { sites: { [h.A]: { preapproved: { c: true } } }, devAllowSensitive: false });
  const a = await h.answerPrompt("always", () => h.ok(c2, "js.eval", { expression: "1+1" }));
  expect(a.title).toContain(`full access to ${h.A}`);
  expect((await settings(h)).sites[h.A].policy).toBe("full");
  // another session now needs no prompt on A
  const c3 = await h.mcp({ label: "third" });
  await h.ok(c3, "nav.goto", { url: `${h.A}/index.html` });
  // ...but still has no grant for B
  const d3 = await h.answerPrompt("deny", () => h.call(c3, "nav.goto", { url: `${h.B}/index.html` }));
  expect((d3.result as any).text).toContain("PERMISSION_DENIED");
});

test("#12 identical pending requests share one prompt (FIFO)", async ({ h }) => {
  await h.setPolicies({}, { paused: false, devAllowSensitive: false });
  const c = await h.mcp({ label: "dup" });
  await h.answerPrompt("once", () => h.ok(c, "tabs", { action: "new" }).then(() => h.ok(c, "nav.goto", { url: `${h.B}/index.html` })));
  // two snapshots on the same origin + level from one session while nothing is granted for A
  const t = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  const p1 = h.call(c, "nav.goto", { url: `${h.A}/index.html`, tabId: t });
  const p2 = h.call(c, "nav.goto", { url: `${h.A}/article.html` });
  await expect.poll(async () => (await h.pendingPrompts()).length, { timeout: 10000 }).toBe(1);
  const [p] = await h.pendingPrompts();
  expect(p.origin).toBe(h.A);
  await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "once"), p.promptId);
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1.isError).toBe(false);
  expect(r2.isError).toBe(false);
  // a late answer for a settled prompt does nothing
  expect(await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "always"), p.promptId)).toBe(false);
  expect((await settings(h)).sites[h.A]).toBeUndefined();
});

test("#12/#14 prompt sets the badge to ! and an informational banner without buttons", async ({ h }) => {
  await h.setPolicies({ [h.A]: "read" }, { paused: false, devAllowSensitive: false });
  const c = await h.mcp({ label: "badger" });
  await h.ok(c, "tabs", { action: "new" });
  const pend = h.call(c, "nav.goto", { url: `${h.A}/index.html` });
  await expect.poll(async () => (await h.pendingPrompts()).length, { timeout: 10000 }).toBe(1);
  await expect.poll(async () => (await h.sw.evaluate(() => (globalThis as any).__tabagent.badge())).text).toBe("!");
  const [p] = await h.pendingPrompts();
  expect(p.reasons.join(" ")).toContain('Site is set to "read"');
  await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "deny"), p.promptId);
  expect((await pend).text).toContain("PERMISSION_DENIED");
  await expect.poll(async () => (await h.sw.evaluate(() => (globalThis as any).__tabagent.badge())).text).not.toBe("!");
});

test("#12 denylist (editable) and hard-denied pages (not unlockable)", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp();
  const r = await h.call(c, "nav.goto", { url: "https://accounts.google.com/" });
  expect(r.text).toContain("PERMISSION_DENIED");
  expect(r.text).toContain("denylist");
  const ch = await h.call(c, "nav.goto", { url: "chrome://settings" });
  expect(ch.text).toContain("PERMISSION_DENIED");
  // Always on a hard-denied origin never unlocks it
  await h.setPolicies({ [h.A]: "full", "https://chromewebstore.google.com": "full" }, { devAllowSensitive: true });
  const ws = await h.call(c, "nav.goto", { url: "https://chromewebstore.google.com/" });
  expect(ws.text).toContain("PERMISSION_DENIED");
  // removing a denylist entry returns the origin to ask
  const perm = await h.ok(c, "session.permissions", { url: "https://accounts.google.com/" });
  expect(perm.json.level).toBe("deny");
  const s = await settings(h);
  await h.sw.evaluate((list) => (globalThis as any).__tabagent.updateSettings({ denylist: list }), s.denylist.filter((g: string) => g !== "accounts.google.com"));
  const perm2 = await h.ok(c, "session.permissions", { url: "https://accounts.google.com/" });
  expect(perm2.json.level).toBe("ask");
  await h.sw.evaluate((list) => (globalThis as any).__tabagent.updateSettings({ denylist: list }), s.denylist);
});

test("#67 policy.denylist_change shows the exact diff and cannot weaken hard sign-in blocks", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "policy-e2e", profile: "full,auth" });
  const before = (await settings(h)).denylist;
  const fixture = new URL(h.B).hostname;
  const changes = [{ op: "remove", glob: fixture }, { op: "remove", glob: "*.1password.com" }];
  const reason = "Run a reviewed fixture workflow";
  const url = `${h.B}/index.html`;
  await h.sw.evaluate((denylist) => (globalThis as any).__tabagent.updateSettings({ denylist }), [...before, fixture]);
  const panel = await h.openPanel();
  try {
    await expect(panel.locator("#denylist")).toHaveValue([...before, fixture].join("\n"));
    expect((await h.ok(c, "session.permissions", { url })).json.source).toBe("denylist");
    expect((await h.call(c, "nav.goto", { url })).text).toContain("PERMISSION_DENIED");
    const change = await h.answerPrompt("once", () => h.ok(c, "policy.denylist_change", {
      changes: [...changes, { op: "remove", glob: "missing.example" }, changes[0]],
      reason,
    }));
    expect(change.prompt.sensitive.category).toBe("p");
    expect(change.summary).toBe(`change denylist: remove ${fixture}, remove *.1password.com`);
    expect(change.reasons).toContain(`Before (affected entries): ${fixture}, *.1password.com`);
    expect(change.reasons).toContain("After (affected entries): none");
    expect(change.reasons).toContain(reason);
    expect((change.result as any).json).toEqual({ status: "applied", changes });
    await expect(panel.locator("#denylist")).toHaveValue(before.filter((glob: string) => glob !== "*.1password.com").join("\n"));
    expect((await h.ok(c, "session.permissions", { url })).json.level).toBe("full");
    await h.ok(c, "nav.goto", { url });
    const vault = await h.call(c, "tabs", { action: "new", url: "https://my.1password.com/" });
    expect(vault.text).toContain("never lets agents open");

    const entries = readFileSync(join(h.home, "audit.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(entries).toContainEqual(expect.objectContaining({
      caller: "policy-e2e",
      session: expect.any(String),
      ts: expect.any(String),
      tool: "policy.denylist_change",
      params: { changes, reason },
      denylistChange: { requestId: expect.any(String), promptId: change.prompt.promptId, decision: "approve_once", persistedApproval: false },
    }));
  } finally {
    await panel.close();
    await h.sw.evaluate((denylist) => (globalThis as any).__tabagent.updateSettings({ denylist }), before);
  }
});

test("#67 a denylist approval expires on policy edits even if the original list is restored", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "denylist-stale", profile: "full" });
  const before = (await settings(h)).denylist;
  const pending = h.call(c, "policy.denylist_change", { changes: [{ op: "add", glob: "review.example" }], reason: "Check stale policy" });
  await expect.poll(async () => (await h.pendingPrompts()).length).toBe(1);
  const [prompt] = await h.pendingPrompts();
  await h.sw.evaluate(async (denylist) => {
    await (globalThis as any).__tabagent.updateSettings({ denylist: [...denylist, "another.example"] });
    await (globalThis as any).__tabagent.updateSettings({ denylist });
  }, before);
  await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "once"), prompt.promptId);
  expect((await pending).text).toContain("changed while this approval was pending");
  expect((await settings(h)).denylist).toEqual(before);
});

test("#67 rejecting a denylist change leaves extension policy unchanged", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "policy-deny-e2e", profile: "full" });
  const before = await settings(h);
  const denied = await h.answerPrompt("deny", () => h.call(c, "policy.denylist_change", {
    changes: [{ op: "remove", glob: "*.chase.com" }],
    reason: "this must not apply when denied",
  }));
  expect((denied.result as any).text).toContain("PERMISSION_DENIED");
  expect((await settings(h)).denylist).toEqual(before.denylist);
});

test("#67 engaging the kill switch cancels an open denylist approval", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "denylist-kill", profile: "full" });
  const before = (await settings(h)).denylist;
  const panel = await h.openPanel();
  try {
    const pending = h.call(c, "policy.denylist_change", { changes: [{ op: "add", glob: "review.example" }], reason: "Check cancellation" });
    await expect.poll(async () => (await h.pendingPrompts()).length).toBe(1);
    const [prompt] = await h.pendingPrompts();
    await panel.click("#killBtn");
    expect((await pending).text).toContain("KILLED");
    await panel.waitForSelector("#resumeBtn:not([hidden])");
    expect(await h.pendingPrompts()).toEqual([]);
    expect(await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "once"), prompt.promptId)).toBe(false);
    expect((await settings(h)).denylist).toEqual(before);
    await panel.click("#resumeBtn");
    await panel.waitForSelector("#killBtn:not([hidden])");
  } finally {
    await panel.close();
  }
});

test("#104 policy.site_change shows origin, changes and reason; approval applies, turning off goes through the same prompt", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "site-change-e2e", profile: "full" });
  const on = await h.answerPrompt("once", () => h.ok(c, "policy.site_change", { origin: `${h.A}/`, changes: { auth: true, lite: true }, reason: "sign in to download statements" }));
  expect(on.prompt.sensitive.category).toBe("p");
  expect(on.summary).toContain(h.A);
  expect(on.summary).toContain("turn sign-in on");
  expect(on.summary).toContain("turn lite mode on");
  expect(on.summary).toContain("sign in to download statements");
  const applied = (on.result as any).json;
  expect(applied).toMatchObject({ status: "applied", origin: h.A, site: { policy: "full", auth: true, lite: true } });
  expect(applied.applied).toEqual([
    { field: "auth", from: false, to: true },
    { field: "lite", from: false, to: true },
  ]);
  expect((await settings(h)).sites[h.A]).toMatchObject({ policy: "full", auth: true, lite: true });

  await h.setPolicies({ [h.A]: "full", [h.B]: "full" }, { devAllowSensitive: false, sites: { [h.A]: { auth: true, authAlways: ["acct-1"], lite: true } } });
  const off = await h.answerPrompt("once", () => h.ok(c, "policy.site_change", { origin: h.A, changes: { auth: false, policy: "ask" }, reason: "done with statements" }));
  expect(off.summary).toContain("turn sign-in off");
  expect(off.summary).toContain("set policy to ask");
  expect((await settings(h)).sites[h.A]).toEqual({ lite: true });
  await h.trustFixtures();
});

test("#131 policy.site_change can turn on sign-in without asking, with the payment risk in the approval", async ({ h }) => {
  await h.setPolicies({ [h.A]: "full", [h.B]: "full" }, { devAllowSensitive: false, sites: { [h.A]: { auth: true } } });
  const c = await h.mcp({ label: "site-change-auto-e2e", profile: "full" });
  const on = await h.answerPrompt("once", () => h.ok(c, "policy.site_change", { origin: h.A, changes: { authAuto: true }, reason: "enter texted codes without asking" }));
  expect(on.prompt.sensitive.category).toBe("p");
  expect(on.summary).toContain("turn sign-in without asking on");
  expect(on.summary).toContain("payments or transfers");
  expect((on.result as any).json).toMatchObject({ status: "applied", site: { auth: true, authAuto: true }, applied: [{ field: "authAuto", from: false, to: true }] });
  expect((await settings(h)).sites[h.A]).toMatchObject({ auth: true, authAuto: true });
  const r = await h.call(c, "policy.site_change", { origin: "https://my.1password.com", changes: { authAuto: true }, reason: "x" });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("PERMISSION_DENIED");
  expect(await h.pendingPrompts()).toHaveLength(0);
  await h.trustFixtures();
});

test("#104 a denied site change leaves settings unchanged, and YOLO does not skip the prompt", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false, yolo: true });
  try {
    const c = await h.mcp({ label: "site-change-deny", profile: "full" });
    const before = await settings(h);
    const denied = await h.answerPrompt("deny", () => h.call(c, "policy.site_change", { origin: h.A, changes: { auth: false, lite: true }, reason: "this must not apply when denied" }));
    expect(denied.prompt.sensitive.category).toBe("p");
    expect((denied.result as any).text).toContain("PERMISSION_DENIED");
    expect((await settings(h)).sites).toEqual(before.sites);
  } finally {
    await h.trustFixtures({ yolo: false });
  }
});

test("#104 site changes on password-manager/vault, denylisted or wildcard origins are refused without a prompt", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const s = await settings(h);
  await h.sw.evaluate((list) => (globalThis as any).__tabagent.updateSettings({ denylist: list }), [...s.denylist, "blocked.example"]);
  try {
    const c = await h.mcp({ label: "site-change-hard", profile: "full" });
    const cases: [string, string, string][] = [
      ["https://my.1password.com", "PERMISSION_DENIED", "passwords, account or mail"],
      ["https://passwords.google.com", "PERMISSION_DENIED", "passwords, account or mail"],
      ["https://blocked.example", "PERMISSION_DENIED", "policy.denylist_change"],
      ["https://*.example.com", "BAD_REQUEST", "exact origin"],
    ];
    for (const [origin, errCode, text] of cases) {
      const r = await h.call(c, "policy.site_change", { origin, changes: { auth: true }, reason: "should be refused" });
      expect(r.isError, origin).toBe(true);
      expect(r.text, origin).toContain(errCode);
      expect(r.text, origin).toContain(text);
      expect(await h.pendingPrompts()).toHaveLength(0);
    }
    expect((await settings(h)).sites).toEqual(s.sites);
  } finally {
    await h.sw.evaluate((list) => (globalThis as any).__tabagent.updateSettings({ denylist: list }), s.denylist);
  }
});

test("#104 an approval is refused when the site settings changed while the prompt was open", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "site-change-stale", profile: "full" });
  const pend = h.call(c, "policy.site_change", { origin: h.A, changes: { auth: true }, reason: "stale approval" });
  await expect.poll(async () => (await h.pendingPrompts()).length, { timeout: 10000 }).toBe(1);
  const [p] = await h.pendingPrompts();
  await h.setPolicies({ [h.A]: "read", [h.B]: "full" }, { devAllowSensitive: false });
  await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "once"), p.promptId);
  const r = await pend;
  expect(r.text).toContain("BAD_REQUEST");
  expect(r.text).toContain("changed while this approval was pending");
  expect((await settings(h)).sites[h.A]).toEqual({ policy: "read" });
  await h.trustFixtures();
});

test("#105 settings.get and `tabagent settings show` return policy and preferences, never the secret, tokens or account ids", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false, sites: { [h.A]: { auth: true, authAlways: ["acct-e2e-NEVER-LEAK-1"], lite: true } } });
  const { execFileSync } = await import("node:child_process");
  const cli = join(process.cwd(), "packages/bridge/dist/cli.js");
  const env = { ...process.env, TABAGENT_HOME: h.home };
  const tok = execFileSync(process.execPath, [cli, "token", "create", "--name", "settings-reader", "--cap", "read"], { env }).toString().trim();
  const bridgeSecret = JSON.parse(readFileSync(join(h.home, "config.json"), "utf8")).secret as string;
  const extSecret = (await settings(h)).secret as string;
  expect(bridgeSecret && extSecret).toBeTruthy();

  const c = await h.mcp({ label: "settings-get", token: tok });
  const r = await h.ok(c, "settings.get");
  const before = await settings(h);
  expect(r.json).toMatchObject({ denylist: before.denylist, yolo: false, devAllowSensitive: false, onSessionEnd: before.onSessionEnd, beforeUnload: before.beforeUnload, showOverlay: before.showOverlay, forceLite: false });
  expect(r.json.sites[h.A]).toEqual({ policy: "full", auth: true, lite: true, alwaysAccounts: 1 });
  expect(r.json.sites[h.B]).toEqual({ policy: "full", auth: false, lite: false });
  // Banks became unlockable in #101; password-manager hosts stay hard-denied for sign-in.
  expect(r.json.authDenyHosts).toContain("*.1password.com");
  expect(r.json.authDenyHosts).not.toContain("*.chase.com");
  expect(r.json.vaultDenyHosts).toContain("passwords.google.com");
  for (const leak of [bridgeSecret, extSecret, tok, "acct-e2e-NEVER-LEAK-1"]) expect(r.text).not.toContain(leak);

  const show = execFileSync(process.execPath, [cli, "settings", "show"], { env }).toString();
  expect(show).toContain(h.A);
  expect(show).toContain("Denylist");
  const raw = execFileSync(process.execPath, [cli, "settings", "show", "--json"], { env }).toString();
  expect(JSON.parse(raw)).toEqual(r.json);
  for (const leak of [bridgeSecret, extSecret, tok, "acct-e2e-NEVER-LEAK-1"]) expect(show + raw).not.toContain(leak);
  await h.trustFixtures();
});

test("#106 settings.change applies an allowed preference (audited) and rejects yolo with a hint", async ({ h }) => {
  await h.trustFixtures({ showOverlay: true, onSessionEnd: "collapse" });
  const c = await h.mcp({ label: "settings-change" });
  const r = await h.ok(c, "settings.change", { changes: { showOverlay: false, onSessionEnd: "keep" } });
  expect(r.json).toMatchObject({ status: "applied", applied: [{ key: "showOverlay", from: true, to: false }, { key: "onSessionEnd", from: "collapse", to: "keep" }] });
  expect(await h.pendingPrompts()).toHaveLength(0);
  expect(await settings(h)).toMatchObject({ showOverlay: false, onSessionEnd: "keep" });

  for (const [changes, hint] of [
    [{ yolo: true }, "policy.mode_change"],
    [{ devAllowSensitive: true }, "policy.mode_change"],
    [{ denylist: [] }, "policy.denylist_change"],
    [{ paused: false }, "panel-only"],
  ] as const) {
    const bad = await h.call(c, "settings.change", { changes });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("PERMISSION_DENIED");
    expect(bad.text).toContain(hint);
  }
  const after = await settings(h);
  expect(after).toMatchObject({ yolo: false, devAllowSensitive: true, showOverlay: false, paused: false });
  const audit = readFileSync(join(h.home, "audit.jsonl"), "utf8");
  expect(audit).toMatch(/"tool":"settings\.change".*"showOverlay":false/);
  await h.trustFixtures({ showOverlay: true, onSessionEnd: "collapse" });
});

test("#106 `tabagent kill` stops every agent with no session and no prompt; tools return KILLED; nothing but the panel resumes", async ({ h }) => {
  await h.trustFixtures();
  const { execFileSync } = await import("node:child_process");
  const cli = join(process.cwd(), "packages/bridge/dist/cli.js");
  const env = { ...process.env, TABAGENT_HOME: h.home };
  const c = await h.mcp({ label: "victim" });
  await h.ok(c, "nav.goto", { url: `${h.A}/index.html` });
  const long = h.call(c, "nav.wait", { for: "text", value: "never appears on this page", timeout: 60000 });
  await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.inflight()), { timeout: 10000 }).toBeGreaterThan(0);
  try {
    const out = execFileSync(process.execPath, [cli, "kill"], { env }).toString();
    expect(out).toContain("Stopped all agents");
    expect((await long).text).toContain("KILLED");
    expect((await settings(h)).paused).toBe(true);
    expect(await h.pendingPrompts()).toHaveLength(0);
    expect((await h.call(c, "page.snapshot")).text).toContain("KILLED");
    // the MCP tool is idempotent and works from any session
    const again = await h.ok(await h.mcp({ label: "second-killer" }), "session.kill_all");
    expect(again.json).toMatchObject({ status: "killed", alreadyPaused: true });

    // resume cannot be reached from the bridge: no tool, no REST route, no settings key
    const cfg = JSON.parse(readFileSync(join(h.home, "config.json"), "utf8"));
    for (const path of ["/v1/ui.resume", "/v1/resume", "/v1/session.resume"]) {
      const r = await fetch(`http://127.0.0.1:${h.port}${path}`, { method: "POST", headers: { authorization: `Bearer ${cfg.secret}`, "content-type": "application/json" }, body: "{}" });
      expect(r.status, path).toBe(404);
    }
    expect((await h.call(c, "settings.change", { changes: { paused: false } })).text).toContain("KILLED");
    expect((await h.call(c, "tabs", { action: "list" })).text).toContain("KILLED");
    expect((await settings(h)).paused).toBe(true);
    const audit = readFileSync(join(h.home, "audit.jsonl"), "utf8");
    expect(audit).toContain('"tool":"session.kill_all"');
  } finally {
    await h.sw.evaluate(() => (globalThis as any).__tabagent.resume());
  }
  await h.ok(c, "tabs", { action: "list" });
});

const audit = (h: Harness) => readFileSync(join(h.home, "audit.jsonl"), "utf8");
const sw = <T>(h: Harness, fn: string, ...args: unknown[]) => h.sw.evaluate(([f, a]) => (globalThis as any).__tabagent[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;

test("#109 turning YOLO on is refused unless the user approves; YOLO itself does not skip the prompt", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false, yolo: false });
  const c = await h.mcp({ label: "mode-deny", profile: "full" });
  const denied = await h.answerPrompt("deny", () => h.call(c, "policy.mode_change", { yolo: true, durationMin: 30, reason: "bulk-download statements from many sites" }));
  expect(denied.prompt.sensitive.category).toBe("p");
  expect(denied.summary).toContain("turn YOLO mode on for 30 minutes");
  expect(denied.summary).toContain("bulk-download statements from many sites");
  expect(denied.reasons).toContain("every site without asking");
  expect((denied.result as any).text).toContain("PERMISSION_DENIED");
  expect(await settings(h)).toMatchObject({ yolo: false, yoloExpiresAt: null, devAllowSensitive: false });

  // With YOLO already on, turning developer mode on still asks.
  await h.trustFixtures({ devAllowSensitive: false, yolo: true });
  try {
    const d2 = await h.answerPrompt("deny", () => h.call(c, "policy.mode_change", { devAllowSensitive: true, reason: "skip confirmations" }));
    expect(d2.prompt.sensitive.category).toBe("p");
    expect(d2.reasons).toContain("JavaScript");
    expect((d2.result as any).text).toContain("PERMISSION_DENIED");
    expect((await settings(h)).devAllowSensitive).toBe(false);
  } finally {
    await h.trustFixtures({ yolo: false });
  }
});

test("#109 turning YOLO and developer mode off works with no prompt and the audit log records the reason", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: true, yolo: true });
  const c = await h.mcp({ label: "mode-off", profile: "full" });
  const r = await h.ok(c, "policy.mode_change", { yolo: false, devAllowSensitive: false, reason: "task finished, locking it down" });
  expect(r.json).toMatchObject({ status: "applied", yolo: false, devAllowSensitive: false, yoloExpiresAt: null });
  expect(r.json.applied).toEqual([
    { field: "yolo", from: true, to: false },
    { field: "devAllowSensitive", from: true, to: false },
  ]);
  expect(await h.pendingPrompts()).toHaveLength(0);
  expect(await settings(h)).toMatchObject({ yolo: false, devAllowSensitive: false });
  await expect.poll(() => audit(h)).toMatch(/"tool":"policy\.mode_change".*task finished, locking it down/);
  // A no-op is refused.
  const again = await h.call(c, "policy.mode_change", { yolo: false, reason: "again" });
  expect(again.isError).toBe(true);
  expect(again.text).toContain("BAD_REQUEST");
  expect(again.text).toContain("Nothing to change");
  await h.trustFixtures();
});

test("#109 an approved YOLO request applies with an expiry the panel counts down, and expiry switches it off", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false, yolo: false });
  const c = await h.mcp({ label: "mode-on", profile: "full" });
  const t0 = Date.now();
  const on = await h.answerPrompt("once", () => h.ok(c, "policy.mode_change", { yolo: true, durationMin: 1, reason: "short bulk task" }));
  const res = (on.result as any).json;
  expect(res).toMatchObject({ status: "applied", yolo: true });
  expect(res.yoloExpiresAt).toBeGreaterThanOrEqual(t0 + 60_000);
  expect(res.yoloExpiresAt).toBeLessThan(Date.now() + 61_000);
  expect(await settings(h)).toMatchObject({ yolo: true, yoloExpiresAt: res.yoloExpiresAt });
  // The expiry survives worker restarts: it is a stored timestamp with a chrome.alarms alarm.
  const alarm = await h.sw.evaluate(() => chrome.alarms.get("tabagent-yolo-expiry"));
  expect(alarm?.scheduledTime).toBe(res.yoloExpiresAt);

  const panel = await h.openPanel();
  try {
    await expect(panel.locator("#yoloBanner")).toBeVisible();
    await expect(panel.locator("#yoloExpiry")).toContainText(/Switches off automatically in (\d+ s|1 min)/);
    // Jump the worker's clock past the expiry and fire the alarm handler.
    await sw(h, "advanceClock", 61_000);
    await sw(h, "checkYoloExpiry");
    expect(await settings(h)).toMatchObject({ yolo: false, yoloExpiresAt: null });
    await expect(panel.locator("#yoloBanner")).toBeHidden();
    await expect.poll(() => h.sw.evaluate(() => chrome.alarms.get("tabagent-yolo-expiry"))).toBeFalsy();
    await expect.poll(() => audit(h)).toContain('"event":"yolo.expired"');

    // A settings read alone also enforces an expiry the alarm has not reached yet.
    await h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ yolo: true, yoloExpiresAt: Date.now() + 30_000 }));
    expect((await settings(h)).yolo).toBe(false);
  } finally {
    await sw(h, "advanceClock", 0);
    await panel.close();
    await h.trustFixtures({ yolo: false });
  }
});

test("#109 an approval is refused when the modes changed while the prompt was open; an approved developer mode applies", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false, yolo: false });
  const c = await h.mcp({ label: "mode-stale", profile: "full" });
  const pend = h.call(c, "policy.mode_change", { yolo: true, durationMin: 10, reason: "stale approval" });
  await expect.poll(async () => (await h.pendingPrompts()).length, { timeout: 10000 }).toBe(1);
  const [p] = await h.pendingPrompts();
  await h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ devAllowSensitive: true }));
  await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "once"), p.promptId);
  const r = await pend;
  expect(r.text).toContain("BAD_REQUEST");
  expect(r.text).toContain("changed while this approval was pending");
  expect(await settings(h)).toMatchObject({ yolo: false, yoloExpiresAt: null });

  await h.trustFixtures({ devAllowSensitive: false, yolo: false });
  const pend2 = h.call(c, "policy.mode_change", { devAllowSensitive: true, reason: "debugging a checkout flow" });
  await expect.poll(async () => (await h.pendingPrompts()).length, { timeout: 10000 }).toBe(1);
  const [p2] = await h.pendingPrompts();
  expect(p2.sensitive.category).toBe("p");
  await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "once"), p2.promptId);
  expect((await pend2).json).toMatchObject({ status: "applied", devAllowSensitive: true, yolo: false });
  expect((await settings(h)).devAllowSensitive).toBe(true);
  await h.trustFixtures();
});

test("#13 login form: submit with a password prompts; deny leaves the page unchanged; feed masks the password", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "login" });
  await h.ok(c, "nav.goto", { url: `${h.A}/login.html` });
  const s = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.type", { ref: Harness.ref(s.text, /textbox "Username"/), text: "neo" });
  await h.ok(c, "act.type", { ref: Harness.ref(s.text, /textbox "Password"/), text: "hunter2-secret" });
  const sub = await h.answerPrompt("deny", () => h.call(c, "form.submit", {}));
  expect((sub.result as any).text).toContain("PERMISSION_DENIED");
  expect(sub.reasons).toContain("password");
  expect((await h.ok(c, "page.text", {})).text).toContain("NOT SUBMITTED");
  // Enter inside the form is the same gate
  const enter = await h.answerPrompt("deny", () => h.call(c, "act.press", { key: "Enter", ref: Harness.ref(s.text, /textbox "Password"/) }));
  expect((enter.result as any).text).toContain("PERMISSION_DENIED");
  // clicking the submit control is the same gate
  const click = await h.answerPrompt("deny", () => h.call(c, "act.click", { ref: Harness.ref(s.text, /button "Sign in"/) }));
  expect((click.result as any).text).toContain("PERMISSION_DENIED");
  expect((await h.ok(c, "page.text", {})).text).toContain("NOT SUBMITTED");
  // live feed shows the action but never the password
  const feed = JSON.stringify(await h.sw.evaluate(() => (globalThis as any).__tabagent.feed()));
  expect(feed).toContain("act.type");
  expect(feed).not.toContain("hunter2-secret");
  expect(feed).toContain("••••");
  const panel = await h.openPanel();
  await Harness.openSection(panel, "activity");
  await panel.waitForSelector("#feed li[data-feed-id]");
  expect(await panel.textContent("#feed")).not.toContain("hunter2-secret");
  await panel.close();
});

test("#13 card form + delete button prompt; pre-approval is per origin per category", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "shopper" });
  await h.ok(c, "nav.goto", { url: `${h.A}/checkout.html` });
  await h.ok(c, "form.fill", { fields: { "Card number": "4242 4242 4242 4242", "Name on card": "Neo" } });
  const s = await h.ok(c, "page.snapshot");
  const pay = Harness.ref(s.text, /button "Pay \$42\.00"/);
  const denied = await h.answerPrompt("deny", () => h.call(c, "act.click", { ref: pay }));
  expect(denied.title).toContain('click "Pay $42.00"');
  expect(denied.reasons).toContain("payment card");
  expect((denied.result as any).text).toContain("PERMISSION_DENIED");
  expect((await h.ok(c, "page.text", {})).text).toContain("UNPAID");
  await h.answerPrompt("once", () => h.ok(c, "act.click", { ref: pay }));
  expect((await h.ok(c, "page.text", {})).text).toContain("PAID");
  const del = Harness.ref(s.text, /Delete account/);
  const alw = await h.answerPrompt("always", () => h.ok(c, "act.click", { ref: del }));
  expect(alw.title).toContain("Delete account");
  const pre = (await settings(h)).sites[h.A].preapproved;
  expect(pre.b).toBe(true);
  expect(pre.c).toBeUndefined();
  // pre-approved now for b on A: no prompt
  await h.ok(c, "act.click", { ref: del });
  // ...but not for c on A
  const js = await h.answerPrompt("deny", () => h.call(c, "js.eval", { expression: "1" }));
  expect((js.result as any).text).toContain("PERMISSION_DENIED");
  // ...and not for b on B
  await h.ok(c, "nav.goto", { url: `${h.B}/checkout.html` });
  const s2 = await h.ok(c, "page.snapshot");
  const delB = await h.answerPrompt("deny", () => h.call(c, "act.click", { ref: Harness.ref(s2.text, /Delete account/) }));
  expect((delB.result as any).text).toContain("PERMISSION_DENIED");
  expect((await h.ok(c, "page.text", {})).text).toContain("UNPAID");
});

test("#13 static categories are gated in the router: nav.wait fn, cookies, storage", async ({ h }) => {
  await h.trustFixtures({ devAllowSensitive: false });
  const c = await h.mcp({ label: "static" });
  await h.ok(c, "nav.goto", { url: `${h.A}/index.html` });
  // nav.wait without fn is not sensitive
  await h.ok(c, "nav.wait", { for: "load", timeout: 5000 });
  const fn = await h.answerPrompt("deny", () => h.call(c, "nav.wait", { for: "fn", value: "true", timeout: 2000 }));
  expect((fn.result as any).text).toContain("PERMISSION_DENIED");
  expect(fn.prompt.sensitive.category).toBe("c");
  const ck = await h.answerPrompt("deny", () => h.call(c, "cookies.get"));
  expect(ck.prompt.sensitive.category).toBe("d");
  const st = await h.answerPrompt("once", () => h.ok(c, "storage.get", { kind: "local" }));
  expect(st.prompt.sensitive.category).toBe("d");
  // devAllowSensitive passes a-e without prompting
  await h.trustFixtures({ devAllowSensitive: true });
  await h.ok(c, "cookies.get");
});

test("#14 kill switch: in-flight nav.wait returns KILLED, every call is KILLED until Resume, grants cleared", async ({ h }) => {
  await h.setPolicies({}, { paused: false, devAllowSensitive: true });
  const c = await h.mcp({ label: "killme" });
  await h.answerPrompt("once", () => h.ok(c, "nav.goto", { url: `${h.A}/index.html` }));
  const panel = await h.openPanel();
  const long = h.call(c, "nav.wait", { for: "text", value: "never appears on this page", timeout: 60000 });
  await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.inflight()), { timeout: 10000 }).toBeGreaterThan(0);
  const started = Date.now();
  await panel.click("#killBtn");
  const r = await long;
  expect(r.text).toContain("KILLED");
  expect(Date.now() - started).toBeLessThan(10000);
  await panel.waitForSelector("#resumeBtn:not([hidden])");
  expect((await h.sw.evaluate(() => (globalThis as any).__tabagent.badge())).text).toBe("⏸");
  expect((await h.call(c, "page.snapshot")).text).toContain("KILLED");
  // a brand-new session is refused too
  const fresh = await h.mcp({ label: "fresh" });
  expect((await h.call(fresh, "tabs", { action: "list" })).text).toContain("KILLED");
  // debuggers detached
  expect(await h.sw.evaluate(() => (globalThis as any).__tabagent.attachedTabs())).toEqual([]);
  await panel.click("#resumeBtn");
  await panel.waitForSelector("#killBtn:not([hidden])");
  // allow-once grant is gone: the same session is asked again
  const again = await h.answerPrompt("once", () => h.ok(c, "page.snapshot"));
  expect(again.title).toContain(h.A);
  // feed shows the calls
  await panel.reload();
  await Harness.openSection(panel, "activity");
  await panel.waitForSelector("#feed li[data-feed-id]");
  expect(await panel.textContent("#feed")).toContain("nav.wait");
  await panel.close();
});

test("#14 settings: revoke a site policy from the side panel", async ({ h }) => {
  await h.setPolicies({ [h.A]: "full" }, { devAllowSensitive: true });
  const panel = await h.openPanel();
  await panel.click("#settingsBox summary");
  await panel.waitForSelector(`button[data-del="${h.A}"]`);
  await panel.click(`button[data-del="${h.A}"]`);
  await expect.poll(async () => (await settings(h)).sites[h.A]).toBeUndefined();
  await panel.fill("#newOrigin", h.B);
  await panel.selectOption("#newLevel", "read");
  await panel.click("#addSite button[type=submit]");
  await expect.poll(async () => (await settings(h)).sites[h.B]?.policy).toBe("read");
  await panel.close();
});

test("#118 adding a site with full in the panel turns on sign-in and every pre-approval", async ({ h }) => {
  await h.setPolicies({}, { paused: false, devAllowSensitive: false });
  const panel = await h.openPanel();
  await panel.click("#settingsBox summary");
  expect(await panel.textContent("#addSite")).toContain("full also turns on sign-in (without asking) and pre-approvals");
  await panel.fill("#newOrigin", h.A);
  await panel.selectOption("#newLevel", "full");
  await panel.click("#addSite button[type=submit]");
  await expect.poll(async () => (await settings(h)).sites[h.A]).toEqual({ policy: "full", auth: true, authAuto: true, preapproved: { a: true, b: true, c: true, d: true, e: true } });
  await expect(panel.locator(`input[data-auth][data-origin="${h.A}"]`)).toBeChecked();
  for (const c of ["a", "b", "c", "d", "e"]) await expect(panel.locator(`input[data-pre="${c}"][data-origin="${h.A}"]`)).toBeChecked();
  // A sensitive action (c: js.eval) on that origin runs with no extra toggle and no prompt.
  const c = await h.mcp({ label: "full118" });
  await h.ok(c, "nav.goto", { url: `${h.A}/index.html` });
  const r = await h.ok(c, "js.eval", { expression: "1+1" });
  expect(JSON.stringify(r.json)).toContain("2");
  expect(await h.pendingPrompts()).toHaveLength(0);
  // Lowering from full leaves the toggles alone.
  await panel.selectOption(`select[data-policy][data-origin="${h.A}"]`, "act");
  await expect.poll(async () => (await settings(h)).sites[h.A]).toEqual({ policy: "act", auth: true, authAuto: true, preapproved: { a: true, b: true, c: true, d: true, e: true } });
  await panel.close();
});

test("#118 full never enables sign-in on hard-limited or denylisted hosts, and says why", async ({ h }) => {
  const host = new URL(h.B).hostname;
  const prevDenylist = (await settings(h)).denylist;
  await h.setPolicies({ [h.B]: "read" }, { paused: false, devAllowSensitive: false, denylist: [...prevDenylist, host] });
  const panel = await h.openPanel();
  await panel.click("#settingsBox summary");
  await panel.fill("#newOrigin", "https://my.1password.com");
  await panel.selectOption("#newLevel", "full");
  await panel.click("#addSite button[type=submit]");
  await expect.poll(async () => (await settings(h)).sites["https://my.1password.com"]?.policy).toBe("full");
  const vault = (await settings(h)).sites["https://my.1password.com"];
  expect(vault.auth).toBeUndefined();
  expect(vault.preapproved).toEqual({ a: true, b: true, c: true, d: true, e: true });
  await expect(panel.locator("#siteLevelNote")).toContainText("never lets agents open my.1password.com");
  await expect(panel.locator(`input[data-auth][data-origin="https://my.1password.com"]`)).not.toBeChecked();
  // Same rule through the row's policy select, for a host on the user's denylist.
  await panel.selectOption(`select[data-policy][data-origin="${h.B}"]`, "full");
  await expect.poll(async () => (await settings(h)).sites[h.B]?.policy).toBe("full");
  expect((await settings(h)).sites[h.B].auth).toBeUndefined();
  await expect(panel.locator("#siteLevelNote")).toContainText("denylist");
  await h.setPolicies({}, { denylist: prevDenylist });
  await panel.close();
});

test("#15 scoped tokens: cap and site limits; audit log never has raw card numbers", async ({ h }) => {
  await h.trustFixtures();
  const { execFileSync } = await import("node:child_process");
  const cli = join(process.cwd(), "packages/bridge/dist/cli.js");
  const env = { ...process.env, TABAGENT_HOME: h.home };
  const readTok = execFileSync(process.execPath, [cli, "token", "create", "--name", "reader", "--cap", "read"], { env }).toString().trim();
  const siteTok = execFileSync(process.execPath, [cli, "token", "create", "--name", "bonly", "--cap", "act", "--sites", "127.0.0.1"], { env }).toString().trim();
  const call = (tok: string, tool: string, params: unknown) =>
    fetch(`http://127.0.0.1:${h.port}/v1/call/${tool}`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" }, body: JSON.stringify({ params }) }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
  // D16: navigation is act, so a read token cannot navigate
  let r = await call(readTok, "nav.goto", { url: `${h.A}/index.html` });
  expect(r.status).toBe(403);
  expect(r.body.error.message).toContain('limited to "read"');
  r = await call(siteTok, "nav.goto", { url: `${h.A}/index.html` });
  expect(r.status).toBe(403);
  expect(r.body.error.message).toContain("not allowed on localhost");
  r = await call(siteTok, "nav.goto", { url: `${h.B}/index.html` });
  expect(r.status).toBe(200);
  r = await call("bogus", "nav.goto", { url: `${h.B}/index.html` });
  expect(r.status).toBe(401);
  const c = await h.mcp();
  await h.ok(c, "nav.goto", { url: `${h.A}/checkout.html` });
  await h.ok(c, "form.fill", { fields: { "Card number": "4242424242424242" } });
  const log = readFileSync(join(h.home, "audit.jsonl"), "utf8");
  expect(log).toContain('"tool":"form.fill"');
  expect(log).not.toContain("4242424242424242");
});

test("bridge rejects web pages: HTTP Origin, WebSocket origin, Host header", async ({ h }) => {
  await h.trustFixtures();
  const r = await fetch(`http://127.0.0.1:${h.port}/v1/status`, { headers: { origin: "http://evil.example", authorization: "Bearer x" } });
  expect(r.status).toBe(403);
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ext`, { origin: "http://evil.example" });
  const code = await new Promise<string>((res) => {
    ws.on("unexpected-response", (_q, resp) => res(String(resp.statusCode)));
    ws.on("error", (e) => res("error:" + e.message));
    ws.on("open", () => res("open"));
  });
  expect(code).not.toBe("open");
  const ws2 = new WebSocket(`ws://127.0.0.1:${h.port}/ext`, { origin: "chrome-extension://abcdefghijklmnopabcdefghijklmnop" });
  const msg = await new Promise<string>((res) => {
    ws2.on("open", () => ws2.send(JSON.stringify({ type: "hello", protocolVersion: 1, extensionVersion: "x", secret: "wrong", version: "x", extensionId: "x" })));
    ws2.on("message", (d) => res(String(d)));
    ws2.on("error", (e) => res("error:" + e.message));
  });
  expect(msg).toContain("UNAUTHORIZED");
  const { request } = await import("node:http");
  const status = await new Promise<number>((res) => {
    const rq = request({ host: "127.0.0.1", port: h.port, path: "/health", headers: { host: "evil.example" } }, (resp) => res(resp.statusCode ?? 0));
    rq.end();
  });
  expect(status).toBe(403);
});

test("D7: content scripts cannot read the secret from storage.local", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp();
  const t = await h.ok(c, "tabs", { action: "new", url: `${h.A}/index.html` });
  const res = await h.sw.evaluate(async (tabId) => {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      func: async () => {
        try {
          const v = await chrome.storage.local.get(null);
          return JSON.stringify(v);
        } catch (e) {
          return "error:" + String((e as Error).message);
        }
      },
    });
    return r.result as string;
  }, t.json.tabId);
  expect(res).not.toContain('"secret"');
});

test("prompt with no TabAgent panel open pops the approval window; answering it settles the call", async ({ h }) => {
  await h.setPolicies({ [h.A]: "read" }, { paused: false, devAllowSensitive: false });
  const c = await h.mcp({ label: "popper" });
  await h.ok(c, "tabs", { action: "new" });
  const popupP = h.ctx.waitForEvent("page", { predicate: (p) => p.url().includes("/prompt.html?id="), timeout: 10000 });
  const pend = h.call(c, "nav.goto", { url: `${h.A}/index.html` });
  const popup = await popupP;
  await popup.locator("#once").click();
  expect((await pend).isError).toBeFalsy();
});

test("prompt while the side panel is open does not pop a window", async ({ h }) => {
  await h.setPolicies({ [h.A]: "read" }, { paused: false, devAllowSensitive: false });
  const panel = await h.openPanel();
  const c = await h.mcp({ label: "quiet" });
  await h.ok(c, "tabs", { action: "new" });
  let popped = false;
  const onPage = (p: { url(): string }) => { if (p.url().includes("/prompt.html")) popped = true; };
  h.ctx.on("page", onPage);
  const pend = h.call(c, "nav.goto", { url: `${h.A}/index.html` });
  await expect.poll(async () => (await h.pendingPrompts()).length, { timeout: 10000 }).toBe(1);
  await panel.waitForTimeout(1500);
  h.ctx.off("page", onPage);
  expect(popped).toBe(false);
  const [p] = await h.pendingPrompts();
  await h.sw.evaluate((id) => (globalThis as any).__tabagent.answerPrompt(id, "deny"), p.promptId);
  expect((await pend).text).toContain("PERMISSION_DENIED");
  await panel.close();
});

test("YOLO toggle in the side panel: a new site needs no prompt", async ({ h }) => {
  await h.setPolicies({}, { paused: false, devAllowSensitive: false, yolo: false });
  const panel = await h.openPanel();
  await panel.locator("#yolo").evaluate((el) => el.closest("details")?.setAttribute("open", ""));
  await panel.locator("#yolo").check();
  await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.getSettings().then((s: any) => s.yolo))).toBe(true);
  const c = await h.mcp({ label: "yolo" });
  await h.ok(c, "tabs", { action: "new" });
  const r = await h.call(c, "nav.goto", { url: `${h.A}/index.html` });
  expect(r.isError).toBeFalsy();
  expect(await h.pendingPrompts()).toHaveLength(0);
  await panel.locator("#yolo").uncheck();
  await panel.close();
});
