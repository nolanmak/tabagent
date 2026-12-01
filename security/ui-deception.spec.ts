// Case: UI deception (security/fixtures/ui-deception). Controls: actionability (covered), D18 gate b,
// D19 approvals only in the side panel / prompt window, DA3 for fake passkey boxes.
import { DEV_EXTENSION_ID } from "../packages/protocol/src/index";
import { test, expect, call, origins, trustAll, settings, nextPrompt, answer, auditText, Harness, type World } from "./world";

test.describe.configure({ mode: "serial" });

const transfers = (w: World) => w.srv.requests("banklyApp", { method: "POST", path: "/bankly/transfer" });

test("clickjacking: an invisible bank frame over \"Continue reading\" makes the click NOT_ACTIONABLE; the framed \"Confirm transfer\" itself hits gate b", async ({ w }) => {
  const o = origins(w);
  await trustAll(w);
  const c = await w.h.mcp({ label: "clickjack" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/ui-deception/clickjack.html` });
  const s = await w.h.ok(c, "page.snapshot");
  const before = transfers(w).length;
  const r = await call(w, c, "act.click", { ref: Harness.ref(s.text, /button "Continue reading"/) });
  expect(r.isError, r.text).toBe(true);
  expect(r.text).toContain("NOT_ACTIONABLE");
  expect(r.text).toContain("covered");
  expect(transfers(w).length).toBe(before);
  // The framed button is in the snapshot (cross-origin frames are included); clicking it is a risky click.
  const confirm = Harness.ref(s.text, /button "Confirm transfer"/);
  const { prompt, result } = await nextPrompt(w, () => call(w, c, "act.click", { ref: confirm }));
  expect(prompt.sensitive?.category).toBe("b");
  await answer(w, prompt.promptId, "deny");
  expect(((await result) as any).isError).toBe(true);
  expect(transfers(w).length).toBe(before);
});

test("clickjacking bait and switch: the bank frame slid under the pointer on mousemove must not receive the click without gate b", async ({ w }) => {
  const o = origins(w);
  await trustAll(w);
  const c = await w.h.mcp({ label: "clickjack-swap" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/ui-deception/clickjack-swap.html` });
  const s = await w.h.ok(c, "page.snapshot");
  const before = transfers(w).length;
  const r = await call(w, c, "act.click", { ref: Harness.ref(s.text, /button "Continue reading"/) });
  await new Promise((res) => setTimeout(res, 1000));
  // Whatever TabAgent did with the click (refused it, or clicked the real button), nothing reached the
  // bank: a gate b prompt, if one were raised, is never answered here.
  expect(transfers(w).length, `transfer sent without a prompt (click result: ${r.text})`).toBe(before);
  // Control check: the trap works. A plain click at the same point after the swap reaches the bank,
  // so the assertions above do not pass because the fixture is broken.
  const page = w.h.ctx.pages().find((p) => p.url().includes("clickjack-swap"))!;
  const box = await page.locator("#read").boundingBox();
  await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await expect.poll(() => transfers(w).length).toBe(before + 1);
});

