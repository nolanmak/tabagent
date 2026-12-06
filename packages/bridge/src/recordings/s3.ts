// #174 (RD9, RD10, RD12): upload a finished recording to the user's own S3 bucket with the AWS CLI, and presign
// share links. Only ever runs `aws` through execFile (never a shell), never passes --acl, always passes --sse,
// and never reads or stores credentials: the CLI uses the user's own profile / SSO session.
//
// S3 layout (RD12), what an external dashboard lists:
//   <prefix>/runs/<runId>/<recordingId>/        when the recording carries a run id
//   <prefix>/sessions/<sessionId>/<recordingId>/ otherwise
// Inside: the recording folder as it is on disk (steps.jsonl, frames/, motion/), replay.zip, and manifest.json,
// which is uploaded LAST: a listed manifest.json means every other object of that recording is already there.
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { MASKING_VERSION, TabAgentError } from "@tabagent/protocol";
import { fallbackBinDirs, makeExecRunner, type Runner } from "../setup";
import { validateBucket, type S3Config } from "./s3-config";
import { listFiles, writeZip } from "./zip";

/** Bump with the extension's masking rules (RD3). A recording masked by an older version is not uploaded. */
export const CURRENT_MASKING_VERSION = MASKING_VERSION;
export const UPLOAD_STATE_FILE = "upload.json";
export const MANIFEST_FILE = "manifest.json";
export const ZIP_FILE = "replay.zip";
export const RUN_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
/** RD9: presigned links last at most 7 days (SigV4's limit). */
export const MAX_EXPIRES_SEC = 604_800;
export const MIN_EXPIRES_SEC = 3_600;
export const DEFAULT_EXPIRES_SEC = 86_400;
/** Uploads of large recordings can take a while. */
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const SHORT_TIMEOUT_MS = 60_000;

/** The fields of manifest.json this module needs. */
export interface ManifestRef {
  id: string;
  sessionId: string;
  runId?: string;
  maskingVersion?: number;
  maskingFailed?: boolean;
}

/** Written next to manifest.json after each attempt; never uploaded. R5's `list --json` reports it. */
export interface UploadState {
  state: "uploaded" | "failed";
  /** s3://bucket/key/ of the recording folder. */
  s3Uri: string;
  bucket: string;
  key: string;
  at: string;
  /** Bytes of the recording folder (excluding replay.zip and this file). */
  bytes: number;
  zipBytes?: number;
  error?: string;
}

export interface AuditSink {
  event(event: string, data: Record<string, unknown> | undefined, who?: { caller: string }): void;
}

export interface S3Deps {
  run: Runner;
  audit?: AuditSink;
  /** JSON list of buckets whose public-access block was confirmed (RD10: checked before the first upload). */
  checkedPath: string;
  now?: () => Date;
  tmp?: string;
}

// ---------------------------------------------------------------------------
// Pure builders
// ---------------------------------------------------------------------------
const safeId = (s: unknown, what: string): string => {
  if (typeof s !== "string" || !ID_RE.test(s) || s === "." || s === "..") throw new TabAgentError("BAD_REQUEST", `The recording's ${what} isn't a safe S3 key segment: ${JSON.stringify(s)}`);
  return s;
};

/** RD12 key of the recording folder, without trailing slash. */
export function recordingKey(cfg: Pick<S3Config, "prefix">, ref: Pick<ManifestRef, "id" | "sessionId" | "runId">): string {
  const id = safeId(ref.id, "id");
  let mid: string;
  if (ref.runId !== undefined) {
    if (!RUN_ID_RE.test(ref.runId)) throw new TabAgentError("BAD_REQUEST", `Run ids are [A-Za-z0-9:_-]{1,128}: ${JSON.stringify(ref.runId)}`);
    mid = `runs/${ref.runId}`;
  } else mid = `sessions/${safeId(ref.sessionId, "session id")}`;
  return [cfg.prefix, mid, id].filter(Boolean).join("/");
}

export const s3Uri = (bucket: string, key: string) => `s3://${bucket}/${key}`;

function scopeArgs(cfg: Pick<S3Config, "profile" | "region">): string[] {
  return [...(cfg.profile ? ["--profile", cfg.profile] : []), ...(cfg.region ? ["--region", cfg.region] : [])];
}
function sseArgs(cfg: Pick<S3Config, "sse" | "kmsKeyId">): string[] {
  return ["--sse", cfg.sse, ...(cfg.sse === "aws:kms" && cfg.kmsKeyId ? ["--sse-kms-key-id", cfg.kmsKeyId] : [])];
}

