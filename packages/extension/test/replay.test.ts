// #172 Replay page, steps mode: step list model, frame per step (placeholders), scrubber/time mapping,
// playback state, keyboard, query parsing; the panel's Recordings list; chat tool rows -> steps.
import { describe, expect, it } from "vitest";
import { shortRunId, type RecordingSummary } from "@tabagent/protocol";
import {
  clock,
  fmtBytes,
  frameFor,
  GAP_MAX_MS,
  GAP_MIN_MS,
  indexAt,
  initialPlayback,
  isActionStep,
  keyAction,
  motionNote,
  motionTabAt,
  newestOf,
  realTimeAt,
  parseReplayQuery,
  playbackReducer,
  recordingMeta,
  recordingMetaHtml,
  replayHeader,
  runIdHtml,
  replayHref,
  replayIcon,
  shortUrl,
  stepRowHtml,
  stepRows,
  TAIL_MS,
  timeline,
  toolTitle,
  type Playback,
  type PlaybackCtx,
  type ReplayStep,
} from "../src/pure/replay";
import { matchToolSteps, MATCH_AFTER_MS, MATCH_BEFORE_MS, tabagentTool } from "../src/pure/replayLinks";
import { deleteRefusalText, groupRecordings, recordingRowHtml, recordingsHtml, recordingsSummary } from "../src/pure/recordingsView";
import { sessionRowHtml, sessionView } from "../src/pure/sessionsView";
import { chatItemHtml } from "../src/pure/chat";

const T0 = Date.parse("2026-11-28T10:00:00Z");
let n = 0;
function st(over: Partial<ReplayStep> = {}): ReplayStep {
  n++;
  return { seq: n, ts: T0 + n * 1000, tabId: 1, url: "https://shop.test/cart", tool: "act.click", outcome: "ok", ms: 40, frame: `frames/${String(n).padStart(6, "0")}.jpg`, ...over };
}
function seqd(list: Partial<ReplayStep>[]): ReplayStep[] {
  n = 0;
  return list.map((o) => st(o));
}
function summary(over: Partial<RecordingSummary> = {}): RecordingSummary {
  return { recordingId: "r-aaaaaaaa", sessionId: "s1", sessionLabel: "agent", startedAt: new Date(T0).toISOString(), endedAt: new Date(T0 + 192_000).toISOString(), modes: ["steps"], stepCount: 14, frameCount: 9, maskFailed: false, bytes: 2_200_000, active: false, ...over };
}

describe("query and links", () => {
  it("parses recording, session and step; ignores junk", () => {
    expect(parseReplayQuery("?recording=r-0123456789abcdef&step=4")).toEqual({ recordingId: "r-0123456789abcdef", step: 4 });
    expect(parseReplayQuery("?session=mcp:local:1-a")).toEqual({ sessionId: "mcp:local:1-a" });
    expect(parseReplayQuery("?recording=../../x&step=-1")).toEqual({});
    expect(parseReplayQuery("?recording=r-0123456789abcdef&step=1.5")).toEqual({ recordingId: "r-0123456789abcdef" });
    expect(parseReplayQuery("")).toEqual({});
  });
  it("builds hrefs, recording over session", () => {
    expect(replayHref({ recordingId: "r-0123456789abcdef", step: 3 })).toBe("replay.html?recording=r-0123456789abcdef&step=3");
    expect(replayHref({ sessionId: "a b" })).toBe("replay.html?session=a+b");
    expect(replayHref({ recordingId: "r-0123456789abcdef", sessionId: "x" })).toBe("replay.html?recording=r-0123456789abcdef");
  });
  it("finds a session's newest recording", () => {
    const list = [summary({ recordingId: "r-old00000", startedAt: "2026-11-01T00:00:00Z" }), summary({ recordingId: "r-new00000", startedAt: "2026-11-02T00:00:00Z" }), summary({ recordingId: "r-other000", sessionId: "s2", startedAt: "2026-11-03T00:00:00Z" })];
    expect(newestOf(list, "s1")?.recordingId).toBe("r-new00000");
    expect(newestOf(list, "nope")).toBeUndefined();
  });
});

