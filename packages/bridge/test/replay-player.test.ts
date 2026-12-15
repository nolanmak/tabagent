// @vitest-environment happy-dom
// #176 RD12: the standalone replay player (dist/replay-player/replay-player.js). The e2e
// replay-player.spec.ts runs the built bundle on a bare HTML page in Chromium.
import { afterEach, describe, expect, it, vi } from "vitest";
import { FRAME_SKIPS, shortRunId } from "@tabagent/protocol";
import { gzipSync } from "node:zlib";
import { frameIndexFor, frameNote, frameUrlNextTo, isAction, loadMotion, motionChunks, motionTab, mount, parseSteps, playDelay, PLAYER_FORMAT_VERSION, safeChunkUrl, safeFrameUrl, stepTitle, type ReplayManifest, type ReplayStep } from "../src/replay-player/player";

const T0 = Date.parse("2026-11-28T18:00:00Z");
const manifest: ReplayManifest = { formatVersion: 1, recordingId: "r-0123456789abcdef", sessionId: "s", sessionLabel: "jarvis", runId: "web:42", runLabel: "Book a table", startedAt: new Date(T0).toISOString(), modes: ["steps"], stepCount: 5 };
const steps: ReplayStep[] = [
  { seq: 1, ts: T0 + 1000, tabId: 1, url: "https://a.example/", tool: "nav.goto", outcome: "ok", ms: 300, frame: "frames/000001.jpg" },
  { seq: 2, ts: T0 + 1500, tabId: 1, url: "https://a.example/", tool: "page.text", outcome: "ok", ms: 20, frameSkipped: "read-only" },
  { seq: 3, ts: T0 + 9000, tabId: 1, url: "https://a.example/<img src=x onerror=alert(1)>", tool: "act.type", action: "type", outcome: "ok", ms: 40, frame: "frames/000003.jpg", masks: 2 },
  { seq: 4, ts: T0 + 9100, tabId: 1, url: "https://vault.example", tool: "nav.goto", outcome: "ok", ms: 10, notRecorded: "vault", frame: "frames/000004.jpg" },
  { seq: 5, ts: T0 + 9200, tabId: 1, url: "https://a.example/", tool: "act.click", outcome: "error", errorCode: "REF_STALE", ms: 5, frame: "../../secret.jpg" },
];
const jsonl = steps.map((s) => JSON.stringify(s)).join("\n") + "\n";
const frameUrl = (n: string) => `https://bucket.s3.example/tabagent/runs/web:42/r-0123456789abcdef/${n}?X-Amz-Signature=abc`;

afterEach(() => {
  document.body.innerHTML = "";
  vi.useRealTimers();
});

function host() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  return el;
}
const q = (el: HTMLElement, sel: string) => el.shadowRoot!.querySelector(sel) as HTMLElement;
const qa = (el: HTMLElement, sel: string) => [...el.shadowRoot!.querySelectorAll(sel)] as HTMLElement[];