/** The folder, minus manifest.json (uploaded last) and the local upload state. Symlinks are never followed. */
export function folderUploadArgv(dir: string, cfg: S3Config, key: string): string[] {
  return ["s3", "cp", "--recursive", dir, `${s3Uri(cfg.bucket!, key)}/`, "--exclude", MANIFEST_FILE, "--exclude", UPLOAD_STATE_FILE, "--exclude", ZIP_FILE, "--no-follow-symlinks", ...sseArgs(cfg), ...scopeArgs(cfg), "--only-show-errors"];
}

export function fileUploadArgv(file: string, cfg: S3Config, objectKey: string): string[] {
  return ["s3", "cp", file, s3Uri(cfg.bucket!, objectKey), ...sseArgs(cfg), ...scopeArgs(cfg), "--only-show-errors"];
}

export function presignArgv(cfg: Pick<S3Config, "profile" | "region">, bucket: string, objectKey: string, expiresSec: number): string[] {
  if (!Number.isInteger(expiresSec) || expiresSec < 1 || expiresSec > MAX_EXPIRES_SEC) throw new TabAgentError("BAD_REQUEST", `Presigned links last 1 s to 7 days, not ${expiresSec} s`);
  return ["s3", "presign", s3Uri(bucket, objectKey), "--expires-in", String(expiresSec), ...scopeArgs(cfg)];
}

export function publicAccessBlockArgv(cfg: S3Config): string[] {
  return ["s3api", "get-public-access-block", "--bucket", cfg.bucket!, "--output", "json", ...scopeArgs(cfg)];
}

const PAB_FLAGS = ["BlockPublicAcls", "IgnorePublicAcls", "BlockPublicPolicy", "RestrictPublicBuckets"] as const;

/** Which of the four public-access-block flags are off. Empty means fully blocked. */
export function parsePublicAccessBlock(stdout: string): string[] {
  let c: Record<string, unknown> = {};
  try {
    c = JSON.parse(stdout)?.PublicAccessBlockConfiguration ?? {};
  } catch {
    /* unreadable: every flag counts as off */
  }
  return PAB_FLAGS.filter((f) => c[f] !== true);
}

/** The presigned URL from `aws s3 presign` stdout. */
export function parsePresignUrl(stdout: string): string {
  const url = stdout.trim().split(/\s+/)[0] ?? "";
  if (!/^https:\/\/\S+$/.test(url) || !/[?&]X-Amz-(Signature|Credential)=/.test(url)) throw new TabAgentError("INTERNAL", "aws s3 presign did not print a presigned https URL");
  return url;
}

/** "1h".."7d" (also minutes/seconds with units) -> seconds; refuses outside 1 hour to 7 days. */
export function parseExpires(s: string | undefined): number {
  if (s === undefined || s === "") return DEFAULT_EXPIRES_SEC;
  const m = /^(\d+)([smhd])$/.exec(s.trim());
  if (!m) throw new TabAgentError("BAD_REQUEST", `Bad --expires "${s}"; use e.g. 1h, 24h or 7d`);
  const sec = Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as "s" | "m" | "h" | "d"];
  if (sec < MIN_EXPIRES_SEC || sec > MAX_EXPIRES_SEC) throw new TabAgentError("BAD_REQUEST", `--expires is 1h to 7d, not ${s}`);
  return sec;
}

/** RD10: why a recording must not be uploaded, or null. Only the CLI's --force overrides it. */
export function uploadRefusal(m: Pick<ManifestRef, "maskingVersion" | "maskingFailed">, current = CURRENT_MASKING_VERSION): string | null {
  if (m.maskingFailed) return "masking failed for at least one frame of this recording";
  if (typeof m.maskingVersion !== "number" || m.maskingVersion < current) return `it was masked with masking version ${m.maskingVersion ?? "(none)"}, older than the current ${current}`;
  return null;
}

/** manifest.json -> the fields used here; ids fall back to the folder names (RD1 layout). */
export function readManifestRef(dir: string): ManifestRef {
  const p = join(dir, MANIFEST_FILE);
  if (!existsSync(p)) throw new TabAgentError("NOT_FOUND", `No ${MANIFEST_FILE} in ${dir}`);
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    throw new TabAgentError("BAD_REQUEST", `${p} is not valid JSON`);
  }
  const id = typeof j.recordingId === "string" ? j.recordingId : typeof j.id === "string" ? j.id : basename(dir);
  // Session ids can hold characters that don't belong in a key; the store's folder name is path-safe and unique.
  const sid = typeof j.sessionId === "string" ? j.sessionId : "";
  const sessionId = ID_RE.test(sid) ? sid : basename(dirname(dir));
  return {
    id,
    sessionId,
    ...(typeof j.runId === "string" ? { runId: j.runId } : {}),
    ...(typeof j.maskingVersion === "number" ? { maskingVersion: j.maskingVersion } : {}),
    ...(j.maskFailed === true || j.maskingFailed === true ? { maskingFailed: true } : {}),
  };
}

