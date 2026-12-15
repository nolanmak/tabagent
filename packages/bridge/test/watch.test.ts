// LV7 `tabagent watch`: kitty and iTerm2 encoders (chunking, replace by id, cell sizing), terminal detection,
// the /v1/live SSE client against a stub bridge (reconnect, `: unchanged`, fatal errors), the screen, and the
// command's --list / --once / log modes.
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createSseParser } from "../src/inbox-client";
import { listLines, onceOutput, parseWatchFlags, pickSession, watchCommand, type WatchIO } from "../src/watch/command";
import { ENTER_SCREEN, LEAVE_SCREEN, stateText, WatchScreen } from "../src/watch/screen";
import { LiveStream, livePath, parseLiveEvent, parseLiveSessions, type LiveEvent, type LiveFrame } from "../src/watch/stream";
import {
  base64Bytes,
  clip,
  DEFAULT_CELL,
  detectFormat,
  fitCells,
  formatFromEnv,
  itermImage,
  KITTY_CHUNK,
  kittyDelete,
  kittyImage,
  kittyReplace,
  parseProbeReply,
  PROBE_QUERY,
  probeTerminal,
} from "../src/watch/term";

const ESC = "\x1b";
// A real 2×1 PNG.
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR42mP8z8DwnwEJMOIUABqzAv+7KJlwAAAAAElFTkSuQmCC";

/** Split a kitty sequence string into its APC commands: [{keys, payload}]. */
function kittyCommands(s: string): { keys: Record<string, string>; payload: string }[] {
  const out: { keys: Record<string, string>; payload: string }[] = [];
  const re = /\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g;
  let m: RegExpExecArray | null;
  let consumed = 0;
  while ((m = re.exec(s))) {
    expect(m.index).toBe(consumed); // nothing between commands
    consumed = m.index + m[0].length;
    const keys = Object.fromEntries(m[1].split(",").map((kv) => kv.split("=") as [string, string]));
    out.push({ keys, payload: m[2] ?? "" });
  }
  expect(consumed).toBe(s.length);
  return out;
}

function frame(over: Partial<LiveFrame> = {}): LiveFrame {
  return { seq: 1, ts: 1, tabId: 7, origin: "https://example.com", path: "/a", title: "Example", w: 1280, h: 720, format: "png", data: PNG_B64, ...over };
}

