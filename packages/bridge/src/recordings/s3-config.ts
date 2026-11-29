// #174 (RD9): the `replay.s3` section of config.json. Holds names only (bucket, prefix, AWS CLI profile, region,
// SSE mode, KMS key id): credentials stay in the user's AWS CLI config / SSO cache and TabAgent never reads them.
// Read on every upload so `tabagent config replay.s3.*` applies to a running bridge without a restart.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { configPath } from "../config";

export const SSE_MODES = ["aws:kms", "AES256"] as const;
export type SseMode = (typeof SSE_MODES)[number];

export interface S3Config {
  bucket: string | null;
  /** Normalised: no leading or trailing slash, may be "" (bucket root). */
  prefix: string;
  /** An AWS CLI profile name; null means the CLI's default chain (AWS_PROFILE, default profile, SSO). */
  profile: string | null;
  region: string | null;
  sse: SseMode;
  /** Only passed with sse aws:kms; null means the bucket's / account's default KMS key. */
  kmsKeyId: string | null;
  /** Upload each recording when it ends. */
  auto: boolean;
}

export const S3_DEFAULTS: S3Config = { bucket: null, prefix: "tabagent", profile: null, region: null, sse: "aws:kms", kmsKeyId: null, auto: false };
export const S3_KEYS = ["bucket", "prefix", "profile", "region", "sse", "kmsKeyId", "auto"] as const;
export type S3Key = (typeof S3_KEYS)[number];

const BUCKET_PREFIXES = ["xn--", "sthree-", "amzn-s3-demo-"];
const BUCKET_SUFFIXES = ["-s3alias", "--ol-s3", ".mrap", "--x-s3", "--table-s3"];

/** S3 general-purpose bucket naming rules. Throws with the rule that failed. */
export function validateBucket(s: string): string {
  const b = s.trim();
  if (b.length < 3 || b.length > 63) throw new Error(`Bucket names are 3 to 63 characters: "${b}"`);
  if (!/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/.test(b)) throw new Error(`Bucket names use lowercase letters, digits, dots and hyphens, and start and end with a letter or digit: "${b}"`);
  if (b.includes("..")) throw new Error(`Bucket names can't contain two dots in a row: "${b}"`);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(b)) throw new Error(`Bucket names can't look like an IP address: "${b}"`);
  if (BUCKET_PREFIXES.some((p) => b.startsWith(p)) || BUCKET_SUFFIXES.some((x) => b.endsWith(x))) throw new Error(`"${b}" uses a prefix or suffix S3 reserves`);
  return b;
}

/** "/a//b/" -> "a/b". Each segment uses S3's safe characters; "." and ".." are refused. */
export function normalisePrefix(s: string): string {
  const segs = s.trim().split("/").filter(Boolean);
  for (const seg of segs) {
    if (seg === "." || seg === "..") throw new Error(`The prefix can't contain "${seg}"`);
    if (!/^[A-Za-z0-9!_.*'()-]+$/.test(seg)) throw new Error(`Prefix segments use letters, digits and !_.*'()- only: "${seg}"`);
  }
  const p = segs.join("/");
  if (p.length > 512) throw new Error("The prefix is longer than 512 characters");
  return p;
}

export function validateProfile(s: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.+@-]{0,127}$/.test(s)) throw new Error(`Not an AWS CLI profile name: "${s}"`);
  return s;
}

export function validateRegion(s: string): string {
  if (!/^[a-z]{2}(-[a-z]+)+-\d{1,2}$/.test(s)) throw new Error(`Not an AWS region (e.g. us-east-1): "${s}"`);
  return s;
}

export function validateSse(s: string): SseMode {
  if (!(SSE_MODES as readonly string[]).includes(s)) throw new Error(`replay.s3.sse is aws:kms or AES256, not "${s}"`);
  return s as SseMode;
}

/** A key id, alias/<name>, or a key or alias ARN. Never starts with "-" (it goes in argv). */
export function validateKmsKeyId(s: string): string {
  const ok =
    /^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:(key|alias)\/[A-Za-z0-9/_+=,.@-]{1,256}$/.test(s) ||
    /^alias\/[A-Za-z0-9/_-]{1,256}$/.test(s) ||
    /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(s);
  if (!ok) throw new Error(`Not a KMS key id, alias or ARN: "${s}"`);
  return s;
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
const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** The stored section; a value that fails validation (hand-edited file) reads as its default. */
export function readS3Config(path = configPath()): S3Config {
  const replay = readRaw(path).replay as Record<string, unknown> | undefined;
  const s = (replay && typeof replay === "object" ? replay.s3 : undefined) as Record<string, unknown> | undefined;
  if (!s || typeof s !== "object") return { ...S3_DEFAULTS };
  const b = str(s.bucket);
  const p = str(s.profile);
  const r = str(s.region);
  const k = str(s.kmsKeyId);
  return {
    bucket: b ? tryOr(() => validateBucket(b), null) : null,
    prefix: typeof s.prefix === "string" ? tryOr(() => normalisePrefix(s.prefix as string), S3_DEFAULTS.prefix) : S3_DEFAULTS.prefix,
    profile: p ? tryOr(() => validateProfile(p), null) : null,
    region: r ? tryOr(() => validateRegion(r), null) : null,
    sse: typeof s.sse === "string" ? tryOr(() => validateSse(s.sse as string), S3_DEFAULTS.sse) : S3_DEFAULTS.sse,
    kmsKeyId: k ? tryOr(() => validateKmsKeyId(k), null) : null,
    auto: s.auto === true,
  };
}

const UNSET = new Set(["off", "none", "default", "unset"]);

/** Validate and store one key. "off" / "default" resets it. Returns the new section. */
export function setS3Key(key: string, value: string | undefined, path = configPath()): S3Config {
  if (!(S3_KEYS as readonly string[]).includes(key)) throw new Error(`Unknown key replay.s3.${key}; keys: ${S3_KEYS.join(", ")}`);
  if (value === undefined || value === "") throw new Error(`replay.s3.${key} needs a value`);
  const cur = readS3Config(path);
  const reset = UNSET.has(value);
  const next: S3Config = { ...cur };
  switch (key as S3Key) {
    case "bucket":
      next.bucket = reset ? null : validateBucket(value);
      break;
    case "prefix":
      next.prefix = reset ? S3_DEFAULTS.prefix : normalisePrefix(value);
      break;
    case "profile":
      next.profile = reset ? null : validateProfile(value);
      break;
    case "region":
      next.region = reset ? null : validateRegion(value);
      break;
    case "sse":
      next.sse = reset ? S3_DEFAULTS.sse : validateSse(value);
      break;
    case "kmsKeyId":
      next.kmsKeyId = reset ? null : validateKmsKeyId(value);
      break;
    case "auto":
      if (value !== "on" && value !== "off") throw new Error("replay.s3.auto is on or off");
      next.auto = value === "on";
      break;
  }
  const raw = readRaw(path);
  const replay = raw.replay && typeof raw.replay === "object" ? (raw.replay as Record<string, unknown>) : {};
  raw.replay = { ...replay, s3: next };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* windows */
  }
  return next;
}