describe("step list", () => {
  it("titles, icons and short URLs", () => {
    expect(toolTitle("act.click")).toBe("Click");
    expect(toolTitle("tabs", "new")).toBe("Tabs: new");
    expect(toolTitle("session.list")).toBe("Session: list");
    expect(toolTitle("weird")).toBe("Weird");
    expect(replayIcon("act.type")).toBe("cursor");
    expect(replayIcon("nav.goto")).toBe("globe");
    expect(replayIcon("tabs")).toBe("globe");
    expect(replayIcon("form.fill")).toBe("pencil");
    expect(replayIcon("auth.login")).toBe("key");
    expect(replayIcon("page.snapshot")).toBe("camera");
    expect(replayIcon("page.text")).toBe("file");
    expect(replayIcon("extract.table")).toBe("file");
    expect(replayIcon("js.eval")).toBe("terminal");
    expect(replayIcon("session.list")).toBe("wrench");
    expect(shortUrl("https://shop.test/")).toBe("shop.test");
    expect(shortUrl("https://shop.test/a/b")).toBe("shop.test/a/b");
    expect(shortUrl("about:blank")).toBe("about:blank");
    expect(shortUrl("not a url")).toBe("not a url");
    expect(shortUrl("")).toBe("");
  });

  it("rows: outcome, real time since start, action flag and why there is no picture", () => {
    const steps = seqd([{ tool: "nav.goto" }, { tool: "page.text", frame: undefined, frameSkipped: "read-only" }, { outcome: "error", errorCode: "NOT_FOUND" }, { outcome: "denied", frame: undefined }, { notRecorded: "denylisted", url: "https://bank.test" }, { frame: undefined }]);
    const rows = stepRows(steps, T0);
    expect(rows.map((r) => r.title)).toEqual(["Go to page", "Read text", "Click", "Click", "Click", "Click"]);
    expect(rows[0]).toMatchObject({ seq: 1, at: "+0:01", action: true, where: "shop.test/cart", outcomeLabel: "ok" });
    expect(rows[0].note).toBeUndefined();
    expect(rows[1]).toMatchObject({ action: false, note: "No picture for read-only steps" });
    expect(rows[2].outcomeLabel).toBe("error NOT_FOUND");
    expect(rows[3]).toMatchObject({ outcome: "denied", action: false, note: "Denied: no picture" });
    expect(rows[4].note).toMatch(/denylist/);
    expect(rows[5].note).toBe("No picture");
    // NaN start falls back to the first step.
    expect(stepRows(steps, NaN)[0].at).toBe("+0:00");
  });

  it("row HTML is escaped and marks the current and acting steps", () => {
    const [row] = stepRows(seqd([{ url: "https://x.test/<img onerror=1>", outcome: "error", errorCode: "<b>" }]), T0);
    const html = stepRowHtml(row, true);
    expect(html).toContain('class="rp-step current action"');
    expect(html).toContain('aria-current="step"');
    expect(html).not.toContain("<img onerror");
    expect(html).not.toContain("<b>");
    expect(stepRowHtml({ ...row, action: false, outcome: "ok", where: "", note: "No picture" }, false)).toContain("No picture");
  });

  it("isActionStep follows the capture rules and never counts a denied call", () => {
    expect(isActionStep(st({ tool: "act.click" }))).toBe(true);
    expect(isActionStep(st({ tool: "page.text" }))).toBe(false);
    expect(isActionStep(st({ tool: "act.click", outcome: "denied" }))).toBe(false);
  });
});

describe("frameFor", () => {
  it("own picture, placeholder for unrecorded pages, the tab's last picture (stale) otherwise", () => {
    const steps = seqd([
      { tabId: 1 },
      { tabId: 2 },
      { tabId: 1, tool: "page.text", frame: undefined, frameSkipped: "read-only" },
      { tabId: 1, notRecorded: "vault" },
      { tabId: 1, notRecorded: "mask-failed", frame: undefined },
      { tabId: 1, frame: undefined, frameSkipped: "rate" },
      { tabId: 3, frame: undefined, frameSkipped: "lite" },
      { tabId: null, frame: undefined, outcome: "denied" },
    ]);
    expect(frameFor(steps, 0)).toEqual({ kind: "frame", path: "frames/000001.jpg", stale: false });
    expect(frameFor(steps, 2)).toEqual({ kind: "frame", path: "frames/000001.jpg", stale: true, note: "No picture for read-only steps; showing step 1" });
    expect(frameFor(steps, 3)).toMatchObject({ kind: "frame", path: "frames/000004.jpg", note: expect.stringMatching(/vault/) });
    expect(frameFor(steps, 4)).toEqual({ kind: "placeholder", text: "Not recorded: secret fields could not be covered" });
    // Never falls back past a page that wasn't recorded.
    expect(frameFor(steps, 5)).toEqual({ kind: "placeholder", text: "No new picture (at most 2 a second)" });
    expect(frameFor(steps, 6)).toEqual({ kind: "placeholder", text: "No picture in Lite mode (no debugger)" });
    // No tab: any earlier picture… unless the nearest one is unrecorded.
    expect(frameFor(steps, 7)).toEqual({ kind: "placeholder", text: "Denied: no picture" });
    expect(frameFor(seqd([{}, { tabId: null, frame: undefined }]), 1)).toMatchObject({ kind: "frame", stale: true, note: "No picture; showing step 1" });
    expect(frameFor([], 0)).toEqual({ kind: "placeholder", text: "No steps recorded yet" });
  });
});