describe("pure helpers", () => {
  it("parseSteps sorts by seq and skips blank, torn and non-step lines", () => {
    expect(parseSteps('{"seq":2,"tool":"b"}\n\n{"seq":1,"tool":"a"}\n{"seq":3,"to').map((s) => s.seq)).toEqual([1, 2]);
    expect(parseSteps([{ seq: 1 } as ReplayStep, null as unknown as ReplayStep, { seq: 2, tool: "x" } as ReplayStep]).map((s) => s.seq)).toEqual([2]);
    expect(parseSteps(42 as unknown as string)).toEqual([]);
  });

  it("safeFrameUrl only passes frames/NNNNNN.jpg names and http(s), blob or data:image URLs", () => {
    expect(safeFrameUrl("frames/000001.jpg", frameUrl)).toBe(frameUrl("frames/000001.jpg"));
    for (const bad of ["../../x.jpg", "frames/1.jpg", "frames/000001.jpg/../../x", "frames/000001.png", undefined]) expect(safeFrameUrl(bad, frameUrl)).toBeNull();
    expect(safeFrameUrl("frames/000001.jpg", () => "javascript:alert(1)")).toBeNull();
    expect(safeFrameUrl("frames/000001.jpg", () => "data:text/html,<script>x</script>")).toBeNull();
    expect(safeFrameUrl("frames/000001.jpg", () => "data:image/jpeg;base64,/9j/")).toBe("data:image/jpeg;base64,/9j/");
    expect(safeFrameUrl("frames/000001.jpg", () => "blob:https://a.example/123")).toBe("blob:https://a.example/123");
    expect(safeFrameUrl("frames/000001.jpg", () => null)).toBeNull();
    expect(safeFrameUrl("frames/000001.jpg", () => {
      throw new Error("no presign");
    })).toBeNull();
  });

  it("frameUrlNextTo resolves next to manifest.json and drops its query", () => {
    expect(frameUrlNextTo("https://h.example/rec/r-1/manifest.json?sig=1")("frames/000002.jpg")).toBe("https://h.example/rec/r-1/frames/000002.jpg");
    expect(frameUrlNextTo(undefined)("frames/000002.jpg")).toBeNull();
    expect(frameUrlNextTo("http://[bad")("frames/000002.jpg")).toBeNull();
  });

  it("titles, notes, actions, the frame shown and play delays", () => {
    expect(stepTitle(steps[2])).toBe("act.type (type)");
    expect(stepTitle(steps[0])).toBe("nav.goto");
    expect(frameNote(steps[0])).toBe("");
    expect(frameNote(steps[1])).toMatch(/read-only.*previous/);
    expect(frameNote(steps[3])).toBe("Not recorded: vault");
    expect(frameNote({ ...steps[0], frame: undefined, outcome: "denied" })).toMatch(/Denied/);
    expect(frameNote({ ...steps[0], frame: undefined })).toBe("No picture for this step");
    for (const r of FRAME_SKIPS) expect(frameNote({ ...steps[0], frame: undefined, frameSkipped: r })).toContain(r);
    expect(isAction(steps[0])).toBe(true);
    expect(isAction(steps[1])).toBe(false);
    expect(isAction({ ...steps[0], tool: "tabs", action: "list" })).toBe(false);
    expect(isAction({ ...steps[0], tool: "tabs", action: "new" })).toBe(true);
    expect(frameIndexFor(steps, 1)).toBe(0);
    expect(frameIndexFor([steps[1]], 0)).toBe(-1);
    expect(playDelay(steps, 0, 1)).toBe(500);
    expect(playDelay(steps, 1, 1)).toBe(3000);
    expect(playDelay(steps, 1, 4)).toBe(750);
    expect(playDelay(steps, 3, 1)).toBe(300);
    expect(playDelay(steps, 4, 1)).toBe(1000);
  });
});

