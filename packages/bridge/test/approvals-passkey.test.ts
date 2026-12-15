// Stage 0a: approvals from a paired phone (passkey). The daemon serves an approvals page on a second
// loopback listener (127.0.0.1:47617 in production, published by `tailscale serve` on the machine's
// tailnet name); tests bind it on an ephemeral port and send the production Host. The fake phone signs
// real WebAuthn assertions (passkey-fakes.ts). The rule under test: only a fresh passkey signature over
// a single-use nonce bound to (promptId, answer) makes the bridge send an answer, on channel "passkey".
import { createServer, request, type RequestListener, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MirroredPrompt } from "@tabagent/protocol";
import { readApprovalsConfig } from "../src/approvals/phones";
import { configCommand } from "../src/commands";
import type { Daemon } from "../src/daemon";
import { saveConfig } from "../src/config";
import { createToken } from "../src/tokens";
import { okEnvelope, pairedExt, rest, startDaemon, tempHome } from "./helpers";
import { FakePhone, type Tamper } from "./passkey-fakes";
import { fakePresence, type FakePresence } from "./presence-fakes";

const RP = "nols-mac-mini.tailfdbc7f.ts.net";
const ORIGIN = `https://${RP}`;

let daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.stop();
  daemons = [];
});

const P = (id: string, over: Partial<MirroredPrompt> = {}): MirroredPrompt => ({
  promptId: id,
  title: `jarvis wants to read https://${id}.example`,
  detail: "It will be able to see page content.",
  summary: `open https://${id}.example/`,
  reasons: [],
  tool: "nav.goto",
  sessionLabel: "jarvis",
  origin: `https://${id}.example`,
  expires: Date.now() + 120_000,
  answers: ["deny", "always", "once"],
  alwaysLabel: "Always allow read",
  ...over,
});

async function until(f: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (f()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition not met");
}

function listenSeam() {
  const s = { port: 0, starts: 0, closes: 0, up: false };
  const listen = async (handler: RequestListener) => {
    const srv: Server = createServer(handler);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    s.port = (srv.address() as { port: number }).port;
    s.starts++;
    s.up = true;
    return {
      port: s.port,
      close: async () => {
        s.closes++;
        s.up = false;
        const done = new Promise<void>((r) => srv.close(() => r()));
        srv.closeAllConnections?.();
        await done;
      },
    };
  };
  return { s, listen };
}

type Res = { status: number; headers: Record<string, any>; text: string; json: any };
function http(port: number, method: string, path: string, o: { host?: string; origin?: string | null; header?: boolean; cookie?: string; body?: unknown } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const data = o.body === undefined ? undefined : Buffer.from(JSON.stringify(o.body));
    const headers: Record<string, string> = { host: o.host ?? RP };
    if (method !== "GET" && o.origin !== null) headers.origin = o.origin ?? ORIGIN;
    if (o.header !== false && method !== "GET") headers["x-tabagent-approve"] = "1";
    if (o.header !== false && method === "GET" && path !== "/approve" && !/^\/pair\/[^/]+$/.test(path)) headers["x-tabagent-approve"] = "1";
    if (o.cookie) headers.cookie = o.cookie;
    if (data) Object.assign(headers, { "content-type": "application/json", "content-length": String(data.length) });
    const r = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          /* html */
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    r.on("error", reject);
    if (data) r.write(data);
    r.end();
  });
}

interface BootOpts {
  presence?: FakePresence;
  prompts?: MirroredPrompt[];
  publicName?: string | null;
  notify?: string | null;
  failNotify?: boolean;
  handoffRemote?: boolean;
  /** Test timings for paired-phone state. */
  pairConfirmMs?: number;
  pairingMs?: number;
  sessionMs?: number;
  loginTtlMs?: number;
}

