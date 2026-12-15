// #173 Motion recording, worker side (background/motion.ts): which tabs are drained, pages that are never
// recorded, batching, backpressure, the OT3 rate cap, the bridge's size cap, and lost batches.
import { describe, expect, it, vi } from "vitest";
import { MOTION_LIMITS, type MotionEvent } from "@tabagent/protocol";
import { batchEvents, cdpAssets, cdpSheetTexts, createMotionLoop, type MotionCall, type MotionDeps, type MotionTarget } from "../src/background/motion";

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

describe("external stylesheet text", () => {
  const SHEET = "https://cdn.example/s.css?v=1";
  const sheetEv = (hash: string, css: string): MotionEvent => ({ ts: 1, k: "c", hash, css, url: "https://cdn.example/s.css" });

  /** A page whose drains are scripted: each result is { events, need }. */
  function sheetRig(o: { limits?: MotionDeps["limits"]; texts?: Record<string, string> } = {}) {
    const sent: any[] = [];
    const drains: { events: MotionEvent[]; need?: string[] }[] = [];
    const args: unknown[][] = [];
    const asked: string[][] = [];
    let targets: MotionTarget[] = [{ recordingId: REC, tabs: [1] }];
    let running = false;
    const loop = createMotionLoop({
      send: (m) => (sent.push(m), true),
      buffered: () => 0,
      targets: async () => targets,
      tabUrl: async () => "https://a.example/",
      denylist: async () => [],
      page: () => ({
        call: async (name, a = []) => {
          if (name === "motionStop") return void (running = false);
          args.push([name, ...a]);
          if (name === "motionStart") running = true;
          else if (!running) return { running: false, url: "https://a.example/" };
          const next = drains.shift() ?? { events: [] };
          return { running: true, url: "https://a.example/", ...next };
        },
        sheets: async (urls) => {
          asked.push(urls);
          return Object.fromEntries(urls.filter((u) => o.texts?.[u] != null).map((u) => [u, o.texts![u]]));
        },
      }),
      now: () => 10_000,
      setInterval: () => 1,
      clearInterval: () => {},
      limits: o.limits,
    });
    return { loop, sent, drains, args, asked, setTargets: (t: MotionTarget[]) => (targets = t) };
  }

  it("urls the page could not read are fetched through CDP (sheets) and handed to its next drain", async () => {
    const r = sheetRig({ texts: { [SHEET]: "a{color:red}" } });
    r.drains.push({ events: [snap()], need: [SHEET] });
    await r.loop.tick();
    expect(r.asked).toEqual([]);
    await r.loop.tick();
    expect(r.asked).toEqual([[SHEET]]);
    expect(r.args.at(-1)).toEqual(["motionDrain", { [SHEET]: "a{color:red}" }]);
    await r.loop.tick();
    expect(r.asked).toHaveLength(1); // cached: never asked again for this tab
  });

  it("a url CDP doesn't have is asked for a few times only", async () => {
    const r = sheetRig();
    for (let i = 0; i < 10; i++) r.drains.push({ events: [], need: [SHEET] });
    for (let i = 0; i < 12; i++) await r.loop.tick();
    expect(r.asked.length).toBeLessThanOrEqual(3);
  });

  it("the same sheet text is sent once per recording, across snapshots and tabs; a new recording gets it again", async () => {
    const r = sheetRig();
    r.drains.push({ events: [snap(1), sheetEv("h1", "a{}")] }, { events: [snap(2), sheetEv("h1", "a{}"), sheetEv("h2", "b{}")] });
    await r.loop.tick();
    await r.loop.tick();
    const cs = r.sent.flatMap((m) => m.events).filter((e: MotionEvent) => e.k === "c");
    expect(cs.map((e) => ("hash" in e ? e.hash : ""))).toEqual(["h1", "h2"]);
    r.setTargets([{ recordingId: "r-1111111111111111", tabs: [1] }]);
    r.drains.push({ events: [snap(3), sheetEv("h1", "a{}")] });
    await r.loop.tick();
    await r.loop.tick();
    expect(r.sent.at(-1).events.some((e: MotionEvent) => e.k === "c")).toBe(true);
  });

  it("past maxSheetsBytes per recording a sheet is skipped with a note (k: c, skip: size) and its text is not sent", async () => {
    const r = sheetRig({ limits: { maxSheetsBytes: 20 } });
    r.drains.push({ events: [snap(1), sheetEv("h1", "a".repeat(15)), sheetEv("h2", "b".repeat(15))] });
    await r.loop.tick();
    const cs = r.sent.flatMap((m) => m.events).filter((e: MotionEvent) => e.k === "c");
    expect(cs).toEqual([sheetEv("h1", "a".repeat(15)), { ts: 1, k: "c", skip: "size", url: "https://cdn.example/s.css" }]);
  });

  it("sheet text doesn't count toward the OT3 byte rate (it has its own cap)", async () => {
    const r = sheetRig({ limits: { maxBytesPerSecond: 1000, rateWindowMs: 1000 } });
    r.drains.push({ events: [snap(1), sheetEv("h1", "a".repeat(5000))] });
    await r.loop.tick();
    expect(r.sent.flatMap((m) => m.events).some((e: MotionEvent) => e.k === "x")).toBe(false);
  });
});

