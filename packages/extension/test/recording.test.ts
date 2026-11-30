// #171 Session recording, extension side: who records (RD2/RD12), which pages are never recorded (RD3),
// the 2-per-second cap (RD5), mask geometry (RD3), and the recorder that streams steps to the bridge.
import { describe, expect, it } from "vitest";
import { MASKING_VERSION, RECORDING_IDLE_DEFAULT_MS, type NotRecordedReason } from "@tabagent/protocol";
import { createRecorder, RECORD_CAPTURE_MS, type ActiveRecording, type CaptureResult, type RecorderDeps } from "../src/background/recorder";
import { CAPTURE_NUDGE_MS, captureWithNudge, coverBoxes, FrameRate, MASK_PAD, notRecordedReason, placeholderText, planFrame, recordingWanted } from "../src/pure/recording";
import { BADGE, badgeState } from "../src/background/badge";
import { sessionRowHtml, sessionView } from "../src/pure/sessionsView";
import { migrateSettings, settingsAuditEvents } from "../src/background/settingsModel";

describe("recordingWanted (RD2, RD12)", () => {
  it.each([
    [{ global: false, bridge: "off" as const }, { on: false }],
    [{ global: true, bridge: "off" as const }, { on: true, source: "setting" }],
    [{ global: false, bridge: "always" as const }, { on: true, source: "config" }],
    [{ override: true, global: false, bridge: "off" as const }, { on: true, source: "session" }],
    // The user's per-session "off" wins over the setting and the bridge config.
    [{ override: false, global: true, bridge: "always" as const }, { on: false }],
  ])("%j -> %j", (input, want) => expect(recordingWanted(input)).toEqual(want));
});

describe("notRecordedReason (RD3)", () => {
  const deny = ["*.chase.com", "127.0.0.1"];
  it.each([
    ["https://www.chase.com/login", "denylisted"],
    ["http://127.0.0.1:8080/x", "denylisted"],
    ["https://mail.google.com/mail/u/0", "vault"],
    ["https://my.1password.com/", "vault"],
    ["chrome://settings/passwords", "hard-denied"],
    ["chrome-extension://abc/popup.html", "hard-denied"],
    ["https://chromewebstore.google.com/detail/x", "hard-denied"],
    ["https://shop.example/cart", null],
    ["about:blank", null],
  ])("%s -> %s", (url, want) => expect(notRecordedReason(url, deny)).toBe(want));

  it("placeholder text never names the page", () => {
    for (const r of ["denylisted", "vault", "hard-denied", "mask-failed"] as NotRecordedReason[]) expect(placeholderText(r)).toMatch(/^Not recorded: /);
  });
});

describe("FrameRate (RD5: at most 2 frames per second per tab)", () => {
  it("allows one frame per 500 ms per tab", () => {
    const r = new FrameRate();
    expect(r.take(1, 1000)).toBe(true);
    expect(r.take(1, 1200)).toBe(false);
    expect(r.take(2, 1200)).toBe(true);
    expect(r.take(1, 1499)).toBe(false);
    expect(r.take(1, 1500)).toBe(true);
    r.forget(1);
    expect(r.take(1, 1501)).toBe(true);
  });
  it("a burst of 10 actions in one second yields 2 frames", () => {
    const r = new FrameRate();
    let n = 0;
    for (let t = 0; t < 1000; t += 100) if (r.take(5, t)) n++;
    expect(n).toBe(2);
  });
});