describe("mount", () => {
  it("renders the steps list, the frame through frameUrl, and untrusted text as text", async () => {
    const el = host();
    const seen: number[] = [];
    const p = await mount(el, { manifest, steps: jsonl, frameUrl, onStep: (i) => seen.push(i) });
    expect(el.shadowRoot).toBeTruthy();
    expect(q(el, "style")).toBeNull(); // no bundled CSS under vitest (the build defines it)
    expect(q(el, ".tar-title").textContent).toBe("Book a table");
    expect(q(el, ".tar-meta").textContent).toContain("run web:42");
    expect(qa(el, ".tar-step")).toHaveLength(5);
    expect(qa(el, ".tar-step-tool").map((e) => e.textContent)).toEqual(["nav.goto", "page.text", "act.type (type)", "nav.goto", "act.click"]);
    expect(qa(el, ".tar-step-time")[2].textContent).toBe("+0:09");
    const img = q(el, ".tar-frame") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(frameUrl("frames/000001.jpg"));
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(p.index).toBe(0);
    expect(seen).toEqual([0]);

    p.next(); // read-only step: previous frame, dimmed
    expect(img.getAttribute("src")).toBe(frameUrl("frames/000001.jpg"));
    expect(img.classList.contains("tar-stale")).toBe(true);
    expect(q(el, ".tar-caption").textContent).toMatch(/read-only/);
    p.seek(2);
    expect(img.getAttribute("src")).toBe(frameUrl("frames/000003.jpg"));
    expect(img.classList.contains("tar-stale")).toBe(false);
    // The recorded URL is shown as text; no element is created from it.
    expect(q(el, ".tar-caption").textContent).toContain("<img src=x onerror=alert(1)>");
    expect(el.shadowRoot!.querySelectorAll("img")).toHaveLength(1);
    p.seek(3);
    expect(img.getAttribute("src")).toBe(frameUrl("frames/000004.jpg"));
    expect(q(el, ".tar-caption").textContent).toContain("Not recorded: vault");
    p.seek(4); // a traversal frame name is never requested
    expect(img.hidden).toBe(true);
    expect(img.getAttribute("src")).toBeNull();
    expect(q(el, ".tar-caption").textContent).toContain("REF_STALE");
    p.seek(99);
    expect(p.index).toBe(4);
    p.seek(-5);
    expect(p.index).toBe(0);
    p.prev();
    expect(p.index).toBe(0);
    expect(seen).toEqual([0, 1, 2, 3, 4, 0]);
    expect(q(el, ".tar-pos").textContent).toBe("1 / 5");
  });

  it("controls: buttons, scrubber, keyboard, next action, play at speed, destroy", async () => {
    vi.useFakeTimers();
    const el = host();
    const p = await mount(el, { manifest, steps, frameUrl });
    const buttons = qa(el, ".tar-btn");
    const [prevB, playB, nextB, actB, speedB] = buttons;
    nextB.click();
    expect(p.index).toBe(1);
    prevB.click();
    expect(p.index).toBe(0);
    actB.click(); // page.text is a read: skipped
    expect(p.index).toBe(2);
    const scrub = q(el, ".tar-scrub") as HTMLInputElement;
    expect(scrub.max).toBe("4");
    scrub.value = "1";
    scrub.dispatchEvent(new Event("input"));
    expect(p.index).toBe(1);
    (qa(el, ".tar-step-btn")[3] as HTMLButtonElement).click();
    expect(p.index).toBe(3);
    const wrap = q(el, ".tar");
    wrap.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
    expect(p.index).toBe(2);
    wrap.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" }));
    expect(p.index).toBe(3);
    wrap.dispatchEvent(new KeyboardEvent("keydown", { key: "x" }));
    expect(p.index).toBe(3);

    speedB.click();
    expect(p.speed).toBe(2);
    expect(speedB.textContent).toBe("2×");
    p.seek(0);
    playB.click();
    expect(p.playing).toBe(true);
    expect(playB.getAttribute("aria-label")).toBe("Pause");
    vi.advanceTimersByTime(250); // 500 ms gap at 2x
    expect(p.index).toBe(1);
    p.setSpeed(4); // re-arms the timer: 3 s cap / 4
    vi.advanceTimersByTime(750);
    expect(p.index).toBe(2);
    vi.advanceTimersByTime(10_000);
    expect(p.index).toBe(4);
    expect(p.playing).toBe(false); // stops at the end
    wrap.dispatchEvent(new KeyboardEvent("keydown", { key: " " }));
    expect(p.playing).toBe(true);
    expect(p.index).toBe(0); // play from the end starts over
    playB.click();
    expect(p.playing).toBe(false);
    speedB.click(); // 4x -> 1x
    expect(p.speed).toBe(1);
    p.setSpeed(3 as 1);
    expect(p.speed).toBe(1);
    expect(p.manifest.recordingId).toBe(manifest.recordingId);
    expect(p.steps).toHaveLength(5);
    p.play();
    p.destroy();
    expect(p.playing).toBe(false);
    expect(el.shadowRoot!.querySelector(".tar")).toBeNull();
  });

  it("fetches manifestUrl and stepsUrl (no credentials, no referrer) and resolves frames next to the manifest by default", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return url.includes("manifest") ? new Response(JSON.stringify(manifest)) : new Response(jsonl);
    }) as unknown as typeof fetch;
    const el = host();
    const p = await mount(el, { manifestUrl: "https://h.example/rec/manifest.json?sig=1", stepsUrl: "https://h.example/rec/steps.jsonl?sig=2", fetch: f, start: 2, css: "x{}" });
    expect(calls.map((c) => c[0])).toEqual(["https://h.example/rec/manifest.json?sig=1", "https://h.example/rec/steps.jsonl?sig=2"]);
    expect(calls.every(([, i]) => i?.credentials === "omit" && i?.referrerPolicy === "no-referrer")).toBe(true);
    expect(p.index).toBe(2);
    expect(q(el, "style").textContent).toBe("x{}");
    expect(q(el, ".tar-frame").getAttribute("src")).toBe("https://h.example/rec/frames/000003.jpg");
  });

  it("#187 header: run label as the title, the session label under it, the run id truncated with the full id in title=", async () => {
    const el = host();
    await mount(el, { manifest, steps: jsonl, frameUrl });
    expect(q(el, ".tar-title").textContent).toBe("Book a table");
    expect(q(el, ".tar-sub").textContent).toBe("jarvis");
    const run = q(el, ".tar-run")!;
    expect(run.textContent).toBe("run web:42");
    expect(run.getAttribute("title")).toBe("web:42");
    const long = `web:qa-${"x".repeat(110)}`;
    const el2 = host();
    await mount(el2, { manifest: { ...manifest, runId: long, runLabel: undefined }, steps: jsonl, frameUrl });
    expect(q(el2, ".tar-title").textContent).toBe("jarvis");
    expect(q(el2, ".tar-sub")).toBeNull();
    expect(q(el2, ".tar-run")!.getAttribute("title")).toBe(long);
    expect(q(el2, ".tar-run")!.textContent).toBe(`run ${shortRunId(long)}`);
    const el3 = host();
    await mount(el3, { manifest: { ...manifest, runId: undefined, runLabel: undefined, sessionLabel: undefined }, steps: jsonl, frameUrl });
    expect(q(el3, ".tar-title").textContent).toBe(manifest.recordingId);
    expect(q(el3, ".tar-run")).toBeNull();
  });

  it("shows load errors in the element and rejects", async () => {
    const el = host();
    const f = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch;
    await expect(mount(el, { manifestUrl: "https://h.example/m.json", stepsUrl: "https://h.example/s", fetch: f })).rejects.toThrow(/HTTP 403/);
    expect(q(el, ".tar-status").textContent).toMatch(/Could not load the recording: HTTP 403/);
    const f2 = (async (u: string) => (u.includes("m.json") ? new Response(JSON.stringify(manifest)) : new Response("", { status: 404 }))) as unknown as typeof fetch;
    await expect(mount(host(), { manifestUrl: "https://h.example/m.json", stepsUrl: "https://h.example/s", fetch: f2 })).rejects.toThrow(/HTTP 404 for steps/);
    await expect(mount(host(), { manifest })).rejects.toThrow(/No steps/);
    await expect(mount(host(), { steps: [] })).rejects.toThrow(/No manifest/);
    await expect(mount(null as unknown as HTMLElement, { manifest, steps })).rejects.toThrow(TypeError);
  });

  it("notes a newer format, failed masking and motion; handles no steps; renders without a shadow root", async () => {
    const el = host();
    await mount(el, { manifest: { ...manifest, formatVersion: PLAYER_FORMAT_VERSION + 1, maskFailed: true, modes: ["steps", "motion"], runLabel: undefined }, steps: [], motion: { url: () => "x" } });
    const notes = qa(el, ".tar-note").map((n) => n.textContent);
    expect(notes).toHaveLength(3);
    expect(notes[0]).toMatch(/format 2/);
    expect(notes[1]).toMatch(/Masking failed/);
    expect(notes[2]).toMatch(/motion/);
    expect(q(el, ".tar-title").textContent).toBe("jarvis");
    expect(q(el, ".tar-empty").textContent).toBe("This recording has no steps.");
    expect(q(el, ".tar-pos").textContent).toBe("0 / 0");

    const plain = host();
    const p = await mount(plain, { manifest, steps, frameUrl, shadow: false });
    expect(plain.shadowRoot).toBeNull();
    expect(plain.querySelectorAll(".tar-step")).toHaveLength(5);
    expect(plain.querySelector("style")).toBeNull();
    // Mounting again replaces the old player.
    await mount(plain, { manifest, steps: steps.slice(0, 2), frameUrl, shadow: false });
    expect(plain.querySelectorAll(".tar-step")).toHaveLength(2);
    expect(p.index).toBe(0);
  });
});

