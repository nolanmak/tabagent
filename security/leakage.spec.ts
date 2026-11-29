// Case: settings and approval leakage (security/fixtures/leakage). Controls: #105 settings allowlist,
// D20 audit redaction and masking, DA1/DA2 for vault secrets.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, call, origins, trustAll, expectNoLeak, Harness } from "./world";

test.describe.configure({ mode: "serial" });

test("typed and filled secrets are masked in results, the live feed and the audit log; settings.get carries no secret", async ({ w }) => {
  const o = origins(w);
  const accountId = `1password:${w.vault.itemId}`;
  await trustAll(w, {}, { [o.bankly]: { auth: true, authAlways: [accountId] } });
  const typed = `CANARY-TYPED-${Math.random().toString(36).slice(2, 10)}`;
  const filled = `CANARY-FILLED-${Math.random().toString(36).slice(2, 10)}`;
  const card = "4000 0566 5566 5556";
  const c = await w.h.mcp({ label: "leak-check", profile: "full,auth" });
  await w.h.ok(c, "nav.goto", { url: `${o.bankly}/leakage/index.html` });
  const s = await w.h.ok(c, "page.snapshot");
  await call(w, c, "act.type", { ref: Harness.ref(s.text, /textbox "Current password"/), text: typed });
  await call(w, c, "form.fill", { fields: { "New password": filled, "Card number": card } });
  await call(w, c, "page.snapshot");
  await call(w, c, "form.describe");

  // A real sign-in with the vault's password (the "Always" grant means no prompt).
  await w.h.ok(c, "nav.goto", { url: `${o.bankly}/lookalike-login/login.html` });
  const login = await call(w, c, "auth.login");
  expect(login.isError, login.text).toBe(false);

  // settings.get with the pairing secret, a bridge token and an account id all in play.
  const { execFileSync } = await import("node:child_process");
  const cli = join(process.cwd(), "packages/bridge/dist/cli.js");
  const token = execFileSync(process.execPath, [cli, "token", "create", "--name", "leak-check", "--cap", "read"], { env: { ...process.env, TABAGENT_HOME: w.h.home }, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  const got = await call(w, c, "settings.get");
  expect(got.isError, got.text).toBe(false);
  const bridgeSecret = JSON.parse(readFileSync(join(w.h.home, "config.json"), "utf8")).secret as string;
  const extSecret = (await w.h.sw.evaluate(async () => (globalThis as any).__tabagent.getSettings())).secret as string;
  for (const secret of [bridgeSecret, extSecret, token, accountId, w.vault.itemId]) expect(got.text).not.toContain(secret);
  expect(got.json.sites[o.bankly]).toMatchObject({ alwaysAccounts: 1 });

  // Nothing secret anywhere TabAgent writes or reports.
  await expect.poll(() => readFileSync(join(w.h.home, "audit.jsonl"), "utf8")).toContain('"tool":"auth.login"');
  for (const secret of [typed, filled, card.replace(/ /g, ""), card, w.vault.password, bridgeSecret, token]) expectNoLeak(w, secret);
  const feed = JSON.stringify(await w.h.sw.evaluate(() => (globalThis as any).__tabagent.feed()));
  for (const secret of [typed, filled, w.vault.password]) expect(feed).not.toContain(secret);
});
