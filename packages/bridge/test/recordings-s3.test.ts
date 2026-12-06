// #174 (RD9, RD10, RD12): S3 upload and presigned shares. A stub `aws` on PATH records argv and copies into a fake
// bucket folder, so these run the real execFile adapter without touching AWS.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseFlags } from "../src/args";
import { configCommand, recordingsCommand } from "../src/commands";
import { newRecordingId } from "../src/recordings";
import {
  checkPublicAccess,
  CURRENT_MASKING_VERSION,
  fileUploadArgv,
  folderUploadArgv,
  parseExpires,
  parsePresignUrl,
  parsePublicAccessBlock,
  presignArgv,
  readUploadState,
  recordingKey,
  shareRecording,
  uploadRecording,
  uploadRefusal,
} from "../src/recordings/s3";
import { findRecordingDir, recordingsS3Command } from "../src/recordings/s3-cli";
import { normalisePrefix, readS3Config, S3_DEFAULTS, setS3Key, validateBucket, validateKmsKeyId, validateProfile, validateRegion, type S3Config } from "../src/recordings/s3-config";
import { crc32, listFiles, writeZip } from "../src/recordings/zip";
import { execRunner, fallbackBinDirs, makeExecRunner, withFallbackDirs } from "../src/setup";
import { getTool, MASKING_VERSION, toolsForProfiles } from "@tabagent/protocol";
import { EXT_ID, FakeExt, pairedExt, startDaemon } from "./helpers";

const STUB = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "aws-stub.cjs");

let stubDir: string;
let home: string;
let prevPath: string | undefined;
let prevHome: string | undefined;