describe("kitty encoder", () => {
  it("transmits a PNG as image 1 with a=T,f=100 and cell sizing, in 4096-byte base64 chunks", () => {
    const b64 = randomBytes(9000).toString("base64"); // 12000 chars → 3 chunks
    const cmds = kittyCommands(kittyImage(b64, { cols: 80, rows: 20 }));
    expect(cmds).toHaveLength(Math.ceil(b64.length / KITTY_CHUNK));
    expect(cmds[0].keys).toMatchObject({ a: "T", f: "100", i: "1", c: "80", r: "20", q: "2", m: "1" });
    for (const c of cmds) expect(c.payload.length).toBeLessThanOrEqual(KITTY_CHUNK);
    for (const c of cmds.slice(0, -1)) expect(c.payload.length % 4).toBe(0);
    // Continuation chunks carry only m; the last says m=0.
    expect(cmds.slice(1).map((c) => Object.keys(c.keys))).toEqual(cmds.slice(1).map(() => ["m"]));
    expect(cmds.map((c) => c.keys.m)).toEqual(["1", "1", "0"]);
    expect(cmds.map((c) => c.payload).join("")).toBe(b64);
  });

  it("sends a small image in one chunk with m=0", () => {
    const cmds = kittyCommands(kittyImage(PNG_B64, { cols: 2, rows: 1 }));
    expect(cmds).toHaveLength(1);
    expect(cmds[0].keys.m).toBe("0");
    expect(Buffer.from(cmds[0].payload, "base64").subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });

  it("replaces the previous frame by deleting image 1's placement first, keeping the same id", () => {
    const s = kittyReplace(PNG_B64, { cols: 4, rows: 2 });
    expect(s.startsWith(kittyDelete())).toBe(true);
    const cmds = kittyCommands(s);
    expect(cmds[0].keys).toMatchObject({ a: "d", d: "i", i: "1" });
    expect(cmds[1].keys).toMatchObject({ a: "T", i: "1" });
  });

  it("encodes an empty payload as one final chunk", () => {
    expect(kittyCommands(kittyImage("", { cols: 1, rows: 1 }))).toHaveLength(1);
  });
});

describe("iTerm2 encoder", () => {
  it("writes OSC 1337 inline with cell width/height, size and aspect ratio", () => {
    const s = itermImage(PNG_B64, { cols: 40, rows: 10 });
    expect(s).toBe(`${ESC}]1337;File=inline=1;size=${Buffer.from(PNG_B64, "base64").length};width=40;height=10;preserveAspectRatio=1:${PNG_B64}\x07`);
  });
  it("counts decoded bytes with and without padding", () => {
    for (const n of [0, 1, 2, 3, 10, 11]) {
      const b = randomBytes(n).toString("base64");
      expect(base64Bytes(b)).toBe(n);
    }
  });
});

describe("cell sizing", () => {
  it("fills the width when the image is wide (cells twice as tall as wide)", () => {
    expect(fitCells({ w: 1280, h: 720 }, { cols: 100, rows: 60 })).toEqual({ cols: 100, rows: 28 });
  });
  it("fills the height when the pane is short, keeping the aspect ratio", () => {
    expect(fitCells({ w: 1280, h: 720 }, { cols: 200, rows: 20 })).toEqual({ cols: 71, rows: 20 });
  });
  it("uses the terminal's reported cell size", () => {
    expect(fitCells({ w: 1000, h: 1000 }, { cols: 50, rows: 50 }, { w: 10, h: 20 })).toEqual({ cols: 50, rows: 25 });
  });
  it("never returns less than 1×1 or more than the pane, and fills the pane for unknown sizes", () => {
    expect(fitCells({ w: 10000, h: 1 }, { cols: 10, rows: 10 })).toEqual({ cols: 10, rows: 1 });
    expect(fitCells({ w: 1, h: 10000 }, { cols: 10, rows: 10 })).toEqual({ cols: 1, rows: 10 });
    expect(fitCells({ w: 0, h: 0 }, { cols: 30, rows: 9 })).toEqual({ cols: 30, rows: 9 });
    expect(fitCells({ w: 10, h: 10 }, { cols: 0, rows: 0 })).toEqual({ cols: 1, rows: 1 });
    expect(DEFAULT_CELL).toEqual({ w: 1, h: 2 });
  });
  it("clips captions to the column count", () => {
    expect(clip("abcdef", 4)).toBe("abc…");
    expect(clip("abc", 4)).toBe("abc");
    expect(clip("abc", 1)).toBe("a");
    expect(clip("abc", 0)).toBe("");
  });
});

describe("terminal detection", () => {
  it.each([
    [{ TERM_PROGRAM: "ghostty" }, "kitty"],
    [{ TERM: "xterm-ghostty" }, "kitty"],
    [{ TERM: "xterm-kitty" }, "kitty"],
    [{ KITTY_WINDOW_ID: "3" }, "kitty"],
    [{ TERM_PROGRAM: "WezTerm" }, "kitty"],
    [{ TERM_PROGRAM: "iTerm.app" }, "iterm"],
    [{ LC_TERMINAL: "iTerm2" }, "iterm"],
    [{ TERM_PROGRAM: "Apple_Terminal", TERM: "xterm-256color" }, undefined],
    [{ TERM_PROGRAM: "ghostty", TMUX: "/tmp/tmux-1/default,1,0" }, undefined],
    [{ TERM: "xterm-kitty", STY: "1.pts" }, undefined],
    [{}, undefined],
  ])("%o → %s", (env, want) => {
    expect(formatFromEnv(env)).toBe(want);
  });

  it("parses the kitty OK reply, the cell size and the DA1 sentinel", () => {
    expect(parseProbeReply("")).toEqual({ kitty: false, done: false });
    expect(parseProbeReply(`${ESC}_Gi=1;OK${ESC}\\${ESC}[6;20;10t${ESC}[?62;22c`)).toEqual({ kitty: true, cell: { w: 10, h: 20 }, done: true });
    expect(parseProbeReply(`${ESC}_Gi=1;EINVAL:bad${ESC}\\${ESC}[?1;2c`)).toEqual({ kitty: false, done: true });
    expect(parseProbeReply(`${ESC}[6;0;0t`)).toEqual({ kitty: false, done: false });
  });

  function fakeTerm(reply: string | null, delayMs = 0) {
    const written: string[] = [];
    let cb: ((s: string) => void) | null = null;
    return {
      written,
      io: {
        write: (s: string) => {
          written.push(s);
          if (reply !== null) setTimeout(() => cb?.(reply), delayMs);
        },
        onData: (f: (s: string) => void) => {
          cb = f;
          return () => (cb = null);
        },
      },
    };
  }

  it("probes with an a=q query and stops at DA1 without waiting out the timeout", async () => {
    const t = fakeTerm(`${ESC}_Gi=1;OK${ESC}\\${ESC}[6;18;9t${ESC}[?62c`);
    const start = Date.now();
    const r = await probeTerminal(t.io, 5000);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(t.written).toEqual([PROBE_QUERY]);
    expect(PROBE_QUERY).toContain(`${ESC}_Gi=1,`);
    expect(PROBE_QUERY).toContain("a=q");
    expect(r).toEqual({ kitty: true, cell: { w: 9, h: 18 }, done: true });
  });

  it("gives up after 200 ms when the terminal says nothing", async () => {
    const t = fakeTerm(null);
    const start = Date.now();
    const r = await probeTerminal(t.io);
    const took = Date.now() - start;
    expect(took).toBeGreaterThanOrEqual(190);
    expect(took).toBeLessThan(1000);
    expect(r.kitty).toBe(false);
  });

  it("a reply that arrives after the timeout does not count", async () => {
    const t = fakeTerm(`${ESC}_Gi=1;OK${ESC}\\`, 100);
    expect((await probeTerminal(t.io, 20)).kitty).toBe(false);
  });

  it("detection order: --format, then the environment, then the probe, else text", async () => {
    const yes = async () => ({ kitty: true, cell: { w: 8, h: 16 }, done: true });
    const no = async () => ({ kitty: false, done: true });
    const boom = async () => Promise.reject(new Error("x"));
    expect(await detectFormat({ flag: "text", env: { TERM_PROGRAM: "ghostty" }, probe: yes })).toEqual({ format: "text" });
    expect(await detectFormat({ flag: "iterm", env: {}, probe: yes })).toEqual({ format: "iterm" });
    expect(await detectFormat({ env: { TERM_PROGRAM: "iTerm.app" }, probe: yes })).toEqual({ format: "iterm" });
    // Kitty from the env still asks for the cell size.
    expect(await detectFormat({ env: { TERM_PROGRAM: "ghostty" }, probe: no })).toEqual({ format: "kitty" });
    expect(await detectFormat({ env: { TERM_PROGRAM: "ghostty" }, probe: yes })).toEqual({ format: "kitty", cell: { w: 8, h: 16 } });
    expect(await detectFormat({ env: {}, probe: yes })).toEqual({ format: "kitty", cell: { w: 8, h: 16 } });
    expect(await detectFormat({ env: {}, probe: no })).toEqual({ format: "text" });
    expect(await detectFormat({ env: {}, probe: boom })).toEqual({ format: "text" });
    // No terminal to ask (piped): env or text.
    expect(await detectFormat({ env: { TERM: "xterm-kitty" } })).toEqual({ format: "kitty" });
    expect(await detectFormat({ env: {} })).toEqual({ format: "text" });
    expect(await detectFormat({ flag: "kitty", env: {} })).toEqual({ format: "kitty" });
  });
});

describe("SSE parsing", () => {
  it("surfaces comments when asked and still drops them otherwise", () => {
    const events: string[] = [];
    const comments: string[] = [];
    const feed = createSseParser((e) => events.push(e.event), (c) => comments.push(c));
    feed(": ping\n\n: unchanged\n\nevent: step\ndata: {}\n\n");
    expect(comments).toEqual([" ping", " unchanged"]);
    expect(events).toEqual(["step"]);
    const plain: string[] = [];
    createSseParser((e) => plain.push(e.event))(": ping\n\nevent: x\ndata: 1\n\n");
    expect(plain).toEqual(["x"]);
  });

  it("parses frame, step, status and end; drops unknown or malformed events", () => {
    expect(parseLiveEvent("frame", JSON.stringify(frame()))).toEqual({ type: "frame", frame: frame() });
    expect(parseLiveEvent("frame", JSON.stringify({ seq: 1 }))).toBeNull();
    expect(parseLiveEvent("step", '{"seq":2,"ts":1,"tool":"act.click","action":"click","outcome":"ok"}')).toMatchObject({ type: "step", step: { tool: "act.click" } });
    expect(parseLiveEvent("step", "{}")).toBeNull();
    expect(parseLiveEvent("status", '{"state":"idle"}')).toEqual({ type: "status", status: { state: "idle" } });
    expect(parseLiveEvent("status", "{}")).toBeNull();
    expect(parseLiveEvent("end", '{"reason":"timeout"}')).toEqual({ type: "end", reason: "timeout" });
    expect(parseLiveEvent("end", "{}")).toEqual({ type: "end", reason: "ended" });
    expect(parseLiveEvent("weird", "{}")).toBeNull();
    expect(parseLiveEvent("frame", "not json")).toBeNull();
    expect(parseLiveEvent("frame", "null")).toBeNull();
  });

  it("builds /v1/live paths: session, run, or follow=active, with fps and format", () => {
    expect(livePath({})).toBe("/v1/live?follow=active");
    expect(livePath({ session: "s 1", fps: 2, format: "png" })).toBe("/v1/live?session=s+1&fps=2&format=png");
    expect(livePath({ run: "web:42", format: "jpeg" })).toBe("/v1/live?run=web%3A42&format=jpeg");
  });

  it("reads /v1/live/sessions as an array or {sessions}, and throws the bridge's error", () => {
    const row = { sessionId: "a", label: "claude", lastActedAt: 5, viewers: 0 };
    expect(parseLiveSessions([row, { nope: 1 }])).toEqual([row]);
    expect(parseLiveSessions({ ok: true, sessions: [row] })).toEqual([row]);
    let err: any;
    try {
      parseLiveSessions({ ok: false, error: { code: "PERMISSION_DENIED", message: "Live view is off", hint: "tabagent config live.enabled on" } });
    } catch (e) {
      err = e;
    }
    expect(err.message).toBe("PERMISSION_DENIED: Live view is off");
    expect(err.hint).toBe("tabagent config live.enabled on");
    expect(() => parseLiveSessions(null)).toThrow(/no session list/);
  });
});

// ---------------------------------------------------------------------------
// Stub bridge
// ---------------------------------------------------------------------------
let server: Server | null = null;
afterEach(async () => {
  server?.closeAllConnections?.();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = null;
});

interface Open {
  url: string;
  headers: IncomingMessage["headers"];
  res: ServerResponse;
}

async function stubBridge(o: { live?: (res: ServerResponse, n: number, req: IncomingMessage) => void; sessions?: unknown; sessionsStatus?: number }) {
  const opens: Open[] = [];
  const sessionReqs: IncomingMessage["headers"][] = [];
  server = createServer((req, res) => {
    if (req.url?.startsWith("/v1/live/sessions")) {
      sessionReqs.push(req.headers);
      res.writeHead(o.sessionsStatus ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(o.sessions ?? []));
      return;
    }
    if (req.url?.startsWith("/v1/live")) {
      opens.push({ url: req.url, headers: req.headers, res });
      o.live?.(res, opens.length, req);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  return { port: (server!.address() as { port: number }).port, opens, sessionReqs };
}

const sse = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream" });
const send = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

async function until(fn: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("condition not met");
}

describe("LiveStream against a stub bridge", () => {
  it("sends the bearer token and client header, relays events and `: unchanged`, ignores `: ping`, stops on end", async () => {
    const b = await stubBridge({
      live: (res) => {
        sse(res);
        res.write(": ping\n\n");
        send(res, "status", { state: "live" });
        send(res, "frame", frame());
        res.write(": unchanged\n\n");
        send(res, "step", { seq: 3, ts: 2, tool: "nav.goto", outcome: "ok" });
        send(res, "end", { reason: "session-ended" });
      },
    });
    const events: LiveEvent[] = [];
    const s = new LiveStream({ base: `http://127.0.0.1:${b.port}`, token: "tok", query: { session: "s1", fps: 2, format: "png" }, onEvent: (e) => events.push(e) });
    await s.run();
    expect(b.opens).toHaveLength(1);
    expect(b.opens[0].url).toBe("/v1/live?session=s1&fps=2&format=png");
    expect(b.opens[0].headers.authorization).toBe("Bearer tok");
    expect(b.opens[0].headers.accept).toBe("text/event-stream");
    expect(b.opens[0].headers["x-tabagent-client"]).toBe("tabagent-watch");
    expect(events.map((e) => e.type)).toEqual(["connected", "status", "frame", "unchanged", "step", "end"]);
    expect(s.isStopped).toBe(true);
  });

  it("reconnects with backoff after the stream drops, and resets the backoff after a healthy stream", async () => {
    const b = await stubBridge({
      live: (res, n) => {
        if (n === 1) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end('{"ok":false,"error":{"code":"BUSY","message":"later"}}');
        } else if (n === 2) {
          sse(res);
          res.end(); // nothing delivered: not healthy
        } else if (n === 3) {
          sse(res);
          send(res, "status", { state: "live" });
          res.end();
        } else {
          sse(res);
          send(res, "end", { reason: "timeout" });
        }
      },
    });
    const events: LiveEvent[] = [];
    const sleeps: number[] = [];
    const s = new LiveStream({
      base: `http://127.0.0.1:${b.port}`,
      token: "t",
      query: {},
      onEvent: (e) => events.push(e),
      sleep: async (ms) => void sleeps.push(ms),
      backoff: { minMs: 100, maxMs: 1000 },
    });
    await s.run();
    expect(b.opens).toHaveLength(4);
    expect(b.opens[0].url).toBe("/v1/live?follow=active");
    expect(sleeps).toEqual([100, 200, 100]);
    const disc = events.filter((e) => e.type === "disconnected") as Extract<LiveEvent, { type: "disconnected" }>[];
    expect(disc.map((d) => d.error)).toEqual(["BUSY: later", "the live stream closed", "the live stream closed"]);
    expect(events.at(-1)).toEqual({ type: "end", reason: "timeout" });
  });

  it("retries when the bridge is unreachable", async () => {
    let calls = 0;
    const events: LiveEvent[] = [];
    const s = new LiveStream({
      base: "http://127.0.0.1:1",
      token: "t",
      query: {},
      onEvent: (e) => {
        events.push(e);
        if (e.type === "disconnected" && ++calls === 2) s.stop();
      },
      fetch: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
      sleep: async () => {},
    });
    await s.run();
    expect(events).toEqual([
      { type: "disconnected", retryInMs: 500, error: "ECONNREFUSED" },
      { type: "disconnected", retryInMs: 1000, error: "ECONNREFUSED" },
    ]);
  });

  it.each([400, 401, 403, 404, 501])("stops on HTTP %i with the bridge's error and hint", async (status) => {
    const b = await stubBridge({
      live: (res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "PERMISSION_DENIED", message: "Live view is off.", hint: "Run `tabagent config live.enabled on`." } }));
      },
    });
    const events: LiveEvent[] = [];
    await new LiveStream({ base: `http://127.0.0.1:${b.port}`, token: "t", query: {}, onEvent: (e) => events.push(e) }).run();
    expect(events).toEqual([{ type: "fatal", status, code: "PERMISSION_DENIED", message: "Live view is off.", hint: "Run `tabagent config live.enabled on`." }]);
  });

  it("a fatal status without a JSON body still says what happened", async () => {
    const b = await stubBridge({
      live: (res) => {
        res.writeHead(401);
        res.end("nope");
      },
    });
    const events: LiveEvent[] = [];
    await new LiveStream({ base: `http://127.0.0.1:${b.port}`, token: "t", query: {}, onEvent: (e) => events.push(e) }).run();
    expect(events).toEqual([{ type: "fatal", status: 401, code: "HTTP_401", message: "the bridge answered HTTP 401" }]);
  });

  it("stop() during the backoff wait ends run() promptly", async () => {
    const b = await stubBridge({
      live: (res) => {
        sse(res);
        res.end();
      },
    });
    const s = new LiveStream({ base: `http://127.0.0.1:${b.port}`, token: "t", query: {}, onEvent: () => {}, backoff: { minMs: 60_000, maxMs: 60_000 } });
    const p = s.run();
    await until(() => b.opens.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    s.stop();
    await p;
  });

  it("stop() while a stream is open aborts it", async () => {
    const b = await stubBridge({ live: (res) => sse(res) });
    const s = new LiveStream({ base: `http://127.0.0.1:${b.port}`, token: "t", query: {}, onEvent: () => {} });
    const p = s.run();
    await until(() => b.opens.length === 1);
    s.stop();
    await p;
  });
});

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------
function screen(o: { format?: "kitty" | "iterm" | "text"; cols?: number; rows?: number; save?: (b: Buffer, ext: string) => string } = {}) {
  const out: string[] = [];
  const size = { cols: o.cols ?? 100, rows: o.rows ?? 30 };
  const s = new WatchScreen({
    format: o.format ?? "kitty",
    io: { write: (x) => void out.push(x), size: () => size },
    fps: 2,
    target: "active session",
    ...(o.save ? { saveFrame: o.save as (b: Buffer, ext: "png" | "jpg") => string } : {}),
  });
  return { s, out, size, all: () => out.join("") };
}