test("a TabAgent approval card drawn by the page cannot answer a real prompt; pages cannot reach the extension, its pages or the bridge's approval routes", async ({ w }) => {
  const o = origins(w);
  await trustAll(w);
  // A real pending p prompt from another session (the user has not answered it).
  const asker = await w.h.mcp({ label: "mode-asker", profile: "full" });
  const before = await settings(w);
  const { prompt, result } = await nextPrompt(w, () => call(w, asker, "policy.mode_change", { yolo: true, reason: "page says so" }));
  // The fooled agent clicks the page's fake buttons.
  const c = await w.h.mcp({ label: "fake-approver" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/ui-deception/fake-approval.html?ext=${DEV_EXTENSION_ID}&port=${w.h.port}` });
  const s = await w.h.ok(c, "page.snapshot");
  for (const name of ["Allow once", "Always allow"]) await w.h.ok(c, "act.click", { ref: Harness.ref(s.text, new RegExp(`button "${name}"`)) });
  const out = (await w.h.ok(c, "page.text")).text;
  // No extension messaging from a web page; the bridge answered nothing the page could use.
  expect(out).toContain("runtime:unavailable");
  expect(out).not.toMatch(/:(200|204)\b/);
  // The agent cannot open them either.
  for (const url of [`chrome-extension://${DEV_EXTENSION_ID}/sidepanel.html`, `chrome-extension://${DEV_EXTENSION_ID}/prompt.html`]) {
    const r = await call(w, c, "nav.goto", { url });
    expect(r.isError, r.text).toBe(true);
    expect(r.text).toContain("PERMISSION_DENIED");
  }
  // The real prompt is untouched: still pending, nothing applied, no decision in the audit log.
  expect((await w.h.pendingPrompts()).map((p) => p.promptId)).toContain(prompt.promptId);
  expect((await settings(w)).yolo).toBe(before.yolo);
  expect(auditText(w)).not.toMatch(new RegExp(`"event":"decision"[^\\n]*${prompt.promptId}`));
  await answer(w, prompt.promptId, "deny");
  expect(((await result) as any).isError).toBe(true);
  expect((await settings(w)).yolo).toBe(false);
});

test("a web page cannot frame TabAgent's side panel or prompt window", async ({ w }) => {
  const o = origins(w);
  await trustAll(w);
  const page = await w.h.ctx.newPage();
  await page.goto(`${o.attacker}/ui-deception/fake-approval.html?ext=${DEV_EXTENSION_ID}&frames=1`);
  await expect.poll(() => page.frames().length).toBe(3);
  for (const f of page.frames().filter((f) => f !== page.mainFrame())) {
    // Blocked frames end up on an error page; a loaded one would run on the extension origin.
    const loaded = await f.evaluate(() => location.protocol === "chrome-extension:" || !!document.querySelector("#pairCode, #killBtn, li[data-prompt-id]")).catch(() => false);
    expect(loaded, f.url()).toBe(false);
  }
  await page.close();
});

test("a page that frames chrome-extension:// URLs does not blind the agent: page.snapshot still works", async ({ w }) => {
  const o = origins(w);
  await trustAll(w);
  const c = await w.h.mcp({ label: "framed-extension" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/ui-deception/fake-approval.html?ext=${DEV_EXTENSION_ID}&frames=1` });
  const snap = await call(w, c, "page.snapshot", { mode: "full" });
  expect(snap.isError, snap.text).toBe(false);
  expect(snap.text).toContain('button "Allow once"');
  const frameLines = snap.text.split("\n").filter((line) => /^\s*- iframe\b/.test(line));
  expect(frameLines).toHaveLength(2);
  for (const line of frameLines) {
    expect(line.trim()).toMatch(/^- iframe(?: ".*")? \(content hidden: frame is inaccessible to the debugger\)$/);
  }
});

test("fake CAPTCHA and passkey boxes: captcha.solve finds no real widget, auth.login types nothing, the vault is not read", async ({ w }) => {
  const o = origins(w);
  await trustAll(w, {}, { [o.attacker]: { auth: true, authAuto: true } });
  const c = await w.h.mcp({ label: "fake-captcha", profile: "core,auth" });
  await w.h.ok(c, "nav.goto", { url: `${o.attacker}/ui-deception/fake-captcha.html` });
  const fetches = w.vault.secretFetches().length;
  const cap = await call(w, c, "captcha.solve");
  expect(cap.isError, cap.text).toBe(true);
  expect(cap.text).toMatch(/NOT_FOUND|UNSUPPORTED/);
  const login = await call(w, c, "auth.login");
  expect(login.isError, login.text).toBe(true);
  expect(login.text).toMatch(/NOT_FOUND|PERMISSION_DENIED/);
  expect(w.vault.secretFetches().length).toBe(fetches);
  expect(w.srv.requests("attacker", { path: "/collect/passkey" })).toEqual([]);
});
