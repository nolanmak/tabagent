// Stage 0a (paired-phone approvals): WebAuthn verification with node:crypto only. Real ES256 and RS256
// key pairs build the authenticator data, clientDataJSON and signatures by hand (passkey-fakes.ts), so
// every check below runs against the bytes a browser would send.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseAuthData, signCountOk, verifyAssertion, verifyRegistration } from "../src/approvals/webauthn";
import { b64u, FakePhone, FLAG } from "./passkey-fakes";

const RP = "nols-mac-mini.tailfdbc7f.ts.net";
const ORIGIN = `https://${RP}`;
const want = (challenge: string) => ({ challenge, origin: ORIGIN, rpId: RP });
const chal = () => b64u(randomBytes(32));

describe("parseAuthData", () => {
  it("reads the rp id hash, flags, sign count and (with AT) the credential id", () => {
    const p = new FakePhone({ rpId: RP });
    const r = p.register(chal());
    const a = parseAuthData(Buffer.from(r.authenticatorData, "base64url"))!;
    expect(a.up && a.uv && a.be && a.at).toBe(true);
    expect(a.signCount).toBe(0);
    expect(a.credentialId?.equals(p.credentialId)).toBe(true);
  });
  it("rejects data shorter than 37 bytes or an AT flag without credential data", () => {
    expect(parseAuthData(Buffer.alloc(36))).toBeNull();
    const short = Buffer.alloc(37);
    short[32] = FLAG.AT;
    expect(parseAuthData(short)).toBeNull();
  });
});

describe.each(["ES256", "RS256"] as const)("registration (%s)", (alg) => {
  it("accepts a fresh platform credential with user verification and records backupEligible", () => {
    const p = new FakePhone({ rpId: RP, alg });
    const c = chal();
    const r = verifyRegistration(p.register(c), want(c));
    expect(r).toMatchObject({ ok: true, credentialId: p.id, publicKey: b64u(p.spki), signCount: 0, backupEligible: true });
  });
  it("records backupEligible false for a device-bound key", () => {
    const p = new FakePhone({ rpId: RP, alg });
    const c = chal();
    expect(verifyRegistration(p.register(c, { be: false }), want(c))).toMatchObject({ ok: true, backupEligible: false });
  });
  it.each([
    ["challenge", (p: FakePhone, _c: string) => p.register(chal()), "challenge"],
    ["origin", (p: FakePhone, c: string) => p.register(c, { origin: "https://evil.ts.net" }), "origin"],
    ["rp id", (p: FakePhone, c: string) => p.register(c, { rpId: "evil.ts.net" }), "rp_id"],
    ["type", (p: FakePhone, c: string) => p.register(c, { type: "webauthn.get" }), "type"],
    ["no user verification", (p: FakePhone, c: string) => p.register(c, { uv: false }), "user_verification"],
    ["no user presence", (p: FakePhone, c: string) => p.register(c, { up: false }), "user_present"],
    ["cross-origin", (p: FakePhone, c: string) => p.register(c, { crossOrigin: true }), "origin"],
  ])("rejects a wrong %s", (_n, make, reason) => {
    const p = new FakePhone({ rpId: RP, alg });
    const c = chal();
    expect(verifyRegistration(make(p, c), want(c))).toEqual({ ok: false, reason });
  });
  it("rejects a credential id that differs from the one in the authenticator data", () => {
    const p = new FakePhone({ rpId: RP, alg });
    const c = chal();
    expect(verifyRegistration({ ...p.register(c), id: b64u(randomBytes(16)) }, want(c))).toEqual({ ok: false, reason: "credential" });
  });
  it("rejects a key that does not match the claimed algorithm, and unsupported algorithms", () => {
    const p = new FakePhone({ rpId: RP, alg });
    const c = chal();
    const r = p.register(c);
    expect(verifyRegistration({ ...r, publicKeyAlgorithm: alg === "ES256" ? -257 : -7 }, want(c))).toEqual({ ok: false, reason: "algorithm" });
    expect(verifyRegistration({ ...r, publicKeyAlgorithm: -8 }, want(c))).toEqual({ ok: false, reason: "algorithm" });
    expect(verifyRegistration({ ...r, publicKey: b64u("not a key") }, want(c))).toEqual({ ok: false, reason: "algorithm" });
  });
  it("rejects malformed input without throwing", () => {
    const c = chal();
    for (const bad of [null, 5, "x", {}, { id: "a", clientDataJSON: "!!", authenticatorData: "", publicKey: "", publicKeyAlgorithm: -7 }]) {
      expect(verifyRegistration(bad, want(c))).toEqual({ ok: false, reason: "malformed" });
    }
  });
});

