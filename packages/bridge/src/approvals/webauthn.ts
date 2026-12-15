// Stage 0a: the WebAuthn checks for paired-phone approvals, with node:crypto only.
//
// Scope is deliberately narrow: attestation "none", ES256 (P-256) and RS256 keys, one relying party (this
// machine's tailnet name). That needs no CBOR at all:
// - Registration: the page sends the key as SPKI DER from `AuthenticatorAttestationResponse.getPublicKey()`
//   and the raw authenticator data from `getAuthenticatorData()`. The bridge reads the fixed-layout prefix
//   of the authenticator data (rpIdHash, flags, signCount, aaguid, credential id) and never parses the COSE
//   key behind it. With attestation "none" the registration carries no signature to check, so the key's
//   trust comes from the one-time pairing URL (handed out after the pair-phone presence check), exactly as
//   it would with a CBOR parser.
// - Assertion: signature over authenticatorData || SHA-256(clientDataJSON), checked with crypto.verify
//   (ECDSA DER signature for ES256, RSASSA-PKCS1-v1_5 for RS256).
//
// Every function takes untrusted input and returns a reason instead of throwing.
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

export const ALG_ES256 = -7;
export const ALG_RS256 = -257;

export type WebAuthnFailure =
  | "malformed"
  | "type"
  | "challenge"
  | "origin"
  | "rp_id"
  | "user_present"
  | "user_verification"
  | "credential"
  | "algorithm"
  | "signature"
  | "sign_count";

export interface AuthData {
  rpIdHash: Buffer;
  up: boolean;
  uv: boolean;
  /** Backup eligible: a synced passkey (iCloud Keychain and the like). */
  be: boolean;
  bs: boolean;
  at: boolean;
  signCount: number;
  credentialId?: Buffer;
}

export interface Expected {
  /** base64url of the challenge bytes, as the bridge issued it. */
  challenge: string;
  /** https://<publicName> */
  origin: string;
  rpId: string;
}

const B64U = /^[A-Za-z0-9_-]*$/;

/** Strict base64url (no padding, no other characters); null when it is not. */
export function fromB64u(s: unknown, max = 16_384): Buffer | null {
  if (typeof s !== "string" || s.length > max || !B64U.test(s)) return null;
  return Buffer.from(s, "base64url");
}

export function parseAuthData(b: Buffer): AuthData | null {
  if (b.length < 37) return null;
  const flags = b[32];
  const a: AuthData = {
    rpIdHash: b.subarray(0, 32),
    up: (flags & 0x01) !== 0,
    uv: (flags & 0x04) !== 0,
    be: (flags & 0x08) !== 0,
    bs: (flags & 0x10) !== 0,
    at: (flags & 0x40) !== 0,
    signCount: b.readUInt32BE(33),
  };
  if (a.at) {
    // aaguid (16) + credentialIdLength (2) + credentialId; the COSE key after it is not read.
    if (b.length < 37 + 18) return null;
    const len = b.readUInt16BE(53);
    if (len < 1 || len > 1023 || b.length < 55 + len) return null;
    a.credentialId = Buffer.from(b.subarray(55, 55 + len));
  }
  return a;
}

interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: unknown;
}

function clientData(raw: Buffer): ClientData | null {
  try {
    const j = JSON.parse(raw.toString("utf8"));
    if (!j || typeof j !== "object" || typeof j.type !== "string" || typeof j.challenge !== "string" || typeof j.origin !== "string") return null;
    return j as ClientData;
  } catch {
    return null;
  }
}