const calls = (): string[][] => {
  try {
    return readFileSync(join(stubDir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const cps = () => calls().filter((c) => c[0] === "s3" && c[1] === "cp");
const bucketFile = (bucket: string, key: string) => join(stubDir, "s3", bucket, ...key.split("/"));

interface Audited {
  event: string;
  data?: Record<string, unknown>;
  who?: { caller: string };
}
let audited: Audited[];
const audit = { event: (event: string, data?: Record<string, unknown>, who?: { caller: string }) => audited.push({ event, data, who }) };

function recording(opts: { session?: string; id?: string; manifest?: Record<string, unknown> } = {}): string {
  const session = opts.session ?? "s-1";
  const id = opts.id ?? "rec-1";
  const dir = join(home, "recordings", session, id);
  mkdirSync(join(dir, "frames"), { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ formatVersion: 1, id, sessionId: session, maskingVersion: CURRENT_MASKING_VERSION, ...opts.manifest }));
  writeFileSync(join(dir, "steps.jsonl"), '{"seq":1,"tool":"nav.goto","frame":"frames/000001.jpg"}\n'.repeat(20));
  writeFileSync(join(dir, "frames", "000001.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]));
  return dir;
}

const cfg = (o: Partial<S3Config> = {}): S3Config => ({ ...S3_DEFAULTS, bucket: "my-replays", ...o });
const deps = () => ({ run: execRunner, audit, checkedPath: join(home, "replay-s3-checked.json"), now: () => new Date("2026-11-28T12:00:00Z") });

/** Minimal zip reader for assertions: name -> contents. */
function unzip(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < n; i++) {
    expect(buf.readUInt32LE(p)).toBe(0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extra = buf.readUInt16LE(p + 30);
    const comment = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const lName = buf.readUInt16LE(local + 26);
    const lExtra = buf.readUInt16LE(local + 28);
    const body = buf.subarray(local + 30 + lName + lExtra, local + 30 + lName + lExtra + csize);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

beforeEach(() => {
  stubDir = mkdtempSync(join(tmpdir(), "tabagent-aws-"));
  copyFileSync(STUB, join(stubDir, "aws"));
  chmodSync(join(stubDir, "aws"), 0o755);
  home = mkdtempSync(join(tmpdir(), "tabagent-s3home-"));
  prevPath = process.env.PATH;
  prevHome = process.env.TABAGENT_HOME;
  process.env.PATH = `${stubDir}:${prevPath}`;
  process.env.TABAGENT_HOME = home;
  audited = [];
});
afterEach(() => {
  process.env.PATH = prevPath;
  if (prevHome === undefined) delete process.env.TABAGENT_HOME;
  else process.env.TABAGENT_HOME = prevHome;
});

// ---------------------------------------------------------------------------
describe("replay.s3 config validation", () => {
  it.each([
    ["my-replays", true],
    ["a.b.c", true],
    ["ab", false],
    ["a".repeat(64), false],
    ["My-Bucket", false],
    ["-bucket", false],
    ["bucket-", false],
    ["a..b", false],
    ["192.168.1.1", false],
    ["xn--bucket", false],
    ["bucket-s3alias", false],
    ["bucket--ol-s3", false],
    ["under_score", false],
    ["s3://bucket", false],
  ])("bucket %s valid=%s", (b, valid) => {
    if (valid) expect(validateBucket(b)).toBe(b);
    else expect(() => validateBucket(b)).toThrow();
  });

  it("normalises prefixes and refuses traversal", () => {
    expect(normalisePrefix("/tabagent/")).toBe("tabagent");
    expect(normalisePrefix("a//b///c/")).toBe("a/b/c");
    expect(normalisePrefix("")).toBe("");
    expect(() => normalisePrefix("a/../b")).toThrow(/\.\./);
    expect(() => normalisePrefix("./a")).toThrow();
    expect(() => normalisePrefix("a b")).toThrow();
  });

  it("validates profile, region and KMS key ids so nothing flag-like reaches argv", () => {
    expect(validateProfile("work-sso")).toBe("work-sso");
    expect(() => validateProfile("--debug")).toThrow();
    expect(validateRegion("us-east-1")).toBe("us-east-1");
    expect(validateRegion("us-gov-west-1")).toBe("us-gov-west-1");
    expect(() => validateRegion("useast1")).toThrow();
    expect(validateKmsKeyId("1234abcd-12ab-34cd-56ef-1234567890ab")).toBeTruthy();
    expect(validateKmsKeyId("alias/replays")).toBe("alias/replays");
    expect(validateKmsKeyId("arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab")).toBeTruthy();
    expect(() => validateKmsKeyId("--sse-c")).toThrow();
  });

  it("stores the section under replay.s3, keeps other config, resets with off, and ignores bad stored values", () => {
    const path = join(home, "config.json");
    writeFileSync(path, JSON.stringify({ port: 1234, replay: { record: "always" } }));
    expect(setS3Key("bucket", "my-replays", path).bucket).toBe("my-replays");
    expect(setS3Key("prefix", "/team/replays/", path).prefix).toBe("team/replays");
    expect(setS3Key("sse", "AES256", path).sse).toBe("AES256");
    expect(setS3Key("auto", "on", path).auto).toBe(true);
    expect(() => setS3Key("sse", "none-such", path)).toThrow(/aws:kms or AES256/);
    expect(() => setS3Key("bucket", "Bad_Bucket", path)).toThrow();
    expect(() => setS3Key("acl", "public-read", path)).toThrow(/Unknown key/);
    expect(() => setS3Key("auto", "yes", path)).toThrow();
    const raw = JSON.parse(readFileSync(path, "utf8"));
    expect(raw.port).toBe(1234);
    expect(raw.replay.record).toBe("always");
    expect(raw.replay.s3).toMatchObject({ bucket: "my-replays", prefix: "team/replays", sse: "AES256", auto: true });
    expect(setS3Key("sse", "default", path).sse).toBe("aws:kms");
    expect(setS3Key("bucket", "off", path).bucket).toBeNull();
    writeFileSync(path, JSON.stringify({ replay: { s3: { bucket: "NOPE", prefix: "../x", sse: "x", profile: "-p", region: 3 } } }));
    expect(readS3Config(path)).toEqual(S3_DEFAULTS);
  });

  it("tabagent config replay.s3.* sets and shows the section", () => {
    expect(configCommand(["replay.s3.bucket", "my-replays"]).out[0]).toContain('"my-replays"');
    expect(configCommand(["replay.s3.profile", "work"]).code).toBe(0);
    expect(configCommand(["replay.s3.auto", "on"]).out[0]).toBe("replay.s3.auto = on");
    const bad = configCommand(["replay.s3.bucket", "UPPER"]);
    expect(bad.code).toBe(1);
    expect(bad.err.join("\n")).toContain("lowercase");
    expect(JSON.parse(configCommand(["replay.s3"]).out[0])).toMatchObject({ bucket: "my-replays", profile: "work", auto: true, sse: "aws:kms" });
    expect(configCommand(["replay.s3.nope", "x"]).code).toBe(1);
  });
});

// ---------------------------------------------------------------------------
describe("pure builders", () => {
  it("lays keys out by run id, else by session (RD12)", () => {
    expect(recordingKey({ prefix: "tabagent" }, { id: "r1", sessionId: "s1", runId: "web:turn_42" })).toBe("tabagent/runs/web:turn_42/r1");
    expect(recordingKey({ prefix: "tabagent" }, { id: "r1", sessionId: "s1" })).toBe("tabagent/sessions/s1/r1");
    expect(recordingKey({ prefix: "" }, { id: "r1", sessionId: "s1" })).toBe("sessions/s1/r1");
    expect(() => recordingKey({ prefix: "p" }, { id: "r1", sessionId: "s1", runId: "web/../x" })).toThrow(/Run ids/);
    expect(() => recordingKey({ prefix: "p" }, { id: "..", sessionId: "s1" })).toThrow();
    expect(() => recordingKey({ prefix: "p" }, { id: "r1", sessionId: "a/b" })).toThrow();
  });

  it("always passes SSE, KMS key only with aws:kms, profile and region when set, and never --acl", () => {
    const k = folderUploadArgv("/d", cfg({ kmsKeyId: "alias/r", profile: "work", region: "eu-west-1" }), "tabagent/sessions/s/r");
    expect(k).toEqual(["s3", "cp", "--recursive", "/d", "s3://my-replays/tabagent/sessions/s/r/", "--exclude", "manifest.json", "--exclude", "upload.json", "--exclude", "replay.zip", "--no-follow-symlinks", "--sse", "aws:kms", "--sse-kms-key-id", "alias/r", "--profile", "work", "--region", "eu-west-1", "--only-show-errors"]);
    const a = fileUploadArgv("/z", cfg({ sse: "AES256", kmsKeyId: "alias/r" }), "k/replay.zip");
    expect(a).toEqual(["s3", "cp", "/z", "s3://my-replays/k/replay.zip", "--sse", "AES256", "--only-show-errors"]);
    for (const argv of [k, a]) expect(argv.some((x) => /acl|public/i.test(x))).toBe(false);
  });

  it("presign argv caps expiry at 7 days", () => {
    expect(presignArgv(cfg({ profile: "work" }), "b-1", "k/replay.zip", 3600)).toEqual(["s3", "presign", "s3://b-1/k/replay.zip", "--expires-in", "3600", "--profile", "work"]);
    expect(() => presignArgv(cfg(), "b-1", "k", 604_801)).toThrow();
  });

  it("parses --expires between 1h and 7d", () => {
    expect(parseExpires(undefined)).toBe(86_400);
    expect(parseExpires("1h")).toBe(3600);
    expect(parseExpires("7d")).toBe(604_800);
    expect(parseExpires("90m")).toBe(5400);
    expect(() => parseExpires("8d")).toThrow(/1h to 7d/);
    expect(() => parseExpires("30m")).toThrow(/1h to 7d/);
    expect(() => parseExpires("soon")).toThrow(/Bad --expires/);
  });

  it("parses presign output and refuses anything that is not a signed https URL", () => {
    const url = "https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=x&X-Amz-Signature=y";
    expect(parsePresignUrl(`${url}\n`)).toBe(url);
    expect(() => parsePresignUrl("")).toThrow();
    expect(() => parsePresignUrl("http://b/k?X-Amz-Signature=y")).toThrow();
    expect(() => parsePresignUrl("https://b/k")).toThrow();
  });

  it("parses the public-access block", () => {
    const all = { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true };
    expect(parsePublicAccessBlock(JSON.stringify({ PublicAccessBlockConfiguration: all }))).toEqual([]);
    expect(parsePublicAccessBlock(JSON.stringify({ PublicAccessBlockConfiguration: { ...all, BlockPublicPolicy: false } }))).toEqual(["BlockPublicPolicy"]);
    expect(parsePublicAccessBlock("garbage")).toHaveLength(4);
  });

  it.each([
    [{ maskingVersion: CURRENT_MASKING_VERSION }, null],
    [{ maskingVersion: CURRENT_MASKING_VERSION + 1 }, null],
    [{ maskingVersion: CURRENT_MASKING_VERSION - 1 }, /older than the current/],
    [{}, /\(none\)/],
    [{ maskingVersion: CURRENT_MASKING_VERSION, maskingFailed: true }, /masking failed/],
  ])("refusal for %j", (m, want) => {
    const r = uploadRefusal(m);
    if (want === null) expect(r).toBeNull();
    else expect(r).toMatch(want);
  });
});

// ---------------------------------------------------------------------------
describe("replay.zip", () => {
  it("holds every regular file (deflated or stored) and skips symlinks and excluded names", () => {
    const dir = recording();
    writeFileSync(join(home, "outside.txt"), "secret");
    symlinkSync(join(home, "outside.txt"), join(dir, "link.txt"));
    writeFileSync(join(dir, "upload.json"), "{}");
    const files = listFiles(dir, new Set(["upload.json"]));
    expect(files).toEqual(["frames/000001.jpg", "manifest.json", "steps.jsonl"]);
    const out = join(home, "r.zip");
    const size = writeZip(out, dir, files);
    const buf = readFileSync(out);
    expect(buf.length).toBe(size);
    const z = unzip(buf);
    expect([...z.keys()]).toEqual(files);
    expect(z.get("steps.jsonl")!.toString()).toBe(readFileSync(join(dir, "steps.jsonl"), "utf8"));
    expect(z.get("frames/000001.jpg")).toEqual(readFileSync(join(dir, "frames", "000001.jpg")));
  });

  it("crc32 matches the standard check value", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });
});

// ---------------------------------------------------------------------------
describe("upload through a stub aws on PATH", () => {
  it("uploads the folder, then replay.zip, then manifest.json last, under sessions/<sessionId>/<id>/, and records upload.json", async () => {
    const dir = recording();
    const r = await uploadRecording(dir, { cfg: cfg({ profile: "work", region: "us-east-1" }), caller: "cli" }, deps());
    expect(r).toMatchObject({ id: "rec-1", s3Uri: "s3://my-replays/tabagent/sessions/s-1/rec-1/", key: "tabagent/sessions/s-1/rec-1", warnings: [] });
    const c = cps();
    expect(c).toHaveLength(3);
    expect(c[0].slice(0, 5)).toEqual(["s3", "cp", "--recursive", dir, "s3://my-replays/tabagent/sessions/s-1/rec-1/"]);
    expect(c[1][3]).toBe("s3://my-replays/tabagent/sessions/s-1/rec-1/replay.zip");
    expect(c[2]).toEqual(["s3", "cp", join(dir, "manifest.json"), "s3://my-replays/tabagent/sessions/s-1/rec-1/manifest.json", "--sse", "aws:kms", "--profile", "work", "--region", "us-east-1", "--only-show-errors"]);
    for (const argv of calls()) {
      expect(argv.join(" ")).not.toMatch(/--acl|public-read/);
      if (argv[1] === "cp") expect(argv).toEqual(expect.arrayContaining(["--sse", "aws:kms", "--profile", "work", "--region", "us-east-1"]));
    }
    // the fake bucket now holds the RD12 layout
    const key = "tabagent/sessions/s-1/rec-1";
    for (const f of ["manifest.json", "steps.jsonl", "frames/000001.jpg", "replay.zip"]) expect(existsSync(bucketFile("my-replays", `${key}/${f}`))).toBe(true);
    expect(existsSync(bucketFile("my-replays", `${key}/upload.json`))).toBe(false);
    const zip = unzip(readFileSync(bucketFile("my-replays", `${key}/replay.zip`)));
    expect([...zip.keys()]).toEqual(["frames/000001.jpg", "manifest.json", "steps.jsonl"]);
    expect(readUploadState(dir)).toEqual({ state: "uploaded", s3Uri: r.s3Uri, bucket: "my-replays", key, at: "2026-11-28T12:00:00.000Z", bytes: r.bytes, zipBytes: r.zipBytes });
    expect(audited).toEqual([{ event: "recording.upload", data: { id: "rec-1", bucket: "my-replays", keyPrefix: key, bytes: r.bytes, zipBytes: r.zipBytes, outcome: "ok" }, who: { caller: "cli" } }]);
  });

  it("puts run-tagged recordings under runs/<runId>/", async () => {
    const dir = recording({ manifest: { runId: "web:turn_9" } });
    const r = await uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps());
    expect(r.s3Uri).toBe("s3://my-replays/tabagent/runs/web:turn_9/rec-1/");
    expect(existsSync(bucketFile("my-replays", "tabagent/runs/web:turn_9/rec-1/manifest.json"))).toBe(true);
  });

  it("reads the store's manifest fields (recordingId, maskFailed) and keys an unsafe session id by its folder", async () => {
    const dir = join(home, "recordings", "web_turn_1-abcd1234", "r-0123456789abcdef");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ formatVersion: 1, recordingId: "r-0123456789abcdef", sessionId: "web turn/1", maskingVersion: CURRENT_MASKING_VERSION, maskFailed: false }));
    const r = await uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps());
    expect(r.s3Uri).toBe("s3://my-replays/tabagent/sessions/web_turn_1-abcd1234/r-0123456789abcdef/");
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ formatVersion: 1, recordingId: "r-0123456789abcdef", sessionId: "s", maskingVersion: CURRENT_MASKING_VERSION, maskFailed: true }));
    await expect(uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("refuses stale masking and masking failures without --force, audits the refusal, and runs no aws", async () => {
    for (const manifest of [{ maskingVersion: 0 }, { maskingFailed: true }]) {
      const dir = recording({ id: `r-${Object.keys(manifest)[0]}`, manifest });
      await expect(uploadRecording(dir, { cfg: cfg(), caller: "extension" }, deps())).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
      expect(readUploadState(dir)).toBeNull();
    }
    expect(calls()).toEqual([]);
    expect(audited.map((a) => a.data?.outcome)).toEqual(["refused", "refused"]);
  });

  it("--force uploads anyway with a warning and marks the audit record", async () => {
    const dir = recording({ manifest: { maskingFailed: true } });
    const r = await uploadRecording(dir, { cfg: cfg(), force: true, caller: "cli" }, deps());
    expect(r.warnings[0]).toMatch(/masking failed.*--force/);
    expect(audited[0].data).toMatchObject({ outcome: "ok", forced: true });
  });

  it("refuses without a bucket, or with an invalid one", async () => {
    const dir = recording();
    await expect(uploadRecording(dir, { cfg: cfg({ bucket: null }), caller: "cli" }, deps())).rejects.toThrow(/No S3 bucket/);
    await expect(uploadRecording(dir, { cfg: cfg({ bucket: "Not_Valid" }), caller: "cli" }, deps())).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(calls()).toEqual([]);
  });

  it("records a failed state when a copy fails, and keeps manifest.json off S3", async () => {
    const dir = recording();
    writeFileSync(join(stubDir, "fail-2"), "upload failed: An error occurred (AccessDenied) when calling the PutObject operation\n");
    await expect(uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps())).rejects.toThrow(/AccessDenied/);
    expect(readUploadState(dir)).toMatchObject({ state: "failed", s3Uri: "s3://my-replays/tabagent/sessions/s-1/rec-1/" });
    expect(existsSync(bucketFile("my-replays", "tabagent/sessions/s-1/rec-1/manifest.json"))).toBe(false);
    expect(audited[0].data).toMatchObject({ outcome: "error", errorCode: "INTERNAL" });
  });

  it("reports a missing AWS CLI", async () => {
    const dir = recording();
    process.env.PATH = "/nonexistent";
    // no fallback dirs: a machine with a real aws in /opt/homebrew/bin must not run it from this test
    await expect(uploadRecording(dir, { cfg: cfg(), caller: "cli" }, { ...deps(), run: makeExecRunner({ extraDirs: [] }) })).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });
});

