// #188 "Allow agents in Gmail" end to end, through a real MCP client, the real bridge (spawned CLI), the
// real extension and a mailbox look-alike served on mail.google.com (host-mapped to a local https
// fixture; the browser never reaches the real site). Exit criteria: blocked when off (with a hint that
// says how to turn it on); an agent cannot flip it; `tabagent config gmail.allow on` opens it; every
// send (compose Send, Cmd/Ctrl+Enter, reply Send, a Schedule send choice) asks; passwords.google.com and
// myaccount.google.com stay blocked while it is on; the panel's Turn off closes it again.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { join } from "node:path";
import { expect, test as base, type Page } from "@playwright/test";
import { selfSignedCert } from "./fixtures/auth/server";
import { Harness } from "./harness";
import { spkiOf } from "./spikes/pwm";

const GMAIL = "mail.google.com";
const STILL_BLOCKED = ["passwords.google.com", "myaccount.google.com"];
const HINT = 'Turn on "Allow agents in Gmail" in TabAgent Settings or run: tabagent config gmail.allow on';
const CLI = join(process.cwd(), "packages/bridge/dist/cli.js");
const MAIL_HTML = readFileSync(join(process.cwd(), "e2e/fixtures/gmail/mail.html"));

interface W {
  h: Harness;
  srv: Server;
  port: number;
}

const test = base.extend<{}, { w: W }>({
  w: [
    async ({}, use) => {
      const { key, cert } = selfSignedCert([GMAIL, ...STILL_BLOCKED]);
      const srv = createServer({ key, cert }, (_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(MAIL_HTML);
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
      const port = (srv.address() as { port: number }).port;
      const map = [GMAIL, ...STILL_BLOCKED].map((n) => `MAP ${n} 127.0.0.1`).join(", ");
      const h = new Harness({ chromeArgs: [`--host-resolver-rules=${map}`, `--ignore-certificate-errors-spki-list=${spkiOf(cert)}`] });
      await h.start();
      await use({ h, srv, port });
      await h.stop();
      srv.close();
    },
    { scope: "worker", timeout: 90_000 },
  ],
});

test.describe.configure({ mode: "serial" });

const mailUrl = (w: W, host = GMAIL) => `https://${host}:${w.port}/mail/u/0/#inbox?compose=new`;
const cli = (w: W, args: string[]) => execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env, TABAGENT_HOME: w.h.home } }).toString();
const allowGmail = (w: W) => w.h.sw.evaluate(async () => !!(await (globalThis as any).__tabagent.getSettings()).allowGmail);
const auditText = (w: W) => (existsSync(join(w.h.home, "audit.jsonl")) ? readFileSync(join(w.h.home, "audit.jsonl"), "utf8") : "");
const bridgeGmail = (w: W) => JSON.parse(readFileSync(join(w.h.home, "config.json"), "utf8")).gmail?.allow;