describe("WatchScreen", () => {
  it("enters the alternate screen, draws the header on line 1 and the caption on the last line", () => {
    const t = screen();
    t.s.enter();
    expect(t.out[0]).toBe(ENTER_SCREEN);
    expect(t.all()).toContain(`${ESC}[1;1H`);
    expect(t.all()).toContain("TabAgent live · active session · 2 fps · connecting");
    expect(t.all()).toContain(`${ESC}[30;1H`);
    expect(t.all()).toContain("no steps yet");
    expect(t.all()).toContain("q quit · p pause · s save");
  });

  it("draws a frame as kitty image 1 below the header, centred and sized to the pane, and replaces it by id", () => {
    const t = screen({ cols: 100, rows: 30 });
    t.s.handle({ type: "frame", frame: frame() });
    let s = t.all();
    // 1280×720 in 100×28 cells (cells 1:2) → 100×28 fits width-first: 100 cols → 28 rows.
    expect(s).toContain(`${ESC}[2;1H${kittyDelete()}`);
    let cmds = kittyCommands(s.slice(s.indexOf(kittyDelete()), s.lastIndexOf(`${ESC}[30;1H`)));
    expect(cmds[1].keys).toMatchObject({ a: "T", f: "100", i: "1", c: "100", r: "28" });
    expect(s).toContain("https://example.com/a");
    t.out.length = 0;
    t.s.handle({ type: "frame", frame: frame({ seq: 2, w: 800, h: 800 }) });
    s = t.all();
    cmds = kittyCommands(s.slice(s.indexOf(kittyDelete()), s.lastIndexOf(`${ESC}[30;1H`)));
    expect(cmds[0].keys).toMatchObject({ a: "d", d: "i", i: "1" });
    expect(cmds[1].keys).toMatchObject({ i: "1", c: "56", r: "28" });
    expect(s).toContain(`${ESC}[2;23H`);
  });

  it("does not redraw the image for an unchanged frame or a step", () => {
    const t = screen();
    t.s.handle({ type: "frame", frame: frame() });
    t.out.length = 0;
    t.s.handle({ type: "unchanged" });
    t.s.handle({ type: "step", step: { seq: 2, ts: 1, tool: "act.click", action: "click", outcome: "ok" } });
    expect(t.all()).not.toContain("\x1b_Ga=T");
    expect(t.all()).toContain("last: act.click click → ok");
  });

  it("draws iTerm2 inline images and clears the body when the box changes", () => {
    const t = screen({ format: "iterm" });
    t.s.handle({ type: "frame", frame: frame({ format: "jpeg" }) });
    expect(t.all()).toContain(`${ESC}]1337;File=inline=1;`);
    expect(t.all()).toContain(`${ESC}[2;1H${ESC}[2K`);
    t.out.length = 0;
    t.s.handle({ type: "frame", frame: frame({ seq: 2, format: "jpeg" }) });
    expect(t.all()).not.toContain(`${ESC}[2;1H${ESC}[2K`); // same box: no clear, no flicker
  });

  it("in kitty mode refuses JPEG frames and says to update the extension", () => {
    const t = screen();
    t.s.handle({ type: "frame", frame: frame({ format: "jpeg" }) });
    expect(t.all()).not.toContain("\x1b_G");
    expect(t.all()).toContain("update the TabAgent extension");
  });

  it("text mode shows title, origin+path and frame size, no image", () => {
    const t = screen({ format: "text" });
    t.s.handle({ type: "frame", frame: frame() });
    const s = t.all();
    expect(s).not.toContain("\x1b_G");
    expect(s).not.toContain("1337");
    expect(s).toContain("Example");
    expect(s).toContain("frame 1280×720");
  });

  it("shows status states, reconnects and ends in the header", () => {
    const t = screen({ cols: 200 });
    const states: [LiveEvent, string][] = [
      [{ type: "connected" }, "connected"],
      [{ type: "status", status: { state: "waiting" } }, "waiting for the run's session"],
      [{ type: "status", status: { state: "offline" } }, "browser offline"],
      [{ type: "status", status: { state: "live", reason: "switched" } }, "live (switched session)"],
      [{ type: "disconnected", retryInMs: 2000, error: "ECONNREFUSED" }, "reconnecting in 2s"],
      [{ type: "end", reason: "timeout" }, "ended (timeout)"],
      [{ type: "fatal", status: 403, code: "PERMISSION_DENIED", message: "off" }, "PERMISSION_DENIED"],
    ];
    for (const [e, want] of states) {
      t.out.length = 0;
      t.s.handle(e);
      expect(t.all()).toContain(want);
    }
  });

  it.each([
    ["idle", undefined, "idle"],
    ["no-tab", undefined, "no tab yet"],
    ["placeholder", "lite", "placeholder (lite)"],
    ["placeholder", undefined, "placeholder"],
    ["capture-failed", undefined, "capture failed"],
    ["live", undefined, "live"],
    ["mystery", "x", "mystery (x)"],
    ["mystery", undefined, "mystery"],
  ])("state %s/%s → %s", (state, reason, want) => {
    expect(stateText(state, reason)).toBe(want);
  });

  it("p pauses (frames are kept, not drawn) and p again draws the latest", () => {
    const t = screen();
    t.s.handle({ type: "frame", frame: frame() });
    expect(t.s.key("p")).toBeUndefined();
    expect(t.all()).toContain("paused");
    t.out.length = 0;
    t.s.handle({ type: "frame", frame: frame({ seq: 2 }) });
    expect(t.all()).not.toContain("\x1b_Ga=T");
    t.s.key("p");
    expect(t.all()).toContain("\x1b_Ga=T");
  });

  it("q, Ctrl-C and Ctrl-D quit; escape sequences are ignored", () => {
    const t = screen();
    expect(t.s.key("q")).toBe("quit");
    expect(t.s.key("\x03")).toBe("quit");
    expect(t.s.key("\x04")).toBe("quit");
    expect(t.s.key(`${ESC}[A`)).toBeUndefined();
    expect(t.s.key("x")).toBeUndefined();
  });

  it("s saves the current frame's bytes with the right extension", () => {
    const saved: [Buffer, string][] = [];
    const t = screen({ save: (b, ext) => (saved.push([b, ext]), `./f.${ext}`) });
    t.s.key("s");
    expect(t.all()).toContain("no frame to save yet");
    t.s.handle({ type: "frame", frame: frame() });
    t.s.key("s");
    expect(saved[0][1]).toBe("png");
    expect(saved[0][0].equals(Buffer.from(PNG_B64, "base64"))).toBe(true);
    expect(t.all()).toContain("saved ./f.png");
    t.s.handle({ type: "frame", frame: frame({ seq: 2, format: "jpeg" }) });
    t.s.key("s");
    expect(saved[1][1]).toBe("jpg");
  });

  it("reports a failed save", () => {
    const t = screen({
      save: () => {
        throw new Error("EACCES");
      },
    });
    t.s.handle({ type: "frame", frame: frame() });
    t.s.key("s");
    expect(t.all()).toContain("could not save: EACCES");
  });

  it("a full redraw (SIGWINCH) clears, deletes the image and redraws at the new size", () => {
    const t = screen({ cols: 100, rows: 30 });
    t.s.handle({ type: "frame", frame: frame() });
    t.out.length = 0;
    t.size.cols = 50;
    t.size.rows = 20;
    t.s.render(true);
    const s = t.all();
    expect(s.startsWith(`${ESC}[2J${kittyDelete()}`)).toBe(true);
    expect(s).toContain("c=50,r=14");
    expect(s).toContain(`${ESC}[20;1H`);
  });

  it("leave() deletes the image and restores the main screen", () => {
    const t = screen();
    t.s.leave();
    expect(t.all()).toBe(kittyDelete() + LEAVE_SCREEN);
    const i = screen({ format: "iterm" });
    i.s.leave();
    expect(i.all()).toBe(LEAVE_SCREEN);
  });

  it("clips the header to the pane width", () => {
    const t = screen({ cols: 20 });
    t.s.render(false);
    expect(t.all()).toContain(`${ESC}[7mTabAgent live · act…${ESC}[0m`);
  });
});