describe("timeline", () => {
  it("squeezes real gaps into 0.4-3 s and adds a tail", () => {
    const steps = seqd([{}, {}, {}, {}]);
    steps[1].ts = steps[0].ts + 100; // fast
    steps[2].ts = steps[1].ts + 60_000; // agent thinking
    steps[3].ts = steps[2].ts + 1500;
    const tl = timeline(steps);
    expect(tl.offsets).toEqual([0, GAP_MIN_MS, GAP_MIN_MS + GAP_MAX_MS, GAP_MIN_MS + GAP_MAX_MS + 1500]);
    expect(tl.duration).toBe(tl.offsets[3] + TAIL_MS);
    expect(timeline([])).toEqual({ offsets: [], duration: 0 });
  });
  it("indexAt maps a scrubber time to the step on screen", () => {
    const tl = { offsets: [0, 400, 3400, 4900], duration: 6100 };
    expect(indexAt(tl, -5)).toBe(0);
    expect(indexAt(tl, 0)).toBe(0);
    expect(indexAt(tl, 399)).toBe(0);
    expect(indexAt(tl, 400)).toBe(1);
    expect(indexAt(tl, 3399)).toBe(1);
    expect(indexAt(tl, 5000)).toBe(3);
    expect(indexAt(tl, 99999)).toBe(3);
    expect(indexAt({ offsets: [], duration: 0 }, 5)).toBe(-1);
  });
  it("clock, sizes and the header line", () => {
    expect(clock(0)).toBe("0:00");
    expect(clock(7_900)).toBe("0:07");
    expect(clock(723_000)).toBe("12:03");
    expect(clock(3_723_000)).toBe("1:02:03");
    expect(clock(-5)).toBe("0:00");
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(2048)).toBe("2.0 KB");
    expect(fmtBytes(200 * 1024)).toBe("200 KB");
    expect(fmtBytes(2_200_000)).toBe("2.1 MB");
    expect(fmtBytes(3 * 1024 ** 3)).toBe("3.00 GB");
    expect(fmtBytes(NaN)).toBe("");
    const meta = recordingMeta(summary(), T0);
    expect(meta).toContain("3:12");
    expect(meta).toContain("14 steps");
    expect(meta).toContain("2.1 MB");
    expect(recordingMeta(summary({ endedAt: undefined, stepCount: 1 }), T0 + 5000)).toContain("0:05 · 1 step ·");
    expect(recordingMeta(summary({ startedAt: "garbage" }), T0)).toBe("14 steps · 2.1 MB");
  });
});

describe("#187 Replay header: run label and run id", () => {
  const run = summary({ sessionLabel: "local", runId: "web:qa-1", runLabel: "Replay QA" });

  it("title: rename > run label > session label; subtitle names the session when the title is something else", () => {
    expect(replayHeader(run)).toEqual({ title: "Replay QA", subtitle: "local", docTitle: "Replay QA · Replay · TabAgent" });
    expect(replayHeader({ ...run, sessionName: "Taxes" })).toMatchObject({ title: "Taxes", subtitle: "local" });
    expect(replayHeader(summary({ sessionLabel: "local" }))).toMatchObject({ title: "local", subtitle: "" });
    expect(replayHeader(null)).toEqual({ title: "Recording", subtitle: "", docTitle: "Recording · Replay · TabAgent" });
  });

  it("meta line adds the run id, escaped, truncated, with the full id in title=", () => {
    expect(recordingMetaHtml(summary(), T0)).toBe(recordingMeta(summary(), T0));
    const html = recordingMetaHtml(run, T0);
    expect(html).toContain(`${recordingMeta(run, T0)} · <span class="rp-run" title="web:qa-1">run web:qa-1</span>`);
    const long = `web:qa-${"z".repeat(110)}`;
    const lh = recordingMetaHtml(summary({ runId: long }), T0, " · some pictures could not be masked");
    expect(lh).toContain(`title="${long}"`);
    expect(lh).toContain(`run ${shortRunId(long)}<`);
    expect(lh).toContain("some pictures could not be masked");
    expect(runIdHtml('a"<b>', "rec-run")).toBe('<span class="rec-run" title="a&quot;&lt;b&gt;">run a&quot;&lt;b&gt;</span>');
    expect(runIdHtml(undefined)).toBe("");
  });
});

