// #224: the build id the extension build writes into manifest.version_name.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildIdOf } from "@tabagent/protocol";
import { buildIdFor, stampManifest } from "../buildId.mjs";

function dist(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), "tabagent-buildid-"));
  for (const [p, body] of Object.entries(files)) {
    mkdirSync(join(d, p, ".."), { recursive: true });
    writeFileSync(join(d, p), body);
  }
  return d;
}

describe("buildIdFor", () => {
  it("is a short hash of the built files: same files, same id; any change, a new id", () => {
    const a = buildIdFor(dist({ "background.js": "a", "icons/16.png": "x" }), {});
    expect(a).toMatch(/^[0-9a-f]{10}$/);
    expect(buildIdFor(dist({ "background.js": "a", "icons/16.png": "x" }), {})).toBe(a);
    expect(buildIdFor(dist({ "background.js": "b", "icons/16.png": "x" }), {})).not.toBe(a);
    expect(buildIdFor(dist({ "background.js": "a", "icons/32.png": "x" }), {})).not.toBe(a);
  });

  it("ignores manifest.json (it is written after, with the id in it)", () => {
    const a = buildIdFor(dist({ "background.js": "a" }), {});
    expect(buildIdFor(dist({ "background.js": "a", "manifest.json": "{}" }), {})).toBe(a);
  });

  it("TABAGENT_BUILD_ID overrides it, and must be a valid id", () => {
    const d = dist({ "background.js": "a" });
    expect(buildIdFor(d, { TABAGENT_BUILD_ID: "ci-42" })).toBe("ci-42");
    expect(() => buildIdFor(d, { TABAGENT_BUILD_ID: "has space" })).toThrow(/build id/i);
  });
});

describe("stampManifest", () => {
  it("sets version_name to '<version> build <id>', which the worker reads back", () => {
    const m = stampManifest({ manifest_version: 3, version: "0.2.0" }, "abc123");
    expect(m.version_name).toBe("0.2.0 build abc123");
    expect(m.version).toBe("0.2.0");
    expect(buildIdOf(m.version_name)).toBe("abc123");
  });
});
