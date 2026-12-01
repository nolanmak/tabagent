import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@tabagent/protocol";
import { createLiveCapture, liveCaption } from "../src/background/live";

const shot = { url: "https://example.test/page", images: [{ format: "jpeg" as const, data: "ZmFrZQ==", hash: "test-hash", w: 10, h: 10 }] };

function setup() {
  const send = vi.fn((_message: LiveEvent) => true);
  const capture = vi.fn(async () => shot);
  const tab = vi.fn(async () => ({ url: shot.url, title: "Fixture" }));
  const policy = vi.fn(async () => ({ denylist: [] as string[], allowGmail: false }));
  const live = createLiveCapture({ send, target: () => 1, busy: () => false, tab, policy, lite: async () => false, capture, changed: () => {}, now: Date.now });
  const subscribe = () => live.receive({ type: "live.subscribe", sessionId: "s", fps: 2, formats: ["jpeg"] });
  live.receive({ type: "live.config", enabled: true, fps: 2, allowGmail: false });
  return { live, capture, send, tab, policy, subscribe };
}

describe("live capture", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => vi.useRealTimers());

  it("only captures with a viewer and turns identical frames into unchanged status", async () => {
    const { live, capture, send, subscribe } = setup();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(capture).not.toHaveBeenCalled();
    subscribe();
    await vi.advanceTimersByTimeAsync(500);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(([m]) => m.type)).toEqual(["live.frame", "live.status"]);
    expect(send).toHaveBeenLastCalledWith({ type: "live.status", sessionId: "s", state: "live", unchanged: true, format: "jpeg" });
    live.receive({ type: "live.unsubscribe", sessionId: "s" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("discards a capture that finishes after unsubscribe, even when a new viewer has arrived", async () => {
    const { live, capture, send, subscribe } = setup();
    let release!: (value: typeof shot) => void;
    capture.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    subscribe();
    await vi.advanceTimersByTimeAsync(1);
    live.receive({ type: "live.unsubscribe", sessionId: "s" });
    subscribe();
    await vi.advanceTimersByTimeAsync(100);
    expect(capture).toHaveBeenCalledTimes(1);
    release(shot);
    await vi.advanceTimersByTimeAsync(500);
    expect(capture).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("checks the current URL after capture and emits only the restricted origin", async () => {
    const { capture, send, subscribe, tab } = setup();
    tab.mockResolvedValueOnce({ url: shot.url, title: "Before" });
    tab.mockResolvedValueOnce({ url: "https://mail.google.com/mail/u/0/#private", title: "Private title" });
    subscribe();
    await vi.advanceTimersByTimeAsync(1);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(send.mock.calls).toEqual([[{ type: "live.status", sessionId: "s", state: "placeholder", reason: "gmail", origin: "https://mail.google.com" }]]);
  });

  it("strips query, fragment and token-shaped path segments from the caption", () => {
    expect(liveCaption("https://example.test/inbox/aZ87Cf93gtB12HJK/1234567890123456789012345?q=secret#private", "x".repeat(100))).toEqual({
      origin: "https://example.test", path: "/inbox/…/…", title: "x".repeat(80),
    });
  });
});
