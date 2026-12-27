// #218 live view (docs/specs/live-view.md LV2, LV3, LV4, LV5): wire schemas, caption sanitising (S2), the
// fixed step vocabulary (S3), the fps clamp, and that settings.change refuses every live key.
import { describe, expect, it } from "vitest";
import {
  BridgeToExtSchema,
  checkPreferenceChanges,
  clampFps,
  ExtToBridgeSchema,
  highEntropySegment,
  LIVE_FEATURE,
  LIVE_LIMITS,
  liveAction,
  LiveFrameSchema,
  liveOrigin,
  livePath,
  liveStepOf,
  LiveStepSchema,
  liveTitle,
  sanitizeLivePath,
  TabAgentError,
} from "../src";

describe("live wire messages", () => {
  it("the feature name and limits match the spec", () => {
    expect(LIVE_FEATURE).toBe("live");
    expect(LIVE_LIMITS).toMatchObject({ fpsMin: 1, fpsMax: 5, fpsDefault: 2, maxViewersPerSession: 4, maxViewersTotal: 8, runWaitMs: 600_000, followSwitchMs: 2000, idleMs: 60_000, pingMs: 15_000, captionMax: 80, segmentMax: 24, captureMs: 3000 });
    expect(LIVE_LIMITS.maxFrameBytes).toBe(1.5 * 1024 * 1024);
  });

  it("bridge -> extension: live.config, live.subscribe, live.unsubscribe", () => {
    expect(BridgeToExtSchema.safeParse({ type: "live.config", enabled: true, fps: 2, allowGmail: false }).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "live.config", enabled: true, fps: 9, allowGmail: false }).success).toBe(false);
    expect(BridgeToExtSchema.safeParse({ type: "live.subscribe", sessionId: "rest:local:default", fps: 2, formats: ["jpeg"], viewers: 1 }).success).toBe(true);
    expect(BridgeToExtSchema.safeParse({ type: "live.subscribe", sessionId: "s", fps: 2, formats: [] }).success).toBe(false);
    expect(BridgeToExtSchema.safeParse({ type: "live.subscribe", sessionId: "s", fps: 2, formats: ["gif"] }).success).toBe(false);
    expect(BridgeToExtSchema.safeParse({ type: "live.unsubscribe", sessionId: "s" }).success).toBe(true);
  });

  it("extension -> bridge: live.set, live.frame, live.step, live.status", () => {
    const frame = { type: "live.frame", sessionId: "s", seq: 1, ts: 1, tabId: 3, origin: "https://a.test", path: "/x", title: "T", w: 10, h: 10, format: "jpeg", data: "QUJD" };
    expect(ExtToBridgeSchema.safeParse(frame).success).toBe(true);
    expect(LiveFrameSchema.safeParse({ ...frame, path: "/".repeat(81) }).success).toBe(false);
    expect(LiveFrameSchema.safeParse({ ...frame, data: "A".repeat(2_200_000) }).success).toBe(false);
    expect(ExtToBridgeSchema.safeParse({ type: "live.set", enabled: true }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "live.step", sessionId: "s", seq: 2, ts: 1, tool: "act.click", action: "click", outcome: "ok" }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "live.status", sessionId: "s", state: "placeholder", reason: "mask-failed" }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "live.status", sessionId: "s", state: "live", unchanged: true }).success).toBe(true);
    expect(ExtToBridgeSchema.safeParse({ type: "live.status", sessionId: "s", state: "dancing" }).success).toBe(false);
  });

  it("S3: a step is the tool, action kind, outcome and error code only; free text never fits", () => {
    expect(LiveStepSchema.safeParse({ type: "live.step", sessionId: "s", seq: 0, ts: 0, tool: "act.type", action: "type", outcome: "ok", text: "hunter2" }).data).not.toHaveProperty("text");
    expect(LiveStepSchema.safeParse({ type: "live.step", sessionId: "s", seq: 0, ts: 0, tool: "act.type", action: "hunter2", outcome: "ok" }).success).toBe(false);
    expect(LiveStepSchema.safeParse({ type: "live.step", sessionId: "s", seq: 0, ts: 0, tool: "Type hunter2 into e12", outcome: "ok" }).success).toBe(false);
  });
});

