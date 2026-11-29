// #173 Motion recording, worker side (background/motion.ts): which tabs are drained, pages that are never
// recorded, batching, backpressure, the OT3 rate cap, the bridge's size cap, and lost batches.
import { describe, expect, it, vi } from "vitest";
import type { MotionEvent } from "@tabagent/protocol";
import { batchEvents, createMotionLoop, type MotionCall, type MotionDeps, type MotionTarget } from "../src/background/motion";

const REC = "r-0123456789abcdef";
const snap = (ts = 1): MotionEvent => ({ ts, k: "f", url: "https://a.example/", w: 800, h: 600, sx: 0, sy: 0, doc: { i: 1, t: 9 } });

function harness(o: { targets?: MotionTarget[]; urls?: Record<number, string>; denylist?: string[]; send?: boolean; buffered?: number; limits?: MotionDeps["limits"] } = {}) {
  const sent: any[] = [];
  const calls: [number, MotionCall][] = [];
  let running = new Map<number, boolean>();
  let docUrl: Record<number, string> = {};
  const queue = new Map<number, MotionEvent[][]>();
  let now = 10_000;
  let interval: (() => void) | null = null;
  const state = { targets: o.targets ?? [{ recordingId: REC, tabs: [1] }], buffered: o.buffered ?? 0, sendOk: o.send ?? true, noPage: new Set<number>() };
  const deps: MotionDeps = {
    send: (m) => {
      if (!state.sendOk) return false;
      sent.push(m);
      return true;
    },
    buffered: () => state.buffered,
    targets: async () => state.targets,
    tabUrl: async (t) => (o.urls ?? {})[t] ?? "https://a.example/page",
    denylist: async () => o.denylist ?? [],
    page: (tab) =>
      state.noPage.has(tab)
        ? null
        : {
            call: async (name) => {
              calls.push([tab, name]);
              const url = docUrl[tab] ?? (o.urls ?? {})[tab] ?? "https://a.example/page";
              if (name === "motionStop") return void running.set(tab, false);
              if (name === "motionStart") {
                running.set(tab, true);
                return { events: [snap(now)], url };
              }
              if (!running.get(tab)) return { running: false, url };
              return { running: true, events: queue.get(tab)?.shift() ?? [], url };
            },
          },
    now: () => now,
    setInterval: (fn) => ((interval = fn), 1),
    clearInterval: () => (interval = null),
    limits: o.limits,
  };
  const loop = createMotionLoop(deps);
  return {
    loop,
    sent,
    calls,
    state,
    queue: (tab: number, evs: MotionEvent[]) => queue.set(tab, [...(queue.get(tab) ?? []), evs]),
    setDocUrl: (tab: number, u: string) => (docUrl = { ...docUrl, [tab]: u }),
    advance: (ms: number) => (now += ms),
    get interval() {
      return interval;
    },
    reset: () => (running = new Map()),
  };
}

describe("batchEvents", () => {
  it("splits by count and bytes; one event too big is null", () => {
    const e = (n: number): MotionEvent => ({ ts: 1, k: "n", reason: "x".repeat(n), url: "" });
    expect(batchEvents([e(1), e(1), e(1)], 2, 1e6)!.map((b) => b.events.length)).toEqual([2, 1]);
    expect(batchEvents([e(100), e(100)], 10, 250)!.map((b) => b.events.length)).toEqual([1, 1]);
    expect(batchEvents([e(1000)], 10, 100)).toBeNull();
    expect(batchEvents([], 10, 100)).toEqual([]);
  });
});

