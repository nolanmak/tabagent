// #218 live capture loop (docs/specs/live-view.md LV1-LV3, LV6) with injected deps: nothing is captured without a
// subscription, masks or a placeholder always come before bytes leave (post-capture URL re-check), mask failure
// sends no image, collisions skip the tick, unchanged pictures are not re-sent, steps use the fixed vocabulary,
// Gmail needs both switches, and the panel row says "Live: N viewers".
import { describe, expect, it } from "vitest";
import type { LiveFormat, NotRecordedReason } from "@tabagent/protocol";
import { createLiveCapture, type LiveCaptureResult, type LiveDeps } from "../src/background/live";
import { captureStats, liveHiddenReason, livePlaceholderText, liveTargetTab } from "../src/pure/liveCapture";
import { sessionRowHtml, sessionView } from "../src/pure/sessionsView";

const SID = "rest:local:s1";

function setup(over: Partial<LiveDeps> = {}, page: { url: string; title: string } = { url: "https://shop.test/orders/8f3a9c2e?token=SECRET", title: "Your orders" }) {
  const sent: any[] = [];
  const intervals: { fn: () => void; ms: number; cleared: boolean }[] = [];
  let shot: () => Promise<LiveCaptureResult> = async () => ({ frames: { jpeg: { data: "MASKED", w: 4, h: 3 } }, masks: 2, url: page.url });
  const captures: { tabId: number; url: string; formats: LiveFormat[]; opts?: { unmasked?: boolean } }[] = [];
  let cfg = { enabled: true, fps: 2, allowGmail: false, unmasked: false };
  let gmail = false;
  let busy = false;
  let tab: number | undefined = 7;
  let t = 1000;
  const deps: LiveDeps = {
    send: (m) => (sent.push(m), true),
    config: () => cfg,
    gmailAllowed: async () => gmail,
    targetTab: () => tab,
    tabInfo: async () => page,
    denylist: async () => ["bank.test"],
    lite: async () => false,
    busy: () => busy,
    capture: async (tabId, url, formats, opts) => {
      captures.push({ tabId, url, formats, opts });
      return shot();
    },
    placeholder: async (reason: NotRecordedReason, format: LiveFormat) => ({ data: `PH-${reason}-${format}`, w: 640, h: 400 }),
    now: () => (t += 5),
    setInterval: (fn, ms) => {
      const h = { fn, ms, cleared: false };
      intervals.push(h);
      return h;
    },
    clearInterval: (h) => ((h as { cleared: boolean }).cleared = true),
    ...over,
  };
  const live = createLiveCapture(deps);
  return {
    live,
    sent,
    intervals,
    captures,
    page,
    setShot: (f: () => Promise<LiveCaptureResult>) => (shot = f),
    setCfg: (c: Partial<typeof cfg>) => (cfg = { ...cfg, ...c }),
    setGmail: (g: boolean) => (gmail = g),
    setBusy: (b: boolean) => (busy = b),
    setTab: (x: number | undefined) => (tab = x),
    of: (type: string) => sent.filter((m) => m.type === type),
  };
}