// #207: on a loaded Linux box a capture of a background tab now and then never answers. A second request
// after a nudge answers, so the recorder asks again once instead of spending the whole frame budget waiting.
describe("captureWithNudge (#207)", () => {
  /** A capture that settles only when told to. */
  function pending<T>() {
    let resolve!: (v: T) => void, reject!: (e: unknown) => void;
    const p = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
    return { p, resolve, reject };
  }
  /** A wait the test fires by hand. */
  function manualWait() {
    const waits: { ms: number; fire: () => void }[] = [];
    const wait = (ms: number) => new Promise<void>((r) => waits.push({ ms, fire: r }));
    return { waits, wait };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("returns a capture that answers in time, without a nudge or a second request", async () => {
    const caps: string[] = [];
    const nudges: number[] = [];
    const w = manualWait();
    const r = await captureWithNudge(
      async () => (caps.push("cap"), "A"),
      async () => void nudges.push(1),
      w.wait,
    );
    expect(r).toBe("A");
    expect(caps).toEqual(["cap"]);
    expect(nudges).toEqual([]);
  });

  it("past the nudge delay: nudges, asks again, and the second answer wins", async () => {
    const first = pending<string>();
    const order: string[] = [];
    const w = manualWait();
    let n = 0;
    const out = captureWithNudge(
      () => (order.push(`cap${++n}`), n === 1 ? first.p : Promise.resolve("second")),
      async () => void order.push("nudge"),
      w.wait,
    );
    await tick();
    expect(w.waits.map((x) => x.ms)).toEqual([CAPTURE_NUDGE_MS]);
    w.waits[0].fire();
    expect(await out).toBe("second");
    expect(order).toEqual(["cap1", "nudge", "cap2"]);
  });

  it("the first request still wins when it answers after the nudge", async () => {
    const first = pending<string>();
    const second = pending<string>();
    const w = manualWait();
    let n = 0;
    const out = captureWithNudge(() => (++n === 1 ? first.p : second.p), async () => {}, w.wait);
    await tick();
    w.waits[0].fire();
    await tick();
    first.resolve("first");
    expect(await out).toBe("first");
    second.resolve("late");
  });

  it("one request failing after the nudge waits for the other", async () => {
    const first = pending<string>();
    const w = manualWait();
    let n = 0;
    const out = captureWithNudge(() => (++n === 1 ? first.p : Promise.reject(new Error("busy"))), async () => {}, w.wait);
    await tick();
    w.waits[0].fire();
    await tick();
    first.resolve("first");
    expect(await out).toBe("first");
  });

  it("both requests failing rejects with the first request's error", async () => {
    const first = pending<string>();
    const w = manualWait();
    let n = 0;
    const out = captureWithNudge(() => (++n === 1 ? first.p : Promise.reject(new Error("second failed"))), async () => {}, w.wait);
    await tick();
    w.waits[0].fire();
    await tick();
    first.reject(new Error("first failed"));
    await expect(out).rejects.toThrow("first failed");
  });

  it("a capture that fails before the nudge delay rejects at once (no second request)", async () => {
    let n = 0;
    const w = manualWait();
    await expect(captureWithNudge(() => (n++, Promise.reject(new Error("detached"))), async () => {}, w.wait)).rejects.toThrow("detached");
    expect(n).toBe(1);
  });

  it("a nudge that fails still asks again", async () => {
    const first = pending<string>();
    const w = manualWait();
    let n = 0;
    const out = captureWithNudge(
      () => (++n === 1 ? first.p : Promise.resolve("second")),
      async () => {
        throw new Error("emulation not allowed");
      },
      w.wait,
    );
    await tick();
    w.waits[0].fire();
    expect(await out).toBe("second");
  });

  it("asks again only once, and the nudge delay leaves most of the frame budget for the second request", async () => {
    const w = manualWait();
    let n = 0;
    const out = captureWithNudge(() => (n++, new Promise<string>(() => {})), async () => {}, w.wait);
    await tick();
    w.waits[0].fire();
    await tick();
    await tick();
    expect(n).toBe(2);
    expect(w.waits).toHaveLength(1);
    expect(CAPTURE_NUDGE_MS * 2).toBeLessThanOrEqual(RECORD_CAPTURE_MS);
    void out;
  });
});

describe("mask geometry", () => {
  it("coverBoxes joins a moved box with its earlier place", () => {
    expect(coverBoxes([{ x: 10, y: 10, w: 20, h: 10 }], [{ x: 30, y: 15, w: 20, h: 10 }])).toEqual([{ x: 10, y: 10, w: 40, h: 15 }]);
    // Counts differ (a field appeared): keep both lists whole.
    expect(coverBoxes([{ x: 0, y: 0, w: 1, h: 1 }], [])).toEqual([{ x: 0, y: 0, w: 1, h: 1 }]);
    expect(coverBoxes([], [{ x: 0, y: 0, w: 1, h: 1 }, { x: 5, y: 5, w: 1, h: 1 }])).toHaveLength(2);
  });

  it("planFrame maps CSS boxes onto a 2x capture, scales down to 1280 px, pads and clips", () => {
    const p = planFrame({ w: 2400, h: 1600 }, { w: 1200, h: 800 }, [
      { x: 100, y: 100, w: 200, h: 40 },
      { x: 1190, y: 790, w: 50, h: 50 }, // runs off the bottom-right corner
      { x: 5000, y: 10, w: 10, h: 10 }, // entirely outside
      { x: 10, y: 10, w: 0, h: 10 }, // empty
    ]);
    expect(p.width).toBe(1280);
    expect(p.height).toBe(853);
    const k = 1280 / 1200;
    expect(p.boxes[0]).toEqual({ x: Math.floor((100 - MASK_PAD) * k), y: Math.floor((100 - MASK_PAD) * k), w: Math.ceil((300 + MASK_PAD) * k) - Math.floor((100 - MASK_PAD) * k), h: Math.ceil((140 + MASK_PAD) * k) - Math.floor((100 - MASK_PAD) * k) });
    expect(p.boxes[1].x + p.boxes[1].w).toBe(1280);
    expect(p.boxes[1].y + p.boxes[1].h).toBe(853);
    expect(p.boxes).toHaveLength(2);
  });

  it("planFrame keeps a small capture at its size", () => {
    const p = planFrame({ w: 800, h: 600 }, { w: 800, h: 600 }, [{ x: 0, y: 0, w: 10, h: 10 }]);
    expect([p.width, p.height]).toEqual([800, 600]);
    expect(p.boxes[0]).toEqual({ x: 0, y: 0, w: 13, h: 13 });
  });
});

describe("panel and badge", () => {
  it("the badge shows REC while recording, below paused/approval/off/YOLO and above acting", () => {
    const base = { connected: true, paused: false, pendingPrompts: 0, inflight: 1 };
    expect(badgeState({ ...base, recording: true })).toBe("recording");
    expect(badgeState({ ...base, recording: true, yolo: true })).toBe("yolo");
    expect(badgeState({ ...base, recording: true, paused: true })).toBe("paused");
    expect(badgeState({ ...base, recording: true, connected: false })).toBe("off");
    expect(BADGE.recording.text).toBe("REC");
  });

  it("a recording session row has a red dot and a pressed Record button", () => {
    const s = { id: "mcp:1", label: "agent <x>", color: "blue", cap: "full", tabs: 1, tabIds: [4], active: 4, lastUsed: 0 };
    const on = sessionRowHtml(sessionView(s, { 4: "Tab" }, true));
    expect(on).toContain('class="rec-dot"');
    expect(on).toContain('data-record="mcp:1"');
    expect(on).toContain('aria-pressed="true"');
    expect(on).toContain("Recording");
    expect(on).toContain("agent &lt;x&gt;");
    const off = sessionRowHtml(sessionView(s, { 4: "Tab" }));
    expect(off).not.toContain("rec-dot");
    expect(off).toContain('aria-pressed="false"');
  });

  it("recordSessions is off by default, only true when stored true, and audited when it changes", () => {
    expect(migrateSettings({}).recordSessions).toBe(false);
    expect(migrateSettings({ recordSessions: "yes" }).recordSessions).toBe(false);
    expect(migrateSettings({ recordSessions: true }).recordSessions).toBe(true);
    expect(settingsAuditEvents({ recordSessions: false }, { recordSessions: true })).toEqual([{ event: "settings.changed", data: { recordSessions: true } }]);
  });

  it("#173 recordMotion (Steps + motion) is off by default, only true when stored true, and audited when it changes", () => {
    expect(migrateSettings({}).recordMotion).toBe(false);
    expect(migrateSettings({ recordMotion: 1 }).recordMotion).toBe(false);
    expect(migrateSettings({ recordMotion: true }).recordMotion).toBe(true);
    expect(settingsAuditEvents({ recordMotion: false }, { recordMotion: true })).toEqual([{ event: "settings.changed", data: { recordMotion: true } }]);
  });
});

// ---------------------------------------------------------------------------
// Recorder
// ---------------------------------------------------------------------------
function rig(over: Partial<RecorderDeps> & { wantedOn?: boolean } = {}) {
  let t = 10_000;
  let n = 0;
  const sent: any[] = [];
  let saved: Record<string, ActiveRecording> = {};
  const captures: number[] = [];
  let wantedOn = over.wantedOn ?? true;
  const urls: Record<number, string> = { 1: "https://shop.example/cart?token=abc#x", 2: "https://www.chase.com/acct/9?x=1", 3: "https://lite.example/" };
  const deps: RecorderDeps = {
    send: (m) => {
      sent.push(m);
      return true;
    },
    wanted: async () => (wantedOn ? { on: true, source: "setting" } : { on: false }),
    tabUrl: async (id) => urls[id] ?? "",
    denylist: async () => ["*.chase.com"],
    lite: async (_id, url) => url.includes("lite.example"),
    capture: async (id): Promise<CaptureResult> => {
      captures.push(id);
      return { data: "/9j/FRAME", masks: 2 };
    },
    placeholder: async (r) => `PLACEHOLDER:${r}`,
    load: async () => saved,
    save: async (a) => {
      saved = a;
    },
    now: () => t,
    newId: () => `r-${String(++n).padStart(8, "0")}`,
    ...over,
  };
  const rec = createRecorder(deps);
  const cmd = (o: Partial<Parameters<typeof rec.afterCommand>[0]> = {}) => ({ sessionId: "s1", label: "agent", tool: "act.click", tabId: 1, outcome: "ok" as const, ms: 12.4, ...o });
  return {
    rec,
    sent,
    captures,
    cmd,
    steps: () => sent.filter((m) => m.type === "recording.step"),
    tick: (ms: number) => (t += ms),
    setWanted: (v: boolean) => (wantedOn = v),
    saved: () => saved,
  };
}

describe("recorder", () => {
  it("starts a recording on the first command, then streams steps with a masked frame after acting tools", async () => {
    const r = rig();
    await r.rec.afterCommand(r.cmd());
    expect(r.sent[0]).toEqual({ type: "recording.start", recordingId: "r-00000001", sessionId: "s1", label: "agent", startedAt: 10_000, source: "setting", maskingVersion: MASKING_VERSION });
    expect(r.sent[1]).toEqual({ type: "recording.step", recordingId: "r-00000001", ts: 10_000, tabId: 1, url: "https://shop.example/cart", tool: "act.click", outcome: "ok", ms: 12, frame: "/9j/FRAME", masks: 2 });
    expect(r.saved()).toEqual({ s1: { recordingId: "r-00000001", startedAt: 10_000, lastAt: 10_000 } });
    r.tick(600);
    await r.rec.afterCommand(r.cmd({ tool: "page.text" }));
    expect(r.steps()[1]).toMatchObject({ tool: "page.text", frameSkipped: "read-only" });
    expect(r.steps()[1].frame).toBeUndefined();
    expect(r.sent.filter((m) => m.type === "recording.start")).toHaveLength(1);
  });

  it("caps frames at 2 per second per tab (the step line is still written)", async () => {
    const r = rig();
    await r.rec.afterCommand(r.cmd());
    r.tick(100);
    await r.rec.afterCommand(r.cmd({ tool: "act.type" }));
    expect(r.steps()[1]).toMatchObject({ tool: "act.type", frameSkipped: "rate" });
    expect(r.captures).toEqual([1]);
  });

  it("a denylisted page gets a placeholder and only its origin; capture is never attempted", async () => {
    const r = rig();
    await r.rec.afterCommand(r.cmd({ tabId: 2 }));
    expect(r.steps()[0]).toMatchObject({ url: "https://www.chase.com", notRecorded: "denylisted", frame: "PLACEHOLDER:denylisted" });
    expect(r.captures).toEqual([]);
  });

  it("mask failure stores a placeholder; capture errors, lite tabs, no tab and denied calls store no picture", async () => {
    const failing = rig({ capture: async () => ({ notRecorded: "mask-failed" }) });
    await failing.rec.afterCommand(failing.cmd());
    expect(failing.steps()[0]).toMatchObject({ notRecorded: "mask-failed", frame: "PLACEHOLDER:mask-failed" });

    const throwing = rig({
      capture: async () => {
        throw new Error("Page.captureScreenshot: dialog open");
      },
    });
    await throwing.rec.afterCommand(throwing.cmd());
    expect(throwing.steps()[0]).toMatchObject({ frameSkipped: "capture-failed" });

    const r = rig();
    await r.rec.afterCommand(r.cmd({ tabId: 3 }));
    await r.rec.afterCommand(r.cmd({ tabId: undefined, tool: "tabs", action: "new" }));
    await r.rec.afterCommand(r.cmd({ outcome: "denied", errorCode: "PERMISSION_DENIED" }));
    expect(r.steps().map((s) => s.frameSkipped ?? null)).toEqual(["lite", "no-tab", null]);
    expect(r.steps()[1]).toMatchObject({ tabId: null, url: "", action: "new" });
    expect(r.steps()[2]).toMatchObject({ outcome: "denied", errorCode: "PERMISSION_DENIED" });
    expect(r.steps().every((s) => s.frame === undefined)).toBe(true);
  });

  it("records nothing while recording is off, and stops a running recording once it is switched off", async () => {
    const off = rig({ wantedOn: false });
    await off.rec.afterCommand(off.cmd());
    expect(off.sent).toEqual([]);

    const r = rig();
    await r.rec.afterCommand(r.cmd());
    r.setWanted(false);
    r.tick(50);
    await r.rec.sync();
    expect(r.sent.at(-1)).toEqual({ type: "recording.stop", recordingId: "r-00000001", endedAt: 10_050 });
    expect(await r.rec.activeSessions()).toEqual([]);
    await r.rec.afterCommand(r.cmd());
    expect(r.steps()).toHaveLength(1);
  });

  it("stopSession closes the recording; session.end itself writes no step; the next command starts a new recording", async () => {
    const r = rig();
    await r.rec.afterCommand(r.cmd());
    await r.rec.stopSession("s1");
    await r.rec.stopSession("s1");
    expect(r.sent.filter((m) => m.type === "recording.stop")).toHaveLength(1);
    await r.rec.afterCommand(r.cmd({ tool: "session.end", tabId: undefined }));
    expect(r.sent.filter((m) => m.type === "recording.start")).toHaveLength(1);
    await r.rec.afterCommand(r.cmd());
    expect(r.sent.filter((m) => m.type === "recording.start").map((m) => m.recordingId)).toEqual(["r-00000001", "r-00000002"]);
  });

  it("concurrent first commands start one recording; a closed bridge starts none", async () => {
    const r = rig();
    await Promise.all([r.rec.afterCommand(r.cmd()), r.rec.afterCommand(r.cmd({ tabId: 2 }))]);
    expect(r.sent.filter((m) => m.type === "recording.start")).toHaveLength(1);
    expect(r.steps()).toHaveLength(2);

    const closed = rig({ send: () => false });
    await closed.rec.afterCommand(closed.cmd());
    expect(await closed.rec.activeSessions()).toEqual([]);
  });

  it("a recording survives a service-worker restart (state reloaded from session storage)", async () => {
    const r = rig();
    await r.rec.afterCommand(r.cmd());
    const saved = r.saved();
    const sent: any[] = [];
    const again = createRecorder({ ...rigDeps(saved, sent) });
    await again.afterCommand({ sessionId: "s1", label: "agent", tool: "page.text", tabId: 1, outcome: "ok", ms: 1 });
    expect(sent.map((m) => m.type)).toEqual(["recording.step"]);
    expect(sent[0].recordingId).toBe("r-00000001");
  });

  it("a page that navigated to a denylisted site before the capture gets a placeholder, not the picture", async () => {
    const r = rig({ capture: async () => ({ data: "/9j/BANK", masks: 0, url: "https://www.chase.com/acct?x=1" }) });
    await r.rec.afterCommand(r.cmd());
    expect(r.steps()[0]).toMatchObject({ url: "https://www.chase.com", notRecorded: "denylisted", frame: "PLACEHOLDER:denylisted" });
    const moved = rig({ capture: async () => ({ data: "/9j/NEXT", masks: 0, url: "https://shop.example/next?q=1" }) });
    await moved.rec.afterCommand(moved.cmd());
    expect(moved.steps()[0]).toMatchObject({ url: "https://shop.example/next", frame: "/9j/NEXT" });
  });

  it("switching recording off while a capture is in flight sends nothing more for that session", async () => {
    let release!: () => void;
    const r = rig({
      capture: () =>
        new Promise((res) => {
          release = () => res({ data: "/9j/LATE", masks: 0 });
        }),
    });
    const p = r.rec.afterCommand(r.cmd());
    await new Promise((res) => setTimeout(res, 0));
    r.setWanted(false);
    await r.rec.sync();
    release();
    await p;
    expect(r.sent.map((m) => m.type)).toEqual(["recording.start", "recording.stop"]);
  });

  it("concurrent first calls share one state load", async () => {
    let loads = 0;
    const r = rig({
      load: async () => {
        loads++;
        await new Promise((res) => setTimeout(res, 5));
        return {};
      },
    });
    await Promise.all([r.rec.afterCommand(r.cmd()), r.rec.activeSessions(), r.rec.afterCommand(r.cmd({ tabId: 2 }))]);
    expect(loads).toBe(1);
    expect(await r.rec.activeSessions()).toEqual(["s1"]);
  });

  it("never throws, even when every dependency fails", async () => {
    const r = rig({
      wanted: async () => {
        throw new Error("x");
      },
    });
    await expect(r.rec.afterCommand(r.cmd())).resolves.toBeUndefined();
  });
});

// #199 RD7: a recording closes after the idle window without a tool call; the session stays open.
describe("recorder idle close", () => {
  const stops = (r: ReturnType<typeof rig>) => r.sent.filter((m) => m.type === "recording.stop");
  const starts = (r: ReturnType<typeof rig>) => r.sent.filter((m) => m.type === "recording.start");

  it("closes a recording with no tool call for the idle window (reason idle); the next call starts a new one", async () => {
    let idle = 120_000;
    const r = rig({ idleMs: () => idle });
    await r.rec.afterCommand(r.cmd());
    r.tick(119_999);
    expect(await r.rec.sweep()).toEqual([]);
    r.tick(1);
    expect(await r.rec.sweep()).toEqual(["s1"]);
    expect(stops(r)).toEqual([{ type: "recording.stop", recordingId: "r-00000001", endedAt: 130_000, reason: "idle" }]);
    expect(await r.rec.activeSessions()).toEqual([]);
    expect(await r.rec.sweep()).toEqual([]);
    r.tick(5);
    await r.rec.afterCommand(r.cmd({ tool: "page.text" }));
    expect(starts(r).map((m) => m.recordingId)).toEqual(["r-00000001", "r-00000002"]);
    // The window follows the bridge's setting.
    idle = 60_000;
    r.tick(60_000);
    expect(await r.rec.sweep()).toEqual(["s1"]);
  });

  it("every tool call (read-only ones too) pushes the idle close back", async () => {
    const r = rig({ idleMs: () => 1000 });
    await r.rec.afterCommand(r.cmd());
    for (let i = 0; i < 5; i++) {
      r.tick(900);
      await r.rec.afterCommand(r.cmd({ tool: "page.text" }));
      expect(await r.rec.sweep()).toEqual([]);
    }
    r.tick(1000);
    expect(await r.rec.sweep()).toEqual(["s1"]);
  });

  it("a command still running holds the idle close off; its end restarts the window", async () => {
    const r = rig({ idleMs: () => 1000 });
    await r.rec.afterCommand(r.cmd());
    r.rec.commandStarted("s1");
    r.tick(5000);
    expect(await r.rec.sweep()).toEqual([]);
    r.rec.commandEnded("s1");
    r.tick(999);
    expect(await r.rec.sweep()).toEqual([]);
    r.tick(1);
    expect(await r.rec.sweep()).toEqual(["s1"]);
  });

  it("uses the 2-minute default when the bridge sent no window, and keeps the window across a worker restart", async () => {
    const r = rig();
    await r.rec.afterCommand(r.cmd());
    r.tick(60_000);
    await r.rec.afterCommand(r.cmd({ tool: "page.text" }));
    expect(r.saved().s1).toMatchObject({ recordingId: "r-00000001", lastAt: 70_000 });
    const sent: any[] = [];
    const again = createRecorder({ ...rigDeps(r.saved(), sent), now: () => 70_000 + 119_000 });
    expect(await again.sweep()).toEqual([]);
    const later = createRecorder({ ...rigDeps(r.saved(), sent), now: () => 70_000 + RECORDING_IDLE_DEFAULT_MS });
    expect(await later.sweep()).toEqual(["s1"]);
    expect(sent.at(-1)).toMatchObject({ type: "recording.stop", recordingId: "r-00000001", reason: "idle" });
  });

  it("only idle sessions close; other sessions keep recording", async () => {
    const r = rig({ idleMs: () => 1000 });
    await r.rec.afterCommand(r.cmd());
    r.tick(600);
    await r.rec.afterCommand(r.cmd({ sessionId: "s2", tabId: 3 }));
    r.tick(400);
    expect(await r.rec.sweep()).toEqual(["s1"]);
    expect(await r.rec.activeSessions()).toEqual(["s2"]);
  });

  it("stopSession with a reason (bridge recording.close on a run id change) puts it on recording.stop", async () => {
    const r = rig();
    await r.rec.afterCommand(r.cmd());
    r.tick(10);
    await r.rec.stopSession("s1", "run-change");
    expect(stops(r)).toEqual([{ type: "recording.stop", recordingId: "r-00000001", endedAt: 10_010, reason: "run-change" }]);
    await r.rec.afterCommand(r.cmd());
    expect(starts(r)).toHaveLength(2);
  });
});

// #203: every tool call that completes while its session records writes exactly one step line, whatever
// happens to its frame, and closing a recording never loses a step already on its way.
describe("recorder never loses a step", () => {
  const never = <T,>() => new Promise<T>(() => {});
  /** A capture the test finishes by hand. */
  function held() {
    let release!: (r: CaptureResult) => void;
    const capture = () => new Promise<CaptureResult>((res) => (release = res));
    return { capture, release: (r: CaptureResult = { data: "/9j/LATE", masks: 0 }) => release(r) };
  }
  const flush = () => new Promise((res) => setTimeout(res, 0));
  const types = (r: ReturnType<typeof rig>) => r.sent.map((m) => (m.type === "recording.step" ? `step:${m.tool}` : m.type));

  it("a capture that never returns still writes the step, with no frame, once the capture budget runs out", async () => {
    const r = rig({ capture: never, captureMs: () => 20 });
    await r.rec.afterCommand(r.cmd({ tool: "nav.goto" }));
    expect(r.steps()).toHaveLength(1);
    expect(r.steps()[0]).toMatchObject({ tool: "nav.goto", frameSkipped: "capture-failed", url: "https://shop.example/cart" });
    expect(r.steps()[0].frame).toBeUndefined();
  });

  it("the capture budget stays under the router's hook cut-off, so the step is in before the call answers", async () => {
    const { RECORD_CAPTURE_MS } = await import("../src/background/recorder");
    const { RECORD_HOOK_MS } = await import("../src/background/router");
    expect(RECORD_CAPTURE_MS).toBeLessThan(RECORD_HOOK_MS);
  });

  it("a tab address lookup that never returns still writes the step", async () => {
    const r = rig({ tabUrl: never, captureMs: () => 20 });
    await r.rec.afterCommand(r.cmd({ tool: "nav.goto" }));
    expect(r.steps()).toHaveLength(1);
    expect(r.steps()[0]).toMatchObject({ tool: "nav.goto", url: "" });
  });

  it("a session that ends while a capture is in flight writes the step before the stop", async () => {
    const h = held();
    const r = rig({ capture: h.capture });
    const p = r.rec.afterCommand(r.cmd({ tool: "nav.goto" }));
    await flush();
    const stop = r.rec.stopSession("s1");
    await flush();
    expect(types(r)).toEqual(["recording.start"]);
    h.release();
    await Promise.all([p, stop]);
    expect(types(r)).toEqual(["recording.start", "step:nav.goto", "recording.stop"]);
    expect(r.steps()[0]).toMatchObject({ frame: "/9j/LATE" });
  });

  it("a session that ends while a capture hangs writes the step (no frame) before the stop", async () => {
    const r = rig({ capture: never, captureMs: () => 20 });
    const p = r.rec.afterCommand(r.cmd({ tool: "nav.goto" }));
    await flush();
    await r.rec.stopSession("s1");
    await p;
    expect(types(r)).toEqual(["recording.start", "step:nav.goto", "recording.stop"]);
    expect(r.steps()[0]).toMatchObject({ frameSkipped: "capture-failed" });
  });

  it("a run change while a capture is in flight puts the step in the old recording and the next call in a new one", async () => {
    const h = held();
    const r = rig({ capture: h.capture });
    const p = r.rec.afterCommand(r.cmd({ tool: "nav.goto" }));
    await flush();
    const close = r.rec.stopSession("s1", "run-change");
    const next = r.rec.afterCommand(r.cmd({ tool: "page.text" }));
    await flush();
    h.release();
    await Promise.all([p, close, next]);
    expect(types(r)).toEqual(["recording.start", "step:nav.goto", "recording.stop", "recording.start", "step:page.text"]);
    expect(r.steps().map((s) => s.recordingId)).toEqual(["r-00000001", "r-00000002"]);
    expect(r.sent[2]).toMatchObject({ reason: "run-change" });
  });

  it("the idle sweep does not close a recording while a step is still on its way", async () => {
    const h = held();
    const r = rig({ capture: h.capture, idleMs: () => 1000 });
    await r.rec.afterCommand(r.cmd({ tool: "page.text" }));
    r.tick(600);
    const p = r.rec.afterCommand(r.cmd({ tool: "act.click" }));
    await flush();
    r.tick(5000);
    expect(await r.rec.sweep()).toEqual([]);
    h.release();
    await p;
    expect(types(r)).toEqual(["recording.start", "step:page.text", "step:act.click"]);
  });

  it("steps keep the order their calls finished in, even when an earlier capture is slow", async () => {
    const h = held();
    const r = rig({ capture: h.capture });
    const a = r.rec.afterCommand(r.cmd({ tool: "nav.goto" }));
    await flush();
    const b = r.rec.afterCommand(r.cmd({ tool: "page.text" }));
    await flush();
    h.release();
    await Promise.all([a, b]);
    expect(r.steps().map((s) => s.tool)).toEqual(["nav.goto", "page.text"]);
  });

  it("dropped, failed, rate-capped and timed-out frames each still give one step line with a reason", async () => {
    const r = rig({ captureMs: () => 20 });
    await r.rec.afterCommand(r.cmd({ tool: "nav.goto" }));
    await r.rec.afterCommand(r.cmd({ tool: "act.click" }));
    const nav = rig({
      capture: async () => {
        throw new Error("the page navigated during the capture");
      },
    });
    await nav.rec.afterCommand(nav.cmd({ tool: "nav.goto" }));
    const slow = rig({ capture: never, captureMs: () => 20 });
    await slow.rec.afterCommand(slow.cmd({ tool: "nav.goto" }));
    expect(r.steps().map((s) => [s.tool, s.frame ? "frame" : s.frameSkipped])).toEqual([
      ["nav.goto", "frame"],
      ["act.click", "rate"],
    ]);
    expect(nav.steps()).toHaveLength(1);
    expect(nav.steps()[0]).toMatchObject({ tool: "nav.goto", frameSkipped: "capture-failed" });
    expect(slow.steps()).toHaveLength(1);
    expect(slow.steps()[0]).toMatchObject({ tool: "nav.goto", frameSkipped: "capture-failed" });
  });
});

function rigDeps(saved: Record<string, ActiveRecording>, sent: any[]): RecorderDeps {
  return {
    send: (m) => (sent.push(m), true),
    wanted: async () => ({ on: true, source: "setting" }),
    tabUrl: async () => "https://shop.example/",
    denylist: async () => [],
    lite: async () => false,
    capture: async () => ({ data: "/9j/x", masks: 0 }),
    placeholder: async () => "P",
    load: async () => saved,
    save: async () => {},
    now: () => 1,
    newId: () => "r-99999999",
  };
}
