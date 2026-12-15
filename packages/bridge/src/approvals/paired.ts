// Stage 0a: paired-phone state in bridge memory. Pairing tickets, WebAuthn challenges and page sessions live
// here; the phones themselves live in config.json (approvals/phones.ts) and are re-read on every check, so a
// revoke applies at once.
//
//   ticket   one-time pairing URL, 10 minutes, handed out only after the pair-phone presence check. The phone
//            finishes, both sides show a code derived from the ticket and the credential id, and the phone is
//            stored only after the owner types y at the machine (confirmPairing). One finisher per ticket.
//   login    challenge for the page session. Stateless: an HMAC over the purpose, expiry and random bytes,
//            so requesting one (no session needed) costs the bridge no memory. Only a login that verified
//            is remembered, until its challenge expires, so the assertion cannot be replayed.
//   answer   nonce bound to (promptId, answer), TTL min(60 s, time left on the prompt); needs a page session
//   stop     nonce for the Stop TabAgent button (60 s); needs a page session
//
// Answer and stop nonces live in their own pools, which login traffic never touches. Every challenge carries
// its own expiry under the MAC, so expired ones are dropped at once and still read as "expired". verify()
// uses an answer or stop nonce up before it checks anything, so one nonce is worth one attempt.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readApprovalsConfig, writeApprovalsConfig, type ApprovalsConfig, type PairedPhone, type StoredApprovals } from "./phones";
import { challengeOf, verifyAssertion, verifyRegistration, ALG_ES256, ALG_RS256, type WebAuthnFailure } from "./webauthn";

export const PAIRING_TTL_MS = 10 * 60_000;
export const CONFIRM_TTL_MS = 2 * 60_000;
export const SESSION_TTL_MS = 5 * 60_000;
export const NONCE_MAX_MS = 60_000;
/** Answer and stop nonces need a session, so only the owner fills these pools; the cap is a backstop. */
const POOL_MAX = 100;
/** Spent challenges are kept only until they expire (at most 60 s). */
const SPENT_MAX = 2_000;
/** Ended tickets and sessions are remembered this long, so the phone page can say what happened. */
const TOMBSTONE_MS = 60 * 60_000;
const TOMBSTONE_MAX = 200;
/** After a pairing ends, the listener stays up this long so the phone page can read the outcome. */
const ENDED_GRACE_MS = 30_000;

export type NoncePurpose = "login" | "answer" | "stop";
const PURPOSE_BYTE: Record<NoncePurpose, number> = { login: 1, answer: 2, stop: 3 };

export type VerifyFail =
  | { ok: false; outcome: "expired"; reason: "expired" }
  | { ok: false; outcome: "spent"; reason: "replayed"; answered: boolean }
  | { ok: false; outcome: "invalid"; reason: WebAuthnFailure | "unknown" | "mismatch" | "no_phone" | "rp_changed" | "not_configured" | "busy" };

export type PairState = "open" | "finished" | "paired" | "refused" | "expired" | "failed";
export type SessionEnd = "none" | "expired" | "revoked" | "rp_changed" | "unknown";

export interface PairedPhonesOpts {
  now?: () => number;
  config?: () => ApprovalsConfig;
  write?: (change: (a: StoredApprovals) => StoredApprovals) => ApprovalsConfig;
  /** Tests: shorter timings. */
  pairingMs?: number;
  confirmMs?: number;
  sessionMs?: number;
  loginTtlMs?: number;
}

interface Ticket {
  id: string;
  name: string;
  expiresAt: number;
  challenge: string | null;
  userId: string;
  state: PairState;
  pending?: PairedPhone;
  code?: string;
  confirmBy?: number;
  endedAt?: number;
}

const rand = (n = 32) => randomBytes(n).toString("base64url");
export const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
const PAIRING_ID_RE = /^[0-9a-f]{32}$/;