// ---------------------------------------------------------------------------
// Command
// ---------------------------------------------------------------------------
describe("watch flags", () => {
  it.each([
    [[], {}, { query: {}, once: false, list: false, json: false }],
    [[], { session: "abc", fps: "1.5", format: "kitty", once: true }, { query: { session: "abc", fps: 1.5 }, flagFormat: "kitty", once: true, list: false, json: false }],
    [[], { run: "web:1" }, { query: { run: "web:1" }, once: false, list: false, json: false }],
    [[], { list: true, json: true }, { query: {}, once: false, list: true, json: true }],
  ])("%o %o", (pos, f, want) => {
    expect(parseWatchFlags(pos as string[], f)).toEqual(want);
  });
  it.each([
    [["x"], {}, /Unexpected argument/],
    [[], { session: "a", run: "b" }, /not both/],
    [[], { session: true }, /--session needs an id/],
    [[], { run: true }, /--run needs an id/],
    [[], { format: "sixel" }, /--format must be one of kitty, iterm, text/],
    [[], { fps: "0" }, /--fps/],
    [[], { fps: "6" }, /--fps/],
    [[], { fps: "abc" }, /--fps/],
    [[], { fps: true }, /--fps/],
  ])("rejects %o %o", (pos, f, re) => {
    const r = parseWatchFlags(pos as string[], f as Record<string, string | boolean>);
    expect("error" in r && r.error).toMatch(re);
  });
});

