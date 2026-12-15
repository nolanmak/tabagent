// Stage 0a: the `approvals` block of config.json. Read on every use (like `handoff`), so a revoke from the
// CLI applies to a running bridge at once. Written only by the bridge (pairing, sign counts, revoke) and by
// `tabagent config approvals.publicName|notify|machineLabel`; no CLI key writes `phones`.
//
//   approvals.publicName    this machine's tailnet HTTPS name, e.g. nols-mac-mini.tailfdbc7f.ts.net. It is
//                           the Host the approvals listener accepts, the page origin and the passkey RP ID.
//   approvals.notify        an https Discord webhook; one post per new prompt (no capability in it).
//   approvals.machineLabel  the name in that post (default: the hostname).
//   approvals.phones        paired phones: {name, credentialId, publicKey (SPKI), signCount, rpId,
//                           backupEligible, createdAt, lastUsedAt?}.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { configPath } from "../config";

/** The approvals page listener: 127.0.0.1 only, published by `tailscale serve`. */
export const APPROVALS_PORT = 47617;
export const tailscaleServeCommand = (port = APPROVALS_PORT) => `tailscale serve --bg --https=443 http://127.0.0.1:${port}`;

export interface PairedPhone {
  name: string;
  /** base64url credential id. */
  credentialId: string;
  /** SPKI DER, base64url (ES256 or RS256). */
  publicKey: string;
  signCount: number;
  /** The publicName at pairing time. A different name today means this passkey no longer matches. */
  rpId: string;
  /** Synced passkey (e.g. iCloud Keychain). Accepted; recorded so the owner can see it. */
  backupEligible: boolean;
  createdAt: string;
  lastUsedAt?: string;
}

export interface ApprovalsConfig {
  publicName: string | null;
  notify: string | null;
  machineLabel: string;
  phones: PairedPhone[];
}

function readRaw(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return j && typeof j === "object" ? j : {};
  } catch {
    return {};
  }
}

const tryOr = <T>(f: () => T, d: T): T => {
  try {
    return f();
  } catch {
    return d;
  }
};

const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** A DNS name with at least two labels, lowercased. Not an IP, a URL or host:port (it is the RP ID). */
export function validatePublicName(s: string): string {
  const n = String(s ?? "").trim().toLowerCase();
  const labels = n.split(".");
  if (n.length > 253 || labels.length < 2 || !labels.every((l) => DNS_LABEL.test(l)) || /^\d+$/.test(labels.at(-1)!)) {
    throw new Error(`Not a DNS name: ${JSON.stringify(s)}. Use this machine's Tailscale HTTPS name, e.g. my-mac.tailnet-name.ts.net`);
  }
  return n;
}

/** The post goes to Discord over the internet: https only. */
export function validateNotifyUrl(s: string): string {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`Not a URL: ${s}`);
  }
  if (u.protocol !== "https:") throw new Error("approvals.notify must be an https URL (a Discord webhook)");
  return s;
}

/** 1-40 characters, no markup or control characters. */
export function validatePhoneName(s: unknown): string {
  const n = typeof s === "string" ? s.trim() : "";
  if (!n || n.length > 40 || !/^[\p{L}\p{N} ._'’()-]+$/u.test(n)) throw new Error("A phone name is 1-40 letters, digits, spaces or . _ ' ( ) -");
  return n;
}

function validPhone(p: unknown): p is PairedPhone {
  const x = p as Partial<PairedPhone> | null;
  return (
    !!x &&
    typeof x === "object" &&
    typeof x.name === "string" &&
    typeof x.credentialId === "string" &&
    !!x.credentialId &&
    typeof x.publicKey === "string" &&
    !!x.publicKey &&
    typeof x.signCount === "number" &&
    Number.isInteger(x.signCount) &&
    x.signCount >= 0 &&
    typeof x.rpId === "string" &&
    typeof x.backupEligible === "boolean" &&
    typeof x.createdAt === "string"
  );
}

/** The block as stored: null means not set (machineLabel null = the hostname). */
export interface StoredApprovals {
  publicName: string | null;
  notify: string | null;
  machineLabel: string | null;
  phones: PairedPhone[];
}

function readStored(path: string): StoredApprovals {
  const a = (readRaw(path).approvals ?? {}) as Record<string, unknown>;
  const label = typeof a.machineLabel === "string" ? a.machineLabel.trim().slice(0, 60) : "";
  return {
    publicName: typeof a.publicName === "string" ? tryOr(() => validatePublicName(a.publicName as string), null) : null,
    notify: typeof a.notify === "string" ? tryOr(() => validateNotifyUrl(a.notify as string), null) : null,
    machineLabel: label || null,
    phones: Array.isArray(a.phones) ? a.phones.filter(validPhone) : [],
  };
}

export function readApprovalsConfig(path = configPath(), host = hostname()): ApprovalsConfig {
  const s = readStored(path);
  return { ...s, machineLabel: s.machineLabel ?? host };
}

/** Read, change, write atomically (0600). Other keys of config.json are kept as they are. */
export function writeApprovalsConfig(change: (a: StoredApprovals) => StoredApprovals, path = configPath()): ApprovalsConfig {
  const raw = readRaw(path);
  const n = change(readStored(path));
  raw.approvals = {
    ...(n.publicName ? { publicName: n.publicName } : {}),
    ...(n.notify ? { notify: n.notify } : {}),
    ...(n.machineLabel ? { machineLabel: n.machineLabel } : {}),
    phones: n.phones,
  };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.approvals.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* windows */
  }
  return readApprovalsConfig(path);
}