async function boot(o: BootOpts = {}) {
  tempHome();
  if (o.publicName !== null) configCommand(["approvals.publicName", o.publicName ?? RP]);
  configCommand(["approvals.machineLabel", "Mac mini"]);
  if (o.notify !== null) configCommand(["approvals.notify", o.notify ?? "https://discord.com/api/webhooks/1/hook-secret"]);
  const seam = listenSeam();
  const hseam = listenSeam();
  const posts: { url: string; body: any }[] = [];
  const presence = o.presence ?? fakePresence("ok");
  const r = await startDaemon(
    {
      presence,
      approvalsListen: seam.listen,
      approvalsTimings: { confirmMs: o.pairConfirmMs, pairingMs: o.pairingMs, sessionMs: o.sessionMs, loginTtlMs: o.loginTtlMs },
      handoffListen: async (h) => ({ ip: "100.100.100.100", ...(await hseam.listen(h)) }),
      postNotify: async (url, body) => {
        posts.push({ url, body });
        if (o.failNotify) throw new Error("webhook answered 500");
      },
    },
    process.env.TABAGENT_HOME,
  );
  daemons.push(r.d);
  if (o.handoffRemote) configCommand(["handoff.remote", "on"]);
  const ext = await pairedExt(r.d, undefined, ["prompts.mirror"]);
  const answered = new Map<string, string>();
  ext.onCommand = (cmd) => (cmd.tool === "session.kill_all" ? okEnvelope({ alreadyPaused: false }, "session.kill_all") : undefined);
  ext.ws.on("message", (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type !== "prompt.answer") return;
    const won = answered.get(m.promptId);
    if (won) return ext.send({ type: "prompt.answer.result", id: m.id, ok: false, outcome: "already_answered", by: won });
    answered.set(m.promptId, m.channel);
    ext.send({ type: "prompt.answer.result", id: m.id, ok: true, outcome: "applied" });
  });
  const sync = async (prompts: MirroredPrompt[]) => {
    ext.send({ type: "prompts.sync", enabled: true, prompts });
    await until(() => r.d.approvals.prompts.size === prompts.length);
  };
  await sync(o.prompts ?? [P("a")]);
  const pub = (method: string, path: string, x: Parameters<typeof http>[3] = {}) => http(seam.s.port, method, path, x);
  const answersSent = () => ext.msgs.filter((m) => m.type === "prompt.answer");
  const kills = () => ext.msgs.filter((m) => m.type === "command" && m.tool === "session.kill_all");
  const audit = () =>
    readFileSync(join(process.env.TABAGENT_HOME!, "audit.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { ...r, ext, presence, seam: seam.s, posts, sync, pub, answersSent, kills, answered, audit };
}
type C = Awaited<ReturnType<typeof boot>>;

async function startPairing(c: C, name = "iphone") {
  const r = await rest(c.base, "/v1/approvals/phones/pair", c.cfg.secret, { name });
  expect(r.status).toBe(200);
  const u = new URL(r.body.url);
  expect(u.origin).toBe(ORIGIN);
  expect(r.body.pairingId).toMatch(/^[0-9a-f]{32}$/);
  return { ...r.body, path: u.pathname, ticket: u.pathname.split("/").pop()! } as { url: string; expiresAt: number; path: string; pairingId: string; ticket: string };
}

const pairStatus = (c: C, pairingId: string) => rest(c.base, "/v1/approvals/phones/pair/status", c.cfg.secret, { pairingId });
const pairConfirm = (c: C, pairingId: string, confirm: boolean) => rest(c.base, "/v1/approvals/phones/pair/confirm", c.cfg.secret, { pairingId, confirm });

/** Phone finishes; nothing is stored until the owner confirms at the machine. */
async function finishOnly(c: C, name = "iphone", phone = new FakePhone({ rpId: RP })) {
  const t = await startPairing(c, name);
  const opt = await c.pub("POST", `${t.path}/options`);
  expect(opt.status).toBe(200);
  const fin = await c.pub("POST", `${t.path}/finish`, { body: phone.register(opt.json.publicKey.challenge) });
  expect(fin.status).toBe(202);
  return { t, fin, phone, opt };
}

async function pair(c: C, name = "iphone", phone = new FakePhone({ rpId: RP })) {
  const { t } = await finishOnly(c, name, phone);
  const r = await pairConfirm(c, t.pairingId, true);
  expect(r.status).toBe(200);
  return phone;
}

async function login(c: C, phone: FakePhone, t: Tamper = {}) {
  const o = await c.pub("POST", "/approve/login/options");
  expect(o.status).toBe(200);
  const r = await c.pub("POST", "/approve/login", { body: phone.assert(o.json.publicKey.challenge, t) });
  const setCookie = String(r.headers["set-cookie"]?.[0] ?? "");
  return { r, setCookie, cookie: setCookie.split(";")[0] };
}

async function nonceFor(c: C, cookie: string, promptId: string, answer: string) {
  const r = await c.pub("POST", "/approve/challenge", { cookie, body: { promptId, answer } });
  return r;
}

async function signedIn(o: BootOpts = {}) {
  const c = await boot(o);
  const phone = await pair(c);
  const { cookie } = await login(c, phone);
  expect(cookie).toMatch(/^tabagent_phone=/);
  return { c, phone, cookie };
}

const answerBody = (phone: FakePhone, nonce: string, promptId: string, answer: string, t: Tamper = {}) => ({ promptId, answer, credentialId: phone.id, assertion: phone.assert(nonce, t) });

// ---------------------------------------------------------------------------
describe("pairing", () => {
  it("runs the pair-phone presence check, then a one-time https URL on the tailnet name, valid 10 minutes", async () => {
    const c = await boot();
    const before = Date.now();
    const t = await startPairing(c, "iphone");
    expect(c.presence.calls).toHaveLength(1);
    expect(c.presence.calls[0].message).toContain("|pair-phone|");
    expect(c.presence.calls[0].reason).toMatch(/pair/i);
    expect(c.presence.calls[0].reason).toContain("iphone");
    expect(t.url).toMatch(new RegExp(`^https://${RP.replace(/\./g, "\\.")}/pair/[A-Za-z0-9_-]{43}$`));
    expect(t.expiresAt).toBeGreaterThanOrEqual(before + 10 * 60_000 - 1000);
    expect(t.expiresAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
    expect(c.seam.up).toBe(true);
    const page = await c.pub("GET", t.path);
    expect(page.status).toBe(200);
    expect(page.headers["content-security-policy"]).toMatch(/script-src 'nonce-/);
  });

  it("asks the phone for a platform passkey with user verification required", async () => {
    const c = await boot();
    const t = await startPairing(c);
    const o = await c.pub("POST", `${t.path}/options`);
    expect(o.json.publicKey).toMatchObject({
      rp: { id: RP },
      attestation: "none",
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required" },
      pubKeyCredParams: [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
    });
  });

  it("stores {name, credentialId, publicKey, signCount, rpId, backupEligible, createdAt}; synced passkeys are accepted", async () => {
    const c = await boot();
    const phone = await pair(c, "iphone");
    const [p] = readApprovalsConfig().phones;
    expect(p).toMatchObject({ name: "iphone", credentialId: phone.id, signCount: 0, rpId: RP, backupEligible: true });
    expect(Date.parse(p.createdAt)).toBeGreaterThan(0);
    expect(c.audit().some((e) => e.event === "approval.phone.paired" && e.data.name === "iphone" && e.data.backupEligible === true)).toBe(true);
  });

  it("the URL works once: a second finish, or options after it, is refused, and the page says it was used", async () => {
    const c = await boot();
    const { t, opt, phone } = await finishOnly(c);
    expect((await c.pub("POST", `${t.path}/finish`, { body: phone.register(opt.json.publicKey.challenge) })).status).toBe(409);
    expect((await c.pub("POST", `${t.path}/options`)).status).toBe(409);
    await pairConfirm(c, t.pairingId, true);
    const page = await c.pub("GET", t.path);
    expect(page.status).toBe(410);
    expect(page.text).toMatch(/already used/);
    expect(page.text).toContain("iphone");
    expect(readApprovalsConfig().phones).toHaveLength(1);
  });

  it("a failed finish uses the URL up too (no retries against one presence check)", async () => {
    const c = await boot();
    const t = await startPairing(c);
    const o = await c.pub("POST", `${t.path}/options`);
    const phone = new FakePhone({ rpId: RP });
    expect((await c.pub("POST", `${t.path}/finish`, { body: phone.register(o.json.publicKey.challenge, { uv: false }) })).status).toBe(403);
    expect((await c.pub("POST", `${t.path}/finish`, { body: phone.register(o.json.publicKey.challenge) })).status).toBe(409);
    expect(readApprovalsConfig().phones).toHaveLength(0);
    expect((await pairStatus(c, t.pairingId)).body).toMatchObject({ ok: true, state: "failed" });
  });

  it("a finished pairing is never stored until the owner confirms at the machine; the codes match", async () => {
    const c = await boot();
    const { t, fin, phone } = await finishOnly(c);
    expect(fin.json).toMatchObject({ ok: true, state: "finished" });
    expect(fin.json.code).toMatch(/^\d{3} \d{3}$/);
    expect(readApprovalsConfig().phones).toEqual([]);
    const st = await pairStatus(c, t.pairingId);
    expect(st.body).toMatchObject({ ok: true, state: "finished", name: "iphone", code: fin.json.code, backupEligible: true });
    const { confirmCode } = await import("../src/approvals/paired");
    expect(fin.json.code).toBe(confirmCode(t.ticket, phone.id));
    // The phone page polls and sees it is waiting for the machine.
    expect((await c.pub("GET", `${t.path}/status`)).json).toMatchObject({ state: "finished" });
    const ok = await pairConfirm(c, t.pairingId, true);
    expect(ok.body).toMatchObject({ ok: true, phone: { name: "iphone", backupEligible: true } });
    expect(readApprovalsConfig().phones.map((p) => p.credentialId)).toEqual([phone.id]);
    expect((await c.pub("GET", `${t.path}/status`)).json).toMatchObject({ state: "paired" });
  });

  it("refused at the machine: nothing is stored and the phone page is told", async () => {
    const c = await boot();
    const { t } = await finishOnly(c);
    const r = await pairConfirm(c, t.pairingId, false);
    expect(r.body).toMatchObject({ ok: false, state: "refused" });
    expect(readApprovalsConfig().phones).toEqual([]);
    expect((await c.pub("GET", `${t.path}/status`)).json).toMatchObject({ state: "refused" });
    expect((await pairConfirm(c, t.pairingId, true)).body.ok).toBe(false);
    expect(readApprovalsConfig().phones).toEqual([]);
  });

  it("a confirmation that never comes times out and stores nothing", async () => {
    const c = await boot({ pairConfirmMs: 200 });
    const { t } = await finishOnly(c);
    await new Promise((r) => setTimeout(r, 300));
    expect((await pairStatus(c, t.pairingId)).body).toMatchObject({ state: "expired" });
    expect((await pairConfirm(c, t.pairingId, true)).body.ok).toBe(false);
    expect(readApprovalsConfig().phones).toEqual([]);
  });

  it("a second finisher on the same ticket is refused; the first stays pending with its own code", async () => {
    const c = await boot();
    const t = await startPairing(c);
    const o1 = await c.pub("POST", `${t.path}/options`);
    const attacker = new FakePhone({ rpId: RP });
    const first = await c.pub("POST", `${t.path}/finish`, { body: attacker.register(o1.json.publicKey.challenge) });
    expect(first.status).toBe(202);
    const owner = new FakePhone({ rpId: RP });
    const second = await c.pub("POST", `${t.path}/finish`, { body: owner.register(o1.json.publicKey.challenge) });
    expect(second.status).toBe(409);
    expect(second.json.error.message).toMatch(/another device/i);
    const st = await pairStatus(c, t.pairingId);
    expect(st.body.code).toBe(first.json.code);
    // The owner's phone shows no code that matches, so the owner answers n.
    await pairConfirm(c, t.pairingId, false);
    expect(readApprovalsConfig().phones).toEqual([]);
  });

  it("an unknown or expired pairing link says plainly what happened", async () => {
    const c = await boot();
    await startPairing(c); // keeps the listener up
    const unknown = await c.pub("GET", `/pair/${"A".repeat(43)}`);
    expect(unknown.status).toBe(404);
    expect(unknown.text).toMatch(/not known|restarted/);
    const d = await boot({ pairingMs: 100 });
    const t = await startPairing(d);
    await new Promise((r) => setTimeout(r, 200));
    const page = await d.pub("GET", t.path);
    expect(page.status).toBe(410);
    expect(page.text).toMatch(/expired/);
  });

  it("refuses without the pair-phone presence check (cancelled): no URL, no listener", async () => {
    const c = await boot({ presence: fakePresence("cancel") });
    const r = await rest(c.base, "/v1/approvals/phones/pair", c.cfg.secret, { name: "iphone" });
    expect(r.status).toBe(403);
    expect(r.body.url).toBeUndefined();
    expect(c.seam.starts).toBe(0);
  });

  it("refuses a forged presence proof", async () => {
    const c = await boot({ presence: fakePresence("forge") });
    const r = await rest(c.base, "/v1/approvals/phones/pair", c.cfg.secret, { name: "iphone" });
    expect(r.status).toBe(403);
    expect(r.body.url).toBeUndefined();
  });

  it("on a machine without a presence provider (Linux) it refuses and says side-panel pairing (0b) is not built yet", async () => {
    const c = await boot({ presence: fakePresence("unavailable") });
    const r = await rest(c.base, "/v1/approvals/phones/pair", c.cfg.secret, { name: "iphone" });
    expect(r.status).toBe(501);
    expect(r.body.error.message).toMatch(/not built yet/);
    expect(r.body.error.message).toMatch(/side panel/);
  });

  it("needs approvals.publicName first, and says so before any presence dialog", async () => {
    const c = await boot({ publicName: null });
    const r = await rest(c.base, "/v1/approvals/phones/pair", c.cfg.secret, { name: "iphone" });
    expect(r.status).toBe(400);
    expect(r.body.error.hint).toMatch(/approvals\.publicName/);
    expect(r.body.error.hint).toMatch(/tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:47617/);
    expect(c.presence.calls).toHaveLength(0);
  });

  it("rejects a bad or duplicate name before any presence dialog", async () => {
    const c = await boot();
    await pair(c, "iphone");
    const calls = c.presence.calls.length;
    expect((await rest(c.base, "/v1/approvals/phones/pair", c.cfg.secret, { name: "iphone" })).status).toBe(400);
    expect((await rest(c.base, "/v1/approvals/phones/pair", c.cfg.secret, { name: "" })).status).toBe(400);
    expect(c.presence.calls.length).toBe(calls);
  });

  it("is for the local owner only: tokens get 403", async () => {
    const c = await boot();
    const tok = createToken(c.cfg, "jarvis-legion", "full");
    saveConfig(c.cfg);
    expect((await rest(c.base, "/v1/approvals/phones/pair", tok, { name: "x" })).status).toBe(403);
    expect((await rest(c.base, "/v1/approvals/phones", tok)).status).toBe(403);
    expect((await rest(c.base, "/v1/approvals/phones/revoke", tok, { name: "x" })).status).toBe(403);
    expect(c.presence.calls).toHaveLength(0);
  });
});

describe("list and revoke", () => {
  it("lists phones without public keys, and revoking one removes it and closes the listener when none are left", async () => {
    const c = await boot();
    const phone = await pair(c, "iphone");
    const l = await rest(c.base, "/v1/approvals/phones", c.cfg.secret);
    expect(l.body).toMatchObject({ ok: true, publicName: RP, phones: [{ name: "iphone", backupEligible: true }] });
    expect(JSON.stringify(l.body)).not.toContain(readApprovalsConfig().phones[0].publicKey);
    expect(c.seam.up).toBe(true);
    const r = await rest(c.base, "/v1/approvals/phones/revoke", c.cfg.secret, { name: "iphone" });
    expect(r.status).toBe(200);
    expect(readApprovalsConfig().phones).toEqual([]);
    await until(() => !c.seam.up);
    expect((await rest(c.base, "/v1/approvals/phones/revoke", c.cfg.secret, { name: "iphone" })).status).toBe(404);
    expect(phone.id).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
describe("the approvals listener", () => {
  it("is not bound while no phone is paired", async () => {
    const c = await boot();
    expect(c.seam.starts).toBe(0);
  });
  it("accepts only Host: <publicName>", async () => {
    const { c } = await signedIn();
    expect((await c.pub("GET", "/approve", { host: "127.0.0.1:47617" })).status).toBe(403);
    expect((await c.pub("GET", "/approve", { host: "100.92.185.37" })).status).toBe(403);
    expect((await c.pub("GET", "/approve", { host: `${RP}.evil.com` })).status).toBe(403);
    expect((await c.pub("GET", "/approve")).status).toBe(200);
  });
  it("API calls need the x-tabagent-approve header and, on POST, Origin https://<publicName>", async () => {
    const { c, cookie } = await signedIn();
    expect((await c.pub("GET", "/approve/prompts", { cookie, header: false })).status).toBe(403);
    expect((await c.pub("POST", "/approve/challenge", { cookie, body: { promptId: "a", answer: "once" }, origin: "https://evil.example" })).status).toBe(403);
    expect((await c.pub("POST", "/approve/challenge", { cookie, body: { promptId: "a", answer: "once" }, origin: null })).status).toBe(403);
  });
  it("serves nothing else: no /v1, no /mcp, no /ext, no phone-link routes", async () => {
    const { c } = await signedIn();
    for (const p of ["/v1/health", "/v1/approvals", "/mcp", "/ext", "/handoff/0123456789abcdef0123456789abcdef", "/approve/0123456789abcdef0123456789abcdef/prompts"]) {
      expect((await c.pub("GET", p)).status).toBe(404);
    }
  });
});

describe("page session", () => {
  it("a login assertion gives a 5-minute HttpOnly, Secure, SameSite=Strict cookie", async () => {
    const c = await boot();
    const phone = await pair(c);
    const { r, setCookie } = await login(c, phone);
    expect(r.status).toBe(204);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/Secure/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\/approve/);
    expect(setCookie).toMatch(/Max-Age=300/);
  });
  it("login without UV, or with a bad signature, gives no session", async () => {
    const c = await boot();
    const phone = await pair(c);
    expect((await login(c, phone, { uv: false })).r.status).toBe(403);
    expect((await login(c, phone, { badSignature: true })).r.status).toBe(403);
  });
  it("lists prompts with a session, and nothing without one", async () => {
    const { c, cookie } = await signedIn();
    const r = await c.pub("GET", "/approve/prompts", { cookie });
    expect(r.status).toBe(200);
    expect(r.json.prompts.map((p: MirroredPrompt) => p.promptId)).toEqual(["a"]);
    expect((await c.pub("GET", "/approve/prompts")).status).toBe(401);
    expect((await c.pub("GET", "/approve/prompts", { cookie: "tabagent_phone=forged" })).status).toBe(401);
  });
  it("an ended session says why: expired, revoked, or unknown to the machine", async () => {
    const { c, cookie } = await signedIn();
    const none = await c.pub("GET", "/approve/prompts");
    expect(none.json).toMatchObject({ reason: "none" });
    const unknown = await c.pub("GET", "/approve/prompts", { cookie: "tabagent_phone=" + "B".repeat(43) });
    expect(unknown.json.reason).toBe("unknown");
    expect(unknown.json.error.message).toMatch(/restarted/);
    await rest(c.base, "/v1/approvals/phones/revoke", c.cfg.secret, { name: "iphone" });
    expect(c.d.approvals.paired.session(cookie.split("=")[1])).toMatchObject({ ended: "revoked" });
  });
  it("an expired session says so", async () => {
    const { c, cookie } = await signedIn({ sessionMs: 100 });
    await new Promise((r) => setTimeout(r, 200));
    const r = await c.pub("GET", "/approve/prompts", { cookie });
    expect(r.status).toBe(401);
    expect(r.json.reason).toBe("expired");
    expect(r.json.error.message).toMatch(/5-minute|session ended/i);
  });
  it("a revoked phone trying to sign in is told it is no longer paired", async () => {
    const c = await boot();
    const a = await pair(c, "iphone");
    await pair(c, "ipad", new FakePhone({ rpId: RP }));
    await rest(c.base, "/v1/approvals/phones/revoke", c.cfg.secret, { name: "iphone" });
    const { r } = await login(c, a);
    expect(r.status).toBe(403);
    expect(r.json.error.message).toMatch(/no longer paired/);
  });
  it("a session alone cannot answer", async () => {
    const { c, cookie } = await signedIn();
    const r = await c.pub("POST", "/approve/answer", { cookie, body: { promptId: "a", answer: "once" } });
    expect(r.status).toBe(403);
    expect(c.answersSent()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe("login nonces cannot be flooded", () => {
  it("1,000 login-options calls break neither a login nor an answer in flight", async () => {
    const { c, phone, cookie } = await signedIn();
    const pendingLogin = await c.pub("POST", "/approve/login/options");
    const pendingAnswer = await nonceFor(c, cookie, "a", "once");
    for (let i = 0; i < 1000; i += 50) await Promise.all(Array.from({ length: 50 }, () => c.pub("POST", "/approve/login/options")));
    const st = c.d.approvals.paired.stateSize();
    expect(st.answer).toBe(1);
    expect(st.spent).toBeLessThanOrEqual(1);
    const l = await c.pub("POST", "/approve/login", { body: phone.assert(pendingLogin.json.publicKey.challenge) });
    expect(l.status).toBe(204);
    const a = await c.pub("POST", "/approve/answer", { body: answerBody(phone, pendingAnswer.json.publicKey.challenge, "a", "once") });
    expect(a.status).toBe(200);
  });
  it("a login assertion works once", async () => {
    const c = await boot();
    const phone = await pair(c);
    const o = await c.pub("POST", "/approve/login/options");
    const body = phone.assert(o.json.publicKey.challenge);
    expect((await c.pub("POST", "/approve/login", { body })).status).toBe(204);
    expect((await c.pub("POST", "/approve/login", { body })).status).toBe(403);
  });
  it("a forged or expired login challenge is refused", async () => {
    const c = await boot({ loginTtlMs: 100 });
    const phone = await pair(c);
    expect((await c.pub("POST", "/approve/login", { body: phone.assert("C".repeat(55)) })).status).toBe(403);
    const o = await c.pub("POST", "/approve/login/options");
    await new Promise((r) => setTimeout(r, 200));
    expect((await c.pub("POST", "/approve/login", { body: phone.assert(o.json.publicKey.challenge) })).status).toBe(403);
  });
});

describe("answering with a passkey", () => {
  it("a valid assertion over the nonce answers through submit() on channel passkey", async () => {
    const { c, phone, cookie } = await signedIn();
    const n = await nonceFor(c, cookie, "a", "once");
    expect(n.status).toBe(200);
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once") });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, outcome: "applied", channel: "passkey" });
    expect(c.answersSent()).toEqual([expect.objectContaining({ promptId: "a", answer: "once", channel: "passkey" })]);
    const a = c.audit().find((e) => e.event === "approval.answer");
    expect(a.data).toMatchObject({ channel: "passkey", promptId: "a", answer: "once", outcome: "applied", phone: "iphone" });
    expect(a.data.credentialId).toBe(phone.id.slice(0, 8));
  });

  it("the nonce lives min(60 s, time left on the prompt)", async () => {
    const { c, cookie } = await signedIn({ prompts: [P("long"), P("short", { expires: Date.now() + 10_000 })] });
    const long = await nonceFor(c, cookie, "long", "once");
    const short = await nonceFor(c, cookie, "short", "once");
    expect(long.json.expiresAt - Date.now()).toBeGreaterThan(55_000);
    expect(long.json.expiresAt - Date.now()).toBeLessThanOrEqual(60_000);
    expect(short.json.expiresAt).toBeLessThanOrEqual(P("short").expires);
    expect(short.json.expiresAt - Date.now()).toBeLessThanOrEqual(10_000);
  });

  it("asks the phone for user verification on the nonce, allowing only paired credentials", async () => {
    const { c, phone, cookie } = await signedIn();
    const n = await nonceFor(c, cookie, "a", "deny");
    expect(n.json.publicKey).toMatchObject({ rpId: RP, userVerification: "required", allowCredentials: [{ type: "public-key", id: phone.id }] });
  });

  it("a replayed answer is refused with already answered, and nothing is sent twice", async () => {
    const { c, phone, cookie } = await signedIn();
    const n = await nonceFor(c, cookie, "a", "once");
    const body = answerBody(phone, n.json.publicKey.challenge, "a", "once");
    expect((await c.pub("POST", "/approve/answer", { body })).status).toBe(200);
    const again = await c.pub("POST", "/approve/answer", { body });
    expect(again.status).toBe(409);
    expect(again.json.outcome).toBe("already_answered");
    expect(c.answersSent()).toHaveLength(1);
  });

  it.each([
    ["another prompt", "b", "once"],
    ["another answer", "a", "deny"],
  ])("a nonce bound to (a, once) cannot answer %s", async (_n, promptId, answer) => {
    const { c, phone, cookie } = await signedIn({ prompts: [P("a"), P("b")] });
    const n = await nonceFor(c, cookie, "a", "once");
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, promptId, answer) });
    expect(r.status).toBe(403);
    expect(r.json.outcome).toBe("presence_failed");
    expect(c.answersSent()).toHaveLength(0);
  });

  it.each([
    ["missing user verification", { uv: false }],
    ["a bad signature", { badSignature: true }],
    ["another key", { otherKey: true }],
    ["the wrong origin", { origin: "http://100.92.185.37:47617" }],
    ["the wrong RP ID", { rpId: "legion.tailfdbc7f.ts.net" }],
  ] as [string, Tamper][])("rejects an assertion with %s", async (_n, t) => {
    const { c, phone, cookie } = await signedIn();
    const n = await nonceFor(c, cookie, "a", "once");
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once", t) });
    expect(r.status).toBe(403);
    expect(r.json.outcome).toBe("presence_failed");
    expect(c.answersSent()).toHaveLength(0);
  });

  it("uses the nonce up before any check: a failed attempt burns it, so a good signature afterwards is refused", async () => {
    const { c, phone, cookie } = await signedIn();
    const n = await nonceFor(c, cookie, "a", "once");
    expect((await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once", { badSignature: true }) })).status).toBe(403);
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once") });
    expect(r.json.ok).toBe(false);
    expect(c.answersSent()).toHaveLength(0);
  });

  it("an answer from a revoked phone is refused, and its session ends", async () => {
    const { c, phone, cookie } = await signedIn();
    const n = await nonceFor(c, cookie, "a", "once");
    await rest(c.base, "/v1/approvals/phones/revoke", c.cfg.secret, { name: "iphone" });
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once") }).catch(() => ({ status: 0, json: null }));
    expect(r.status === 0 || r.status === 403).toBe(true);
    expect(c.answersSent()).toHaveLength(0);
  });

  it("a revoked phone cannot answer even while another phone keeps the listener up", async () => {
    const c = await boot();
    const a = await pair(c, "iphone");
    await pair(c, "ipad", new FakePhone({ rpId: RP }));
    const { cookie } = await login(c, a);
    const n = await nonceFor(c, cookie, "a", "once");
    await rest(c.base, "/v1/approvals/phones/revoke", c.cfg.secret, { name: "iphone" });
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(a, n.json.publicKey.challenge, "a", "once") });
    expect(r.status).toBe(403);
    expect((await c.pub("GET", "/approve/prompts", { cookie })).status).toBe(401);
    expect(c.answersSent()).toHaveLength(0);
  });

  it("a late answer (nonce past its TTL) returns expired", async () => {
    const { c, phone, cookie } = await signedIn({ prompts: [P("a", { expires: Date.now() + 1_000 })] });
    const n = await nonceFor(c, cookie, "a", "once");
    await new Promise((r) => setTimeout(r, 1_100));
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once") });
    expect(r.status).toBe(410);
    expect(r.json.outcome).toBe("expired");
    expect(c.answersSent()).toHaveLength(0);
  });

  it("first answer wins: after the panel answered, the phone gets already answered", async () => {
    const { c, phone, cookie } = await signedIn();
    c.answered.set("a", "panel");
    const n = await nonceFor(c, cookie, "a", "once");
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once") });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ ok: false, outcome: "already_answered", by: "panel" });
  });

  it("a counting authenticator's signCount is stored and must keep going up", async () => {
    const c = await boot();
    const phone = await pair(c, "key", new FakePhone({ rpId: RP, counting: true }));
    const { cookie } = await login(c, phone);
    expect(readApprovalsConfig().phones[0].signCount).toBe(1);
    const n = await nonceFor(c, cookie, "a", "once");
    const r = await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "once", { signCount: 1 }) });
    expect(r.status).toBe(403);
    expect(c.answersSent()).toHaveLength(0);
  });

  it("works with an RS256 key", async () => {
    const c = await boot();
    const phone = await pair(c, "rsa", new FakePhone({ rpId: RP, alg: "RS256" }));
    const { cookie } = await login(c, phone);
    const n = await nonceFor(c, cookie, "a", "deny");
    expect((await c.pub("POST", "/approve/answer", { body: answerBody(phone, n.json.publicKey.challenge, "a", "deny") })).status).toBe(200);
  });

  it("the nonce needs a page session", async () => {
    const { c } = await signedIn();
    expect((await nonceFor(c, "", "a", "once")).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
describe("Stop TabAgent from the phone", () => {
  it("kills only with a valid assertion over a stop nonce", async () => {
    const { c, phone, cookie } = await signedIn();
    const n = await c.pub("POST", "/approve/stop/challenge", { cookie });
    expect(n.status).toBe(200);
    const bad = await c.pub("POST", "/approve/stop", { body: { credentialId: phone.id, assertion: phone.assert(n.json.publicKey.challenge, { badSignature: true }) } });
    expect(bad.status).toBe(403);
    expect(c.kills()).toHaveLength(0);
    const n2 = await c.pub("POST", "/approve/stop/challenge", { cookie });
    const ok = await c.pub("POST", "/approve/stop", { body: { credentialId: phone.id, assertion: phone.assert(n2.json.publicKey.challenge) } });
    expect(ok.status).toBe(200);
    expect(c.kills()).toHaveLength(1);
    expect(c.audit().some((e) => e.event === "approval.stop" && e.data.phone === "iphone" && e.data.outcome === "ok")).toBe(true);
  });
  it("a session alone, or an answer nonce, cannot stop", async () => {
    const { c, phone, cookie } = await signedIn();
    expect((await c.pub("POST", "/approve/stop", { cookie, body: {} })).status).toBe(403);
    const n = await nonceFor(c, cookie, "a", "once");
    expect((await c.pub("POST", "/approve/stop", { body: { credentialId: phone.id, assertion: phone.assert(n.json.publicKey.challenge) } })).status).toBe(403);
    expect(c.kills()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
describe("notifications", () => {
  it("posts once per new prompt to approvals.notify, in the documented form", async () => {
    const c = await boot();
    await pair(c);
    await c.sync([P("a"), P("b", { tool: "act.click", origin: "https://shop.example", expires: Date.now() + 90_000 })]);
    await until(() => c.posts.length === 1);
    await c.sync([P("a"), P("b", { tool: "act.click", origin: "https://shop.example", expires: Date.now() + 90_000 })]);
    await new Promise((r) => setTimeout(r, 50));
    expect(c.posts).toHaveLength(1);
    expect(c.posts[0].url).toBe("https://discord.com/api/webhooks/1/hook-secret");
    expect(c.posts[0].body.content).toMatch(new RegExp(`^TabAgent on Mac mini: act\\.click on https://shop\\.example\\. (89|90)s left\\. https://${RP.replace(/\./g, "\\.")}/approve$`));
    expect(c.posts[0].body.allowed_mentions).toEqual({ parse: [] });
  });

  it("does not post without a paired phone or without approvals.notify", async () => {
    const c = await boot();
    await c.sync([P("a"), P("b")]);
    const d = await boot({ notify: null });
    await pair(d);
    await d.sync([P("a"), P("b")]);
    await new Promise((r) => setTimeout(r, 50));
    expect(c.posts).toHaveLength(0);
    expect(d.posts).toHaveLength(0);
  });

  it("a failed post is audited and changes nothing else", async () => {
    const c = await boot({ failNotify: true });
    const phone = await pair(c);
    await c.sync([P("a"), P("b")]);
    await until(() => c.audit().some((e) => e.event === "approval.notify" && e.data.outcome === "failed"));
    const ev = c.audit().find((e) => e.event === "approval.notify");
    expect(JSON.stringify(ev)).not.toContain("hook-secret");
    const { cookie } = await login(c, phone);
    expect((await c.pub("GET", "/approve/prompts", { cookie })).json.prompts).toHaveLength(2);
  });

  it("the payload never carries a token, cookie, secret, pairing URL, nonce or one-time link", async () => {
    const c = await boot({ handoffRemote: true });
    const token = createToken(c.cfg, "jarvis-legion", "act");
    saveConfig(c.cfg);
    const phone = await pair(c);
    const { cookie } = await login(c, phone);
    const pending = await startPairing(c, "ipad");
    const nonce = (await nonceFor(c, cookie, "a", "once")).json.publicKey.challenge;
    const link = await rest(c.base, "/v1/approvals/phone", c.cfg.secret, {});
    expect(link.status).toBe(200);
    const linkUrl = new URL(link.body.url);
    await c.sync([P("a"), P("z")]);
    await until(() => c.posts.length === 1);
    const s = JSON.stringify(c.posts[0].body);
    const secrets = [c.cfg.secret, token, cookie.split("=")[1], pending.url, pending.path.split("/").pop()!, nonce, link.body.url, linkUrl.searchParams.get("t")!, linkUrl.pathname.split("/").pop()!];
    for (const x of secrets) {
      expect(x.length).toBeGreaterThan(8);
      expect(s).not.toContain(x);
    }
    expect(Object.keys(c.posts[0].body).sort()).toEqual(["allowed_mentions", "content"]);
    const urls = c.posts[0].body.content.match(/https?:\/\/\S+/g);
    expect(urls).toEqual(["https://z.example.", `https://${RP}/approve`]);
  });
});

describe("production adapters", () => {
  it("startPublicListener binds 127.0.0.1 only (tailscale serve publishes it) and refuses upgrades", async () => {
    const { startPublicListener } = await import("../src/approvals/public");
    const l = await startPublicListener((_req, res) => res.end("ok"), 0);
    try {
      const r = await http(l.port, "GET", "/approve");
      expect(r.text).toBe("ok");
      const up = await new Promise<string>((resolve) => {
        const q = request({ host: "127.0.0.1", port: l.port, path: "/", headers: { connection: "Upgrade", upgrade: "websocket" } });
        q.on("upgrade", () => resolve("upgraded"));
        q.on("error", () => resolve("refused"));
        q.on("response", () => resolve("response"));
        q.end();
      });
      expect(up).not.toBe("upgraded");
    } finally {
      await l.close();
    }
  });
  it("postNotify sends the JSON body and fails on a non-2xx answer", async () => {
    const { postNotify } = await import("../src/approvals/notify");
    const got: string[] = [];
    let status = 204;
    const srv = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        got.push(`${req.method} ${req.headers["content-type"]} ${b}`);
        res.statusCode = status;
        res.end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}/hook`;
    try {
      await postNotify(url, { content: "hi" });
      expect(got).toEqual(['POST application/json {"content":"hi"}']);
      status = 500;
      await expect(postNotify(url, { content: "x" })).rejects.toThrow(/500/);
    } finally {
      srv.close();
    }
  });
});