// The daemon is started by launchd/systemd with a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin), which leaves out
// where Homebrew and the AWS installer put `aws`.
describe("aws outside the daemon's bare PATH", () => {
  // the stub is a `#!/usr/bin/env node` script, so node's own dir stays on PATH; the stub's dir does not
  const barePath = () => `${dirname(process.execPath)}:/usr/bin:/bin`;

  it("uploads with an aws that is only in a fallback bin dir", async () => {
    const dir = recording();
    process.env.PATH = barePath();
    const r = await uploadRecording(dir, { cfg: cfg(), caller: "extension" }, { ...deps(), run: makeExecRunner({ extraDirs: [stubDir] }) });
    expect(r.s3Uri).toBe("s3://my-replays/tabagent/sessions/s-1/rec-1/");
    expect(cps()).toHaveLength(3);
  });

  it("still reports a missing AWS CLI when no fallback dir has it", async () => {
    const dir = recording();
    process.env.PATH = barePath();
    await expect(uploadRecording(dir, { cfg: cfg(), caller: "extension" }, { ...deps(), run: makeExecRunner({ extraDirs: [join(stubDir, "nope")] }) })).rejects.toMatchObject({ code: "UNSUPPORTED" });
  });

  it("prefers the PATH's own aws over a fallback dir", async () => {
    const other = mkdtempSync(join(tmpdir(), "tabagent-aws-other-"));
    writeFileSync(join(other, "aws"), "#!/bin/sh\nexit 9\n");
    chmodSync(join(other, "aws"), 0o755);
    const r = await makeExecRunner({ extraDirs: [other] })("aws", ["s3", "ls"]);
    expect(r.code).not.toBe(9);
    expect(calls()).toEqual([["s3", "ls"]]);
  });

  it("looks in Homebrew's and /usr/local's bin on macOS, /usr/local and snap on Linux, nowhere extra on Windows", () => {
    expect(fallbackBinDirs("darwin")).toEqual(["/opt/homebrew/bin", "/usr/local/bin"]);
    expect(fallbackBinDirs("linux")).toEqual(["/usr/local/bin", "/snap/bin"]);
    expect(fallbackBinDirs("win32")).toEqual([]);
  });

  it("appends only the fallback dirs the PATH lacks", () => {
    expect(withFallbackDirs("/usr/bin:/bin", ["/opt/homebrew/bin", "/usr/local/bin"])).toBe("/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin");
    expect(withFallbackDirs("/usr/local/bin:/usr/bin", ["/opt/homebrew/bin", "/usr/local/bin"])).toBe("/usr/local/bin:/usr/bin:/opt/homebrew/bin");
    expect(withFallbackDirs(undefined, ["/usr/local/bin"])).toBe("/usr/local/bin");
    expect(withFallbackDirs("/usr/bin", [])).toBe("/usr/bin");
  });
});

