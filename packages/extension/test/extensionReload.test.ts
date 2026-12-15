// #224: the worker's side of `tabagent extension reload`: ack on the paired socket, then chrome.runtime.reload().
import { describe, expect, it, vi } from "vitest";
import { createExtensionReload, RELOAD_DELAY_MS } from "../src/background/extensionReload";

function deps(sendOk = true) {
  const sent: any[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const d = {
    send: vi.fn((m: unknown) => {
      sent.push(m);
      return sendOk;
    }),
    reload: vi.fn(),
    setTimeout: (fn: () => void, ms: number) => void timers.push({ fn, ms }),
  };
  return { d, sent, timers, h: createExtensionReload(d) };
}

describe("createExtensionReload", () => {
  it("acks with the request id, then reloads after a short delay so the ack leaves first", () => {
    const { d, h, sent, timers } = deps();
    expect(h({ type: "extension.reload", id: "r1" })).toBe(true);
    expect(sent).toEqual([{ type: "extension.reloading", id: "r1", ok: true }]);
    expect(d.reload).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(RELOAD_DELAY_MS);
    expect(RELOAD_DELAY_MS).toBeLessThan(1000);
    timers[0].fn();
    expect(d.reload).toHaveBeenCalledTimes(1);
  });

  it("still reloads when the ack could not be sent (the socket is going away anyway)", () => {
    const { d, h, timers } = deps(false);
    h({ type: "extension.reload", id: "r1" });
    timers[0].fn();
    expect(d.reload).toHaveBeenCalledTimes(1);
  });

  it("a malformed extension.reload is consumed and ignored", () => {
    const { h, sent, timers } = deps();
    expect(h({ type: "extension.reload" })).toBe(true);
    expect(h({ type: "extension.reload", id: 5 })).toBe(true);
    expect(sent).toEqual([]);
    expect(timers).toEqual([]);
  });

  it("other messages are not its business", () => {
    const { h } = deps();
    expect(h({ type: "command", id: "x" })).toBe(false);
    expect(h(null)).toBe(false);
    expect(h("extension.reload")).toBe(false);
  });

  it("a second request while one is pending is acked but does not reload twice", () => {
    const { h, sent, timers } = deps();
    h({ type: "extension.reload", id: "r1" });
    h({ type: "extension.reload", id: "r2" });
    expect(sent.map((m) => m.id)).toEqual(["r1", "r2"]);
    expect(timers).toHaveLength(1);
  });
});
