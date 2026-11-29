// #171: shared recording rules and wire shapes.
import { describe, expect, it } from "vitest";
import {
  BridgeToExtSchema,
  capturesFrame,
  checkPreferenceChanges,
  ExtToBridgeSchema,
  originOnly,
  RECORDING_ID,
  RecordingStepSchema,
  RUN_ID,
  stripUrl,
  TabAgentError,
} from "../src/index";

describe("stripUrl (RD4: tokens live in query strings and fragments)", () => {
  it.each([
    ["https://shop.example/checkout?token=abc#step2", "https://shop.example/checkout"],
    ["https://user:pw@shop.example:8443/a/b?x=1", "https://shop.example:8443/a/b"],
    ["http://localhost:3000/", "http://localhost:3000/"],
    ["about:blank", "about:blank"],
    ["about:blank#frag", "about:blank"],
    ["file:///Users/me/secret.html?x", "file://"],
    ["chrome-extension://abc/replay.html?recording=r-1", "chrome-extension://abc/replay.html"],
    ["data:text/html,<b>hi</b>", "data:"],
    ["javascript:alert(1)", "javascript:"],
    ["not a url", ""],
    ["", ""],
  ])("%s -> %s", (input, out) => {
    expect(stripUrl(input)).toBe(out);
  });

  it("caps very long paths", () => {
    expect(stripUrl(`https://a.example/${"x".repeat(5000)}`).length).toBe(2048);
  });

  it("originOnly keeps just the origin of web pages", () => {
    expect(originOnly("https://bank.example/accounts/123?x=1")).toBe("https://bank.example");
    expect(originOnly("chrome://settings/passwords")).toBe("chrome:");
    expect(originOnly("garbage")).toBe("");
  });
});

describe("capturesFrame (RD5)", () => {
  it.each([
    ["act.click", undefined, true],
    ["act.type", undefined, true],
    ["form.fill", undefined, true],
    ["form.submit", undefined, true],
    ["nav.goto", undefined, true],
    ["nav.back", undefined, true],
    ["auth.login", undefined, true],
    ["auth.code", undefined, true],
    ["page.snapshot", undefined, true],
    ["tabs", "new", true],
    ["tabs", "select", true],
    ["tabs", "attach", true],
    ["tabs", "list", false],
    ["tabs", "close", false],
    ["auth.status", undefined, false],
    ["page.text", undefined, false],
    ["page.screenshot", undefined, false],
    ["form.describe", undefined, false],
    ["extract.table", undefined, false],
    ["network.list", undefined, false],
    ["settings.change", undefined, false],
  ])("%s %s -> %s", (tool, action, want) => {
    expect(capturesFrame(tool, action)).toBe(want);
  });
});

describe("ids", () => {
  it("recording ids are path-safe", () => {
    expect(RECORDING_ID.test("r-0123abcd")).toBe(true);
    for (const bad of ["../etc", "r-..", "r-ABCDEFGH", "r-short", "x-01234567", "r-0123abcd/../x"]) expect(RECORDING_ID.test(bad)).toBe(false);
  });
  it("run ids follow RD12", () => {
    expect(RUN_ID.test("web:turn_42-a")).toBe(true);
    expect(RUN_ID.test("a b")).toBe(false);
    expect(RUN_ID.test("x".repeat(129))).toBe(false);
  });
});

describe("wire messages", () => {
  const step = { type: "recording.step", recordingId: "r-0123abcd", ts: 1, tabId: 3, url: "https://a.example/", tool: "act.click", outcome: "ok", ms: 12 };
  it("extension -> bridge accepts recording.start/step/stop", () => {
    expect(ExtToBridgeSchema.safeParse(step).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "recording.start", recordingId: "r-0123abcd", sessionId: "mcp:x", label: "agent", startedAt: 1, source: "session", maskingVersion: 1 }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "recording.stop", recordingId: "r-0123abcd", endedAt: 2 }).success).toBe(true);
  });
  it("rejects a traversal recording id and a bad run id", () => {
    expect(RecordingStepSchema.safeParse({ ...step, recordingId: "../../x" }).success).toBe(false);
    expect(ExtToBridgeSchema.safeParse({ type: "recording.start", recordingId: "r-0123abcd", sessionId: "s", label: "", startedAt: 1, source: "session", maskingVersion: 1, runId: "../x" }).success).toBe(false);
  });
  it("bridge -> extension carries replay.record", () => {
    expect(BridgeToExtSchema.safeParse({ type: "recording.config", record: "always" }).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "recording.config", record: "sometimes" }).success).toBe(false);
  });
});

describe("RD2: settings.change cannot turn recording on", () => {
  it.each(["recordSessions", "recording", "replay"])("%s is refused with a hint", (k) => {
    try {
      checkPreferenceChanges({ [k]: true });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(TabAgentError);
      expect((e as TabAgentError).code).toBe("PERMISSION_DENIED");
      expect((e as TabAgentError).hint).toMatch(/side panel/);
    }
  });
});