describe("playback", () => {
  const steps = seqd([{ tool: "nav.goto" }, { tool: "page.text", frame: undefined }, { tool: "page.text", frame: undefined }, { tool: "act.click" }, { tool: "page.text", frame: undefined }]);
  const tl = { offsets: [0, 1000, 2000, 3000, 4000], duration: 5200 };
  const ctx: PlaybackCtx = { tl, actions: steps.map(isActionStep) };
  const red = (s: Playback, ...as: Parameters<typeof playbackReducer>[1][]) => as.reduce((x, a) => playbackReducer(x, a, ctx), s);
  const start = playbackReducer(initialPlayback, { type: "goto", index: 0 }, ctx);

  it("goto/step clamp and pause; goto keeps playing", () => {
    expect(start).toEqual({ index: 0, t: 0, playing: false, speed: 1 });
    expect(red(start, { type: "step", delta: 1 })).toMatchObject({ index: 1, t: 1000 });
    expect(red(start, { type: "step", delta: -1 })).toMatchObject({ index: 0, t: 0 });
    expect(red(start, { type: "goto", index: 99 })).toMatchObject({ index: 4, t: 4000 });
    expect(red(start, { type: "play" }, { type: "goto", index: 2 })).toMatchObject({ index: 2, playing: true });
    expect(red(start, { type: "play" }, { type: "step", delta: 1 }).playing).toBe(false);
    expect(red(initialPlayback, { type: "step", delta: 1 })).toMatchObject({ index: 1 });
  });

  it("ticks advance time by speed, cross steps and stop at the end; play at the end starts over", () => {
    let s = red(start, { type: "play" }, { type: "tick", dt: 1500 });
    expect(s).toMatchObject({ t: 1500, index: 1, playing: true });
    s = red(s, { type: "speed" }, { type: "tick", dt: 500 });
    expect(s).toMatchObject({ speed: 2, t: 2500, index: 2 });
    s = red(s, { type: "speed" });
    expect(s.speed).toBe(4);
    s = red(s, { type: "tick", dt: 10_000 });
    expect(s).toMatchObject({ t: 5200, index: 4, playing: false });
    expect(red(s, { type: "tick", dt: 100 })).toBe(s);
    expect(red(s, { type: "speed" }).speed).toBe(1);
    expect(red(s, { type: "speed", speed: 2 }).speed).toBe(2);
    expect(red(s, { type: "play" })).toMatchObject({ index: 0, t: 0, playing: true });
    expect(red(start, { type: "play" }, { type: "tick", dt: -50 }).t).toBe(0);
  });

  it("toggle, pause and seek", () => {
    const p = red(start, { type: "toggle" });
    expect(p.playing).toBe(true);
    expect(red(p, { type: "toggle" }).playing).toBe(false);
    expect(red(start, { type: "pause" })).toBe(start);
    expect(red(start, { type: "seek", t: 3100 })).toMatchObject({ index: 3, t: 3100 });
    expect(red(start, { type: "seek", t: -1 })).toMatchObject({ index: 0, t: 0 });
    expect(red(start, { type: "seek", t: 1e9 })).toMatchObject({ index: 4, t: 5200 });
  });

  it("previous/next action skips read-only steps", () => {
    expect(red(start, { type: "action", dir: 1 })).toMatchObject({ index: 3, t: 3000 });
    expect(red(start, { type: "goto", index: 4 }, { type: "action", dir: -1 })).toMatchObject({ index: 3 });
    expect(red(start, { type: "goto", index: 3 }, { type: "action", dir: -1 })).toMatchObject({ index: 0 });
    const last = red(start, { type: "goto", index: 3 }, { type: "play" }, { type: "action", dir: 1 });
    expect(last).toMatchObject({ index: 3, playing: false });
  });

  it("an empty recording does nothing", () => {
    const empty: PlaybackCtx = { tl: { offsets: [], duration: 0 }, actions: [] };
    expect(playbackReducer(initialPlayback, { type: "play" }, empty)).toBe(initialPlayback);
    expect(playbackReducer(initialPlayback, { type: "seek", t: 4 }, empty)).toBe(initialPlayback);
    expect(playbackReducer(initialPlayback, { type: "goto", index: 2 }, empty)).toMatchObject({ index: -1, playing: false });
    expect(playbackReducer({ ...initialPlayback, playing: true }, { type: "tick", dt: 9 }, empty).t).toBe(0);
  });

  it("keyboard", () => {
    expect(keyAction("ArrowLeft", { count: 5 })).toEqual({ type: "step", delta: -1 });
    expect(keyAction("ArrowRight", { count: 5 })).toEqual({ type: "step", delta: 1 });
    expect(keyAction("ArrowLeft", { shift: true, count: 5 })).toEqual({ type: "action", dir: -1 });
    expect(keyAction("ArrowRight", { shift: true, count: 5 })).toEqual({ type: "action", dir: 1 });
    expect(keyAction(" ", { count: 5 })).toEqual({ type: "toggle" });
    expect(keyAction("Spacebar", { count: 5 })).toEqual({ type: "toggle" });
    expect(keyAction("Home", { count: 5 })).toEqual({ type: "goto", index: 0 });
    expect(keyAction("End", { count: 5 })).toEqual({ type: "goto", index: 4 });
    expect(keyAction("a", { count: 5 })).toBeNull();
  });
});