describe("cdpSheetTexts", () => {
  function fakeCdp(sheets: { id: string; url: string; frameId?: string; text?: string }[]) {
    const calls: string[] = [];
    let listener: ((m: string, p: any) => void) | null = null;
    return {
      calls,
      cdp: {
        mainFrameId: "MAIN",
        listen(fn: (m: string, p: any) => void) {
          listener = fn;
          return () => (listener = null);
        },
        async send(method: string, p: any = {}) {
          calls.push(method);
          if (method === "CSS.enable") for (const s of sheets) listener?.("CSS.styleSheetAdded", { header: { styleSheetId: s.id, sourceURL: s.url, frameId: s.frameId ?? "MAIN" } });
          if (method === "CSS.getStyleSheetText") {
            const s = sheets.find((x) => x.id === p.styleSheetId);
            if (s?.text == null) throw new Error("No style sheet with given id");
            return { text: s.text };
          }
          return {};
        },
      },
    };
  }

  it("reads cross-origin sheets' text by their URL from the main frame, then disables the CSS domain", async () => {
    const f = fakeCdp([
      { id: "1", url: "https://cdn.example/a.css?v=1", text: "a{color:red}" },
      { id: "2", url: "https://cdn.example/b.css", text: "b{}" },
      { id: "3", url: "https://cdn.example/a.css?v=1", frameId: "CHILD", text: "WRONG" },
      { id: "4", url: "https://cdn.example/gone.css" },
    ]);
    const out = await cdpSheetTexts(f.cdp, ["https://cdn.example/a.css?v=1", "https://cdn.example/gone.css", "https://cdn.example/none.css"]);
    expect(out).toEqual({ "https://cdn.example/a.css?v=1": "a{color:red}" });
    expect(f.calls[0]).toBe("CSS.enable");
    expect(f.calls.at(-1)).toBe("CSS.disable");
  });

  it("nothing asked, nothing sent", async () => {
    const f = fakeCdp([]);
    expect(await cdpSheetTexts(f.cdp, [])).toEqual({});
    expect(f.calls).toEqual([]);
  });
});

describe("images and fonts from the browser's cache (full-site replay)", () => {
  const PNG = "iVBORw0KGgo=";
  const img = (url: string): MotionEvent => ({ ts: 1, k: "m", a: [{ id: 5, a: { src: url } }] });

  function assetRig(o: { limits?: MotionDeps["limits"]; cache?: Record<string, { mime: string; data: string }>; send?: () => boolean } = {}) {
    const sent: any[] = [];
    const drains: MotionEvent[][] = [];
    const asked: string[][] = [];
    let running = false;
    const loop = createMotionLoop({
      send: (m) => {
        if (o.send && !o.send()) return false;
        sent.push(m);
        return true;
      },
      buffered: () => 0,
      targets: async () => [{ recordingId: REC, tabs: [1] }],
      tabUrl: async () => "https://a.example/",
      denylist: async () => [],
      page: () => ({
        call: async (name) => {
          if (name === "motionStop") return void (running = false);
          if (name === "motionStart") running = true;
          else if (!running) return { running: false, url: "https://a.example/" };
          return { running: true, url: "https://a.example/", events: drains.shift() ?? [] };
        },
        assets: async (urls) => {
          asked.push(urls);
          return urls.filter((u) => o.cache?.[u]).map((u) => ({ url: u, ...o.cache![u] }));
        },
      }),
      now: () => 10_000,
      setInterval: () => 1,
      clearInterval: () => {},
      limits: o.limits,
    });
    const rs = () => sent.flatMap((m) => m.events).filter((e: MotionEvent) => e.k === "r");
    return { loop, sent, drains, asked, rs };
  }

  it("URLs the sent events refer to are read from the cache and sent once as r events; identical bytes are stored once", async () => {
    const r = assetRig({ cache: { "https://cdn.example/a.png": { mime: "image/png", data: PNG }, "https://cdn.example/copy.png": { mime: "image/png", data: PNG } } });
    r.drains.push([snap(1)], [img("https://cdn.example/a.png"), img("https://cdn.example/copy.png"), img("https://cdn.example/missing.png")]);
    await r.loop.tick();
    await r.loop.tick();
    expect(r.asked[0].sort()).toEqual(["https://cdn.example/a.png", "https://cdn.example/copy.png", "https://cdn.example/missing.png"]);
    const [a, b] = r.rs();
    expect(r.rs()).toHaveLength(2);
    expect(a).toMatchObject({ k: "r", url: "https://cdn.example/a.png", mime: "image/png", data: PNG });
    expect(b).toEqual({ ts: 10_000, k: "r", url: "https://cdn.example/copy.png", hash: a.hash });
    r.drains.push([img("https://cdn.example/a.png")]);
    await r.loop.tick();
    expect(r.rs()).toHaveLength(2); // already captured: never asked or sent again
    expect(r.asked.flat().filter((u) => u === "https://cdn.example/a.png")).toHaveLength(1);
  });

  it("a URL not in the cache is asked for a few times, then left to load by its URL", async () => {
    const r = assetRig();
    r.drains.push([snap(1)], [img("https://cdn.example/missing.png")]);
    for (let i = 0; i < 10; i++) await r.loop.tick();
    expect(r.asked.flat().filter((u) => u === "https://cdn.example/missing.png").length).toBe(MOTION_LIMITS.assetTries);
    expect(r.rs()).toEqual([]);
  });

  it("over maxAssetBytes, or past maxAssetsBytes per recording, a resource is not captured (it falls back to its URL)", async () => {
    const big = "A".repeat(40);
    const r = assetRig({ limits: { maxAssetBytes: 20, maxAssetsBytes: 12 }, cache: { "https://cdn.example/big.png": { mime: "image/png", data: big }, "https://cdn.example/a.png": { mime: "image/png", data: PNG }, "https://cdn.example/b.png": { mime: "image/png", data: "AAAAAAAA" } } });
    r.drains.push([snap(1)], [img("https://cdn.example/big.png"), img("https://cdn.example/a.png"), img("https://cdn.example/b.png")]);
    await r.loop.tick();
    await r.loop.tick();
    expect(r.rs().map((e: { url: string }) => e.url)).toEqual(["https://cdn.example/a.png"]);
  });

  it("only image and font types are kept", async () => {
    const r = assetRig({ cache: { "https://cdn.example/x.png": { mime: "text/html", data: PNG } } });
    r.drains.push([snap(1)], [img("https://cdn.example/x.png")]);
    await r.loop.tick();
    await r.loop.tick();
    expect(r.rs()).toEqual([]);
  });

  it("resource bytes don't count toward the OT3 byte rate", async () => {
    const r = assetRig({ limits: { maxBytesPerSecond: 1000, rateWindowMs: 1000 }, cache: { "https://cdn.example/a.png": { mime: "image/png", data: "A".repeat(8000) } } });
    r.drains.push([snap(1)], [img("https://cdn.example/a.png")]);
    await r.loop.tick();
    await r.loop.tick();
    expect(r.rs()).toHaveLength(1);
    expect(r.sent.flatMap((m) => m.events).some((e: MotionEvent) => e.k === "x")).toBe(false);
  });
});

