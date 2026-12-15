// #218 live view on the bridge (docs/specs/live-view.md LV3-LV5, L1 exit): `tabagent config live.*`, viewer
// tokens, live.config pushed to a live-capable extension, GET /v1/live and /v1/live/sessions (403 when off, who
// may watch what, session= / run= / follow=active, 429 past the viewer limits, 501 for an old extension), the
// refcounted subscribe / unsubscribe, relayed frames with sanitised captions, offline and re-subscribe on a
// reconnect, end on disable or session end, and per-viewer latest-frame-only backpressure.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LIVE_LIMITS } from "@tabagent/protocol";
import { configCommand, helpText, tokenCommand } from "../src/commands";
import { loadConfig, saveConfig } from "../src/config";
import type { Daemon } from "../src/daemon";
import { LiveHub, liveClientOf, type LiveHubDeps, type LiveRoute, type LiveSink } from "../src/live";
import { liveConfigCommand, liveSettingsOf } from "../src/liveConfig";
import { authenticate, createToken, viewerCapable } from "../src/tokens";
import { FakeExt, okEnvelope, rest, startDaemon, tempHome } from "./helpers";

const BROWSER = "b-0123456789abcdef";

describe("tabagent config live.*", () => {
  it("defaults off, 2 fps, no Gmail; on/off/fps/allowGmail write config.json; bad values are usage errors", () => {
    tempHome();
    expect(liveSettingsOf(loadConfig())).toEqual({ enabled: false, fps: 2, allowGmail: false, unmasked: false });
    expect(configCommand(["live.enabled", "on"]).out[0]).toMatch(/Live view: on/);
    expect(configCommand(["live.fps", "4"]).code).toBe(0);
    expect(configCommand(["live.allowGmail", "on"]).code).toBe(0);
    expect(liveSettingsOf(loadConfig())).toEqual({ enabled: true, fps: 4, allowGmail: true, unmasked: false });
    expect(configCommand(["live.fps", "default"]).code).toBe(0);
    expect(liveSettingsOf(loadConfig()).fps).toBe(2);
    expect(configCommand(["live.enabled", "off"]).out[0]).toMatch(/Live view: off/);
    for (const [k, v] of [["live.fps", "6"], ["live.fps", "0"], ["live.fps", "1.5"], ["live.enabled", "yes"], ["live.other", "on"], ["live.allowGmail", undefined]] as const) {
      const r = liveConfigCommand(k, v);
      expect(r.code).toBe(1);
      expect(r.err[0]).toMatch(/live\.enabled on\|off/);
    }
    expect(helpText()).toContain("tabagent config live.enabled on|off");
  });

  // The live view is the owner watching their own agent: sensitive fields need
  // not be hidden from them, and a mask failure (payment iframes) blanked the
  // whole frame. Off by default; recordings are never affected.
  it("live.unmasked on|off shows sensitive fields in the live view only, and says so", () => {
    tempHome();
    const on = configCommand(["live.unmasked", "on"]);
    expect(on.code).toBe(0);
    expect(liveSettingsOf(loadConfig()).unmasked).toBe(true);
    expect(on.out.join("\n")).toMatch(/Sensitive fields: shown live/);
    expect(on.out.join("\n")).toMatch(/recordings stay masked/i);
    expect(configCommand(["live.unmasked", "off"]).out.join("\n")).toMatch(/Sensitive fields: masked/);
    expect(liveConfigCommand("live.unmasked", "yes").code).toBe(1);
    expect(helpText()).toContain("live.unmasked on|off");
  });

  it("liveSettingsOf ignores values out of range", () => {
    expect(liveSettingsOf({ live: { enabled: "yes" as never, fps: 9, allowGmail: 1 as never, unmasked: "on" as never } })).toEqual({ enabled: false, fps: 2, allowGmail: false, unmasked: false });
  });
});