describe("createMotionLoop", () => {
  it("starts a tab with a full snapshot, then sends drained batches; nothing when nothing changed", async () => {
    const h = harness();
    await h.loop.tick();
    expect(h.calls).toEqual([
      [1, "motionDrain"],
      [1, "motionStart"],
    ]);
    expect(h.sent).toEqual([{ type: "recording.motion", recordingId: REC, tabId: 1, events: [snap(10_000)] }]);
    await h.loop.tick();
    expect(h.sent).toHaveLength(1);
    h.queue(1, [{ ts: 2, k: "v", w: 1, h: 1 }]);
    await h.loop.tick();
    expect(h.sent[1].events).toEqual([{ ts: 2, k: "v", w: 1, h: 1 }]);
  });

  it("a never-recorded page gets one placeholder event with its origin only, and its recorder is stopped", async () => {
    const h = harness({ urls: { 1: "https://bank.example/acct?x=1" }, denylist: ["bank.example"] });
    await h.loop.tick();
    await h.loop.tick();
    expect(h.sent).toEqual([{ type: "recording.motion", recordingId: REC, tabId: 1, events: [{ ts: 10_000, k: "n", reason: "denylisted", url: "https://bank.example" }] }]);
    expect(h.calls.map((c) => c[1])).toEqual(["motionStop"]);
    expect(h.loop.state(1)?.denied).toBe("denylisted");
  });

  it("a batch from a document that is already a never-recorded page is dropped", async () => {
    const h = harness({ denylist: ["vaultish.example"] });
    h.setDocUrl(1, "https://vaultish.example/");
    await h.loop.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].events).toEqual([expect.objectContaining({ k: "n", reason: "denylisted" })]);
    expect(JSON.stringify(h.sent)).not.toContain('"k":"f"');
  });

  it("leaving a denied page starts again with a fresh snapshot", async () => {
    const h = harness({ denylist: ["vaultish.example"] });
    h.setDocUrl(1, "https://vaultish.example/");
    await h.loop.tick();
    h.setDocUrl(1, "https://a.example/page");
    await h.loop.tick();
    expect(h.sent.map((m) => m.events[0].k)).toEqual(["n", "f"]);
  });

  it("vault and browser pages are never drained", async () => {
    const h = harness({ targets: [{ recordingId: REC, tabs: [1, 2] }], urls: { 1: "chrome://settings/", 2: "https://mail.google.com/mail/u/0/" } });
    await h.loop.tick();
    expect(h.calls.every((c) => c[1] === "motionStop")).toBe(true);
    expect(h.sent.map((m) => m.events[0].reason).sort()).toEqual(["hard-denied", "vault"].sort());
  });

  it("no page (Lite mode, no debugger yet): nothing", async () => {
    const h = harness();
    h.state.noPage.add(1);
    await h.loop.tick();
    expect(h.sent).toEqual([]);
  });

  it("backpressure: no drain while the socket is full", async () => {
    const h = harness({ buffered: 9 * 1024 * 1024 });
    await h.loop.tick();
    expect(h.calls).toEqual([]);
    h.state.buffered = 0;
    await h.loop.tick();
    expect(h.sent).toHaveLength(1);
  });

  it("OT3: a tab sending too much on average stops with a rate event, and is not drained again", async () => {
    const h = harness({ limits: { maxBytesPerSecond: 10, rateWindowMs: 1000 } });
    await h.loop.tick();
    expect(h.sent.map((m) => m.events[0].k)).toEqual(["f", "x"]);
    expect(h.sent[1].events[0]).toMatchObject({ k: "x", reason: "rate" });
    expect(h.calls.map((c) => c[1])).toContain("motionStop");
    const n = h.calls.length;
    await h.loop.tick();
    expect(h.calls.length).toBe(n);
  });

  it("an event too big for one message stops the tab with a size event", async () => {
    const h = harness({ limits: { maxMessageBytes: 50 } });
    await h.loop.tick();
    expect(h.sent).toEqual([{ type: "recording.motion", recordingId: REC, tabId: 1, events: [expect.objectContaining({ k: "x", reason: "size" })] }]);
  });

  it("a stop event from the page itself ends that tab", async () => {
    const h = harness();
    await h.loop.tick();
    h.queue(1, [{ ts: 5, k: "x", reason: "rate" }]);
    await h.loop.tick();
    expect(h.loop.state(1)?.stopped).toBe("rate");
  });

  it("a batch the socket refused restarts the tab (fresh snapshot, never holes)", async () => {
    const h = harness({ send: false });
    await h.loop.tick();
    expect(h.calls.map((c) => c[1])).toEqual(["motionDrain", "motionStart", "motionStop"]);
    h.state.sendOk = true;
    await h.loop.tick();
    expect(h.sent.map((m) => m.events[0].k)).toEqual(["f"]);
  });

  it("the bridge's cap stops every tab of that recording; other recordings carry on", async () => {
    const h = harness({ targets: [{ recordingId: REC, tabs: [1] }, { recordingId: "r-ffffffffffffffff", tabs: [2] }] });
    await h.loop.tick();
    h.loop.capped(REC);
    h.calls.length = 0;
    await h.loop.tick();
    expect(h.calls.map((c) => c[0])).toEqual([2]);
  });

  it("a tab that left the recording has its page recorder stopped; forget() drops a closed tab", async () => {
    const h = harness();
    await h.loop.tick();
    h.state.targets = [{ recordingId: REC, tabs: [] }];
    await h.loop.tick();
    expect(h.calls.at(-1)).toEqual([1, "motionStop"]);
    expect(h.loop.state(1)).toBeUndefined();
    h.state.targets = [{ recordingId: REC, tabs: [1] }];
    await h.loop.tick();
    h.loop.forget(1);
    expect(h.loop.state(1)).toBeUndefined();
  });

  it("kick() snapshots at once, then runs the loop every 250 ms until nothing records", async () => {
    const h = harness();
    h.loop.kick();
    h.loop.kick();
    expect(h.loop.running).toBe(true);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect(h.sent[0].events[0].k).toBe("f");
    await new Promise((r) => setTimeout(r, 0));
    h.state.targets = [];
    await h.loop.tick();
    expect(h.loop.running).toBe(false);
    expect(h.interval).toBeNull();
  });

  it("errors from the page (navigating, a dialog) are retried next tick; ticks never overlap", async () => {
    const h = harness();
    const deps = { throws: true };
    const loop = createMotionLoop({
      send: () => true,
      buffered: () => 0,
      targets: async () => [{ recordingId: REC, tabs: [1] }],
      tabUrl: async () => "https://a.example/",
      denylist: async () => [],
      page: () => ({
        call: vi.fn(async () => {
          if (deps.throws) throw new Error("Execution context was destroyed");
          return { events: [snap()], url: "https://a.example/" };
        }),
      }),
      now: () => 1,
      setInterval: () => 1,
      clearInterval: () => {},
    });
    await Promise.all([loop.tick(), loop.tick()]);
    expect(loop.state(1)?.busy).toBe(false);
    deps.throws = false;
    await loop.tick();
    void h;
  });
});