describe("listing and picking sessions", () => {
  const rows = [
    { sessionId: "old", label: "codex", lastActedAt: 1000, viewers: 0 },
    { sessionId: "new", label: "claude", rename: "Shopping", runId: "web:9", runLabel: "Groceries", lastActedAt: 59_000, viewers: 2 },
  ];
  it("prints a table newest first", () => {
    const lines = listLines(rows, 60_000);
    expect(lines[0]).toMatch(/^SESSION\s+NAME\s+RUN\s+LAST ACTED\s+VIEWERS$/);
    expect(lines[1]).toMatch(/^new\s+Shopping\s+Groceries\s+1s ago\s+2$/);
    expect(lines[2]).toMatch(/^old\s+codex\s+59s ago\s+0$/);
    expect(listLines([{ sessionId: "x" }], 0)[1]).toMatch(/never/);
    expect(listLines([{ sessionId: "x", lastActedAt: 0 + 1 }], 1 + 5 * 60_000)[1]).toMatch(/5m ago/);
    expect(listLines([{ sessionId: "x", lastActedAt: 1 }], 1 + 3 * 3_600_000)[1]).toMatch(/3h ago/);
    expect(listLines([{ sessionId: "x", lastActedAt: 1 }], 1 + 2 * 86_400_000)[1]).toMatch(/2d ago/);
    expect(listLines([], 0)[0]).toMatch(/No sessions/);
  });
  it("picks the session a stream shows", () => {
    expect(pickSession(rows, {}, "old")?.sessionId).toBe("old");
    expect(pickSession(rows, { session: "old" })?.sessionId).toBe("old");
    expect(pickSession(rows, { run: "web:9" })?.sessionId).toBe("new");
    expect(pickSession(rows, { run: "nope" })).toBeUndefined();
    expect(pickSession(rows, {})?.sessionId).toBe("new");
  });
});

