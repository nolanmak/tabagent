// Stage 0a: paired-phone state in bridge memory. Pairing tickets, single-use WebAuthn challenges and page
// sessions live here; the phones themselves live in config.json (approvals/phones.ts) and are re-read on
// every check, so a revoke applies at once.
//
//   ticket   one-time pairing URL, 10 minutes, handed out only after the pair-phone presence check
//   login    challenge for the page session (60 s); the session (5 min) can only list prompts and ask for nonces
//   answer   nonce bound to (promptId, answer), TTL min(60 s, time left on the prompt)
//   stop     nonce for the Stop TabAgent button (60 s)
//
// verify() uses the nonce up before it checks anything, so one nonce is worth one attempt.
import { randomBytes } from "node:crypto";
import { readApprovalsConfig, writeApprovalsConfig, type ApprovalsConfig, type PairedPhone, type StoredApprovals } from "./phones";
import { challengeOf, verifyAssertion, verifyRegistration, ALG_ES256, ALG_RS256, type WebAuthnFailure } from "./webauthn";

export const PAIRING_TTL_MS = 10 * 60_000;
export const SESSION_TTL_MS = 5 * 60_000;
export const NONCE_MAX_MS = 60_000;
const SPENT_KEEP_MS = 10 * 60_000;
const MAX_LIVE = 200;

export type NoncePurpose = "login" | "answer" | "stop";

export type VerifyFail =
  | { ok: false; outcome: "expired"; reason: "expired" }
  | { ok: false; outcome: "spent"; reason: "replayed"; answered: boolean }
  | { ok: false; outcome: "invalid"; reason: WebAuthnFailure | "unknown" | "mismatch" | "no_phone" | "rp_changed" | "not_configured" };

export interface PairedPhonesOpts {
  now?: () => number;
  config?: () => ApprovalsConfig;
  write?: (change: (a: StoredApprovals) => StoredApprovals) => ApprovalsConfig;
}

interface Ticket {
  name: string;
  expiresAt: number;
  challenge: string | null;
  userId: string;
}

interface Nonce {
  purpose: NoncePurpose;
  binding: string;
  expiresAt: number;
}

const rand = (n = 32) => randomBytes(n).toString("base64url");
export const TICKET_RE = /^[A-Za-z0-9_-]{43}$/;

export class PairedPhones {
  private tickets = new Map<string, Ticket>();
  private nonces = new Map<string, Nonce>();
  private spent = new Map<string, { at: number; answered: boolean }>();
  private sessions = new Map<string, { credentialId: string; expiresAt: number }>();
  private now: () => number;
  readonly config: () => ApprovalsConfig;
  private write: (change: (a: StoredApprovals) => StoredApprovals) => ApprovalsConfig;

  constructor(o: PairedPhonesOpts = {}) {
    this.now = o.now ?? Date.now;
    this.config = o.config ?? (() => readApprovalsConfig());
    this.write = o.write ?? ((c) => writeApprovalsConfig(c));
  }

  origin(cfg = this.config()): string | null {
    return cfg.publicName ? `https://${cfg.publicName}` : null;
  }

  // -------------------------------------------------------------------------
  // Pairing
  // -------------------------------------------------------------------------
  pairingLive(): boolean {
    this.prune();
    return this.tickets.size > 0;
  }

  newTicket(name: string): { ticket: string; expiresAt: number } {
    this.prune();
    const ticket = rand();
    const expiresAt = this.now() + PAIRING_TTL_MS;
    this.tickets.set(ticket, { name, expiresAt, challenge: null, userId: rand(16) });
    return { ticket, expiresAt };
  }

  private liveTicket(ticket: string): Ticket | undefined {
    const t = TICKET_RE.test(ticket) ? this.tickets.get(ticket) : undefined;
    if (t && this.now() > t.expiresAt) {
      this.tickets.delete(ticket);
      return undefined;
    }
    return t;
  }

  ticketValid(ticket: string): boolean {
    return !!this.liveTicket(ticket);
  }

  /** PublicKeyCredentialCreationOptions (binary fields base64url). Each call replaces the ticket's challenge. */
  registrationOptions(ticket: string): Record<string, unknown> | null {
    const t = this.liveTicket(ticket);
    const cfg = this.config();
    if (!t || !cfg.publicName) return null;
    t.challenge = rand();
    return {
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
    };
  }

  /** One attempt per ticket: it is used up whatever the result. */
  finishPairing(ticket: string, body: unknown): { ok: true; phone: PairedPhone } | { ok: false; status: number; reason: string } {
    const t = this.liveTicket(ticket);
    if (!t) return { ok: false, status: 404, reason: "unknown" };
    this.tickets.delete(ticket);
    const cfg = this.config();
    if (!t.challenge || !cfg.publicName) return { ok: false, status: 403, reason: "no_challenge" };
    const r = verifyRegistration(body, { challenge: t.challenge, origin: `https://${cfg.publicName}`, rpId: cfg.publicName });
    if (!r.ok) return { ok: false, status: 403, reason: r.reason };
    if (cfg.phones.some((p) => p.name === t.name)) return { ok: false, status: 409, reason: "name_taken" };
    if (cfg.phones.some((p) => p.credentialId === r.credentialId)) return { ok: false, status: 409, reason: "already_paired" };
    const phone: PairedPhone = {
      name: t.name,
      credentialId: r.credentialId,
      publicKey: r.publicKey,
      signCount: r.signCount,
      rpId: cfg.publicName,
      backupEligible: r.backupEligible,
      createdAt: new Date(this.now()).toISOString(),
    };
    this.write((a) => ({ ...a, phones: [...a.phones, phone] }));
    return { ok: true, phone };
  }