const sub = (fps = 2, formats: LiveFormat[] = ["jpeg"], viewers = 1) => ({ type: "live.subscribe" as const, sessionId: SID, fps, formats, viewers });
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("live capture loop", () => {
  it("captures nothing without a subscription (the L1 exit counter stays 0), and steps of unwatched sessions are not sent", async () => {
    const s = setup();
    s.live.afterCommand({ sessionId: SID, tool: "act.click", outcome: "ok" });
    await flush();
    expect(s.live.stats().captures).toBe(0);
    expect(s.sent).toEqual([]);
    expect(s.intervals).toEqual([]);
  });

  it("a subscription runs at its fps, sends status live then a masked frame with a sanitised caption", async () => {
    const s = setup();
    s.live.subscribe(sub(2));
    await flush();
    await flush();
    expect(s.intervals[0].ms).toBe(500);
    expect(s.captures).toEqual([{ tabId: 7, url: s.page.url, formats: ["jpeg"], opts: { unmasked: false } }]);
    expect(s.sent.map((m) => m.type)).toEqual(["live.status", "live.frame"]);
    expect(s.sent[0]).toEqual({ type: "live.status", sessionId: SID, state: "live" });
    expect(s.sent[1]).toMatchObject({ type: "live.frame", sessionId: SID, tabId: 7, origin: "https://shop.test", path: "/orders/…", title: "Your orders", format: "jpeg", data: "MASKED", w: 4, h: 3 });
    expect(JSON.stringify(s.sent)).not.toContain("SECRET");
    expect(s.live.stats().captures).toBe(1);
  });

  it("an unchanged picture sends live.status{unchanged} instead of the bytes", async () => {
    const s = setup();
    s.live.subscribe(sub());
    await flush();
    await s.live.tick(SID);
    expect(s.of("live.frame")).toHaveLength(1);
    expect(s.sent.at(-1)).toEqual({ type: "live.status", sessionId: SID, state: "live", unchanged: true });
  });

  it("png is produced when a viewer asked for it", async () => {
    const s = setup();
    s.setShot(async () => ({ frames: { jpeg: { data: "J", w: 1, h: 1 }, png: { data: "P", w: 1, h: 1 } }, masks: 0, url: s.page.url }));
    s.live.subscribe(sub(2, ["jpeg", "png"]));
    await flush();
    await flush();
    expect(s.captures[0].formats).toEqual(["jpeg", "png"]);
    expect(s.of("live.frame").map((f) => f.format)).toEqual(["jpeg", "png"]);
  });

  it("S1: a page that became denylisted during the capture gets the placeholder with the origin only, never the captured bytes", async () => {
    const s = setup();
    s.setShot(async () => ({ frames: { jpeg: { data: "CAPTURED-BANK", w: 4, h: 3 } }, masks: 0, url: "https://bank.test/accounts/123?x=1" }));
    s.live.subscribe(sub());
    await flush();
    await flush();
    expect(JSON.stringify(s.sent)).not.toContain("CAPTURED-BANK");
    expect(s.sent[0]).toEqual({ type: "live.status", sessionId: SID, state: "placeholder", reason: "denylisted" });
    expect(s.sent[1]).toMatchObject({ type: "live.frame", origin: "https://bank.test", path: "", title: "", data: "PH-denylisted-jpeg" });
  });

  it.each([
    ["https://bank.test/login", "denylisted"],
    ["https://passwords.google.com/", "vault"],
    ["chrome://settings/", "hard-denied"],
    ["https://mail.google.com/mail/u/0", "vault"],
  ])("LV6: %s is a placeholder (%s) and is never captured", async (url, reason) => {
    const s = setup({}, { url, title: "Secret title" });
    s.live.subscribe(sub());
    await flush();
    await flush();
    expect(s.live.stats().captures).toBe(0);
    expect(s.sent[0]).toMatchObject({ state: "placeholder", reason });
    expect(s.sent[1]).toMatchObject({ type: "live.frame", path: "", title: "", data: `PH-${reason}-jpeg` });
    expect(JSON.stringify(s.sent)).not.toContain("Secret title");
  });

  it("LV6: Gmail is live only with both the extension's Allow agents in Gmail and live.allowGmail", async () => {
    const page = { url: "https://mail.google.com/mail/u/0", title: "Inbox" };
    for (const [ext, bridge, shown] of [[true, false, false], [false, true, false], [true, true, true]] as const) {
      const s = setup({}, page);
      s.setGmail(ext);
      s.setCfg({ allowGmail: bridge });
      s.live.subscribe(sub());
      await flush();
      await flush();
      expect(s.live.stats().captures).toBe(shown ? 1 : 0);
    }
  });

  it("live.unmasked asks capture for an unmasked frame; off (the default) asks for a masked one", async () => {
    for (const unmasked of [false, true]) {
      const s = setup();
      s.setCfg({ unmasked });
      s.live.subscribe(sub());
      await flush();
      await flush();
      expect(s.captures[0].opts?.unmasked === true).toBe(unmasked);
    }
  });

  it("S1: a mask failure is a status with no image", async () => {
    const s = setup();
    s.setShot(async () => ({ notRecorded: "mask-failed" }));
    s.live.subscribe(sub());
    await flush();
    await flush();
    expect(s.sent).toEqual([{ type: "live.status", sessionId: SID, state: "placeholder", reason: "mask-failed" }]);
  });

  it("a capture that throws or yields no format is capture-failed; lite mode is a placeholder status; no tab is no-tab", async () => {
    const s = setup();
    s.setShot(async () => {
      throw new Error("detached");
    });
    s.live.subscribe(sub());
    await flush();
    await flush();
    expect(s.sent.at(-1)).toMatchObject({ state: "capture-failed" });
    s.setShot(async () => ({ frames: {}, masks: 0 }));
    s.setTab(undefined);
    await s.live.tick(SID);
    expect(s.sent.at(-1)).toMatchObject({ state: "no-tab" });
    const l = setup({ lite: async () => true });
    l.live.subscribe(sub());
    await flush();
    await flush();
    expect(l.sent).toEqual([{ type: "live.status", sessionId: SID, state: "placeholder", reason: "lite" }]);
    expect(l.live.stats().captures).toBe(0);
  });

  it("a capture past its budget is capture-failed, and the loop waits for it before the next one (one at a time)", async () => {
    let release!: () => void;
    const s = setup({ captureMs: () => 10 });
    s.setShot(() => new Promise((r) => (release = () => r({ frames: { jpeg: { data: "LATE", w: 1, h: 1 } }, masks: 0 }))));
    s.live.subscribe(sub());
    await new Promise((r) => setTimeout(r, 30));
    expect(s.sent.at(-1)).toMatchObject({ state: "capture-failed" });
    await s.live.tick(SID);
    expect(s.captures).toHaveLength(1);
    release();
    await flush();
    await flush();
    expect(JSON.stringify(s.sent)).not.toContain("LATE");
    s.setShot(async () => ({ frames: { jpeg: { data: "NEXT", w: 1, h: 1 } }, masks: 0, url: s.page.url }));
    await s.live.tick(SID);
    expect(s.captures).toHaveLength(2);
  });

  it("collisions: a running command or an open dialog skips the tick and sends nothing", async () => {
    const s = setup();
    s.setBusy(true);
    s.live.subscribe(sub());
    await flush();
    await s.live.tick(SID);
    expect(s.sent).toEqual([]);
    expect(s.live.stats().captures).toBe(0);
  });

  it("steps carry only the fixed vocabulary", async () => {
    const s = setup();
    s.live.subscribe(sub());
    await flush();
    s.live.afterCommand({ sessionId: SID, tool: "act.type", action: "hunter2", outcome: "ok" });
    s.live.afterCommand({ sessionId: SID, tool: "tabs", action: "new", outcome: "error", errorCode: "TIMEOUT" });
    const steps = s.of("live.step");
    expect(steps[0]).toMatchObject({ tool: "act.type", action: "type", outcome: "ok" });
    expect(steps[1]).toMatchObject({ tool: "tabs", action: "new", outcome: "error", errorCode: "TIMEOUT" });
    expect(JSON.stringify(steps)).not.toContain("hunter2");
  });

  it("unsubscribe, stopAll and live.config off stop the timers; a lower fps cap slows the loop; re-subscribe updates viewers", async () => {
    let changes = 0;
    const s = setup({ onChange: () => changes++ });
    s.live.subscribe(sub(2));
    s.live.subscribe(sub(2, ["jpeg"], 3));
    expect(s.live.viewers(SID)).toBe(3);
    expect(changes).toBe(2);
    s.setCfg({ fps: 1 });
    s.live.configChanged();
    expect(s.intervals[0].cleared).toBe(true);
    expect(s.intervals[1].ms).toBe(1000);
    s.live.unsubscribe(SID);
    expect(s.intervals[1].cleared).toBe(true);
    expect(s.live.subscribed()).toEqual([]);
    s.live.subscribe(sub());
    s.setCfg({ enabled: false });
    s.live.configChanged();
    expect(s.live.subscribed()).toEqual([]);
    s.live.subscribe(sub());
    expect(s.live.subscribed()).toEqual([]);
    s.setCfg({ enabled: true });
    s.live.subscribe(sub());
    s.live.stopAll();
    expect(s.intervals.every((h) => h.cleared)).toBe(true);
  });

  it("a frame finished after unsubscribe is dropped", async () => {
    let release!: () => void;
    const s = setup();
    s.setShot(() => new Promise((r) => (release = () => r({ frames: { jpeg: { data: "GONE", w: 1, h: 1 } }, masks: 0 }))));
    s.live.subscribe(sub());
    await flush();
    s.live.unsubscribe(SID);
    release();
    await flush();
    await flush();
    expect(JSON.stringify(s.sent)).not.toContain("GONE");
  });
});