describe("Recordings list (panel)", () => {
  const a1 = summary({ recordingId: "r-a1000000", sessionId: "A", sessionLabel: "alpha", startedAt: "2026-11-01T10:00:00Z", bytes: 1000 });
  const a2 = summary({ recordingId: "r-a2000000", sessionId: "A", sessionLabel: "alpha", startedAt: "2026-11-03T10:00:00Z", bytes: 2000 });
  const b1 = summary({ recordingId: "r-b1000000", sessionId: "B", sessionLabel: "", startedAt: "2026-11-02T10:00:00Z", bytes: 500, active: true, endedAt: undefined });

  it("groups by session, sessions by latest recording end (#189: one still recording first), newest first", () => {
    const g = groupRecordings([a1, b1, a2]);
    expect(g.map((x) => x.sessionId)).toEqual(["B", "A"]);
    expect(g[1].recordings.map((r) => r.recordingId)).toEqual(["r-a2000000", "r-a1000000"]);
    expect(g[0].label).toBe("B");
  });

  it("#189: ordered by when recordings ended, and a renamed session shows its name", () => {
    const longRun = summary({ recordingId: "r-c1000000", sessionId: "C", sessionLabel: "client", sessionName: "Taxes", startedAt: "2026-11-01T09:00:00Z", endedAt: "2026-11-04T09:00:00Z" });
    const short = summary({ recordingId: "r-d1000000", sessionId: "D", sessionLabel: "delta", startedAt: "2026-11-03T09:00:00Z", endedAt: "2026-11-03T09:05:00Z" });
    const g = groupRecordings([short, longRun]);
    expect(g.map((x) => x.sessionId)).toEqual(["C", "D"]);
    expect(g[0].label).toBe("Taxes");
    expect(recordingsHtml([short, longRun], Date.parse("2026-11-05T00:00:00Z"))).toContain(">Taxes<");
  });

  it("#187: a run-tagged row shows its run label (unless the session was renamed) and its run id", () => {
    const tagged = summary({ recordingId: "r-e1000000", sessionId: "E", sessionLabel: "local", runId: "web:qa-7", runLabel: "Replay <QA>" });
    const row = recordingRowHtml(tagged, T0);
    expect(row).toContain('<span class="rec-title">Replay &lt;QA&gt;</span>');
    expect(row).toContain('<span class="rec-run" title="web:qa-7">run web:qa-7</span>');
    expect(row).not.toContain("<QA>");
    const html = recordingsHtml([tagged], T0);
    expect(html).toContain(">local<");
    // Renamed: the group already shows the name, the row keeps the run id only.
    const renamed = recordingRowHtml({ ...tagged, sessionName: "Taxes" }, T0);
    expect(renamed).not.toContain("rec-title");
    expect(renamed).toContain("run web:qa-7");
    // Untagged rows are unchanged.
    expect(recordingRowHtml(a1, T0)).not.toContain("rec-title");
    expect(recordingRowHtml(a1, T0)).not.toContain("rec-run");
  });

  it("summary: count and total size, or Recording while one records", () => {
    expect(recordingsSummary([])).toEqual({ count: "", meta: "" });
    expect(recordingsSummary([a1, a2])).toEqual({ count: "2", meta: "2.9 KB" });
    expect(recordingsSummary([a1, b1]).meta).toBe("Recording");
  });

  it("rows link to the replay; delete is two-step and disabled while recording", () => {
    const row = recordingRowHtml(a1, T0);
    expect(row).toContain('href="replay.html?recording=r-a1000000"');
    expect(row).toContain('target="_blank"');
    expect(row).toContain('data-rec-delete="r-a1000000"');
    expect(row).not.toContain("data-confirm");
    expect(recordingRowHtml(a1, T0, true)).toContain('data-confirm="1"');
    const live = recordingRowHtml(b1, T0);
    expect(live).toContain("disabled");
    expect(live).toContain("rec-dot");
    expect(live).not.toContain("data-rec-delete");
    expect(recordingRowHtml(summary({ maskFailed: true, sessionLabel: "<x>" }), T0)).toContain("mask failed");
    const html = recordingsHtml([a1, a2, summary({ recordingId: "r-x0000000", sessionId: "C", sessionLabel: "<script>" })], T0, "r-a2000000");
    expect(html).not.toContain("<script>");
    expect(html.match(/data-confirm/g)).toHaveLength(1);
    expect(recordingsHtml([], T0)).toContain("No recordings yet");
  });

  it("delete refusals read as sentences", () => {
    expect(deleteRefusalText("ACTIVE")).toMatch(/Stop recording/);
    expect(deleteRefusalText("NOT_FOUND")).toMatch(/already gone/);
    expect(deleteRefusalText("ERROR")).toBe("Could not delete the recording (ERROR).");
    expect(deleteRefusalText(undefined)).toBe("Could not delete the recording.");
  });
});

