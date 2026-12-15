// #224 `tabagent extension reload`: the wire messages and the build id carried in manifest.version_name.
import { describe, expect, it } from "vitest";
import {
  buildIdOf,
  EXTENSION_RELOAD_FEATURE,
  EXTENSION_RELOAD_MANUAL_HINT,
  EXTENSION_RELOAD_WAIT_MS,
  ExtensionReloadAckSchema,
  ExtensionReloadSchema,
  HelloSchema,
  normalizeHello,
  PROTOCOL_VERSION,
  TOOLS,
  versionNameFor,
} from "../src/index";

describe("extension.reload messages", () => {
  it("names the feature and waits 15 s for the reconnect", () => {
    expect(EXTENSION_RELOAD_FEATURE).toBe("extension.reload");
    expect(EXTENSION_RELOAD_WAIT_MS).toBe(15_000);
    expect(EXTENSION_RELOAD_MANUAL_HINT).toContain("chrome://extensions");
  });

  it("bridge -> extension: {type, id}", () => {
    expect(ExtensionReloadSchema.safeParse({ type: "extension.reload", id: "r1" }).success).toBe(true);
    expect(ExtensionReloadSchema.safeParse({ type: "extension.reload" }).success).toBe(false);
    expect(ExtensionReloadSchema.safeParse({ type: "extension.reload", id: "" }).success).toBe(false);
    expect(ExtensionReloadSchema.safeParse({ type: "extension.reload", id: "x".repeat(101) }).success).toBe(false);
  });

  it("extension -> bridge: the ack, ok or refused with a reason", () => {
    expect(ExtensionReloadAckSchema.safeParse({ type: "extension.reloading", id: "r1", ok: true }).success).toBe(true);
    expect(ExtensionReloadAckSchema.safeParse({ type: "extension.reloading", id: "r1", ok: false, error: "busy" }).success).toBe(true);
    expect(ExtensionReloadAckSchema.safeParse({ type: "extension.reloading", id: "r1" }).success).toBe(false);
  });

  it("is never a tool: no agent can reach it through MCP or the REST tool routes", () => {
    expect(TOOLS.some((t) => /^extension\b|extension\.reload/i.test(t.name))).toBe(false);
  });
});

describe("build id", () => {
  it("round-trips through version_name", () => {
    expect(versionNameFor("0.2.0", "a1b2c3d4e5")).toBe("0.2.0 build a1b2c3d4e5");
    expect(buildIdOf("0.2.0 build a1b2c3d4e5")).toBe("a1b2c3d4e5");
  });

  it("is null when there is none or it is malformed", () => {
    expect(buildIdOf(undefined)).toBeNull();
    expect(buildIdOf("0.2.0")).toBeNull();
    expect(buildIdOf("0.2.0 build ")).toBeNull();
    expect(buildIdOf("0.2.0 build has spaces")).toBeNull();
    expect(buildIdOf(`0.2.0 build ${"x".repeat(41)}`)).toBeNull();
  });

  it("rejects a build id that would not round-trip", () => {
    expect(() => versionNameFor("0.2.0", "bad id")).toThrow();
  });

  it("travels in the hello; a malformed one is dropped, not a refused hello", () => {
    const base = { type: "hello", protocolVersion: PROTOCOL_VERSION, extensionVersion: "0.2.0" };
    expect(HelloSchema.parse(normalizeHello({ ...base, buildId: "abc123" })).buildId).toBe("abc123");
    const bad = HelloSchema.safeParse({ ...base, buildId: "<script>" });
    expect(bad.success).toBe(true);
    expect(bad.success && bad.data.buildId).toBeUndefined();
    expect(HelloSchema.parse(base).buildId).toBeUndefined();
  });
});