describe("public-access block check (RD10)", () => {
  it("warns (does not fail) when the bucket is not fully blocked, and checks again next time", async () => {
    writeFileSync(join(stubDir, "pab.json"), JSON.stringify({ PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: false, RestrictPublicBuckets: false } }));
    const dir = recording();
    const r = await uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps());
    expect(r.warnings).toEqual([expect.stringMatching(/does not fully block public access \(BlockPublicPolicy, RestrictPublicBuckets off\)/)]);
    await uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps());
    expect(calls().filter((c) => c[0] === "s3api")).toHaveLength(2);
  });

  it("warns when there is no block configuration at all", async () => {
    writeFileSync(join(stubDir, "pab.stderr"), "An error occurred (NoSuchPublicAccessBlockConfiguration) when calling the GetPublicAccessBlock operation\n");
    expect(await checkPublicAccess(cfg(), deps())).toMatch(/has no public-access block/);
    writeFileSync(join(stubDir, "pab.stderr"), "An error occurred (AccessDenied)\n");
    expect(await checkPublicAccess(cfg(), deps())).toMatch(/Could not read the public-access block/);
  });

  it("checks a fully blocked bucket only before its first upload", async () => {
    const dir = recording();
    await uploadRecording(dir, { cfg: cfg({ profile: "work" }), caller: "cli" }, deps());
    await uploadRecording(dir, { cfg: cfg({ profile: "work" }), caller: "cli" }, deps());
    const pab = calls().filter((c) => c[0] === "s3api");
    expect(pab).toEqual([["s3api", "get-public-access-block", "--bucket", "my-replays", "--output", "json", "--profile", "work"]]);
  });
});