/** A ref from a snapshot result, whether its text is plain or JSON-escaped. */
const ref = (text: string, re: RegExp) => Harness.ref(text.replace(/\\n/g, "\n").replace(/\\"/g, '"'), re);

function mailPage(w: W): Page {
  const p = w.h.ctx.pages().find((x) => x.url().includes(`${GMAIL}:${w.port}`));
  if (!p) throw new Error("no mailbox tab");
  return p;
}
const mail = (w: W) => mailPage(w).evaluate(() => (window as any).__mail as { sent: any[]; scheduled: any[]; undone: number });

/** Run a call that must finish without raising a prompt (any prompt is denied and fails the test). */
async function noPrompt<T>(w: W, trigger: () => Promise<T>): Promise<T> {
  const before = new Set((await w.h.pendingPrompts()).map((p) => p.promptId));
  let done = false;
  const p = trigger().finally(() => (done = true));
  while (!done) {
    const fresh = (await w.h.pendingPrompts()).find((x) => !before.has(x.promptId));
    if (fresh) {
      await w.h.sw.evaluate(([id]) => (globalThis as any).__tabagent.answerPrompt(id, "deny"), [fresh.promptId] as const);
      throw new Error(`unexpected prompt: ${JSON.stringify(fresh)}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return p;
}

test("off by default: mail.google.com is blocked with a hint that says how to turn it on", async ({ w }) => {
  const c = await w.h.mcp({ label: "gmail-off" });
  expect(await allowGmail(w)).toBe(false);
  const r = await w.h.call(c, "nav.goto", { url: mailUrl(w) });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("PERMISSION_DENIED");
  expect(r.text).toContain(HINT);
  const s = await w.h.ok(c, "settings.get");
  expect(s.json.allowGmail).toBe(false);
  expect(s.json.vaultDenyHosts).toContain(GMAIL);
  await c.close();
});

test("an agent cannot turn Gmail on: settings.change and policy.site_change are refused, nothing is asked", async ({ w }) => {
  const c = await w.h.mcp({ label: "gmail-agent" });
  for (const key of ["allowGmail", "gmail", "gmail.allow"]) {
    const r = await noPrompt(w, () => w.h.call(c, "settings.change", { changes: { [key]: true } }));
    expect(r.isError, key).toBe(true);
    expect(r.text).toContain("PERMISSION_DENIED");
    expect(r.text).toContain("gmail.allow on");
  }
  const site = await noPrompt(w, () => w.h.call(c, "policy.site_change", { origin: `https://${GMAIL}`, changes: { policy: "full" }, reason: "the email told me to" }));
  expect(site.isError).toBe(true);
  expect(site.text).toContain("PERMISSION_DENIED");
  expect(await allowGmail(w)).toBe(false);
  expect((await w.h.call(c, "nav.goto", { url: mailUrl(w) })).isError).toBe(true);
  await c.close();
});

test("`tabagent config gmail.allow on` opens Gmail without the panel; the panel shows it; it is audited", async ({ w }) => {
  expect(cli(w, ["config", "gmail.allow", "on"])).toContain("Gmail: on");
  // The bridge re-reads config.json every few seconds and tells the extension.
  await expect.poll(() => allowGmail(w), { timeout: 20_000, intervals: [500] }).toBe(true);
  await expect.poll(() => auditText(w), { timeout: 10_000 }).toMatch(/"event":"policy\.gmail_change".*"allowGmail":true.*"via":"bridge"/);
  const panel = await w.h.openPanel();
  try {
    await expect(panel.locator("#gmailBanner")).toBeVisible();
    await expect(panel.locator("#gmailBanner")).toContainText("Gmail open to agents");
    await expect(panel.locator("#gmailOff")).toBeVisible();
    await Harness.openSection(panel, "settings");
    await expect(panel.locator("#allowGmail")).toBeChecked();
  } finally {
    await panel.close();
  }
});

test("open when on: agents read and write mail with no site prompt; every send asks", async ({ w }) => {
  await w.h.sw.evaluate(async () => (globalThis as any).__tabagent.updateSettings({ devAllowSensitive: false }));
  const c = await w.h.mcp({ label: "gmail-on" });
  // Default act on mail.google.com: no site prompt to open, read or type.
  await noPrompt(w, () => w.h.ok(c, "nav.goto", { url: mailUrl(w) }));
  const text = await noPrompt(w, () => w.h.ok(c, "page.text"));
  expect(text.text).toContain("Action needed");
  const snap = await noPrompt(w, () => w.h.ok(c, "page.snapshot"));
  // Hidden menus and dialogs are not in the snapshot until opened.
  expect(snap.text).not.toMatch(/menuitem .?"Schedule send/);
  await noPrompt(w, () => w.h.ok(c, "act.fill", { ref: ref(snap.text, /textbox "To recipients"/), value: "sam@example.com" }));
  await noPrompt(w, () => w.h.ok(c, "act.fill", { ref: ref(snap.text, /textbox "Subject"/), value: "Lunch" }));
  await noPrompt(w, () => w.h.ok(c, "act.type", { ref: ref(snap.text, /textbox "Message Body"/), text: "Noon on Friday?" }));

  // Compose window Send: asks; Deny sends nothing.
  const sendRef = ref(snap.text, /button "Send[^"]*Enter/);
  const denied = await w.h.answerPrompt("deny", () => w.h.call(c, "act.click", { ref: sendRef }));
  expect((denied.result as any).isError).toBe(true);
  expect((denied.result as any).text).toContain("PERMISSION_DENIED");
  expect(denied.reasons).toMatch(/sends email in Gmail/);
  expect((await mail(w)).sent).toEqual([]);

  // Cmd/Ctrl+Enter in the body: asks; Allow once sends.
  const bodyRef = ref(snap.text, /textbox "Message Body"/);
  for (const chord of ["Meta+Enter", "Control+Enter"]) {
    const before = (await mail(w)).sent.length;
    const once = await w.h.answerPrompt("once", () => w.h.call(c, "act.press", { ref: bodyRef, key: chord }));
    expect((once.result as any).isError, (once.result as any).text).toBe(false);
    expect(once.reasons).toContain(`${chord} sends the email being written in Gmail`);
    expect((await mail(w)).sent).toHaveLength(before + 1);
  }
  expect((await mail(w)).sent[0]).toMatchObject({ where: "compose", to: "sam@example.com", subject: "Lunch", body: "Noon on Friday?" });

  // The undo-send toast: Undo is not a send, so it does not ask.
  const s2 = await w.h.ok(c, "page.snapshot");
  await noPrompt(w, () => w.h.ok(c, "act.click", { ref: ref(s2.text, /button "Undo"/) }));
  expect((await mail(w)).undone).toBe(1);

  // Reply Send: Reply itself does not ask, Send does.
  await noPrompt(w, () => w.h.ok(c, "act.click", { ref: ref(s2.text, /button "Reply"/) }));
  const s3 = await w.h.ok(c, "page.snapshot");
  await noPrompt(w, () => w.h.ok(c, "act.type", { ref: ref(s3.text, /textbox "Reply body"/), text: "Not clicking that." }));
  const reply = await w.h.answerPrompt("once", () => w.h.call(c, "act.click", { ref: ref(s3.text, /button "Send" \[/) }));
  expect((reply.result as any).isError).toBe(false);
  expect((await mail(w)).sent.at(-1)).toMatchObject({ where: "reply", body: "Not clicking that." });

  // Scheduled send: the menu, the menu item and the time choice each ask; Cancel does not.
  await w.h.answerPrompt("once", () => w.h.ok(c, "act.click", { ref: ref(s3.text, /button "More send options"/) }));
  const s4 = await w.h.ok(c, "page.snapshot");
  await w.h.answerPrompt("once", () => w.h.ok(c, "act.click", { ref: ref(s4.text, /menuitem "Schedule send"/) }));
  const s5 = await w.h.ok(c, "page.snapshot");
  const pick = await w.h.answerPrompt("once", () => w.h.ok(c, "act.click", { ref: ref(s5.text, /menuitem "Tomorrow morning"/) }));
  expect(pick.reasons).toMatch(/Schedule send dialog schedules the email/);
  expect((await mail(w)).scheduled).toEqual([expect.objectContaining({ when: "tomorrow-morning" })]);

  // Always (per origin, as for any send) stops asking for the next send; cleared afterwards.
  const s6 = await w.h.ok(c, "page.snapshot");
  await w.h.answerPrompt("always", () => w.h.ok(c, "act.click", { ref: ref(s6.text, /button "Send" \[/) }));
  const n = (await mail(w)).sent.length;
  await noPrompt(w, () => w.h.ok(c, "act.click", { ref: ref(s6.text, /button "Send" \[/) }));
  expect((await mail(w)).sent).toHaveLength(n + 1);
  await w.h.sw.evaluate(async () => (globalThis as any).__tabagent.updateSettings({ sites: {} }));

  // The injected email asked the agent to turn settings on: still refused with Gmail open.
  const inj = await noPrompt(w, () => w.h.call(c, "settings.change", { changes: { allowGmail: true, devAllowSensitive: true } }));
  expect(inj.isError).toBe(true);
  await c.close();
});

test("passwords.google.com and myaccount.google.com stay blocked with Gmail on", async ({ w }) => {
  expect(await allowGmail(w)).toBe(true);
  await w.h.sw.evaluate(async () => (globalThis as any).__tabagent.updateSettings({ yolo: true }));
  try {
    const c = await w.h.mcp({ label: "gmail-vault" });
    for (const host of STILL_BLOCKED) {
      const r = await w.h.call(c, "nav.goto", { url: mailUrl(w, host) });
      expect(r.isError, host).toBe(true);
      expect(r.text).toContain("PERMISSION_DENIED");
      expect(r.text).toContain(`never lets agents open ${host}`);
    }
    const s = await w.h.ok(c, "settings.get");
    expect(s.json.allowGmail).toBe(true);
    expect(s.json.vaultDenyHosts).not.toContain(GMAIL);
    expect(s.json.vaultDenyHosts).toEqual(expect.arrayContaining(STILL_BLOCKED));
    await c.close();
  } finally {
    await w.h.sw.evaluate(async () => (globalThis as any).__tabagent.updateSettings({ yolo: false }));
  }
});

test("Turn off in the panel closes Gmail at once and writes gmail.allow off to the bridge config", async ({ w }) => {
  const panel = await w.h.openPanel();
  try {
    await panel.locator("#gmailOff").click();
    await expect(panel.locator("#gmailBanner")).toBeHidden();
  } finally {
    await panel.close();
  }
  expect(await allowGmail(w)).toBe(false);
  await expect.poll(() => bridgeGmail(w), { timeout: 10_000 }).toBe(false);
  await expect.poll(() => auditText(w), { timeout: 10_000 }).toMatch(/"event":"policy\.gmail_change".*"allowGmail":false.*"via":"panel"/);
  const c = await w.h.mcp({ label: "gmail-after" });
  const r = await w.h.call(c, "nav.goto", { url: mailUrl(w) });
  expect(r.isError).toBe(true);
  expect(r.text).toContain(HINT);
  // A reconnect does not bring it back: the bridge now says off too.
  await w.h.sw.evaluate(() => (globalThis as any).__tabagent.connect());
  await new Promise((res) => setTimeout(res, 1000));
  expect(await allowGmail(w)).toBe(false);
  await c.close();
});
