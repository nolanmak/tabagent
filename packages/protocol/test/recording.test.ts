// #171: shared recording rules and wire shapes.
import { describe, expect, it } from "vitest";
import {
  BridgeToExtSchema,
  capturesFrame,
  checkPreferenceChanges,
  ExtToBridgeSchema,
  originOnly,
  RECORDING_ID,
  RECORDING_IDLE,
  RECORDING_IDLE_DEFAULT_MS,
  RecordingStepSchema,
  parseRunTag,
  RUN_ENV,
  RUN_HEADER,
  RUN_ID,
  RUN_LABEL_HEADER,
  RUN_LABEL_MAX,
  runHeaders,
  runTagFromEnv,
  runTagFromHeaders,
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

describe("run tags (RD12)", () => {
  it("parseRunTag: no id is no tag, a bad id is an error, the label is cleaned and capped", () => {
    expect(parseRunTag(undefined)).toEqual({ ok: true });
    expect(parseRunTag("  ", "orphan label")).toEqual({ ok: true });
    expect(parseRunTag("web:turn_42-a")).toEqual({ ok: true, tag: { runId: "web:turn_42-a" } });
    expect(parseRunTag(" web:1 ", " Fix the\nbuild\u0007 ")).toEqual({ ok: true, tag: { runId: "web:1", runLabel: "Fix the build" } });
    expect(parseRunTag("web:1", "x".repeat(500))).toMatchObject({ ok: true, tag: { runLabel: "x".repeat(RUN_LABEL_MAX) } });
    expect(parseRunTag("web:1", "  ")).toEqual({ ok: true, tag: { runId: "web:1" } });
    for (const bad of ["a b", "../x", "web/1", "x".repeat(129), "é"]) {
      const r = parseRunTag(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/Run ids are/);
    }
  });

  it("env and headers round-trip, including a non-ASCII label", () => {
    expect(runTagFromEnv({ [RUN_ENV.id]: "web:7", [RUN_ENV.label]: "Turn 7" })).toEqual({ ok: true, tag: { runId: "web:7", runLabel: "Turn 7" } });
    expect(runTagFromEnv({})).toEqual({ ok: true });
    expect(runHeaders(undefined)).toEqual({});
    const h = runHeaders({ runId: "web:7", runLabel: "Café ☕ run" });
    expect(h[RUN_HEADER]).toBe("web:7");
    expect(h[RUN_LABEL_HEADER]).toMatch(/^[\x20-\x7e]+$/);
    expect(runTagFromHeaders(h)).toEqual({ ok: true, tag: { runId: "web:7", runLabel: "Café ☕ run" } });
    expect(runHeaders({ runId: "web:7" })).toEqual({ [RUN_HEADER]: "web:7" });
    // A plain label (not encoded), a malformed escape and repeated headers are all accepted as sent.
    expect(runTagFromHeaders({ [RUN_HEADER]: ["web:8", "web:9"], [RUN_LABEL_HEADER]: "100% done" })).toEqual({ ok: true, tag: { runId: "web:8", runLabel: "100% done" } });
    expect(runTagFromHeaders({ [RUN_HEADER]: "bad id" }).ok).toBe(false);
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
  it("#199: recording.config idleCloseMs is bounded; recording.close and recording.stop carry a known reason", () => {
    const cfg = (idleCloseMs: number) => BridgeToExtSchema.safeParse({ type: "recording.config", record: "off", idleCloseMs }).success;
    expect(cfg(RECORDING_IDLE_DEFAULT_MS)).toBe(true);
    expect(cfg(RECORDING_IDLE.minMs)).toBe(true);
    expect(cfg(RECORDING_IDLE.maxMs)).toBe(true);
    expect(cfg(999)).toBe(false);
    expect(cfg(RECORDING_IDLE.maxMs + 1)).toBe(false);
    expect(cfg(1500.5)).toBe(false);
    expect(BridgeToExtSchema.safeParse({ type: "recording.close", sessionId: "rest:jarvis", reason: "run-change" }).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "recording.close", sessionId: "rest:jarvis", reason: "because" }).success).toBe(false);
    expect(BridgeToExtSchema.safeParse({ type: "recording.close", sessionId: "", reason: "idle" }).success).toBe(false);
    expect(ExtToBridgeSchema.safeParse({ type: "recording.stop", recordingId: "r-0123abcd", endedAt: 2, reason: "idle" }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "recording.stop", recordingId: "r-0123abcd", endedAt: 2, reason: "bored" }).success).toBe(false);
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

it("removes JWTs from recording paths before clipping", () => {
  expect(stripUrl("https://a.example/cb/eyJhbGciOi.fakeBody.fakeSig/end")).not.toContain("fake");
});