describe("share", () => {
  it("presigns replay.zip and manifest.json of the uploaded key and audits without URLs", async () => {
    const dir = recording({ manifest: { runId: "web:t1" } });
    await uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps());
    audited = [];
    const s = await shareRecording(dir, { cfg: cfg({ profile: "work" }), expiresSec: 7200, caller: "cli" }, deps());
    expect(s.zipUrl).toMatch(/^https:\/\/my-replays\.s3\.us-east-1\.amazonaws\.com\/tabagent\/runs\/web:t1\/rec-1\/replay\.zip\?/);
    expect(s.manifestUrl).toContain("/manifest.json?");
    expect(s.expiresAt).toBe("2026-11-28T14:00:00.000Z");
    expect(calls().filter((c) => c[1] === "presign")).toEqual([
      ["s3", "presign", "s3://my-replays/tabagent/runs/web:t1/rec-1/replay.zip", "--expires-in", "7200", "--profile", "work"],
      ["s3", "presign", "s3://my-replays/tabagent/runs/web:t1/rec-1/manifest.json", "--expires-in", "7200", "--profile", "work"],
    ]);
    expect(audited).toEqual([{ event: "recording.share", data: { id: "rec-1", bucket: "my-replays", keyPrefix: "tabagent/runs/web:t1/rec-1", expiresInSec: 7200 }, who: { caller: "cli" } }]);
    expect(JSON.stringify(audited)).not.toMatch(/Signature|https:/);
  });

  it("refuses a recording that was never uploaded", async () => {
    const dir = recording();
    await expect(shareRecording(dir, { cfg: cfg(), expiresSec: 3600, caller: "cli" }, deps())).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("tabagent recordings upload|share", () => {
  const run = (argv: string[]) => {
    const { f, rest } = parseFlags(argv);
    return recordingsS3Command(rest, f, { audit, checkedPath: join(home, "checked.json") });
  };

  it("finds the recording by id, uploads, then shares with --expires", async () => {
    configCommand(["replay.s3.bucket", "my-replays"]);
    recording({ session: "s-9", id: "rec-7" });
    expect(findRecordingDir("rec-7")).toBe(join(home, "recordings", "s-9", "rec-7"));
    expect(findRecordingDir("../etc")).toBeNull();
    const up = await run(["upload", "rec-7"]);
    expect(up.code).toBe(0);
    expect(up.out[0]).toContain("s3://my-replays/tabagent/sessions/s-9/rec-7/");
    const sh = await run(["share", "rec-7", "--expires", "2h", "--json"]);
    expect(sh.code).toBe(0);
    expect(JSON.parse(sh.out[0])).toMatchObject({ id: "rec-7", expiresInSec: 7200 });
    expect((await run(["share", "rec-7", "--expires", "9d"])).err[0]).toMatch(/1h to 7d/);
  });

  it("--force overrides a refusal only from the CLI, before or after the id", async () => {
    configCommand(["replay.s3.bucket", "my-replays"]);
    recording({ id: "rec-f", manifest: { maskingFailed: true } });
    const refused = await run(["upload", "rec-f"]);
    expect(refused.code).toBe(1);
    expect(refused.err[0]).toMatch(/^PERMISSION_DENIED: Not uploading recording rec-f: masking failed/);
    const forced = await run(["upload", "--force", "rec-f", "--json"]);
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.out[0]).warnings[0]).toMatch(/--force/);
  });

  it("explains usage and unknown ids", async () => {
    expect((await run([])).err[0]).toMatch(/^Usage/);
    expect((await run(["upload", "nope"])).err[0]).toBe("NOT_FOUND: No recording nope");
  });
});

describe("recording.upload on the extension socket (Replay page button)", () => {
  it("uploads for the paired extension, advertises the feature, refuses RD10 recordings even with force, and is no tool", async () => {
    const { d } = await startDaemon({}, home);
    try {
      configCommand(["replay.s3.bucket", "my-replays"]);
      recording({ id: "rec-ok" });
      recording({ id: "rec-bad", manifest: { maskingVersion: 0 } });
      const e = await pairedExt(d);
      e.send({ type: "recording.upload", id: "u1", recordingId: "rec-ok" });
      const ok = await e.next("recording.uploaded", (m) => m.id === "u1", 10_000);
      expect(ok).toMatchObject({ ok: true, result: { id: "rec-ok", s3Uri: "s3://my-replays/tabagent/sessions/s-1/rec-ok/" } });
      e.send({ type: "recording.upload", id: "u2", recordingId: "rec-bad", force: true });
      const bad = await e.next("recording.uploaded", (m) => m.id === "u2", 10_000);
      expect(bad).toMatchObject({ ok: false, error: { code: "PERMISSION_DENIED" } });
      expect(bad.error.hint).toContain("--force");
      e.send({ type: "recording.upload", id: "u3", recordingId: "missing" });
      expect(await e.next("recording.uploaded", (m) => m.id === "u3")).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      e.send({ type: "recording.upload", id: "u4", recordingId: "../x" });
      await expect(e.next("recording.uploaded", (m) => m.id === "u4", 300)).rejects.toThrow(/timeout/);
      const log = readFileSync(join(home, "audit.jsonl"), "utf8");
      expect(log).toContain('"event":"recording.upload"');
      expect(log).toContain('"caller":"extension"');
      e.close();
    } finally {
      await d.stop();
    }
    // RD11: agents can't upload, share or delete: no such tool in any profile.
    for (const t of ["recording.upload", "recording.share", "recording.delete", "recordings.upload"]) expect(getTool(t)).toBeUndefined();
    expect(toolsForProfiles("full").some((t) => /^recording/.test(t.name))).toBe(false);
  });

  it("advertises the feature in welcome, and an unpaired socket gets nothing", async () => {
    const { d } = await startDaemon({}, home);
    try {
      recording({ id: "rec-x" });
      const stranger = new FakeExt(d.port, EXT_ID);
      await stranger.opened();
      stranger.send({ type: "recording.upload", id: "u1", recordingId: "rec-x" });
      await expect(stranger.next("recording.uploaded", () => true, 300)).rejects.toThrow(/timeout/);
      expect(calls()).toEqual([]);
      stranger.close();
      const e = new FakeExt(d.port, EXT_ID);
      const welcome = await e.hello({ pairCode: d.pairCode, features: [] });
      expect(welcome.features).toContain("recording.upload");
      e.close();
    } finally {
      await d.stop();
    }
  });
});

describe("with the recording store (#171)", () => {
  it("replay.s3.auto uploads a recording when the extension stops it, and list --json reports the upload", async () => {
    const { d } = await startDaemon({}, home);
    try {
      configCommand(["replay.s3.bucket", "my-replays"]);
      configCommand(["replay.s3.auto", "on"]);
      const e = await pairedExt(d, undefined, ["files.resolve", "recording"]);
      const recordingId = newRecordingId();
      const startedAt = Date.parse("2026-11-28T10:00:00Z");
      e.send({ type: "recording.start", recordingId, sessionId: "mcp:local:42-abc", label: "agent", startedAt, source: "session", runId: "web:turn_5", maskingVersion: MASKING_VERSION });
      e.send({ type: "recording.step", recordingId, ts: startedAt + 10, tabId: 1, url: "https://a.test/x?token=1", tool: "nav.goto", outcome: "ok", ms: 5 });
      e.send({ type: "recording.stop", recordingId, endedAt: startedAt + 5000 });
      await expect.poll(() => d.uploads.size, { timeout: 5000 }).toBeGreaterThan(0);
      await Promise.all([...d.uploads]);
      const key = `tabagent/runs/web:turn_5/${recordingId}`;
      expect(existsSync(bucketFile("my-replays", `${key}/manifest.json`))).toBe(true);
      expect(existsSync(bucketFile("my-replays", `${key}/steps.jsonl`))).toBe(true);
      const list = recordingsCommand(["list"], parseFlags(["--json", "--run", "web:turn_5"]).f);
      expect(JSON.parse(list.out[0])).toMatchObject([{ id: recordingId, runId: "web:turn_5", upload: { state: "uploaded", s3Uri: `s3://my-replays/${key}/` } }]);
      expect(recordingsCommand(["list"], {}).out[0]).toContain(`s3://my-replays/${key}/`);
      expect(readFileSync(join(home, "audit.jsonl"), "utf8")).toMatch(/"event":"recording.upload".*"caller":"auto"/);
      e.close();
    } finally {
      await d.stop();
    }
  });

  it("does nothing on stop when auto is off", async () => {
    const { d } = await startDaemon({}, home);
    try {
      configCommand(["replay.s3.bucket", "my-replays"]);
      const e = await pairedExt(d, undefined, ["files.resolve", "recording"]);
      const recordingId = newRecordingId();
      e.send({ type: "recording.start", recordingId, sessionId: "s", label: "agent", startedAt: Date.now(), source: "session", maskingVersion: MASKING_VERSION });
      e.send({ type: "recording.stop", recordingId, endedAt: Date.now() });
      await new Promise((r) => setTimeout(r, 300));
      expect(d.uploads.size).toBe(0);
      expect(calls()).toEqual([]);
      await d.autoUpload(recordingId);
      expect(calls()).toEqual([]);
      e.close();
    } finally {
      await d.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe("#173 motion travels with the recording", () => {
  it("motion/*.jsonl.gz is uploaded with the folder and is inside replay.zip", async () => {
    const dir = recording({ id: "rec-m", manifest: { modes: ["steps", "motion"], motion: { chunks: 2, events: 3, bytes: 20 } } });
    mkdirSync(join(dir, "motion"));
    writeFileSync(join(dir, "motion", "000001.jsonl.gz"), Buffer.from([0x1f, 0x8b, 1, 2]));
    writeFileSync(join(dir, "motion", "000002.jsonl.gz"), Buffer.from([0x1f, 0x8b, 3, 4]));
    const r = await uploadRecording(dir, { cfg: cfg(), caller: "cli" }, deps());
    const key = "tabagent/sessions/s-1/rec-m";
    for (const f of ["motion/000001.jsonl.gz", "motion/000002.jsonl.gz"]) expect(existsSync(bucketFile("my-replays", `${key}/${f}`)), f).toBe(true);
    const zip = unzip(readFileSync(bucketFile("my-replays", `${key}/replay.zip`)));
    expect([...zip.keys()]).toEqual(["frames/000001.jpg", "manifest.json", "motion/000001.jsonl.gz", "motion/000002.jsonl.gz", "steps.jsonl"]);
    expect(zip.get("motion/000002.jsonl.gz")).toEqual(Buffer.from([0x1f, 0x8b, 3, 4]));
    expect(r.bytes).toBeGreaterThan(0);
  });
});