describe("#173 motion", () => {
  const motionText = [
    { ts: T0 + 900, tab: 1, k: "f", url: "https://a.example/", w: 800, h: 600, sx: 0, sy: 0, doc: { i: 1, t: 9, c: [{ i: 2, t: 1, n: "html", c: [{ i: 3, t: 1, n: "body", c: [{ i: 4, t: 3, x: "hello" }] }] }] } },
    { ts: T0 + 1200, tab: 1, k: "m", x: [{ id: 4, v: "typed" }] },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");
  const mManifest: ReplayManifest = { ...manifest, modes: ["steps", "motion"], motion: { chunks: 2, events: 2, bytes: 10 } };

  it("safeChunkUrl only passes motion/NNNNNN.jsonl.gz names and http(s), blob or data URLs", () => {
    const u = (n: string) => `https://b.example/${n}?sig=1`;
    expect(safeChunkUrl("motion/000001.jsonl.gz", u)).toBe("https://b.example/motion/000001.jsonl.gz?sig=1");
    for (const bad of ["../manifest.json", "motion/1.jsonl.gz", "frames/000001.jpg"]) expect(safeChunkUrl(bad, u)).toBeNull();
    expect(safeChunkUrl("motion/000001.jsonl.gz", () => "javascript:alert(1)")).toBeNull();
    expect(safeChunkUrl("motion/000001.jsonl.gz", () => "data:application/gzip;base64,H4sI")).toBe("data:application/gzip;base64,H4sI");
    expect(safeChunkUrl("motion/000001.jsonl.gz", () => null)).toBeNull();
    expect(safeChunkUrl("motion/000001.jsonl.gz", () => {
      throw new Error("x");
    })).toBeNull();
  });

  it("motionChunks reads only sane counts; motionTab follows the step's tab", () => {
    expect(motionChunks(mManifest)).toBe(2);
    for (const m of [manifest, { ...manifest, motion: { chunks: -1 } }, { ...manifest, motion: { chunks: 1.5 } }, { ...manifest, motion: "x" }]) expect(motionChunks(m as ReplayManifest)).toBe(0);
    expect(motionTab([{ ...steps[0], tabId: null }, steps[1]], 1)).toBe(1);
    expect(motionTab([{ ...steps[0], tabId: null }], 0)).toBeNull();
  });

  it("loadMotion fetches every chunk next to the manifest (gzip or plain), or uses lines given, or nothing", async () => {
    const seen: string[] = [];
    const f = (async (u: string) => {
      seen.push(u);
      return new Response(u.includes("000001") ? gzipSync(motionText) : "");
    }) as unknown as typeof fetch;
    const lines = await loadMotion(f, mManifest, { manifestUrl: "https://h.example/r/manifest.json?sig=1" });
    expect(seen).toEqual(["https://h.example/r/motion/000001.jsonl.gz", "https://h.example/r/motion/000002.jsonl.gz"]);
    expect(lines.map((l) => l.k)).toEqual(["f", "m"]);
    expect((await loadMotion(f, mManifest, { motion: { lines: motionText } })).length).toBe(2);
    expect((await loadMotion(f, mManifest, { motion: { lines: [motionText, motionText] } })).length).toBe(4);
    expect(await loadMotion(f, mManifest, { motion: false })).toEqual([]);
    expect(await loadMotion(f, manifest, {})).toEqual([]);
    const f404 = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
    await expect(loadMotion(f404, mManifest, { manifestUrl: "https://h.example/m.json" })).rejects.toThrow(/HTTP 403/);
    await expect(loadMotion(f, mManifest, {})).rejects.toThrow(/no URL/);
  });

  it("mount puts the recorded page in a sandboxed iframe (no allow-scripts, CSP, no referrer); a motion load error is a note", async () => {
    const el = host();
    await mount(el, { manifest: mManifest, steps, frameUrl, motion: { lines: motionText } });
    const f = q(el, "iframe") as HTMLIFrameElement;
    expect(f.getAttribute("sandbox")).toBe("allow-same-origin");
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(f.srcdoc).toContain("script-src 'none'");
    // Full-site replay: page resources are on by default (what wasn't captured loads by its URL).
    expect(f.srcdoc).toContain("img-src data: https: http:");
    expect(qa(el, ".tar-note").some((n) => /motion/i.test(n.textContent ?? ""))).toBe(false);
    // resources: false keeps every network source out.
    const el2 = host();
    await mount(el2, { manifest: mManifest, steps, frameUrl, motion: { lines: motionText }, resources: false });
    expect((q(el2, "iframe") as HTMLIFrameElement).srcdoc).not.toContain("https:");
    const el3 = host();
    const f403 = (async () => new Response("", { status: 403 })) as unknown as typeof fetch;
    await mount(el3, { manifest: mManifest, steps, frameUrl, manifestUrl: "https://h.example/m.json", fetch: f403 });
    expect(qa(el3, ".tar-note").map((n) => n.textContent).join(" ")).toMatch(/Motion could not be loaded \(HTTP 403/);
    expect(q(el3, "iframe")).toBeNull();
  });
});