describe("--once output", () => {
  it("kitty: one valid kitty sequence carrying the PNG, sized to the pane", () => {
    const s = onceOutput("kitty", frame(), { cols: 80, rows: 24 });
    expect(s.endsWith("\n")).toBe(true);
    const cmds = kittyCommands(s.slice(0, -1));
    expect(cmds[0].keys).toMatchObject({ a: "T", f: "100", i: "1", c: "78", r: "22" });
    expect(cmds.map((c) => c.payload).join("")).toBe(PNG_B64);
  });
  it("iterm and text", () => {
    expect(onceOutput("iterm", frame({ format: "jpeg" }), { cols: 80, rows: 24 })).toContain("]1337;File=inline=1;");
    expect(onceOutput("text", frame(), { cols: 80, rows: 24 })).toBe("https://example.com/a  Example  (1280×720)\n");
    expect(onceOutput("text", frame({ title: "", w: 0 }), { cols: 80, rows: 24 })).toBe("https://example.com/a\n");
  });
});

function cmdIO(port: number, over: Partial<WatchIO> = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: WatchIO = {
    port,
    token: "secret-token",
    env: {},
    cwd: "/tmp/x",
    stdout: { write: (s: string) => void stdout.push(s) },
    stderr: { write: (s: string) => void stderr.push(s) },
    backoff: { minMs: 5, maxMs: 10 },
    ...over,
  };
  return { io, out: () => stdout.join(""), err: () => stderr.join("") };
}

