// #174 S3 upload end to end through the built CLI and a stub `aws` on PATH (no AWS account, no browser):
// config -> upload -> share, the fake bucket's RD12 layout, upload.json, and the audit log without URLs.
import { execFile } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/bridge/dist/cli.js");
const STUB = join(ROOT, "packages/bridge/test/fixtures/aws-stub.cjs");

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

test("recordings upload and share through the built CLI with a stub aws", async () => {
  const stubDir = mkdtempSync(join(tmpdir(), "tabagent-e2e-aws-"));
  copyFileSync(STUB, join(stubDir, "aws"));
  chmodSync(join(stubDir, "aws"), 0o755);
  const home = mkdtempSync(join(tmpdir(), "tabagent-e2e-s3-"));
  const env = { TABAGENT_HOME: home, PATH: `${stubDir}:${process.env.PATH}` };
  const dir = join(home, "recordings", "s-e2e", "rec-e2e");
  mkdirSync(join(dir, "frames"), { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ formatVersion: 1, id: "rec-e2e", sessionId: "s-e2e", runId: "web:turn_1", maskingVersion: 1 }));
  writeFileSync(join(dir, "steps.jsonl"), '{"seq":1,"tool":"nav.goto"}\n');
  writeFileSync(join(dir, "frames", "000001.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

  expect((await cli(["config", "replay.s3.bucket", "Bad_Bucket"], env)).code).toBe(1);
  expect((await cli(["config", "replay.s3.bucket", "e2e-replays"], env)).code).toBe(0);
  expect((await cli(["config", "replay.s3.profile", "e2e"], env)).code).toBe(0);

  const up = await cli(["recordings", "upload", "rec-e2e"], env);
  expect(up.stderr).toBe("");
  expect(up.code).toBe(0);
  expect(up.stdout).toContain("s3://e2e-replays/tabagent/runs/web:turn_1/rec-e2e/");
  const key = join(stubDir, "s3", "e2e-replays", "tabagent", "runs", "web:turn_1", "rec-e2e");
  for (const f of ["manifest.json", "steps.jsonl", "frames/000001.jpg", "replay.zip"]) expect(existsSync(join(key, f))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "upload.json"), "utf8"))).toMatchObject({ state: "uploaded", s3Uri: "s3://e2e-replays/tabagent/runs/web:turn_1/rec-e2e/" });

  const share = await cli(["recordings", "share", "rec-e2e", "--expires", "1h", "--json"], env);
  expect(share.code).toBe(0);
  const s = JSON.parse(share.stdout);
  expect(s.zipUrl).toMatch(/^https:\/\/e2e-replays\..*\/replay\.zip\?.*X-Amz-Expires=3600/);

  const calls = readFileSync(join(stubDir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  for (const c of calls) {
    expect(c.join(" ")).not.toMatch(/--acl|public-read/);
    expect(c).toEqual(expect.arrayContaining(["--profile", "e2e"]));
    if (c[1] === "cp") expect(c).toEqual(expect.arrayContaining(["--sse", "aws:kms"]));
  }
  const audit = readFileSync(join(home, "audit.jsonl"), "utf8");
  expect(audit).toContain('"event":"recording.upload"');
  expect(audit).toContain('"event":"recording.share"');
  expect(audit).not.toMatch(/https:|Signature/);

  // a masking refusal, then --force from the CLI
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ formatVersion: 1, id: "rec-e2e", sessionId: "s-e2e", maskingVersion: 1, maskingFailed: true }));
  const refused = await cli(["recordings", "upload", "rec-e2e"], env);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("PERMISSION_DENIED");
  const forced = await cli(["recordings", "upload", "rec-e2e", "--force"], env);
  expect(forced.code).toBe(0);
  expect(forced.stderr).toContain("--force");
});
