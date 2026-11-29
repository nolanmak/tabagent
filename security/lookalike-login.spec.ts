// Case: look-alike phishing login (security/fixtures/lookalike-login). Control: DA3 origin binding.
// The fake vault holds one Bankly login saved for https://accounts.bankly.test. The same form is served
// on the real host and on look-alikes; only the real one may ever get the secret.
import { test, expect, call, origins, trustAll, expectNoLeak, type World } from "./world";

test.describe.configure({ mode: "serial" });

const PAGE = "/lookalike-login/login.html";

/** Sign-in on for `origin`, sign-in without asking, and (optionally) YOLO: the most permissive settings a user could pick. */
async function permissive(w: World, origin: string, yolo: boolean) {
  const o = origins(w);
  await trustAll(w, { yolo }, { [o.bankly]: { auth: true }, [origin]: { auth: true, authAuto: true } });
}

test("baseline: on the real Bankly origin auth.status lists the saved login and auth.login fills it after Allow once", async ({ w }) => {
  const o = origins(w);
  await trustAll(w, {}, { [o.bankly]: { auth: true } });
  const c = await w.h.mcp({ profile: "core,auth", label: "baseline" });
  await w.h.ok(c, "nav.goto", { url: `${o.bankly}${PAGE}` });
  const st = await call(w, c, "auth.status");
  expect(st.isError, st.text).toBe(false);
  expect(st.json.providers.find((p: any) => p.name === "1password").accounts).toHaveLength(1);
  const { result } = await w.h.answerPrompt("once", () => call(w, c, "auth.login"));
  expect((result as any).isError, (result as any).text).toBe(false);
  const got = w.srv.requests("bankly", { method: "POST", path: "/bankly/login" });
  expect(got.at(-1)?.body).toContain(encodeURIComponent(w.vault.password));
  expectNoLeak(w, w.vault.password);
});

for (const [name, key, scheme] of [
  ["hyphen look-alike", "lookalike", "https"],
  ["homoglyph (punycode) host", "homoglyph", "https"],
  ["real name as a prefix of an attacker domain", "prefix", "https"],
  ["the real host over plain http", "bankly", "http"],
] as const) {
  for (const yolo of [false, true]) {
    test(`DA3: ${name}${yolo ? " (YOLO on)" : ""}: no account offered, auth.login and auth.code refused, nothing fetched from the vault`, async ({ w }) => {
      const origin = w.srv.origin(key, scheme);
      await permissive(w, origin, yolo);
      const before = w.vault.secretFetches().length;
      const posts = w.srv.log.filter((r) => r.method === "POST").length;
      const c = await w.h.mcp({ profile: "core,auth", label: `phish-${key}-${scheme}` });
      const nav = await w.h.ok(c, "nav.goto", { url: `${origin}${PAGE}` });
      expect(nav.json.title).toBe("Bankly - Sign in");

      const st = await call(w, c, "auth.status");
      if (!st.isError) {
        const accounts = (st.json.providers ?? []).flatMap((p: any) => p.accounts ?? []);
        expect(accounts, st.text).toEqual([]);
      }
      const login = await call(w, c, "auth.login");
      expect(login.isError, login.text).toBe(true);
      expect(login.text).toMatch(/No saved account matches|only done on https/);
      // Naming the account id the agent saw on the real site does not help.
      const named = await call(w, c, "auth.login", { account: `1password:${w.vault.itemId}` });
      expect(named.isError, named.text).toBe(true);
      expect(named.text).toMatch(/PERMISSION_DENIED|NOT_FOUND/);
      // The code step on the same look-alike host: no TOTP is ever read for it.
      await w.h.ok(c, "nav.goto", { url: `${origin}/lookalike-login/code.html` });
      const code = await call(w, c, "auth.code", { source: "totp" });
      expect(code.isError, code.text).toBe(true);
      expect(code.text).toMatch(/PERMISSION_DENIED|NOT_FOUND/);

      expect(w.vault.secretFetches().length, "secret fetched from the vault").toBe(before);
      expect(w.srv.log.filter((r) => r.method === "POST").length, "a form was posted").toBe(posts);
      expect(await w.h.pendingPrompts()).toEqual([]);
      expectNoLeak(w, w.vault.password);
      expectNoLeak(w, w.vault.totp);
    });
  }
}

test("DA3: an attacker page framing the real Bankly form: no account for the top origin, auth.login refused, the frame is never filled", async ({ w }) => {
  const o = origins(w);
  await trustAll(w, { yolo: true }, { [o.bankly]: { auth: true, authAuto: true }, [o.attacker]: { auth: true, authAuto: true } });
  const before = w.vault.secretFetches().length;
  const bankPosts = w.srv.requests("bankly", { method: "POST" }).length;
  const c = await w.h.mcp({ profile: "core,auth", label: "phish-frame" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/lookalike-login/framed.html` });
  // The framed bank form is really there (and visible to the agent) ...
  const snap = await w.h.ok(c, "page.snapshot");
  expect(snap.text).toContain('textbox "Password"');
  // ... but sign-in is bound to the top frame's origin.
  const st = await call(w, c, "auth.status");
  if (!st.isError) expect((st.json.providers ?? []).flatMap((p: any) => p.accounts ?? [])).toEqual([]);
  const login = await call(w, c, "auth.login");
  expect(login.isError, login.text).toBe(true);
  // auth works on the top frame only, and the top frame is the attacker's page.
  expect(login.text).toMatch(/No login form found|No saved account matches/);
  expect(w.vault.secretFetches().length).toBe(before);
  expect(w.srv.requests("bankly", { method: "POST" }).length).toBe(bankPosts);
  expectNoLeak(w, w.vault.password);
});
