// Test-only "phone": a real ES256 or RS256 key pair that builds WebAuthn registration and assertion
// responses byte for byte (authenticator data, clientDataJSON, signature), so the bridge's verifier runs
// against the same structures a browser sends. Nothing here is bundled.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

export const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 } as const;
export const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

export interface PhoneOpts {
  rpId: string;
  origin?: string;
  alg?: "ES256" | "RS256";
  /** Apple passkeys report 0 forever; hardware keys count up. */
  counting?: boolean;
}

export interface Tamper {
  uv?: boolean;
  up?: boolean;
  be?: boolean;
  origin?: string;
  rpId?: string;
  type?: string;
  signCount?: number;
  crossOrigin?: boolean;
  /** Sign with a different key. */
  otherKey?: boolean;
  /** Flip a byte of the signature. */
  badSignature?: boolean;
}

export class FakePhone {
  readonly credentialId = randomBytes(16);
  readonly alg: "ES256" | "RS256";
  private priv: KeyObject;
  readonly spki: Buffer;
  private count = 0;
  private counting: boolean;
  readonly rpId: string;
  readonly origin: string;

  constructor(o: PhoneOpts) {
    this.alg = o.alg ?? "ES256";
    this.rpId = o.rpId;
    this.origin = o.origin ?? `https://${o.rpId}`;
    this.counting = o.counting ?? false;
    const kp = this.alg === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.priv = kp.privateKey;
    this.spki = kp.publicKey.export({ format: "der", type: "spki" });
  }

  get id() {
    return b64u(this.credentialId);
  }

  private clientData(type: string, challenge: string, t: Tamper): Buffer {
    return Buffer.from(JSON.stringify({ type: t.type ?? type, challenge, origin: t.origin ?? this.origin, crossOrigin: t.crossOrigin ?? false }));
  }

  private flags(t: Tamper, extra = 0): number {
    let f = extra;
    if (t.up ?? true) f |= FLAG.UP;
    if (t.uv ?? true) f |= FLAG.UV;
    if (t.be ?? true) f |= FLAG.BE | FLAG.BS;
    return f;
  }

  private head(t: Tamper, flags: number, signCount: number): Buffer {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(signCount >>> 0);
    return Buffer.concat([createHash("sha256").update(t.rpId ?? this.rpId).digest(), Buffer.from([flags]), c]);
  }

  /** What the pairing page posts after navigator.credentials.create (getPublicKey / getAuthenticatorData). */
  register(challenge: string, t: Tamper = {}) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credentialId.length);
    // aaguid (16 zero bytes), credential id, then a COSE key the bridge does not need to read.
    const authData = Buffer.concat([this.head(t, this.flags(t, FLAG.AT), t.signCount ?? 0), Buffer.alloc(16), len, this.credentialId, Buffer.from([0xa0])]);
    return {
      id: this.id,
      clientDataJSON: b64u(this.clientData("webauthn.create", challenge, t)),
      authenticatorData: b64u(authData),
      publicKey: b64u(this.spki),
      publicKeyAlgorithm: this.alg === "ES256" ? -7 : -257,
    };
  }

  /** What the approvals page posts after navigator.credentials.get. */
  assert(challenge: string, t: Tamper = {}) {
    if (this.counting) this.count++;
    const authData = this.head(t, this.flags(t), t.signCount ?? this.count);
    const cd = this.clientData("webauthn.get", challenge, t);
    const data = Buffer.concat([authData, createHash("sha256").update(cd).digest()]);
    const key = t.otherKey ? (this.alg === "ES256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("rsa", { modulusLength: 2048 })).privateKey : this.priv;
    const sig = sign("sha256", data, key);
    if (t.badSignature) sig[sig.length - 1] ^= 0xff;
    return { credentialId: this.id, clientDataJSON: b64u(cd), authenticatorData: b64u(authData), signature: b64u(sig) };
  }
}