describe("Sessions row Replay link", () => {
  const s = sessionView({ id: "mcp:x", label: "agent", color: "blue", cap: "act", tabs: 1, tabIds: [4], lastUsed: 1 }, { 4: "Shop" });
  it("shows while recording or when the session has a recording", () => {
    expect(sessionRowHtml(s)).not.toContain("rec-replay");
    expect(sessionRowHtml({ ...s, recording: true })).toContain('href="replay.html?session=mcp%3Ax"');
    expect(sessionRowHtml(s, true)).toContain("rec-replay");
  });
});

describe("chat tool rows -> replay steps", () => {
  it("knows TabAgent tool names in transcript form", () => {
    expect(tabagentTool("page_snapshot")).toBe("page.snapshot");
    expect(tabagentTool("mcp__tabagent__act_click")).toBe("act.click");
    expect(tabagentTool("tabs")).toBe("tabs");
    expect(tabagentTool("Bash")).toBeNull();
    expect(tabagentTool("mcp__other__thing")).toBeNull();
  });

  it("matches each call to the earliest unused step of that tool that started in the window", () => {
    const steps = [
      { seq: 1, ts: T0 + 1_200, ms: 200, tool: "nav.goto" },
      { seq: 2, ts: T0 + 3_000, ms: 500, tool: "page.snapshot" },
      { seq: 3, ts: T0 + 9_000, ms: 100, tool: "page.snapshot" },
      { seq: 4, ts: T0 + 400_000, ms: 10, tool: "act.click" },
    ];
    const calls = [
      { key: "c3", name: "page_snapshot", ts: T0 + 8_800 },
      { key: "c1", name: "nav_goto", ts: T0 + 1_000 },
      { key: "c2", name: "mcp__tabagent__page_snapshot", ts: T0 + 2_400 },
      { key: "c4", name: "act_click", ts: T0 + 10_000 },
      { key: "bash", name: "Bash", ts: T0 + 1_000 },
      { key: "zero", name: "page_snapshot", ts: 0 },
    ];
    const m = matchToolSteps(calls, [{ recordingId: "r-1", steps }]);
    expect(Object.fromEntries(m)).toEqual({ c1: { recordingId: "r-1", seq: 1 }, c2: { recordingId: "r-1", seq: 2 }, c3: { recordingId: "r-1", seq: 3 } });
  });

  it("respects the window edges and spans recordings", () => {
    const r1 = { recordingId: "r-1", steps: [{ seq: 1, ts: T0 - MATCH_BEFORE_MS, ms: 0, tool: "act.click" }] };
    const r2 = { recordingId: "r-2", steps: [{ seq: 1, ts: T0 + MATCH_AFTER_MS + 5, ms: 5, tool: "act.click" }] };
    const m = matchToolSteps([{ key: "a", name: "act_click", ts: T0 }, { key: "b", name: "act_click", ts: T0 + 1 }], [r2, r1]);
    expect(m.get("a")).toEqual({ recordingId: "r-1", seq: 1 });
    expect(m.get("b")).toEqual({ recordingId: "r-2", seq: 1 });
    expect(matchToolSteps([{ key: "x", name: "act_click", ts: T0 }], [{ recordingId: "r-3", steps: [{ seq: 1, ts: T0 - MATCH_BEFORE_MS - 1, ms: 0, tool: "act.click" }] }]).size).toBe(0);
  });

  it("a linked chip carries a Replay link to that step", () => {
    const item = { kind: "tool" as const, key: "k", name: "page_snapshot", summary: "", ts: T0 };
    expect(chatItemHtml(item)).not.toContain("tool-replay");
    const html = chatItemHtml(item, false, { recordingId: "r-0123456789abcdef", seq: 7 });
    expect(html).toContain('href="replay.html?recording=r-0123456789abcdef&amp;step=7"');
    expect(html).toContain('data-replay-step="7"');
  });
});