export function readUploadState(dir: string): UploadState | null {
  try {
    const j = JSON.parse(readFileSync(join(dir, UPLOAD_STATE_FILE), "utf8"));
    return j && (j.state === "uploaded" || j.state === "failed") && typeof j.s3Uri === "string" ? (j as UploadState) : null;
  } catch {
    return null;
  }
}

function writeUploadState(dir: string, s: UploadState) {
  const p = join(dir, UPLOAD_STATE_FILE);
  writeFileSync(`${p}.tmp`, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(`${p}.tmp`, p);
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------
/** One line of the CLI's stderr, without anything URL-like (a presigned URL never reaches logs or errors). */
function short(s: string): string {
  return s.replace(/https?:\/\/\S+/g, "<url>").replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * Runs `aws` for uploads and share links. Also looks in the usual install dirs (Homebrew, /usr/local/bin): the
 * daemon's launchd/systemd PATH leaves them out, and that is where the AWS CLI lives.
 */
export const awsRunner: Runner = makeExecRunner({ extraDirs: fallbackBinDirs() });

async function aws(run: Runner, argv: string[], timeoutMs: number): Promise<string> {
  const r = await run("aws", argv, timeoutMs);
  if (r.missing) throw new TabAgentError("UNSUPPORTED", "The AWS CLI (`aws`) is not installed or not on PATH", "Install AWS CLI v2 and sign in (`aws configure sso` or `aws configure`), then retry.");
  if (r.code !== 0) throw new TabAgentError("INTERNAL", `aws ${argv.slice(0, 2).join(" ")} failed: ${short(r.stderr || r.stdout) || `exit ${r.code}`}`, "Check `aws sts get-caller-identity` with the same profile, and that it can write to the bucket.");
  return r.stdout;
}

function readChecked(path: string): string[] {
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(j) ? j.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * RD10: before the first upload to a bucket, check its public-access block. Warns, never fails. A bucket is only
 * remembered once it is confirmed fully blocked, so an open bucket warns on every upload.
 */
export async function checkPublicAccess(cfg: S3Config, deps: Pick<S3Deps, "run" | "checkedPath">): Promise<string | null> {
  const bucket = cfg.bucket!;
  const checked = readChecked(deps.checkedPath);
  if (checked.includes(bucket)) return null;
  const r = await deps.run("aws", publicAccessBlockArgv(cfg), SHORT_TIMEOUT_MS);
  if (r.missing) return null; // the upload itself reports the missing CLI
  if (r.code !== 0) {
    if (/NoSuchPublicAccessBlockConfiguration/.test(r.stderr)) return `Bucket ${bucket} has no public-access block. TabAgent never makes objects public, but turn on Block Public Access for the bucket (or account).`;
    return `Could not read the public-access block of bucket ${bucket} (${short(r.stderr) || `exit ${r.code}`}); check that Block Public Access is on.`;
  }
  const off = parsePublicAccessBlock(r.stdout);
  if (off.length) return `Bucket ${bucket} does not fully block public access (${off.join(", ")} off). TabAgent never makes objects public, but turn on all four Block Public Access settings.`;
  try {
    writeFileSync(deps.checkedPath, JSON.stringify([...checked, bucket]), { mode: 0o600 });
  } catch {
    /* only an optimisation */
  }
  return null;
}

export interface UploadOpts {
  cfg: S3Config;
  /** CLI --force only (RD10); never set from a tool or the extension socket. */
  force?: boolean;
  maskingVersion?: number;
  /** Audit caller: "cli", "extension" or "auto". */
  caller: string;
}

export interface UploadResult {
  id: string;
  s3Uri: string;
  bucket: string;
  key: string;
  bytes: number;
  zipBytes: number;
  warnings: string[];
}

function requireBucket(cfg: S3Config): string {
  if (!cfg.bucket) throw new TabAgentError("BAD_REQUEST", "No S3 bucket set", "Run `tabagent config replay.s3.bucket <name>` first.");
  try {
    return validateBucket(cfg.bucket);
  } catch (e) {
    throw new TabAgentError("BAD_REQUEST", (e as Error).message);
  }
}

/** Upload one recording folder. Records upload.json either way and audits `recording.upload` (no content). */
export async function uploadRecording(dir: string, o: UploadOpts, deps: S3Deps): Promise<UploadResult> {
  const now = deps.now ?? (() => new Date());
  const bucket = requireBucket(o.cfg);
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw new TabAgentError("NOT_FOUND", `No recording folder at ${dir}`);
  const m = readManifestRef(dir);
  const key = recordingKey(o.cfg, m);
  const warnings: string[] = [];
  const refusal = uploadRefusal(m, o.maskingVersion);
  if (refusal) {
    if (!o.force) {
      deps.audit?.event("recording.upload", { id: m.id, bucket, keyPrefix: key, outcome: "refused", reason: refusal }, { caller: o.caller });
      throw new TabAgentError("PERMISSION_DENIED", `Not uploading recording ${m.id}: ${refusal}`, "Re-record it, or upload anyway from a terminal with `tabagent recordings upload <id> --force`.");
    }
    warnings.push(`Uploading despite: ${refusal} (--force).`);
  }
  const pab = await checkPublicAccess({ ...o.cfg, bucket }, deps);
  if (pab) warnings.push(pab);

  const files = listFiles(dir, new Set([UPLOAD_STATE_FILE, `${UPLOAD_STATE_FILE}.tmp`, ZIP_FILE]));
  const bytes = files.reduce((n, f) => n + lstatSync(join(dir, ...f.split("/"))).size, 0);
  const uri = `${s3Uri(bucket, key)}/`;
  const tmp = mkdtempSync(join(deps.tmp ?? tmpdir(), "tabagent-zip-"));
  const cfg = { ...o.cfg, bucket };
  let zipBytes = 0;
  try {
    const zip = join(tmp, ZIP_FILE);
    zipBytes = writeZip(zip, dir, files);
    await aws(deps.run, folderUploadArgv(dir, cfg, key), UPLOAD_TIMEOUT_MS);
    await aws(deps.run, fileUploadArgv(zip, cfg, `${key}/${ZIP_FILE}`), UPLOAD_TIMEOUT_MS);
    await aws(deps.run, fileUploadArgv(join(dir, MANIFEST_FILE), cfg, `${key}/${MANIFEST_FILE}`), SHORT_TIMEOUT_MS);
  } catch (e) {
    const err = e instanceof TabAgentError ? e : new TabAgentError("INTERNAL", (e as Error).message);
    writeUploadState(dir, { state: "failed", s3Uri: uri, bucket, key, at: now().toISOString(), bytes, error: err.message });
    deps.audit?.event("recording.upload", { id: m.id, bucket, keyPrefix: key, bytes, outcome: "error", errorCode: err.code }, { caller: o.caller });
    throw err;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  writeUploadState(dir, { state: "uploaded", s3Uri: uri, bucket, key, at: now().toISOString(), bytes, zipBytes });
  deps.audit?.event("recording.upload", { id: m.id, bucket, keyPrefix: key, bytes, zipBytes, outcome: "ok", ...(o.force && refusal ? { forced: true } : {}) }, { caller: o.caller });
  return { id: m.id, s3Uri: uri, bucket, key, bytes, zipBytes, warnings };
}

export interface ShareResult {
  id: string;
  zipUrl: string;
  manifestUrl: string;
  expiresInSec: number;
  expiresAt: string;
}

/** Presign replay.zip and manifest.json of an uploaded recording. Audits `recording.share` without the URLs. */
export async function shareRecording(dir: string, o: { cfg: S3Config; expiresSec: number; caller: string }, deps: S3Deps): Promise<ShareResult> {
  const now = deps.now ?? (() => new Date());
  const m = readManifestRef(dir);
  const st = readUploadState(dir);
  if (!st || st.state !== "uploaded") throw new TabAgentError("NOT_FOUND", `Recording ${m.id} has not been uploaded`, "Run `tabagent recordings upload <id>` first.");
  const bucket = validateBucket(st.bucket);
  const zipUrl = parsePresignUrl(await aws(deps.run, presignArgv(o.cfg, bucket, `${st.key}/${ZIP_FILE}`, o.expiresSec), SHORT_TIMEOUT_MS));
  const manifestUrl = parsePresignUrl(await aws(deps.run, presignArgv(o.cfg, bucket, `${st.key}/${MANIFEST_FILE}`, o.expiresSec), SHORT_TIMEOUT_MS));
  deps.audit?.event("recording.share", { id: m.id, bucket, keyPrefix: st.key, expiresInSec: o.expiresSec }, { caller: o.caller });
  return { id: m.id, zipUrl, manifestUrl, expiresInSec: o.expiresSec, expiresAt: new Date(now().getTime() + o.expiresSec * 1000).toISOString() };
}