describe("viewer tokens (S5)", () => {
  it("tabagent token create <name> --viewer makes a viewer-capable token; others and the secret behave as specified", () => {
    tempHome();
    const r = tokenCommand(["create", "watch"], { viewer: true });
    expect(r.code).toBe(0);
    expect(r.err.join("\n")).toMatch(/viewer/);
    const plain = tokenCommand(["create", "agent"], {});
    const cfg = loadConfig();
    const w = authenticate(cfg, r.out[0])!;
    const a = authenticate(cfg, plain.out[0])!;
    expect(w.viewer).toBe(true);
    expect(viewerCapable(w)).toBe(true);
    expect(viewerCapable(a)).toBe(false);
    expect(viewerCapable(authenticate(cfg, cfg.secret)!)).toBe(true);
    expect(tokenCommand(["list"], {}).out.find((l) => l.startsWith("watch"))).toMatch(/viewer/);
    expect(tokenCommand(["list"], {}).out.find((l) => l.startsWith("agent"))).not.toMatch(/viewer/);
  });

  it("liveClientOf prefers x-tabagent-client, else the user agent's product", () => {
    expect(liveClientOf({ "x-tabagent-client": "jarvis<script>" })).toBe("jarvisscript");
    expect(liveClientOf({ "user-agent": "curl/8.4.0" })).toBe("curl");
    expect(liveClientOf({})).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// Through the real daemon
// ---------------------------------------------------------------------------
interface Stream {
  status: number;
  body: any;
  events: { event: string; data: any }[];
  comments: string[];
  ended: Promise<void>;
  close(): void;
}

let d: Daemon;
let base: string;
let streams: Stream[] = [];
const exts: FakeExt[] = [];

afterEach(async () => {
  for (const s of streams) s.close();
  streams = [];
  for (const e of exts.splice(0)) e.close();
  await d?.stop();
});

async function boot(features = ["live"], enabled = true) {
  ({ d, base } = await startDaemon());
  if (enabled) configCommand(["live.enabled", "on"]);
  const e = new FakeExt(d.port);
  const w = await e.hello({ pairCode: d.pairCode, features, browserId: BROWSER, browserName: "work" });
  if (w.type !== "welcome") throw new Error(JSON.stringify(w));
  e.onCommand = (cmd) => okEnvelope({}, cmd.tool);
  exts.push(e);
  return e;
}

function token(name: string, viewer = false) {
  const t = createToken(d.cfg, name, "act", [], new Date(), { viewer });
  saveConfig(d.cfg);
  return t;
}

/** A REST call from `tok` in session `s` (binds the session to the fake browser). */
async function act(tok: string, s: string, headers: Record<string, string> = {}) {
  const r = await rest(base, "/v1/page.text", tok, {}, { "x-tabagent-session": s, ...headers });
  expect(r.status).toBe(200);
}

async function watch(tok: string | null, query: string): Promise<Stream> {
  const ac = new AbortController();
  const res = await fetch(`${base}/v1/live?${query}`, { headers: tok ? { authorization: `Bearer ${tok}` } : {}, signal: ac.signal });
  const events: Stream["events"] = [];
  const comments: string[] = [];
  if (res.headers.get("content-type")?.startsWith("application/json")) {
    return { status: res.status, body: await res.json(), events, comments, ended: Promise.resolve(), close: () => {} };
  }
  let buf = "";
  const ended = (async () => {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.startsWith(":")) comments.push(block.slice(1).trim());
          else {
            const ev = /^event: (.*)$/m.exec(block)?.[1] ?? "message";
            const data = /^data: (.*)$/m.exec(block)?.[1] ?? "null";
            events.push({ event: ev, data: JSON.parse(data) });
          }
        }
      }
    } catch {
      /* aborted */
    }
  })();
  const s: Stream = { status: res.status, body: null, events, comments, ended, close: () => ac.abort() };
  streams.push(s);
  return s;
}

async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("condition not met");
}

const frame = (sessionId: string, extra: Record<string, unknown> = {}) => ({ type: "live.frame", sessionId, seq: 1, ts: 5, tabId: 7, origin: "https://a.test", path: "/orders/8f3a9c2e", title: "Orders\nPage", w: 4, h: 3, format: "jpeg", data: "QUJD", ...extra });