// ---------------------------------------------------------------------------
// #173 motion: playback time -> recorded moment, which tab, and notes
// ---------------------------------------------------------------------------
describe("motion timing", () => {
  const st = (seq: number, ts: number, tabId: number | null = 1): ReplayStep => ({ seq, ts, tabId, url: "", tool: "act.click", outcome: "ok" as const, ms: 1 });

  it("realTimeAt shows each step's page just after it, maps time between steps onto their real gap, and runs on through the tail", () => {
    const steps = [st(1, 10_000), st(2, 70_000), st(3, 70_100)];
    const tl = timeline(steps);
    expect(tl.offsets).toEqual([0, GAP_MAX_MS, GAP_MAX_MS + GAP_MIN_MS]);
    // A step shows the page 700 ms after it, never past halfway to the next step.
    expect(realTimeAt(steps, tl, 0)).toBe(10_700);
    expect(realTimeAt(steps, tl, GAP_MAX_MS / 2)).toBe(40_375);
    expect(realTimeAt(steps, tl, GAP_MAX_MS)).toBe(70_050);
    expect(realTimeAt(steps, tl, GAP_MAX_MS + GAP_MIN_MS)).toBe(70_800);
    expect(realTimeAt(steps, tl, GAP_MAX_MS + GAP_MIN_MS + 500)).toBe(71_300);
    expect(realTimeAt([], timeline([]), 5)).toBe(0);
    expect(realTimeAt([st(1, 5), st(2, 5)], { offsets: [0, 0], duration: 1 }, 0)).toBe(5);
  });

  it("motionTabAt uses the step's tab, else the closest earlier one", () => {
    const steps = [st(1, 1, 4), st(2, 2, null), st(3, 3, 9)];
    expect(motionTabAt(steps, 0)).toBe(4);
    expect(motionTabAt(steps, 1)).toBe(4);
    expect(motionTabAt(steps, 2)).toBe(9);
    expect(motionTabAt([st(1, 1, null)], 0)).toBeNull();
    expect(motionTabAt(steps, 99)).toBe(9);
  });

  it("motionNote says why the pictures show", () => {
    expect(motionNote("stopped", "rate")).toMatch(/changed too fast/);
    expect(motionNote("stopped", "size")).toMatch(/size limit/);
    expect(motionNote("stopped", "error")).toMatch(/Motion stopped/);
    expect(motionNote("notRecorded", "vault")).toMatch(/vault/);
    expect(motionNote("notRecorded", "zzz")).toBe("Not recorded");
    expect(motionNote("none")).toBe("");
  });
});