  // -------------------------------------------------------------------------
  // Nonces
  // -------------------------------------------------------------------------
  /** PublicKeyCredentialRequestOptions for a fresh single-use nonce. */
  issue(purpose: NoncePurpose, binding: string, ttlMs = NONCE_MAX_MS): { publicKey: Record<string, unknown>; expiresAt: number } | null {
    const cfg = this.config();
    if (!cfg.publicName || !cfg.phones.length) return null;
    this.prune();
    // At the cap, drop the oldest nonce of the same purpose first, so a flood of login nonces (which need no
    // session) cannot push out a nonce the owner is about to sign for an answer.
    while (this.nonces.size >= MAX_LIVE) {
      const same = [...this.nonces].find(([, v]) => v.purpose === purpose)?.[0];
      this.nonces.delete(same ?? this.nonces.keys().next().value!);
    }
    const challenge = rand();
    const expiresAt = this.now() + Math.max(0, Math.min(NONCE_MAX_MS, ttlMs));
    this.nonces.set(challenge, { purpose, binding, expiresAt });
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
   * Use up the nonce named in the assertion's clientDataJSON, then check, in order: expiry, purpose and
   * binding, that the credential belongs to a phone paired under today's name, and the WebAuthn rules
   * (signature, UV, RP ID hash, origin, sign count). On success the stored sign count moves forward.
   */
  verify(purpose: NoncePurpose, binding: string, credentialId: unknown, assertion: unknown): { ok: true; phone: PairedPhone; nonce: string } | VerifyFail {
    const a = assertion as { clientDataJSON?: unknown } | null | undefined;
    const challenge = challengeOf(a && typeof a === "object" ? a.clientDataJSON : undefined);
    if (!challenge) return { ok: false, outcome: "invalid", reason: "malformed" };
    const n = this.nonces.get(challenge);
    if (!n) {
      const s = this.spent.get(challenge);
      return s ? { ok: false, outcome: "spent", reason: "replayed", answered: s.answered } : { ok: false, outcome: "invalid", reason: "unknown" };
    }
    this.nonces.delete(challenge);
    this.spent.set(challenge, { at: this.now(), answered: false });
    if (this.now() > n.expiresAt) return { ok: false, outcome: "expired", reason: "expired" };
    if (n.purpose !== purpose || n.binding !== binding) return { ok: false, outcome: "invalid", reason: "mismatch" };
    const cfg = this.config();
    if (!cfg.publicName) return { ok: false, outcome: "invalid", reason: "not_configured" };
    const phone = typeof credentialId === "string" ? cfg.phones.find((p) => p.credentialId === credentialId) : undefined;
    if (!phone) return { ok: false, outcome: "invalid", reason: "no_phone" };
    if (phone.rpId !== cfg.publicName) return { ok: false, outcome: "invalid", reason: "rp_changed" };
    const v = verifyAssertion(assertion, { challenge, origin: `https://${cfg.publicName}`, rpId: cfg.publicName, publicKey: phone.publicKey, signCount: phone.signCount });
    if (!v.ok) return { ok: false, outcome: "invalid", reason: v.reason };
    const at = new Date(this.now()).toISOString();
    this.write((s) => ({ ...s, phones: s.phones.map((p) => (p.credentialId === phone.credentialId ? { ...p, signCount: Math.max(p.signCount, v.signCount), lastUsedAt: at } : p)) }));
    return { ok: true, phone: { ...phone, signCount: v.signCount, lastUsedAt: at }, nonce: challenge };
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
    while (this.sessions.size >= MAX_LIVE) this.sessions.delete(this.sessions.keys().next().value!);
    const cookie = rand();
    this.sessions.set(cookie, { credentialId: v.phone.credentialId, expiresAt: this.now() + SESSION_TTL_MS });
    return { ok: true, cookie, phone: v.phone };
  }

  /** A live session whose phone is still paired under today's name. */
  session(cookie: string): { phone: PairedPhone } | null {
    const s = cookie ? this.sessions.get(cookie) : undefined;
    if (!s) return null;
    if (this.now() > s.expiresAt) {
      this.sessions.delete(cookie);
      return null;
    }
    const cfg = this.config();
    const phone = cfg.phones.find((p) => p.credentialId === s.credentialId);
    if (!phone || phone.rpId !== cfg.publicName) {
      this.sessions.delete(cookie);
      return null;
    }
    return { phone };
  }

  /** Revoke: drop the phone from config.json and end its sessions. Its outstanding nonces then fail (no_phone). */
  removePhone(credentialId: string) {
    this.write((a) => ({ ...a, phones: a.phones.filter((p) => p.credentialId !== credentialId) }));
    this.endSessionsFor(credentialId);
  }

  endSessionsFor(credentialId: string) {
    for (const [k, s] of this.sessions) if (s.credentialId === credentialId) this.sessions.delete(k);
  }

  clear() {
    this.tickets.clear();
    this.nonces.clear();
    this.sessions.clear();
  }

  private prune() {
    const t = this.now();
    for (const [k, v] of this.tickets) if (t > v.expiresAt) this.tickets.delete(k);
    for (const [k, v] of this.nonces) if (t > v.expiresAt + SPENT_KEEP_MS) this.nonces.delete(k);
    for (const [k, v] of this.spent) if (t - v.at > SPENT_KEEP_MS) this.spent.delete(k);
    for (const [k, v] of this.sessions) if (t > v.expiresAt) this.sessions.delete(k);
  }
}