const auditLines = () => readFileSync(join(process.env.TABAGENT_HOME!, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

describe("live.config and the live feature", () => {
  it("advertises live and pushes live.config after welcome and when the CLI changes it", async () => {
    const e = await boot(["live"], false);
    expect(e.msgs.find((m) => m.type === "welcome").features).toContain("live");
    expect(await e.next("live.config")).toMatchObject({ enabled: false, fps: 2, allowGmail: false });
    configCommand(["live.enabled", "on"]);
    await rest(base, "/v1/status", d.cfg.secret); // any request re-reads config.json
    expect(await e.next("live.config")).toMatchObject({ enabled: true, fps: 2 });
    configCommand(["live.fps", "1"]);
    await rest(base, "/v1/status", d.cfg.secret);
    expect(await e.next("live.config")).toMatchObject({ enabled: true, fps: 1 });
  });

  it("an extension without the feature gets no live.config", async () => {
    const e = await boot(["gmail"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(e.msgs.some((m) => m.type === "live.config")).toBe(false);
  });

  it("live.set from the paired socket (the panel toggle) saves live.enabled and is audited", async () => {
    const e = await boot(["live"], false);
    e.send({ type: "live.set", enabled: true });
    expect(await e.next("live.config", (m) => m.enabled === true)).toBeTruthy();
    expect(liveSettingsOf(loadConfig()).enabled).toBe(true);
    expect(auditLines().some((l) => l.event === "live.toggled" && l.data?.enabled === true)).toBe(true);
  });
});

describe("GET /v1/live", () => {
  it("off: 403 PERMISSION_DENIED with a hint naming the command, for /v1/live and /v1/live/sessions", async () => {
    await boot(["live"], false);
    const s = await watch(d.cfg.secret, "follow=active");
    expect(s.status).toBe(403);
    expect(s.body.error.code).toBe("PERMISSION_DENIED");
    expect(s.body.error.hint).toContain("tabagent config live.enabled on");
    const l = await rest(base, "/v1/live/sessions", d.cfg.secret);
    expect(l.status).toBe(403);
    expect(l.body.error.hint).toContain("tabagent config live.enabled on");
  });

  it("needs a bearer token (never a query token) and exactly one target", async () => {
    await boot();
    expect((await watch(null, `follow=active&token=${d.cfg.secret}`)).status).toBe(401);
    expect((await watch(d.cfg.secret, "")).status).toBe(400);
    expect((await watch(d.cfg.secret, "follow=active&session=x")).status).toBe(400);
    expect((await watch(d.cfg.secret, "follow=passive")).status).toBe(400);
    expect((await watch(d.cfg.secret, "run=bad id")).status).toBe(400);
    expect((await watch(d.cfg.secret, "follow=active&format=gif")).status).toBe(400);
    expect((await watch(d.cfg.secret, "session=nope")).status).toBe(404);
  });

  it("a viewer token watches a session: subscribe, masked frames with sanitised captions, steps, unchanged, unsubscribe, audit", async () => {
    const e = await boot();
    await act(d.cfg.secret, "s1");
    const viewer = token("watcher", true);
    const s = await watch(viewer, "session=rest:local:s1");
    expect(s.status).toBe(200);
    const sub = await e.next("live.subscribe");
    expect(sub).toMatchObject({ type: "live.subscribe", sessionId: "rest:local:s1", fps: 2, formats: ["jpeg"], viewers: 1 });
    e.send({ type: "live.status", sessionId: "rest:local:s1", state: "live" });
    e.send(frame("rest:local:s1"));
    e.send({ type: "live.step", sessionId: "rest:local:s1", seq: 2, ts: 6, tool: "act.click", action: "click", outcome: "ok" });
    e.send({ type: "live.status", sessionId: "rest:local:s1", state: "live", unchanged: true });
    await until(() => s.events.some((x) => x.event === "step") && s.comments.includes("unchanged"));
    const f = s.events.find((x) => x.event === "frame")!.data;
    expect(f).toMatchObject({ tabId: 7, origin: "https://a.test", path: "/orders/…", title: "Orders Page", w: 4, h: 3, format: "jpeg", data: "QUJD" });
    expect(s.events.find((x) => x.event === "step")!.data).toMatchObject({ tool: "act.click", action: "click", outcome: "ok" });
    const seqs = s.events.map((x) => x.data.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(s.events.find((x) => x.event === "status")!.data.state).toBe("live");
    // The session row in the list counts the viewer.
    const l = await rest(base, "/v1/live/sessions", viewer);
    expect(l.body.sessions.find((x: any) => x.sessionId === "rest:local:s1")).toMatchObject({ label: "local", viewers: 1 });
    s.close();
    expect(await e.next("live.unsubscribe")).toMatchObject({ type: "live.unsubscribe", sessionId: "rest:local:s1" });
    await until(() => auditLines().some((l) => l.event === "live.view.stopped"));
    const started = auditLines().find((l) => l.event === "live.view.started")!;
    expect(started.data).toMatchObject({ viewer: "watcher", client: "node", sessionId: "rest:local:s1" });
    // Frames are never audited or logged.
    expect(readFileSync(join(process.env.TABAGENT_HOME!, "audit.jsonl"), "utf8")).not.toContain("QUJD");
  });

  it("S5: an agent token can't watch another principal's session, and follow=active and the list show only its own", async () => {
    const e = await boot();
    await act(d.cfg.secret, "owner");
    const agent = token("agent");
    const denied = await watch(agent, "session=rest:local:owner");
    expect(denied.status).toBe(403);
    expect(denied.body.error.hint).toContain("--viewer");
    expect((await rest(base, "/v1/live/sessions", agent)).body.sessions).toEqual([]);
    const f = await watch(agent, "follow=active");
    expect(f.status).toBe(200);
    await until(() => f.events.some((x) => x.event === "status"));
    expect(f.events[0].data.state).toBe("waiting");
    await new Promise((r) => setTimeout(r, 50));
    expect(e.msgs.some((m) => m.type === "live.subscribe")).toBe(false);
    // Its own session is fine.
    await act(agent, "mine");
    await until(() => e.msgs.some((m) => m.type === "live.subscribe" && m.sessionId === "rest:agent:mine"));
    expect((await rest(base, "/v1/live/sessions", agent)).body.sessions.map((x: any) => x.sessionId)).toEqual(["rest:agent:mine"]);
  });

  it("frames for a session from another browser are dropped", async () => {
    const e = await boot();
    await act(d.cfg.secret, "s1");
    const s = await watch(d.cfg.secret, "session=rest:local:s1");
    await e.next("live.subscribe");
    const other = new FakeExt(d.port);
    exts.push(other);
    await other.hello({ secret: d.cfg.secret, features: ["live"], browserId: "b-fedcba9876543210", browserName: "home" });
    other.send(frame("rest:local:s1", { data: "RVZJTA" }));
    e.send(frame("rest:local:s1"));
    await until(() => s.events.some((x) => x.event === "frame"));
    expect(s.events.filter((x) => x.event === "frame").map((x) => x.data.data)).toEqual(["QUJD"]);
  });

  it("a session with no browser yet says no-tab; png viewers subscribe png; fps is capped at live.fps", async () => {
    const e = await boot();
    configCommand(["live.fps", "3"]);
    // task.start is answered by the bridge: the session exists but has no browser yet.
    await rest(base, "/v1/task.start", d.cfg.secret, { goal: "watch" }, { "x-tabagent-session": "fresh" });
    const s = await watch(d.cfg.secret, "session=rest:local:fresh&fps=5&format=png");
    await until(() => s.events.some((x) => x.event === "status"));
    expect(s.events[0].data.state).toBe("no-tab");
    await act(d.cfg.secret, "fresh");
    expect(await e.next("live.subscribe")).toMatchObject({ sessionId: "rest:local:fresh", fps: 3, formats: ["png"] });
  });

  it("run= waits, then attaches to the session tagged with the run", async () => {
    const e = await boot();
    const s = await watch(d.cfg.secret, "run=web:turn-1");
    await until(() => s.events.some((x) => x.event === "status"));
    expect(s.events[0].data).toMatchObject({ state: "waiting" });
    await act(d.cfg.secret, "j1", { "x-tabagent-run": "web:turn-1" });
    expect(await e.next("live.subscribe")).toMatchObject({ sessionId: "rest:local:j1" });
    e.send(frame("rest:local:j1"));
    await until(() => s.events.some((x) => x.event === "frame"));
    expect(s.events.at(-1)!.event).toBe("frame");
    expect(s.events.filter((x) => x.event === "status").map((x) => x.data.state)).toEqual(["waiting", "no-tab", "live"]);
  });

  it("an extension disconnect gives offline and the stream resumes on reconnect", async () => {
    const e = await boot();
    await act(d.cfg.secret, "s1");
    const s = await watch(d.cfg.secret, "session=rest:local:s1");
    await e.next("live.subscribe");
    // A real-sized frame first (it fills the socket's buffer, so the stream waits for a drain).
    e.send({ type: "live.status", sessionId: "rest:local:s1", state: "live" });
    e.send(frame("rest:local:s1", { data: "A".repeat(400_000) }));
    await until(() => s.events.some((x) => x.event === "frame"));
    e.close();
    await until(() => s.events.some((x) => x.event === "status" && x.data.state === "offline"));
    const back = new FakeExt(d.port);
    exts.push(back);
    await back.hello({ secret: d.cfg.secret, features: ["live"], browserId: BROWSER, browserName: "work" });
    expect(await back.next("live.subscribe")).toMatchObject({ sessionId: "rest:local:s1", fps: 2 });
    // Sooner than the viewer's frame interval: the frame is held, then sent on the next unchanged (never lost).
    back.send({ type: "live.status", sessionId: "rest:local:s1", state: "live" });
    back.send(frame("rest:local:s1"));
    await new Promise((r) => setTimeout(r, 400));
    back.send({ type: "live.status", sessionId: "rest:local:s1", state: "live", unchanged: true });
    await until(() => s.events.filter((x) => x.event === "frame").length === 2);
    expect(s.events.filter((x) => x.event === "status").map((x) => x.data.state)).toEqual(["live", "offline", "live"]);
  });

  it("turning live view off ends every stream with end{disabled}", async () => {
    const e = await boot();
    await act(d.cfg.secret, "s1");
    const s = await watch(d.cfg.secret, "session=rest:local:s1");
    await e.next("live.subscribe");
    configCommand(["live.enabled", "off"]);
    await rest(base, "/v1/status", d.cfg.secret);
    await s.ended;
    expect(s.events.at(-1)).toMatchObject({ event: "end", data: { reason: "disabled" } });
    expect(await e.next("live.unsubscribe")).toBeTruthy();
  });

  it("the session ending ends a session= stream with end{session-ended}", async () => {
    const e = await boot();
    await act(d.cfg.secret, "s1");
    const s = await watch(d.cfg.secret, "session=rest:local:s1");
    await e.next("live.subscribe");
    await rest(base, "/v1/session/end", d.cfg.secret, { session: "s1" });
    await s.ended;
    expect(s.events.at(-1)).toMatchObject({ event: "end", data: { reason: "session-ended" } });
  });

  it("an extension without the live feature: 501 UNSUPPORTED with an update hint", async () => {
    await boot(["gmail"]);
    await act(d.cfg.secret, "s1");
    const s = await watch(d.cfg.secret, "session=rest:local:s1");
    expect(s.status).toBe(501);
    expect(s.body.error).toMatchObject({ code: "UNSUPPORTED" });
    expect(s.body.error.hint).toMatch(/Update the TabAgent extension/);
  });

  it("429 past 4 viewers per session and 8 in total", async () => {
    const e = await boot();
    for (const n of ["a", "b", "c"]) await act(d.cfg.secret, n);
    for (let i = 0; i < LIVE_LIMITS.maxViewersPerSession; i++) expect((await watch(d.cfg.secret, "session=rest:local:a")).status).toBe(200);
    const fifth = await watch(d.cfg.secret, "session=rest:local:a");
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe("RATE_LIMITED");
    for (let i = 0; i < 4; i++) expect((await watch(d.cfg.secret, "session=rest:local:b")).status).toBe(200);
    expect((await watch(d.cfg.secret, "session=rest:local:c")).status).toBe(429);
    expect(e.msgs.filter((m) => m.type === "live.subscribe" && m.sessionId === "rest:local:a").at(-1).viewers).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// The hub on its own (fake clock and sinks)
// ---------------------------------------------------------------------------
class FakeSink implements LiveSink {
  chunks: string[] = [];
  busy = false;
  ended = false;
  drain: (() => void) | null = null;
  write(c: string) {
    this.chunks.push(c);
    return !this.busy;
  }
  onDrain(fn: () => void) {
    this.drain = fn;
  }
  end() {
    this.ended = true;
  }
  events() {
    return this.chunks.filter((c) => c.startsWith("event:")).map((c) => ({ event: /^event: (.*)$/m.exec(c)![1], data: JSON.parse(/^data: (.*)$/m.exec(c)![1]) }));
  }
}

function hub(over: Partial<LiveHubDeps> = {}) {
  let t = 1_000_000;
  const sent: any[] = [];
  const route: LiveRoute = { state: "ok", browserId: BROWSER, send: (m) => sent.push(m) };
  const h = new LiveHub({ now: () => t, settings: () => ({ enabled: true, fps: 2, allowGmail: false, unmasked: false }), route: () => route, audit: () => {}, ...over });
  return { h, sent, advance: (ms: number) => (t += ms), now: () => t };
}

const hubFrame = (sessionId: string, data: string) => ({ type: "live.frame" as const, sessionId, seq: 0, ts: 0, tabId: 1, origin: "https://a.test", path: "/", title: "", w: 1, h: 1, format: "jpeg" as const, data });

describe("LiveHub", () => {
  it("a slow reader holds at most the latest frame (memory does not grow)", () => {
    const { h, advance } = hub();
    h.noteSession("s", "local", "local");
    const sink = new FakeSink();
    expect(h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "session", sessionId: "s" }, format: "jpeg" }, sink).ok).toBe(true);
    sink.busy = true;
    advance(1000);
    h.onFrame(hubFrame("s", "first"));
    const written = sink.chunks.length;
    for (let i = 0; i < 200; i++) {
      advance(1000);
      h.onFrame(hubFrame("s", `f${i}`));
    }
    // Only the frame that hit the full buffer was written; the 200 later ones replaced each other.
    expect(sink.chunks.length).toBe(written);
    sink.busy = false;
    sink.drain!();
    expect(sink.chunks.length).toBe(written + 1);
    expect(sink.events().at(-1)!.data.data).toBe("f199");
  });

  it("a viewer that asked for 1 fps gets every other frame of a 2 fps loop", () => {
    const { h, advance } = hub();
    h.noteSession("s", "local", "local");
    const slow = new FakeSink();
    const fast = new FakeSink();
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "session", sessionId: "s" }, fps: 1, format: "jpeg" }, slow);
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "session", sessionId: "s" }, fps: 2, format: "jpeg" }, fast);
    for (let i = 0; i < 10; i++) {
      advance(500);
      h.onFrame(hubFrame("s", `f${i}`));
    }
    expect(fast.events().filter((e) => e.event === "frame")).toHaveLength(10);
    expect(slow.events().filter((e) => e.event === "frame")).toHaveLength(5);
  });

  it("a frame held back by the viewer's fps is sent on its turn (the next unchanged or tick), never lost", () => {
    const { h, advance } = hub();
    h.noteSession("s", "local", "local");
    const sink = new FakeSink();
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "session", sessionId: "s" }, fps: 1, format: "jpeg" }, sink);
    advance(1000);
    h.onFrame(hubFrame("s", "old"));
    advance(200);
    h.onFrame(hubFrame("s", "new"));
    expect(sink.events().filter((e) => e.event === "frame").map((e) => e.data.data)).toEqual(["old"]);
    advance(300);
    h.onStatus({ type: "live.status", sessionId: "s", state: "live", unchanged: true });
    expect(sink.events().filter((e) => e.event === "frame").map((e) => e.data.data)).toEqual(["old"]);
    advance(500);
    h.onStatus({ type: "live.status", sessionId: "s", state: "live", unchanged: true });
    expect(sink.events().filter((e) => e.event === "frame").map((e) => e.data.data)).toEqual(["old", "new"]);
    h.onFrame(hubFrame("s", "newer"));
    advance(1000);
    h.tick();
    expect(sink.events().filter((e) => e.event === "frame").map((e) => e.data.data)).toEqual(["old", "new", "newer"]);
  });

  it("follow=active switches at most every 2 s, says switched, and goes idle after 60 s without a command", () => {
    const { h, advance, sent } = hub();
    h.noteSession("a", "local", "local");
    h.noteSession("b", "local", "local");
    h.acted("a");
    const sink = new FakeSink();
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "follow" }, format: "jpeg" }, sink);
    expect(sent.at(-1)).toMatchObject({ type: "live.subscribe", sessionId: "a" });
    advance(500);
    h.acted("b");
    expect(sent.at(-1).sessionId).toBe("a"); // held back by the 2 s rule
    advance(1600);
    h.tick();
    expect(sent.slice(-2)).toEqual([
      { type: "live.unsubscribe", sessionId: "a" },
      { type: "live.subscribe", sessionId: "b", fps: 2, formats: ["jpeg"], viewers: 1 },
    ]);
    expect(sink.events().some((e) => e.event === "status" && e.data.reason === "switched")).toBe(true);
    advance(LIVE_LIMITS.idleMs);
    h.tick();
    expect(sink.events().at(-1)!.data.state).toBe("idle");
    expect(sink.ended).toBe(false);
  });

  it("run= ends with timeout after 10 minutes without a session; pings every 15 s", () => {
    const { h, advance } = hub();
    const sink = new FakeSink();
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "run", runId: "r1" }, format: "jpeg" }, sink);
    advance(LIVE_LIMITS.pingMs);
    h.tick();
    expect(sink.chunks).toContain(": ping\n\n");
    advance(LIVE_LIMITS.runWaitMs);
    h.tick();
    expect(sink.events().at(-1)).toMatchObject({ event: "end", data: { reason: "timeout" } });
    expect(sink.ended).toBe(true);
    expect(h.viewerCount).toBe(0);
  });

  it("a viewer attaching later gets the cached status and frame (an unchanged picture is never re-sent)", () => {
    const { h } = hub();
    h.noteSession("s", "local", "local");
    const one = new FakeSink();
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "session", sessionId: "s" }, format: "jpeg" }, one);
    h.onStatus({ type: "live.status", sessionId: "s", state: "live" });
    h.onFrame(hubFrame("s", "pic"));
    const two = new FakeSink();
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "session", sessionId: "s" }, format: "jpeg" }, two);
    expect(two.events().map((e) => e.event)).toEqual(["status", "frame"]);
    expect(two.events()[1].data.data).toBe("pic");
  });

  it("steps and frames for sessions nobody subscribed to are ignored", () => {
    const { h } = hub();
    const sink = new FakeSink();
    h.noteSession("s", "local", "local");
    h.open({ who: { name: "local", viewer: true }, client: "t", target: { kind: "session", sessionId: "s" }, format: "jpeg" }, sink);
    h.onFrame(hubFrame("other", "x"));
    h.onStep({ type: "live.step", sessionId: "other", seq: 0, ts: 0, tool: "nav.goto", outcome: "ok" });
    expect(sink.events().filter((e) => e.event !== "status")).toEqual([]);
  });
});