describe("pure/liveCapture", () => {
  it("liveTargetTab: last acted tab while it is still the session's, else active, else the newest", () => {
    expect(liveTargetTab(undefined, 1)).toBeUndefined();
    expect(liveTargetTab({ tabIds: [] }, 1)).toBeUndefined();
    expect(liveTargetTab({ tabIds: [1, 2, 3], active: 2 }, 3)).toBe(3);
    expect(liveTargetTab({ tabIds: [1, 2, 3], active: 2 }, 9)).toBe(2);
    expect(liveTargetTab({ tabIds: [1, 2, 3] })).toBe(3);
  });

  it("liveHiddenReason and the placeholder wording never name the page", () => {
    expect(liveHiddenReason("https://ok.test/", [], { gmail: false })).toBeNull();
    expect(liveHiddenReason("https://mail.google.com/", [], { gmail: true })).toBeNull();
    expect(liveHiddenReason("https://myaccount.google.com/", [], { gmail: true })).toBe("vault");
    expect(liveHiddenReason("https://chromewebstore.google.com/detail/x", [], { gmail: false })).toBe("hard-denied");
    for (const r of ["hard-denied", "vault", "denylisted", "mask-failed"] as const) expect(livePlaceholderText(r)).toMatch(/^Not shown live: /);
  });

  it("captureStats gives p50 / p95 / max", () => {
    expect(captureStats([])).toEqual({ n: 0, p50: 0, p95: 0, max: 0 });
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(captureStats(xs)).toEqual({ n: 100, p50: 50, p95: 95, max: 100 });
  });

  it("a watched session's row says Live: N viewers", () => {
    const base = { id: SID, label: "jarvis", color: "blue", cap: "act", tabs: 1, tabIds: [7], lastUsed: 0 };
    expect(sessionRowHtml(sessionView(base, {}, false, { live: 2 }))).toContain("Live: 2 viewers");
    expect(sessionRowHtml(sessionView(base, {}, false, { live: 1 }))).toContain("Live: 1 viewer<");
    expect(sessionRowHtml(sessionView(base, {}))).not.toContain("live-viewers");
  });
});