describe("cdpAssets", () => {
  function fakeCdp(resources: { url: string; type: string; mimeType: string; content?: string; base64?: boolean; frame?: string }[]) {
    const calls: string[] = [];
    return {
      calls,
      cdp: {
        mainFrameId: "MAIN",
        async send(method: string, p: any = {}) {
          calls.push(method);
          if (method === "Page.getResourceTree")
            return {
              frameTree: {
                frame: { id: "MAIN" },
                resources: resources.filter((r) => !r.frame).map(({ url, type, mimeType }) => ({ url, type, mimeType })),
                childFrames: [{ frame: { id: "CHILD" }, resources: resources.filter((r) => r.frame).map(({ url, type, mimeType }) => ({ url, type, mimeType })) }],
              },
            };
          if (method === "Page.getResourceContent") {
            const r = resources.find((x) => x.url === p.url && (x.frame ?? "MAIN") === p.frameId);
            if (r?.content == null) throw new Error("No resource with given URL found");
            return { content: r.content, base64Encoded: r.base64 !== false };
          }
          return {};
        },
      },
    };
  }

  it("reads images and fonts of the main frame by their recorded URL (query stripped), base64; text content is encoded", async () => {
    const f = fakeCdp([
      { url: "https://cdn.example/a.png?sig=1", type: "Image", mimeType: "image/png", content: "iVBORw0KGgo=" },
      { url: "https://cdn.example/i.svg", type: "Image", mimeType: "image/svg+xml", content: "<svg/>", base64: false },
      { url: "https://cdn.example/f.woff2", type: "Font", mimeType: "application/octet-stream", content: "d09GMg==" },
      { url: "https://cdn.example/app.js", type: "Script", mimeType: "text/javascript", content: "eA==" },
      { url: "https://cdn.example/gone.png", type: "Image", mimeType: "image/png" },
      { url: "https://cdn.example/child.png", type: "Image", mimeType: "image/png", content: "eA==", frame: "CHILD" },
    ]);
    const out = await cdpAssets(f.cdp, ["https://cdn.example/a.png", "https://cdn.example/i.svg", "https://cdn.example/f.woff2", "https://cdn.example/app.js", "https://cdn.example/gone.png", "https://cdn.example/child.png"]);
    expect(out).toEqual([
      { url: "https://cdn.example/a.png", mime: "image/png", data: "iVBORw0KGgo=" },
      { url: "https://cdn.example/i.svg", mime: "image/svg+xml", data: btoa("<svg/>") },
      { url: "https://cdn.example/f.woff2", mime: "font/woff2", data: "d09GMg==" },
    ]);
  });

  it("nothing asked, nothing sent", async () => {
    const f = fakeCdp([]);
    expect(await cdpAssets(f.cdp, [])).toEqual([]);
    expect(f.calls).toEqual([]);
  });
});
