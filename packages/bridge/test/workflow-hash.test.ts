// #69 run manifest: the bridge hashes a completed workflow download for the extension. It returns
// only a SHA-256 digest, never the file's path or contents, and refuses anything but a regular file
// whose size matches what Chrome reported.
import { createHash } from "node:crypto";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WORKFLOW_HASH_FEATURE, WorkflowHashedSchema } from "@tabagent/protocol";
import { hashDownload } from "../src/files";
import type { Daemon } from "../src/daemon";
import { FakeExt, pairedExt, startDaemon } from "./helpers";

const dir = mkdtempSync(join(tmpdir(), "tabagent-hash-"));
const body = "period,amount\n2026-11,42\n";
const file = join(dir, "statement.csv");
writeFileSync(file, body);
const sha = createHash("sha256").update(body).digest("hex");

describe("hashDownload", () => {
  it("returns the SHA-256 of a regular file whose size matches", async () => {
    expect(await hashDownload(file, Buffer.byteLength(body))).toBe(sha);
    expect(await hashDownload(file)).toBe(sha);
  });
  it("refuses a relative path, a size mismatch, a directory and a symlink", async () => {
    await expect(hashDownload("statement.csv")).rejects.toThrow(/absolute/i);
    await expect(hashDownload(file, 3)).rejects.toThrow(/cannot be hashed/i);
    await expect(hashDownload(dir)).rejects.toThrow(/cannot be hashed/i);
    const link = join(dir, "link.csv");
    symlinkSync(file, link);
    await expect(hashDownload(link)).rejects.toThrow();
    await expect(hashDownload(join(dir, "missing.csv"))).rejects.toThrow();
  });
});

describe("workflow.hash over the extension socket", () => {
  let d: Daemon | undefined;
  let ext: FakeExt | undefined;
  afterEach(async () => {
    ext?.close();
    ext = undefined;
    await d?.stop();
    d = undefined;
  });

  it("advertises the feature and answers with a digest only", async () => {
    ({ d } = await startDaemon());
    ext = await pairedExt(d, undefined, [WORKFLOW_HASH_FEATURE]);
    ext.send({ type: "workflow.hash", id: "11111111-1111-4111-8111-111111111111", filename: file, bytes: Buffer.byteLength(body) });
    const reply = await ext.next("workflow.hashed", (m: any) => m.id === "11111111-1111-4111-8111-111111111111", 5000);
    expect(WorkflowHashedSchema.parse(reply)).toEqual({ type: "workflow.hashed", id: "11111111-1111-4111-8111-111111111111", sha256: sha });
    expect(JSON.stringify(reply)).not.toContain(dir);
  });

  it("answers without a digest when the file cannot be hashed", async () => {
    ({ d } = await startDaemon());
    ext = await pairedExt(d, undefined, [WORKFLOW_HASH_FEATURE]);
    ext.send({ type: "workflow.hash", id: "22222222-2222-4222-8222-222222222222", filename: join(dir, "missing.csv") });
    const reply = await ext.next("workflow.hashed", (m: any) => m.id === "22222222-2222-4222-8222-222222222222", 5000);
    expect(WorkflowHashedSchema.parse(reply)).toEqual({ type: "workflow.hashed", id: "22222222-2222-4222-8222-222222222222" });
  });
});