describe("liveAction / liveStepOf (S3)", () => {
  it.each([
    ["act.click", undefined, "click"],
    ["act.type", undefined, "type"],
    ["act.select", undefined, "select"],
    ["tabs", "new", "new"],
    ["tabs", "select", "select"],
    ["tabs", "hunter2", undefined],
    ["nav.goto", undefined, undefined],
    ["act.unknown", undefined, undefined],
  ])("%s %s -> %s", (tool, action, want) => {
    expect(liveAction(tool, action)).toBe(want);
  });

  it("drops everything but the vocabulary and unknown error codes", () => {
    expect(liveStepOf({ sessionId: "s", seq: 3, ts: 9, tool: "act.type", action: "secret text", outcome: "error", errorCode: "REF_STALE" })).toEqual({ type: "live.step", sessionId: "s", seq: 3, ts: 9, tool: "act.type", action: "type", outcome: "error", errorCode: "REF_STALE" });
    expect(liveStepOf({ sessionId: "s", seq: 3, ts: 9, tool: "nav.goto", outcome: "ok", errorCode: "made up" })).toEqual({ type: "live.step", sessionId: "s", seq: 3, ts: 9, tool: "nav.goto", outcome: "ok" });
    expect(liveStepOf({ sessionId: "s", seq: 3, ts: 9, tool: "not a tool name", outcome: "ok" })).toBeNull();
  });
});

describe("captions (S2)", () => {
  it.each([
    ["https://a.test/settings/profile?token=SECRET#frag", "/settings/profile"],
    ["https://a.test/", "/"],
    ["https://a.test/orders/8f3a9c2e/items", "/orders/…/items"],
    ["https://a.test/reset/Zk3pQ9xL2mN7", "/reset/…"],
    ["https://a.test/u/abcdefghijklmnopqrstuvwxyz", "/u/…"],
    ["https://a.test/blog/how-to-bake-bread", "/blog/how-to-bake-bread"],
    ["https://a.test/item/12345678", "/item/…"],
    ["https://a.test/recording.html", "/recording.html"],
    ["https://a.test/docs/introduction/getting-started", "/docs/introduction/getting-started"],
    ["https://a.test/s/kqzjxwprtmvbnl", "/s/…"],
    ["https://a.test/s/xKpQmZrTwLvB", "/s/…"],
    ["chrome://settings/passwords", ""],
    ["not a url", ""],
  ])("livePath(%s) = %s", (url, want) => {
    expect(livePath(url)).toBe(want);
  });

  it("cuts the path to 80 characters", () => {
    const p = livePath(`https://a.test/${Array.from({ length: 20 }, () => "words").join("/")}`);
    expect(p.length).toBeLessThanOrEqual(80);
    expect(p.endsWith("…")).toBe(true);
  });

  it("sanitizeLivePath re-applies the rules to a relayed path and is stable on a clean one", () => {
    expect(sanitizeLivePath("/orders/8f3a9c2e/items")).toBe("/orders/…/items");
    expect(sanitizeLivePath("/orders/…/items")).toBe("/orders/…/items");
    expect(sanitizeLivePath("/a?token=x")).toBe("/a");
    expect(sanitizeLivePath("javascript:alert(1)")).toBe("");
  });

  it("highEntropySegment keeps words and flags ids", () => {
    expect(highEntropySegment("profile")).toBe(false);
    expect(highEntropySegment("checkout-complete")).toBe(false);
    expect(highEntropySegment("a1b2c3d4")).toBe(true);
    expect(highEntropySegment("q8Xz2LpR")).toBe(true);
  });

  it("liveTitle strips control characters and cuts to 80; liveOrigin keeps web origins only", () => {
    expect(liveTitle("a\u0000b\n\tc")).toBe("a b c");
    expect(liveTitle("x".repeat(200))).toHaveLength(80);
    expect(liveOrigin("https://a.test:8443/x?y")).toBe("https://a.test:8443");
    expect(liveOrigin("chrome://settings")).toBe("");
  });
});

describe("clampFps (LV2)", () => {
  it("never above the user's live.fps, never below 1", () => {
    expect(clampFps(5, 2)).toBe(2);
    expect(clampFps(1, 2)).toBe(1);
    expect(clampFps(undefined, 3)).toBe(3);
    expect(clampFps("abc", 2)).toBe(2);
    expect(clampFps(0, 2)).toBe(2);
    expect(clampFps(4, 9)).toBe(4);
  });
});

describe("LV4: settings.change refuses every live key", () => {
  it.each(["live", "liveEnabled", "live.enabled", "live.fps", "live.allowGmail"])("%s", (k) => {
    try {
      checkPreferenceChanges({ [k]: true });
      throw new Error("not refused");
    } catch (e) {
      expect(e).toBeInstanceOf(TabAgentError);
      expect((e as TabAgentError).code).toBe("PERMISSION_DENIED");
      expect((e as TabAgentError).hint).toContain("tabagent config live.enabled on");
    }
  });
});

it("masks callback URLs in live titles and short JWTs in paths", () => {
  expect(liveTitle("https://a.example/#provider_token=fake")).not.toContain("fake");
  expect(livePath("https://a.example/eyJabc.fake.sig")).not.toContain("fake");
});