describe("watchCommand", () => {
  it("usage errors exit 2", async () => {
    const t = cmdIO(1);
    expect(await watchCommand(["x"], {}, t.io)).toBe(2);
    expect(t.err()).toMatch(/Usage: tabagent watch/);
  });

  it("--list prints the table with the CLI's token, and --json the rows", async () => {
    const rows = [{ sessionId: "s1", label: "claude", lastActedAt: Date.now(), viewers: 1 }];
    const b = await stubBridge({ sessions: { ok: true, sessions: rows } });
    const t = cmdIO(b.port);
    expect(await watchCommand([], { list: true }, t.io)).toBe(0);
    expect(t.out()).toMatch(/s1\s+claude/);
    expect(b.sessionReqs[0].authorization).toBe("Bearer secret-token");
    const j = cmdIO(b.port);
    expect(await watchCommand([], { list: true, json: true }, j.io)).toBe(0);
    expect(JSON.parse(j.out())).toEqual(rows);
  });

  it("--list shows the bridge's error and hint", async () => {
    const b = await stubBridge({ sessionsStatus: 403, sessions: { ok: false, error: { code: "PERMISSION_DENIED", message: "Live view is off", hint: "tabagent config live.enabled on" } } });
    const t = cmdIO(b.port);
    expect(await watchCommand([], { list: true }, t.io)).toBe(1);
    expect(t.err()).toBe("PERMISSION_DENIED: Live view is off\ntabagent config live.enabled on\n");
  });

  it("--once --format kitty asks for PNG, skips JPEG frames, prints one kitty sequence and exits 0", async () => {
    const b = await stubBridge({
      live: (res) => {
        sse(res);
        send(res, "status", { state: "live" });
        send(res, "frame", frame({ seq: 1, format: "jpeg", data: "AAAA" }));
        send(res, "frame", frame({ seq: 2 }));
        send(res, "frame", frame({ seq: 3, data: "SHOULDNOTPRINT" }));
      },
    });
    const t = cmdIO(b.port, { env: { COLUMNS: "80", LINES: "24" } });
    expect(await watchCommand([], { once: true, format: "kitty", session: "s1" }, t.io)).toBe(0);
    expect(b.opens[0].url).toBe("/v1/live?session=s1&format=png");
    const cmds = kittyCommands(t.out().slice(0, -1));
    expect(cmds.map((c) => c.payload).join("")).toBe(PNG_B64);
    expect(t.out()).not.toContain("SHOULDNOTPRINT");
  });

  it("--once picks the format from the environment and asks iTerm2 for JPEG", async () => {
    const b = await stubBridge({
      live: (res) => {
        sse(res);
        send(res, "frame", frame({ format: "jpeg" }));
      },
    });
    const t = cmdIO(b.port, { env: { TERM_PROGRAM: "iTerm.app" } });
    expect(await watchCommand([], { once: true, fps: "1" }, t.io)).toBe(0);
    expect(b.opens[0].url).toBe("/v1/live?follow=active&fps=1&format=jpeg");
    expect(t.out()).toContain("]1337;File=inline=1;");
  });

  it("--once exits 1 on end, on a fatal error and on timeout", async () => {
    let b = await stubBridge({
      live: (res) => {
        sse(res);
        send(res, "end", { reason: "timeout" });
      },
    });
    let t = cmdIO(b.port);
    expect(await watchCommand([], { once: true, format: "text" }, t.io)).toBe(1);
    expect(t.err()).toMatch(/ended \(timeout\) before a frame/);
    server!.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));

    b = await stubBridge({
      live: (res) => {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: { code: "PERMISSION_DENIED", message: "Live view is off.", hint: "Run `tabagent config live.enabled on`." } }));
      },
    });
    t = cmdIO(b.port);
    expect(await watchCommand([], { once: true, format: "text" }, t.io)).toBe(1);
    expect(t.err()).toBe("PERMISSION_DENIED: Live view is off.\nRun `tabagent config live.enabled on`.\n");
    server!.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));

    b = await stubBridge({
      live: (res) => {
        sse(res);
        send(res, "status", { state: "no-tab" });
      },
    });
    t = cmdIO(b.port, { onceTimeoutMs: 100 });
    expect(await watchCommand([], { once: true, format: "kitty" }, t.io)).toBe(1);
    expect(t.err()).toMatch(/No frame within 0 s \(last status: no tab yet\)/);
  });

  it("--once keeps waiting through disconnects", async () => {
    const b = await stubBridge({
      live: (res, n) => {
        sse(res);
        if (n === 1) res.end();
        else send(res, "frame", frame());
      },
    });
    const t = cmdIO(b.port);
    expect(await watchCommand([], { once: true, format: "text" }, t.io)).toBe(0);
    expect(b.opens).toHaveLength(2);
    expect(t.out()).toContain("Example");
  });

  it("piped (no terminal): logs one line per page, step and status, and exits 0 when the session ends", async () => {
    const b = await stubBridge({
      live: (res, n) => {
        sse(res);
        if (n === 1) return void res.end();
        send(res, "status", { state: "live" });
        send(res, "frame", frame());
        send(res, "frame", frame({ seq: 2 }));
        send(res, "step", { seq: 3, ts: 1, tool: "act.type", action: "type", outcome: "error", errorCode: "REF_STALE" });
        send(res, "end", { reason: "session-ended" });
      },
    });
    const t = cmdIO(b.port, { now: () => Date.UTC(2026, 0, 1, 12, 0, 0) });
    expect(await watchCommand([], {}, t.io)).toBe(0);
    const lines = t.out().trim().split("\n");
    expect(lines[0]).toMatch(/^\[12:00:00\] disconnected \(the live stream closed\); retrying in/);
    expect(lines.slice(1)).toEqual([
      "[12:00:00] status live",
      "[12:00:00] page https://example.com/a  Example",
      "[12:00:00] step act.type type → error REF_STALE",
      "[12:00:00] ended (session-ended)",
    ]);
  });

  it("piped: a fatal error exits 1 and a signal stops it", async () => {
    let b = await stubBridge({
      live: (res) => {
        res.writeHead(429, { "content-type": "application/json" });
        res.end('{"ok":false,"error":{"code":"RATE_LIMITED","message":"too many viewers"}}');
      },
    });
    let stopper: (() => void) | null = null;
    let t = cmdIO(b.port, { onSignal: (cb) => ((stopper = cb), () => (stopper = null)) });
    const p = watchCommand([], { format: "text" }, t.io);
    await until(() => b.opens.length >= 2);
    stopper!();
    expect(await p).toBe(0);
    expect(t.out()).toMatch(/RATE_LIMITED: too many viewers/);
    expect(stopper).toBeNull();
    server!.closeAllConnections();
    await new Promise<void>((r) => server!.close(() => r()));

    b = await stubBridge({
      live: (res) => {
        res.writeHead(501, { "content-type": "application/json" });
        res.end('{"ok":false,"error":{"code":"UNSUPPORTED","message":"update the extension"}}');
      },
    });
    t = cmdIO(b.port);
    expect(await watchCommand([], {}, t.io)).toBe(1);
    expect(t.err()).toBe("UNSUPPORTED: update the extension\n");
  });

  describe("interactive", () => {
    function tty(over: { env?: Record<string, string>; probeReply?: string } = {}) {
      const dataCbs = new Set<(d: string) => void>();
      const resizeCbs = new Set<() => void>();
      const raw: boolean[] = [];
      const written: string[] = [];
      const files: [string, Buffer][] = [];
      const stdin = {
        isTTY: true,
        setRawMode: (b: boolean) => void raw.push(b),
        setEncoding: () => {},
        on: (_: "data", cb: (d: string | Buffer) => void) => void dataCbs.add(cb as (d: string) => void),
        off: (_: "data", cb: (d: string | Buffer) => void) => void dataCbs.delete(cb as (d: string) => void),
        resume: () => {},
        pause: () => {},
      };
      const stdout = {
        isTTY: true,
        columns: 100,
        rows: 30,
        write: (s: string) => {
          written.push(s);
          if (s.includes("a=q") && over.probeReply !== undefined) setTimeout(() => dataCbs.forEach((cb) => cb(over.probeReply!)), 1);
        },
        on: (_: "resize", cb: () => void) => void resizeCbs.add(cb),
        off: (_: "resize", cb: () => void) => void resizeCbs.delete(cb),
      };
      return {
        stdin,
        stdout,
        raw,
        files,
        type: (s: string) => dataCbs.forEach((cb) => cb(s)),
        resize: () => resizeCbs.forEach((cb) => cb()),
        written: () => written.join(""),
        listeners: () => dataCbs.size + resizeCbs.size,
      };
    }

    it("probes the terminal, draws frames as kitty images, labels the session, saves with s, quits with q and restores", async () => {
      let res: ServerResponse | null = null;
      const b = await stubBridge({
        live: (r) => {
          res = r;
          sse(r);
          send(r, "frame", frame());
        },
        sessions: [{ sessionId: "s1", label: "claude", rename: "Shopping", runLabel: "Groceries", lastActedAt: 1 }],
      });
      const term = tty({ probeReply: `${ESC}_Gi=1;OK${ESC}\\${ESC}[6;20;10t${ESC}[?62c` });
      const t = cmdIO(b.port, { stdin: term.stdin, stdout: term.stdout, writeFile: (p, bytes) => void term.files.push([p, bytes]), now: () => Date.UTC(2026, 11, 1, 18, 30, 0, 5) });
      const p = watchCommand([], {}, t.io);
      await until(() => term.written().includes("\x1b_Ga=T"));
      await until(() => term.written().includes("Shopping · Groceries"));
      expect(b.opens[0].url).toBe("/v1/live?follow=active&format=png");
      expect(term.written()).toContain(ENTER_SCREEN);
      // Cell size from the probe (10×20 px): 1280×720 in 100×28 cells → 100×28.
      expect(term.written()).toContain("c=100,r=28");
      term.type("s");
      expect(term.files[0][0]).toBe("/tmp/x/tabagent-frame-2026-12-01T18-30-00-005Z.png");
      expect(term.written()).toContain("saved ./tabagent-frame-2026-12-01T18-30-00-005Z.png");
      send(res!, "status", { state: "live", reason: "switched", sessionId: "s1" });
      term.resize();
      term.type("q");
      expect(await p).toBe(0);
      expect(term.written().endsWith(kittyDelete() + LEAVE_SCREEN)).toBe(true);
      expect(term.raw.at(-1)).toBe(false);
      expect(term.listeners()).toBe(0);
    });

    it("falls back to text when the terminal does not answer, and reports a fatal error after restoring the screen", async () => {
      const b = await stubBridge({
        live: (r) => {
          r.writeHead(403, { "content-type": "application/json" });
          r.end(JSON.stringify({ ok: false, error: { code: "PERMISSION_DENIED", message: "Live view is off.", hint: "Run `tabagent config live.enabled on`." } }));
        },
      });
      const term = tty({ probeReply: `${ESC}[?62c` });
      const t = cmdIO(b.port, { stdin: term.stdin, stdout: term.stdout });
      expect(await watchCommand([], { run: "web:1" }, t.io)).toBe(1);
      expect(b.opens[0].url).toBe("/v1/live?run=web%3A1&format=jpeg");
      expect(term.written()).toContain("run web:1");
      expect(term.written().endsWith(LEAVE_SCREEN)).toBe(true);
      expect(t.err()).toBe("PERMISSION_DENIED: Live view is off.\nRun `tabagent config live.enabled on`.\n");
    });

    it("exits 0 when the watched session ends", async () => {
      const b = await stubBridge({
        live: (r) => {
          sse(r);
          send(r, "end", { reason: "session-ended" });
        },
      });
      const term = tty();
      const t = cmdIO(b.port, { stdin: term.stdin, stdout: term.stdout, env: { TERM_PROGRAM: "iTerm.app" } });
      expect(await watchCommand([], { session: "s9" }, t.io)).toBe(0);
      expect(t.err()).toBe("The live stream ended (session-ended).\n");
    });
  });
});