/** The code both the phone page and the CLI show: 6 digits from HMAC(ticket, credentialId). */
export function confirmCode(ticket: string, credentialId: string): string {
  const n = createHmac("sha256", ticket).update(`tabagent-pair-v1|${credentialId}`).digest().readUInt32BE(0) % 1_000_000;
  const s = String(n).padStart(6, "0");
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

export class PairedPhones {
  private tickets = new Map<string, Ticket>();
  private pools: Record<"answer" | "stop", Map<string, { binding: string; expiresAt: number }>> = { answer: new Map(), stop: new Map() };
  private spent = new Map<string, { expiresAt: number; answered: boolean }>();
  private sessions = new Map<string, { credentialId: string; expiresAt: number }>();
  private ended = new Map<string, { reason: SessionEnd; at: number }>();
  /** Signs challenges; lives in memory only, so a restart invalidates every outstanding challenge. */
  private key = randomBytes(32);
  private now: () => number;
  readonly config: () => ApprovalsConfig;
  private write: (change: (a: StoredApprovals) => StoredApprovals) => ApprovalsConfig;
  private t: { pairingMs: number; confirmMs: number; sessionMs: number; loginTtlMs: number };

  constructor(o: PairedPhonesOpts = {}) {
    this.now = o.now ?? Date.now;
    this.config = o.config ?? (() => readApprovalsConfig());
    this.write = o.write ?? ((c) => writeApprovalsConfig(c));
    this.t = { pairingMs: o.pairingMs ?? PAIRING_TTL_MS, confirmMs: o.confirmMs ?? CONFIRM_TTL_MS, sessionMs: o.sessionMs ?? SESSION_TTL_MS, loginTtlMs: o.loginTtlMs ?? NONCE_MAX_MS };
  }

  get sessionMs() {
    return this.t.sessionMs;
  }

  /** Tests: what the bridge holds. Login options must never grow it. */
  stateSize() {
    this.prune();
    return { answer: this.pools.answer.size, stop: this.pools.stop.size, spent: this.spent.size, sessions: this.sessions.size, tickets: this.tickets.size };
  }

  // -------------------------------------------------------------------------
  // Pairing
  // -------------------------------------------------------------------------
  /** The page listener must stay up: a pairing is open, waiting for confirmation, or just ended. */
  pairingLive(): boolean {
    this.prune();
    const t = this.now();
    // A pairing that ended without a phone keeps the page up briefly, so the phone can read why.
    for (const k of this.tickets.values()) if (k.state === "open" || k.state === "finished" || (k.state !== "paired" && k.endedAt !== undefined && t - k.endedAt < ENDED_GRACE_MS)) return true;
    return false;
  }

  newTicket(name: string): { ticket: string; pairingId: string; expiresAt: number } {
    this.prune();
    const ticket = rand();
    const id = randomBytes(16).toString("hex");
    const expiresAt = this.now() + this.t.pairingMs;
    this.tickets.set(ticket, { id, name, expiresAt, challenge: null, userId: rand(16), state: "open" });
    return { ticket, pairingId: id, expiresAt };
  }

  /** Move a ticket on when its time is up. */
  private age(t: Ticket) {
    const now = this.now();
    if ((t.state === "open" && now > t.expiresAt) || (t.state === "finished" && now > (t.confirmBy ?? 0))) this.end(t, "expired");
  }

  private end(t: Ticket, state: PairState) {
    t.state = state;
    t.endedAt = this.now();
    delete t.pending;
    t.challenge = null;
  }

  private ticket(ticket: string): Ticket | undefined {
    const t = TICKET_RE.test(ticket) ? this.tickets.get(ticket) : undefined;
    if (t) this.age(t);
    return t;
  }

  ticketValid(ticket: string): boolean {
    return this.ticket(ticket)?.state === "open";
  }

  /** For the phone page: what happened to this link (undefined: the bridge never issued it, or restarted). */
  ticketInfo(ticket: string): { state: PairState; name: string } | undefined {
    const t = this.ticket(ticket);
    return t ? { state: t.state, name: t.name } : undefined;
  }

  /** PublicKeyCredentialCreationOptions (binary fields base64url). Each call replaces the ticket's challenge. */
  registrationOptions(ticket: string): { ok: true; options: Record<string, unknown> } | { ok: false; state?: PairState } {
    const t = this.ticket(ticket);
    const cfg = this.config();
    if (!t || !cfg.publicName) return { ok: false };
    if (t.state !== "open") return { ok: false, state: t.state };
    t.challenge = rand();
    return {
      ok: true,
      options: {
        publicKey: {
          challenge: t.challenge,
          rp: { id: cfg.publicName, name: `TabAgent on ${cfg.machineLabel}` },
          user: { id: t.userId, name: `${t.name} (${cfg.machineLabel})`, displayName: t.name },
          pubKeyCredParams: [
            { type: "public-key", alg: ALG_ES256 },
            { type: "public-key", alg: ALG_RS256 },
          ],
          timeout: 120_000,
          attestation: "none",
          authenticatorSelection: { authenticatorAttachment: "platform", residentKey: "preferred", requireResidentKey: false, userVerification: "required" },
          excludeCredentials: cfg.phones.map((p) => ({ type: "public-key", id: p.credentialId })),
        },
      },
    };
  }

  /**
   * One finisher per ticket, one attempt: whatever the result, the ticket leaves "open". A verified
   * registration is held, not stored, until the owner confirms the code at the machine.
   */
  finishPairing(ticket: string, body: unknown): { ok: true; code: string; phone: PairedPhone } | { ok: false; status: number; reason: string; state?: PairState } {
    const t = this.ticket(ticket);
    if (!t) return { ok: false, status: 404, reason: "unknown" };
    if (t.state !== "open") return { ok: false, status: 409, reason: "used", state: t.state };
    const challenge = t.challenge;
    const cfg = this.config();
    if (!challenge || !cfg.publicName) {
      this.end(t, "failed");
      return { ok: false, status: 403, reason: "no_challenge" };
    }
    const r = verifyRegistration(body, { challenge, origin: `https://${cfg.publicName}`, rpId: cfg.publicName });
    if (!r.ok) {
      this.end(t, "failed");
      return { ok: false, status: 403, reason: r.reason };
    }
    if (cfg.phones.some((p) => p.credentialId === r.credentialId)) {
      this.end(t, "failed");
      return { ok: false, status: 409, reason: "already_paired" };
    }
    t.challenge = null;
    t.state = "finished";
    t.code = confirmCode(ticket, r.credentialId);
    t.confirmBy = this.now() + this.t.confirmMs;
    t.pending = { name: t.name, credentialId: r.credentialId, publicKey: r.publicKey, signCount: r.signCount, rpId: cfg.publicName, backupEligible: r.backupEligible, createdAt: new Date(this.now()).toISOString() };
    return { ok: true, code: t.code, phone: t.pending };
  }

  private byId(id: unknown): [string, Ticket] | undefined {
    if (typeof id !== "string" || !PAIRING_ID_RE.test(id)) return undefined;
    for (const e of this.tickets) if (e[1].id === id) return e;
    return undefined;
  }

  /** For the CLI waiting at the machine. */
  pairStatus(id: unknown): { state: PairState; name: string; expiresAt: number; code?: string; backupEligible?: boolean } | undefined {
    const e = this.byId(id);
    if (!e) return undefined;
    const t = e[1];
    this.age(t);
    return { state: t.state, name: t.name, expiresAt: t.state === "finished" ? t.confirmBy! : t.expiresAt, ...(t.state === "finished" ? { code: t.code, backupEligible: t.pending!.backupEligible } : {}) };
  }

  /** The owner's answer at the machine. Only "finished" pairings can be stored, and only with yes. */
  confirmPairing(id: unknown, yes: boolean): { ok: true; phone: PairedPhone } | { ok: false; state: PairState | "unknown"; reason?: string } {
    const e = this.byId(id);
    if (!e) return { ok: false, state: "unknown" };
    const t = e[1];
    this.age(t);
    if (t.state !== "finished" || !t.pending) return { ok: false, state: t.state };
    const phone = t.pending;
    if (!yes) {
      this.end(t, "refused");
      return { ok: false, state: "refused" };
    }
    const cfg = this.config();
    if (cfg.phones.some((p) => p.name === phone.name || p.credentialId === phone.credentialId) || cfg.publicName !== phone.rpId) {
      this.end(t, "failed");
      return { ok: false, state: "failed", reason: "conflict" };
    }
    this.write((a) => ({ ...a, phones: [...a.phones, phone] }));
    this.end(t, "paired");
    return { ok: true, phone };
  }

  // -------------------------------------------------------------------------
  // Challenges
  // -------------------------------------------------------------------------
  private mac(head: Buffer): Buffer {
    return createHmac("sha256", this.key).update(head).digest().subarray(0, 16);
  }

  /** purpose (1) | expiresAt ms (8) | random (16) | mac (16), base64url. */
  private encode(purpose: NoncePurpose, expiresAt: number): string {
    const head = Buffer.alloc(25);
    head[0] = PURPOSE_BYTE[purpose];
    head.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(expiresAt))), 1);
    randomBytes(16).copy(head, 9);
    return Buffer.concat([head, this.mac(head)]).toString("base64url");
  }

  private decode(challenge: string): { purpose: NoncePurpose; expiresAt: number } | null {
    if (challenge.length !== 55 || !/^[A-Za-z0-9_-]+$/.test(challenge)) return null;
    const b = Buffer.from(challenge, "base64url");
    if (b.length !== 41) return null;
    const head = b.subarray(0, 25);
    if (!timingSafeEqual(b.subarray(25), this.mac(head))) return null;
    const purpose = (Object.keys(PURPOSE_BYTE) as NoncePurpose[]).find((k) => PURPOSE_BYTE[k] === head[0]);
    return purpose ? { purpose, expiresAt: Number(head.readBigUInt64BE(1)) } : null;
  }

  /** PublicKeyCredentialRequestOptions for a fresh challenge. Login challenges keep no state. */
  issue(purpose: NoncePurpose, binding: string, ttlMs = NONCE_MAX_MS): { publicKey: Record<string, unknown>; expiresAt: number } | null {
    const cfg = this.config();
    if (!cfg.publicName || !cfg.phones.length) return null;
    this.prune();
    const ttl = purpose === "login" ? this.t.loginTtlMs : Math.max(0, Math.min(NONCE_MAX_MS, ttlMs));
    const expiresAt = this.now() + ttl;
    const challenge = this.encode(purpose, expiresAt);
    if (purpose !== "login") {
      const pool = this.pools[purpose];
      while (pool.size >= POOL_MAX) pool.delete(pool.keys().next().value!);
      pool.set(challenge, { binding, expiresAt });
    }
    return {
      expiresAt,
      publicKey: {
        challenge,
        rpId: cfg.publicName,
        timeout: Math.max(1_000, expiresAt - this.now()),
        userVerification: "required",
        allowCredentials: cfg.phones.filter((p) => p.rpId === cfg.publicName).map((p) => ({ type: "public-key", id: p.credentialId })),
      },
    };
  }

  /**
   * Check, in order: the challenge is ours (MAC), not spent, not expired, of this purpose. An answer or stop
   * nonce is then taken out of its pool and marked spent before anything else is checked. Then the binding,
   * that the credential belongs to a phone paired under today's name, and the WebAuthn rules (signature, UV,
   * RP ID hash, origin, sign count). A login challenge is marked spent only once its assertion verified:
   * a failed login burns nothing the owner holds. On success the stored sign count moves forward.
   */
  verify(purpose: NoncePurpose, binding: string, credentialId: unknown, assertion: unknown): { ok: true; phone: PairedPhone; nonce: string } | VerifyFail {
    const a = assertion as { clientDataJSON?: unknown } | null | undefined;
    const challenge = challengeOf(a && typeof a === "object" ? a.clientDataJSON : undefined);
    if (!challenge) return { ok: false, outcome: "invalid", reason: "malformed" };
    const d = this.decode(challenge);
    if (!d) return { ok: false, outcome: "invalid", reason: "unknown" };
    this.prune();
    const s = this.spent.get(challenge);
    if (s) return { ok: false, outcome: "spent", reason: "replayed", answered: s.answered };
    if (this.now() > d.expiresAt) return { ok: false, outcome: "expired", reason: "expired" };
    if (d.purpose !== purpose) return { ok: false, outcome: "invalid", reason: "mismatch" };
    if (d.purpose !== "login") {
      const pool = this.pools[d.purpose];
      const n = pool.get(challenge);
      if (!n) return { ok: false, outcome: "invalid", reason: "unknown" };
      pool.delete(challenge);
      this.markSpent(challenge, d.expiresAt);
      if (n.binding !== binding) return { ok: false, outcome: "invalid", reason: "mismatch" };
    }
    const cfg = this.config();
    if (!cfg.publicName) return { ok: false, outcome: "invalid", reason: "not_configured" };
    const phone = typeof credentialId === "string" ? cfg.phones.find((p) => p.credentialId === credentialId) : undefined;
    if (!phone) return { ok: false, outcome: "invalid", reason: "no_phone" };
    if (phone.rpId !== cfg.publicName) return { ok: false, outcome: "invalid", reason: "rp_changed" };
    const v = verifyAssertion(assertion, { challenge, origin: `https://${cfg.publicName}`, rpId: cfg.publicName, publicKey: phone.publicKey, signCount: phone.signCount });
    if (!v.ok) return { ok: false, outcome: "invalid", reason: v.reason };
    if (d.purpose === "login" && !this.markSpent(challenge, d.expiresAt)) return { ok: false, outcome: "invalid", reason: "busy" };
    const at = new Date(this.now()).toISOString();
    this.write((x) => ({ ...x, phones: x.phones.map((p) => (p.credentialId === phone.credentialId ? { ...p, signCount: Math.max(p.signCount, v.signCount), lastUsedAt: at } : p)) }));
    return { ok: true, phone: { ...phone, signCount: v.signCount, lastUsedAt: at }, nonce: challenge };
  }

  /**
   * Remember a spent challenge until it expires. Entries come only from session-gated nonces or from logins
   * that verified, so the cap is a backstop; when it is full, a login is refused (fail closed) rather than an
   * entry forgotten early, which could let a login assertion be replayed.
   */
  private markSpent(challenge: string, expiresAt: number): boolean {
    if (this.spent.size >= SPENT_MAX) return false;
    this.spent.set(challenge, { expiresAt, answered: false });
    return true;
  }

  /** The answer this nonce carried was applied (a replay of it then reads "already answered"). */
  markAnswered(nonce: string) {
    const s = this.spent.get(nonce);
    if (s) s.answered = true;
  }

  // -------------------------------------------------------------------------
  // Page sessions
  // -------------------------------------------------------------------------
  login(body: unknown): { ok: true; cookie: string; phone: PairedPhone } | VerifyFail {
    const b = body as { credentialId?: unknown } | null;
    const v = this.verify("login", "login", b && typeof b === "object" ? b.credentialId : undefined, body);
    if (!v.ok) return v;
    this.prune();
    while (this.sessions.size >= POOL_MAX) this.sessions.delete(this.sessions.keys().next().value!);
    const cookie = rand();
    this.sessions.set(cookie, { credentialId: v.phone.credentialId, expiresAt: this.now() + this.t.sessionMs });
    return { ok: true, cookie, phone: v.phone };
  }

  /** A live session whose phone is still paired under today's name, or why there is none. */
  session(cookie: string): { phone: PairedPhone } | { ended: SessionEnd } {
    if (!cookie) return { ended: "none" };
    const s = this.sessions.get(cookie);
    if (!s) return { ended: this.ended.get(cookie)?.reason ?? "unknown" };
    if (this.now() > s.expiresAt) {
      this.endSession(cookie, "expired");
      return { ended: "expired" };
    }
    const cfg = this.config();
    const phone = cfg.phones.find((p) => p.credentialId === s.credentialId);
    if (!phone || phone.rpId !== cfg.publicName) {
      const why: SessionEnd = phone ? "rp_changed" : "revoked";
      this.endSession(cookie, why);
      return { ended: why };
    }
    return { phone };
  }

  private endSession(cookie: string, reason: SessionEnd) {
    this.sessions.delete(cookie);
    while (this.ended.size >= TOMBSTONE_MAX) this.ended.delete(this.ended.keys().next().value!);
    this.ended.set(cookie, { reason, at: this.now() });
  }

  endSessionsFor(credentialId: string) {
    for (const [k, s] of this.sessions) if (s.credentialId === credentialId) this.endSession(k, "revoked");
  }

  /** Revoke: drop the phone from config.json and end its sessions. Its outstanding nonces then fail (no_phone). */
  removePhone(credentialId: string) {
    this.write((a) => ({ ...a, phones: a.phones.filter((p) => p.credentialId !== credentialId) }));
    this.endSessionsFor(credentialId);
  }

  clear() {
    this.tickets.clear();
    this.pools.answer.clear();
    this.pools.stop.clear();
    this.spent.clear();
    this.sessions.clear();
    this.ended.clear();
  }

  private prune() {
    const t = this.now();
    for (const [k, v] of this.tickets) {
      this.age(v);
      if (v.endedAt !== undefined && t - v.endedAt > TOMBSTONE_MS) this.tickets.delete(k);
    }
    while (this.tickets.size > TOMBSTONE_MAX) {
      const old = [...this.tickets].find(([, v]) => v.endedAt !== undefined);
      if (!old) break;
      this.tickets.delete(old[0]);
    }
    for (const pool of Object.values(this.pools)) for (const [k, v] of pool) if (t > v.expiresAt) pool.delete(k);
    for (const [k, v] of this.spent) if (t > v.expiresAt) this.spent.delete(k);
    for (const [k, v] of this.sessions) if (t > v.expiresAt) this.endSession(k, "expired");
    for (const [k, v] of this.ended) if (t - v.at > TOMBSTONE_MS) this.ended.delete(k);
  }
}
