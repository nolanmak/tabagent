import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SseEvent } from "../src/inbox-client";
import { liveSessions, watchStream } from "../src/watch/stream";

const opts = { port: 8765, token: "test-secret" };
const query = new URLSearchParams({ follow: "active", format: "png" });

vi.mock("node:timers/promises", () => ({
  setTimeout: vi.fn(async () => undefined),
}));

function response(...chunks: string[]): Response {
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("watch stream", () => {
  it("uses bearer auth and stops at the selected frame across SSE chunk boundaries", async () => {
    const fetch = vi.fn(async () => response(": ping\r\nevent: st", "atus\r\ndata: {}\r\n\r\nevent: frame\ndata: {",
      "}\n\nevent: end\ndata: {}\n\n"));
    vi.stubGlobal("fetch", fetch);
    const events: SseEvent[] = [];
    const disconnected = vi.fn();
    await watchStream(opts, query, new AbortController().signal, (event) => {
      events.push(event);
      return event.event === "frame";
    }, disconnected);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:8765/v1/live?follow=active&format=png", expect.objectContaining({
      headers: expect.objectContaining({ authorization: "Bearer test-secret", accept: "text/event-stream" }),
      redirect: "error",
    }));
    expect(events).toEqual([{ event: "status", data: "{}" }, { event: "frame", data: "{}" }]);
    expect(disconnected).not.toHaveBeenCalled();
  });

  it("backs off after a dropped stream and stops on the bridge end event", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 400 }))
      .mockResolvedValueOnce(response("event: status\ndata: {}\n\n"))
      .mockResolvedValueOnce(response())
      .mockResolvedValueOnce(response("event: end\ndata: {}\n\n"));
    vi.stubGlobal("fetch", fetch);
    const disconnected = vi.fn();
    const signal = new AbortController().signal;
    await watchStream(opts, query, signal, (event) => event.event === "end", disconnected);
    expect(disconnected).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(vi.mocked(sleep).mock.calls).toEqual([[1000, undefined, { signal }], [2000, undefined, { signal }]]);
  });

  it("surfaces a disabled live view and the bridge hint without retrying", async () => {
    const fetch = vi.fn(async () => Response.json({
      ok: false,
      error: { code: "PERMISSION_DENIED", message: "Live view is disabled", hint: "tabagent config live.enabled on" },
    }, { status: 403 }));
    vi.stubGlobal("fetch", fetch);
    await expect(watchStream(opts, query, new AbortController().signal, () => false, vi.fn()))
      .rejects.toThrow("tabagent config live.enabled on");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("lists the sessions returned by the bridge", async () => {
    const rows = [{ sessionId: "fixture", label: "Agent", rename: "Checkout", runLabel: "Run", viewers: 1 }];
    vi.stubGlobal("fetch", vi.fn(async () => Response.json(rows)));
    await expect(liveSessions(opts, new AbortController().signal)).resolves.toEqual(rows);
  });
});
