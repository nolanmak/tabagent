// LV7: `tabagent watch`. Wires the live stream to the screen (interactive), to stdout once (`--once`), or to a
// line log (stdout is not a terminal). Every process-level thing (stdin, stdout, signals, files) is injected.
import { join } from "node:path";
import type { Flags } from "../args";
import { WatchScreen, stateText, stepText } from "./screen";
import { LIVE_SESSIONS_PATH, LiveStream, parseLiveSessions, WATCH_CLIENT, type LiveEvent, type LiveFrame, type LiveQuery, type LiveSessionRow } from "./stream";
import { detectFormat, fitCells, itermImage, kittyImage, probeTerminal, WATCH_FORMATS, type CellPx, type WatchFormat } from "./term";

export const ONCE_TIMEOUT_MS = 30_000;
export const MAX_FPS = 5;

export interface WatchStdin {
  isTTY?: boolean;
  setRawMode?(raw: boolean): unknown;
  setEncoding?(enc: BufferEncoding): unknown;
  on(ev: "data", cb: (d: string | Buffer) => void): unknown;
  off(ev: "data", cb: (d: string | Buffer) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}
export interface WatchStdout {
  write(s: string): unknown;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  on?(ev: "resize", cb: () => void): unknown;
  off?(ev: "resize", cb: () => void): unknown;
}

export interface WatchIO {
  port: number;
  token: string;
  env: Record<string, string | undefined>;
  cwd: string;
  stdout: WatchStdout;
  stderr: { write(s: string): unknown };
  stdin?: WatchStdin;
  fetch?: typeof fetch;
  /** Subscribe to SIGINT/SIGTERM/SIGHUP; returns the unsubscribe. */
  onSignal?: (cb: () => void) => () => void;
  writeFile?: (path: string, bytes: Buffer) => void;
  now?: () => number;
  onceTimeoutMs?: number;
  /** Tests: reconnect delays. */
  backoff?: { minMs: number; maxMs: number };
}

export const WATCH_USAGE = "Usage: tabagent watch [--session <id> | --run <id>] [--format kitty|iterm|text] [--fps n] [--once] | --list [--json]";

interface Opts {
  query: LiveQuery;
  flagFormat?: WatchFormat;
  once: boolean;
  list: boolean;
  json: boolean;
}

/** Flags → options, or a usage error. */
export function parseWatchFlags(pos: string[], f: Flags): Opts | { error: string } {
  if (pos.length) return { error: `Unexpected argument "${pos[0]}". ${WATCH_USAGE}` };
  const str = (k: string) => (typeof f[k] === "string" ? (f[k] as string) : f[k] === true ? "" : undefined);
  const session = str("session");
  const run = str("run");
  if (session === "" || run === "") return { error: `--${session === "" ? "session" : "run"} needs an id. ${WATCH_USAGE}` };
  if (session && run) return { error: "Use --session or --run, not both." };
  const format = str("format");
  if (format !== undefined && !WATCH_FORMATS.includes(format as WatchFormat)) return { error: `--format must be one of ${WATCH_FORMATS.join(", ")}.` };
  let fps: number | undefined;
  if (f.fps !== undefined) {
    fps = Number(f.fps);
    if (typeof f.fps !== "string" || !Number.isFinite(fps) || fps <= 0 || fps > MAX_FPS) return { error: `--fps must be a number above 0 and at most ${MAX_FPS}.` };
  }
  return {
    query: { ...(session ? { session } : run ? { run } : {}), ...(fps !== undefined ? { fps } : {}) },
    ...(format ? { flagFormat: format as WatchFormat } : {}),
    once: f.once === true,
    list: f.list === true,
    json: f.json === true,
  };
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86_400)}d ago`;
}

/** `--list` as a table, newest first. */
export function listLines(rows: LiveSessionRow[], now: number): string[] {
  if (!rows.length) return ["No sessions you can watch. Agent sessions appear here once they have used TabAgent."];
  const sorted = [...rows].sort((a, b) => (b.lastActedAt ?? 0) - (a.lastActedAt ?? 0));
  const cells = sorted.map((r) => [r.sessionId, r.rename || r.label || "", r.runLabel || r.runId || "", r.lastActedAt ? ago(now - r.lastActedAt) : "never", String(r.viewers ?? 0)]);
  const head = ["SESSION", "NAME", "RUN", "LAST ACTED", "VIEWERS"];
  const widths = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
  const fmt = (c: string[]) => c.map((x, i) => x.padEnd(widths[i])).join("  ").trimEnd();
  return [fmt(head), ...cells.map(fmt), "", "Watch one with `tabagent watch --session <SESSION>`; with no flag, `tabagent watch` follows the active one."];
}

/** Which listed session a stream is showing, for the header. */
export function pickSession(rows: LiveSessionRow[], q: LiveQuery, sessionId?: string): LiveSessionRow | undefined {
  const id = sessionId ?? q.session;
  if (id) return rows.find((r) => r.sessionId === id);
  const pool = q.run ? rows.filter((r) => r.runId === q.run) : rows;
  return [...pool].sort((a, b) => (b.lastActedAt ?? 0) - (a.lastActedAt ?? 0))[0];
}

function errorLines(code: string, message: string, hint?: string): string {
  return `${code}: ${message}\n${hint ? `${hint}\n` : ""}`;
}

/** The escape sequence (or text line) `--once` prints for a frame. */
export function onceOutput(format: WatchFormat, frame: LiveFrame, size: { cols: number; rows: number }, cell?: CellPx): string {
  if (format === "text") return `${frame.origin}${frame.path}${frame.title ? `  ${frame.title}` : ""}${frame.w && frame.h ? `  (${frame.w}×${frame.h})` : ""}\n`;
  const box = fitCells({ w: frame.w, h: frame.h }, { cols: size.cols, rows: Math.max(1, size.rows - 2) }, cell);
  return (format === "kitty" ? kittyImage(frame.data, box) : itermImage(frame.data, box)) + "\n";
}

export async function watchCommand(pos: string[], f: Flags, io: WatchIO): Promise<number> {
  const opts = parseWatchFlags(pos, f);
  if ("error" in opts) {
    io.stderr.write(opts.error + "\n");
    return 2;
  }
  const base = `http://127.0.0.1:${io.port}`;
  const doFetch = io.fetch ?? fetch;
  const now = io.now ?? Date.now;
  const fetchSessions = async (): Promise<LiveSessionRow[]> => {
    const r = await doFetch(base + LIVE_SESSIONS_PATH, { headers: { authorization: `Bearer ${io.token}`, "x-tabagent-client": WATCH_CLIENT } });
    return parseLiveSessions(await r.json().catch(() => null));
  };

  if (opts.list) {
    let rows: LiveSessionRow[];
    try {
      rows = await fetchSessions();
    } catch (e) {
      io.stderr.write(`${(e as Error).message}\n${(e as { hint?: string }).hint ? `${(e as { hint?: string }).hint}\n` : ""}`);
      return 1;
    }
    io.stdout.write((opts.json ? JSON.stringify(rows, null, 2) : listLines(rows, now()).join("\n")) + "\n");
    return 0;
  }

  const interactive = !!(io.stdout.isTTY && io.stdin?.isTTY && io.stdin.setRawMode);
  const stdin = io.stdin;
  const probe =
    interactive && stdin
      ? () => {
          stdin.setRawMode!(true);
          stdin.setEncoding?.("utf8");
          stdin.resume();
          return probeTerminal({
            write: (s) => void io.stdout.write(s),
            onData: (cb) => {
              const h = (d: string | Buffer) => cb(String(d));
              stdin.on("data", h);
              return () => void stdin.off("data", h);
            },
          }).finally(() => {
            stdin.setRawMode!(false);
            stdin.pause();
          });
        }
      : undefined;
  const { format, cell } = await detectFormat({ flag: opts.flagFormat, env: io.env, probe });
  const query: LiveQuery = { ...opts.query, format: format === "kitty" ? "png" : "jpeg" };
  const size = () => ({
    cols: io.stdout.columns || Number(io.env.COLUMNS) || 80,
    rows: io.stdout.rows || Number(io.env.LINES) || 24,
  });

  let code = 0;
  let handler: (e: LiveEvent) => void = () => {};
  const stream = new LiveStream({ base, token: io.token, query, fetch: io.fetch, backoff: io.backoff, onEvent: (e) => handler(e) });

  if (opts.once) {
    let last = "connecting";
    handler = (e) => {
      if (e.type === "frame") {
        if (format === "kitty" && e.frame.format !== "png") {
          last = "the browser sent JPEG only (update the TabAgent extension)";
          return;
        }
        io.stdout.write(onceOutput(format, e.frame, size(), cell));
        code = 0;
        stream.stop();
      } else if (e.type === "status") last = stateText(e.status.state, e.status.reason);
      else if (e.type === "disconnected") last = `disconnected (${e.error})`;
      else if (e.type === "end") {
        io.stderr.write(`The live stream ended (${e.reason}) before a frame arrived.\n`);
        code = 1;
      } else if (e.type === "fatal") {
        io.stderr.write(errorLines(e.code, e.message, e.hint));
        code = 1;
      }
    };
    code = 1;
    const timer = setTimeout(() => {
      io.stderr.write(`No frame within ${Math.round((io.onceTimeoutMs ?? ONCE_TIMEOUT_MS) / 1000)} s (last status: ${last}).\n`);
      code = 1;
      stream.stop();
    }, io.onceTimeoutMs ?? ONCE_TIMEOUT_MS);
    await stream.run();
    clearTimeout(timer);
    return code;
  }

  if (!interactive) {
    // Not a terminal: one line per event that matters.
    let page = "";
    const line = (s: string) => io.stdout.write(`[${new Date(now()).toISOString().slice(11, 19)}] ${s}\n`);
    handler = (e) => {
      if (e.type === "frame") {
        const p = `${e.frame.origin}${e.frame.path}${e.frame.title ? `  ${e.frame.title}` : ""}`;
        if (p !== page) line(`page ${(page = p)}`);
      } else if (e.type === "step") line(`step ${stepText(e.step)}`);
      else if (e.type === "status") line(`status ${stateText(e.status.state, e.status.reason)}`);
      else if (e.type === "disconnected") line(`disconnected (${e.error}); retrying in ${Math.round(e.retryInMs / 100) / 10}s`);
      else if (e.type === "end") {
        line(`ended (${e.reason})`);
        code = e.reason === "session-ended" ? 0 : 1;
      } else if (e.type === "fatal") {
        io.stderr.write(errorLines(e.code, e.message, e.hint));
        code = 1;
      }
    };
    const off = io.onSignal?.(() => stream.stop());
    await stream.run();
    off?.();
    return code;
  }

  // Interactive.
  const target = opts.query.session ? `session ${opts.query.session}` : opts.query.run ? `run ${opts.query.run}` : "active session";
  const screen = new WatchScreen({
    format,
    cell,
    fps: opts.query.fps,
    target,
    io: { write: (s) => void io.stdout.write(s), size },
    saveFrame: (bytes, ext) => {
      const name = `tabagent-frame-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.${ext}`;
      (io.writeFile ?? (() => {}))(join(io.cwd, name), bytes);
      return `./${name}`;
    },
  });
  const label = (sessionId?: string) =>
    void fetchSessions()
      .then((rows) => {
        const r = pickSession(rows, opts.query, sessionId);
        if (!r) return;
        screen.label = r.rename || r.label || r.sessionId;
        screen.runLabel = r.runLabel || r.runId;
        screen.render(false);
      })
      .catch(() => {});
  let message = "";
  handler = (e) => {
    screen.handle(e);
    if (e.type === "connected") label();
    else if (e.type === "status" && (e.status.sessionId || e.status.reason === "switched")) label(e.status.sessionId);
    else if (e.type === "end") {
      message = `The live stream ended (${e.reason}).\n`;
      code = e.reason === "session-ended" ? 0 : 1;
    } else if (e.type === "fatal") {
      message = errorLines(e.code, e.message, e.hint);
      code = 1;
    }
  };
  const onKey = (d: string | Buffer) => {
    if (screen.key(String(d)) === "quit") stream.stop();
  };
  const onResize = () => screen.render(true);
  stdin!.setRawMode!(true);
  stdin!.setEncoding?.("utf8");
  stdin!.on("data", onKey);
  stdin!.resume();
  io.stdout.on?.("resize", onResize);
  const offSignal = io.onSignal?.(() => stream.stop());
  screen.enter();
  try {
    await stream.run();
  } finally {
    screen.leave();
    io.stdout.off?.("resize", onResize);
    stdin!.off("data", onKey);
    stdin!.setRawMode!(false);
    stdin!.pause();
    offSignal?.();
  }
  if (message) io.stderr.write(message);
  return code;
}