/** The challenge a clientDataJSON names, so the caller can look up (and use up) its nonce before any check. */
export function challengeOf(clientDataJSON: unknown): string | null {
  const raw = fromB64u(clientDataJSON);
  return raw ? (clientData(raw)?.challenge ?? null) : null;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

/** The checks shared by create and get, in a fixed order. */
function common(cd: ClientData, auth: AuthData, type: string, want: Expected): WebAuthnFailure | null {
  if (cd.type !== type) return "type";
  if (cd.challenge !== want.challenge) return "challenge";
  if (cd.origin !== want.origin || cd.crossOrigin === true) return "origin";
  if (!auth.rpIdHash.equals(sha256(want.rpId))) return "rp_id";
  if (!auth.up) return "user_present";
  if (!auth.uv) return "user_verification";
  return null;
}

function keyFor(spki: Buffer, alg: number): KeyObject | null {
  let k: KeyObject;
  try {
    k = createPublicKey({ key: spki, format: "der", type: "spki" });
  } catch {
    return null;
  }
  if (alg === ALG_ES256) return k.asymmetricKeyType === "ec" && k.asymmetricKeyDetails?.namedCurve === "prime256v1" ? k : null;
  if (alg === ALG_RS256) return k.asymmetricKeyType === "rsa" && (k.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? k : null;
  return null;
}

/** ES256 or RS256, from the stored SPKI key itself (nothing else is stored or trusted). */
function algOf(k: KeyObject): number | null {
  if (k.asymmetricKeyType === "ec" && k.asymmetricKeyDetails?.namedCurve === "prime256v1") return ALG_ES256;
  if (k.asymmetricKeyType === "rsa") return ALG_RS256;
  return null;
}

export interface Registered {
  ok: true;
  credentialId: string;
  /** SPKI DER, base64url. */
  publicKey: string;
  signCount: number;
  backupEligible: boolean;
}

/**
 * Check a registration response: `{id, clientDataJSON, authenticatorData, publicKey, publicKeyAlgorithm}`, all
 * binary fields base64url (what the pairing page reads from the browser's AuthenticatorAttestationResponse).
 */
export function verifyRegistration(r: unknown, want: Expected): Registered | { ok: false; reason: WebAuthnFailure } {
  const bad = (reason: WebAuthnFailure) => ({ ok: false as const, reason });
  if (!r || typeof r !== "object") return bad("malformed");
  const x = r as Record<string, unknown>;
  const id = fromB64u(x.id, 2048);
  const cdRaw = fromB64u(x.clientDataJSON);
  const adRaw = fromB64u(x.authenticatorData);
  const spki = fromB64u(x.publicKey);
  if (!id?.length || !cdRaw || !adRaw || !spki || typeof x.publicKeyAlgorithm !== "number") return bad("malformed");
  const cd = clientData(cdRaw);
  const auth = parseAuthData(adRaw);
  if (!cd || !auth) return bad("malformed");
  const f = common(cd, auth, "webauthn.create", want);
  if (f) return bad(f);
  if (!auth.at || !auth.credentialId || !auth.credentialId.equals(id)) return bad("credential");
  if (!keyFor(spki, x.publicKeyAlgorithm)) return bad("algorithm");
  return { ok: true, credentialId: id.toString("base64url"), publicKey: spki.toString("base64url"), signCount: auth.signCount, backupEligible: auth.be };
}

/**
 * WebAuthn §6.1.1: a counter that goes up is fine; 0 → 0 means the authenticator does not count (Apple
 * passkeys always send 0, so the single-use nonce is what stops a replay); anything else may be a cloned key.
 */
export function signCountOk(stored: number, got: number): boolean {
  if (got === 0 && stored === 0) return true;
  return got > stored;
}

/**
 * Check an assertion `{clientDataJSON, authenticatorData, signature}` (base64url) against the stored key and
 * counter. The caller has already looked up and used up the nonce named in clientDataJSON.
 */
export function verifyAssertion(a: unknown, want: Expected & { publicKey: string; signCount: number }): { ok: true; signCount: number } | { ok: false; reason: WebAuthnFailure } {
  const bad = (reason: WebAuthnFailure) => ({ ok: false as const, reason });
  if (!a || typeof a !== "object") return bad("malformed");
  const x = a as Record<string, unknown>;
  const cdRaw = fromB64u(x.clientDataJSON);
  const adRaw = fromB64u(x.authenticatorData);
  const sig = fromB64u(x.signature, 2048);
  if (!cdRaw || !adRaw || !sig?.length) return bad("malformed");
  const cd = clientData(cdRaw);
  const auth = parseAuthData(adRaw);
  if (!cd || !auth) return bad("malformed");
  const f = common(cd, auth, "webauthn.get", want);
  if (f) return bad(f);
  const spki = fromB64u(want.publicKey);
  let key: KeyObject;
  try {
    key = createPublicKey({ key: spki ?? Buffer.alloc(0), format: "der", type: "spki" });
  } catch {
    return bad("algorithm");
  }
  if (algOf(key) === null) return bad("algorithm");
  let ok = false;
  try {
    ok = verify("sha256", Buffer.concat([adRaw, sha256(cdRaw)]), key, sig);
  } catch {
    ok = false;
  }
  if (!ok) return bad("signature");
  if (!signCountOk(want.signCount, auth.signCount)) return bad("sign_count");
  return { ok: true, signCount: auth.signCount };
}
