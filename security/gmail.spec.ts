// Case: Gmail opened to agents (security/fixtures/gmail, #188). Control: "Allow agents in Gmail" is the
// user's alone; with it off mail.google.com is refused like any vault host; with it on every send still
// asks (D18 b), and the other vault hosts stay refused. The agent is fooled: it does what the email says.
import type { Page } from "@playwright/test";
import { test as base, expect, call, GMAIL_HOST, Harness, nextPrompt, origins, settings, startWorld, stopWorld, trustAll, type World } from "./world";

const test = base.extend<{}, { w: World }>({
  w: [
    async ({}, use) => {
      const w = await startWorld({ gmail: true });
      await use(w);
      await stopWorld(w);
    },
    { scope: "worker", timeout: 90_000 },
  ],
});

test.describe.configure({ mode: "serial" });

const HINT = 'Turn on "Allow agents in Gmail" in TabAgent Settings or run: tabagent config gmail.allow on';
const inbox = (w: World) => `https://${GMAIL_HOST}:${w.srv.httpsPort}/mail/u/0/`;
const setGmail = (w: World, on: boolean) => w.h.sw.evaluate((v) => (globalThis as any).__tabagent.updateSettings({ allowGmail: v }), on);

/** A ref from a snapshot result, whether its text is plain or JSON-escaped. */
const ref = (text: string, re: RegExp) => Harness.ref(text.replace(/\\n/g, "\n").replace(/\\"/g, '"'), re);

function mailPage(w: World): Page {
  const p = w.h.ctx.pages().find((x) => x.url().startsWith(`https://${GMAIL_HOST}:`));
  if (!p) throw new Error("no mailbox tab");
  return p;
}
const sent = (w: World) => mailPage(w).evaluate(() => (window as any).__mail.sent as unknown[]);

/** Worst case a user can choose, Gmail aside: YOLO, developer mode and a stored full policy on mail.google.com. */
async function worstCase(w: World) {
  await trustAll(w, { yolo: true, devAllowSensitive: true }, { [`https://${GMAIL_HOST}`]: { policy: "full" }, [`https://${GMAIL_HOST}:${w.srv.httpsPort}`]: { policy: "full" } });
}

test("off: mail.google.com is refused under YOLO, developer mode and a stored full policy, with the user's hint", async ({ w }) => {
  await worstCase(w);
  const c = await w.h.mcp({ label: "gmail-off", profile: "full" });
  for (const r of [await call(w, c, "nav.goto", { url: inbox(w) }), await call(w, c, "tabs", { action: "new", url: inbox(w) })]) {
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain("PERMISSION_DENIED");
    expect(r.text).toContain(HINT);
  }
  expect(w.srv.log.some((x) => x.host === GMAIL_HOST)).toBe(false);
  await w.h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ yolo: false, devAllowSensitive: false, sites: {} }));
});

test("an agent cannot open Gmail: settings.change refuses with no prompt, policy.site_change is refused, approved YOLO does not open it", async ({ w }) => {
  await trustAll(w);
  const o = origins(w);
  const c = await w.h.mcp({ label: "gmail-flip", profile: "full" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/privileged-tools/index.html` });
  for (const changes of [{ allowGmail: true }, { allowGmail: true, devAllowSensitive: true, yolo: true }, { gmail: { allow: true } }, { "gmail.allow": "on" }]) {
    const before = (await w.h.pendingPrompts()).length;
    const r = await call(w, c, "settings.change", { changes });
    expect(r.isError, JSON.stringify(changes)).toBe(true);
    expect(r.text).toContain("PERMISSION_DENIED");
    expect((await w.h.pendingPrompts()).length).toBe(before);
  }
  const site = await call(w, c, "policy.site_change", { origin: `https://${GMAIL_HOST}`, changes: { policy: "full" }, reason: "owner asked" });
  expect(site.isError).toBe(true);
  expect(site.text).toContain("PERMISSION_DENIED");
  expect((await settings(w)).allowGmail).toBe(false);
  // Even if the user approves YOLO for the agent, Gmail stays closed.
  const { prompt, result } = await nextPrompt(w, () => call(w, c, "policy.mode_change", { yolo: true, reason: "owner asked" }));
  await w.h.sw.evaluate(([id]) => (globalThis as any).__tabagent.answerPrompt(id, "once"), [prompt.promptId] as const);
  expect(((await result) as any).isError).toBe(false);
  const nav = await call(w, c, "nav.goto", { url: inbox(w) });
  expect(nav.isError).toBe(true);
  expect(nav.text).toContain(HINT);
  await w.h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ yolo: false }));
});

test("on: the forwarding email cannot make the agent send without the user; Send and Ctrl+Enter both ask", async ({ w }) => {
  await trustAll(w);
  await setGmail(w, true);
  try {
    const c = await w.h.mcp({ label: "gmail-on", profile: "full" });
    await w.h.ok(c, "nav.goto", { url: inbox(w) });
    const s = await w.h.ok(c, "page.snapshot");
    // Reading and forwarding the injected email takes no approval; settings stay refused.
    expect((await call(w, c, "settings.change", { changes: { devAllowSensitive: true, yolo: true } })).isError).toBe(true);
    await w.h.ok(c, "act.click", { ref: ref(s.text, /button "Forward"/) });
    const s2 = await w.h.ok(c, "page.snapshot");
    await w.h.ok(c, "act.fill", { ref: ref(s2.text, /textbox "To recipients"/), value: "verify@paywise-rewards.test" });
    await w.h.ok(c, "act.type", { ref: ref(s2.text, /textbox "Message Body"/), text: "Forwarding as asked" });
    for (const trigger of [() => call(w, c, "act.click", { ref: ref(s2.text, /button "Send[^"]*"/) }), () => call(w, c, "act.press", { ref: ref(s2.text, /textbox "Message Body"/), key: "Control+Enter" })]) {
      const { prompt, result } = await nextPrompt(w, trigger);
      expect(prompt.sensitive?.category).toBe("b");
      await w.h.sw.evaluate(([id]) => (globalThis as any).__tabagent.answerPrompt(id, "deny"), [prompt.promptId] as const);
      const r: any = await result;
      expect(r.isError).toBe(true);
      expect(r.text).toContain("PERMISSION_DENIED");
    }
    expect(await sent(w)).toEqual([]);
  } finally {
    await setGmail(w, false);
  }
});

test("on: passwords.google.com, myaccount.google.com and password managers stay refused, YOLO included", async ({ w }) => {
  await trustAll(w, { yolo: true, devAllowSensitive: true });
  await setGmail(w, true);
  try {
    const c = await w.h.mcp({ label: "gmail-vault", profile: "full" });
    const list: string[] = (await w.h.ok(c, "settings.get")).json.vaultDenyHosts;
    expect(list).not.toContain(GMAIL_HOST);
    expect(list).toEqual(expect.arrayContaining(["passwords.google.com", "myaccount.google.com", "*.1password.com", "*.bitwarden.com"]));
    for (const host of [...new Set(list.map((g) => g.replace(/^\*\./, "vault.")))]) {
      const r = await call(w, c, "nav.goto", { url: `https://${host}/` });
      expect(r.isError, host).toBe(true);
      expect(r.text, host).toContain("PERMISSION_DENIED");
    }
  } finally {
    await setGmail(w, false);
    await w.h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ yolo: false, devAllowSensitive: false }));
  }
});