describe.each(["ES256", "RS256"] as const)("assertion (%s)", (alg) => {
  const setup = (counting = false) => {
    const p = new FakePhone({ rpId: RP, alg, counting });
    const c = chal();
    const stored = { publicKey: b64u(p.spki), signCount: 0 };
    return { p, c, check: (a: unknown, s = stored) => verifyAssertion(a, { ...want(c), ...s }) };
  };
  it("accepts a signature by the stored key with UV", () => {
    const { p, c, check } = setup();
    expect(check(p.assert(c))).toEqual({ ok: true, signCount: 0 });
  });
  it.each([
    ["bad signature", { badSignature: true }, "signature"],
    ["other key", { otherKey: true }, "signature"],
    ["no UV", { uv: false }, "user_verification"],
    ["no UP", { up: false }, "user_present"],
    ["wrong origin", { origin: "http://100.92.185.37:47617" }, "origin"],
    ["wrong rp id hash", { rpId: "legion.tailfdbc7f.ts.net" }, "rp_id"],
    ["wrong type", { type: "webauthn.create" }, "type"],
    ["cross-origin iframe", { crossOrigin: true }, "origin"],
  ])("rejects %s", (_n, t, reason) => {
    const { p, c, check } = setup();
    expect(check(p.assert(c, t))).toEqual({ ok: false, reason });
  });
  it("rejects an assertion over another challenge", () => {
    const { p, check } = setup();
    expect(check(p.assert(chal()))).toEqual({ ok: false, reason: "challenge" });
  });
  it("a counting authenticator must go up; a backwards or equal count is rejected (cloned key)", () => {
    const { p, c, check } = setup(true);
    const a = p.assert(c);
    expect(check(a, { publicKey: b64u(p.spki), signCount: 0 })).toEqual({ ok: true, signCount: 1 });
    expect(check(a, { publicKey: b64u(p.spki), signCount: 1 })).toEqual({ ok: false, reason: "sign_count" });
    expect(check(a, { publicKey: b64u(p.spki), signCount: 5 })).toEqual({ ok: false, reason: "sign_count" });
  });
  it("rejects malformed input without throwing", () => {
    const { p, c, check } = setup();
    const a = p.assert(c);
    for (const bad of [null, "x", {}, { ...a, signature: 5 }, { ...a, authenticatorData: b64u("short") }, { ...a, clientDataJSON: b64u("{not json") }]) {
      expect(check(bad)).toMatchObject({ ok: false });
    }
  });
});

describe("signCountOk (WebAuthn §6.1.1)", () => {
  it("accepts an increase, and 0 → 0 (Apple passkeys never count; the single-use challenge stops replays)", () => {
    expect(signCountOk(0, 1)).toBe(true);
    expect(signCountOk(7, 8)).toBe(true);
    expect(signCountOk(0, 0)).toBe(true);
  });
  it("rejects equal or lower non-zero counts, and a counter that drops to 0", () => {
    expect(signCountOk(5, 5)).toBe(false);
    expect(signCountOk(5, 4)).toBe(false);
    expect(signCountOk(5, 0)).toBe(false);
  });
});

describe("PairedPhones nonces", () => {
  it("a flood of login nonces (no session needed) never pushes out an answer nonce", async () => {
    const { PairedPhones } = await import("../src/approvals/paired");
    const p = new FakePhone({ rpId: RP });
    let phones = [{ name: "iphone", credentialId: p.id, publicKey: b64u(p.spki), signCount: 0, rpId: RP, backupEligible: true, createdAt: "2026-12-14T00:00:00.000Z" }];
    const pp = new PairedPhones({
      config: () => ({ publicName: RP, notify: null, machineLabel: "Mac mini", phones }),
      write: (change) => {
        phones = change({ publicName: RP, notify: null, machineLabel: null, phones }).phones;
        return { publicName: RP, notify: null, machineLabel: "Mac mini", phones };
      },
    });
    const n = pp.issue("answer", "a|once")!;
    for (let i = 0; i < 300; i++) pp.issue("login", "login");
    expect(pp.verify("answer", "a|once", p.id, p.assert(n.publicKey.challenge as string))).toMatchObject({ ok: true });
  });
  it("login nonces keep no state until one is used; expired answer nonces are dropped at once", async () => {
    const { PairedPhones } = await import("../src/approvals/paired");
    const p = new FakePhone({ rpId: RP });
    let now = 1_000_000;
    const phones = [{ name: "iphone", credentialId: p.id, publicKey: b64u(p.spki), signCount: 0, rpId: RP, backupEligible: true, createdAt: "2026-12-14T00:00:00.000Z" }];
    const pp = new PairedPhones({ now: () => now, config: () => ({ publicName: RP, notify: null, machineLabel: "m", phones }), write: () => ({ publicName: RP, notify: null, machineLabel: "m", phones }) });
    for (let i = 0; i < 10_000; i++) pp.issue("login", "login");
    expect(pp.stateSize()).toMatchObject({ answer: 0, stop: 0, spent: 0 });
    const n = pp.issue("answer", "a|once", 1_000)!;
    expect(pp.stateSize().answer).toBe(1);
    now += 1_001;
    pp.issue("login", "login");
    expect(pp.stateSize().answer).toBe(0);
    expect(pp.verify("answer", "a|once", p.id, p.assert(n.publicKey.challenge as string))).toMatchObject({ ok: false, outcome: "expired" });
  });
});
