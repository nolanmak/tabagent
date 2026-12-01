import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Flags } from "../args";
import type { RestOpts } from "../client";
import type { SseEvent } from "../inbox-client";
import { liveSessions, watchStream, type LiveSession } from "./stream";
import { deleteKittyImage, detectFormat, encodeIterm, encodeKitty, imageCells, probeKitty, terminalText, type LiveFrame, type WatchFormat } from "./terminal";

export const WATCH_USAGE = "tabagent watch [--session <id> | --run <id>] [--format kitty|iterm|text] [--fps n] [--once] | --list";

interface WatchOptions {
  session?: string;
  run?: string;
  format?: WatchFormat;
  fps?: string;
  once: boolean;
  list: boolean;
}

export function watchOptions(pos: string[], flags: Flags): WatchOptions {
  const { session, run, format, fps, once, list, port } = flags;
  const invalidValue = [session, run, format, fps, port].some((value) => value !== undefined && (typeof value !== "string" || !value.trim()));
  const invalidSwitch = [once, list].some((value) => value !== undefined && value !== true);
  if (pos.length || invalidValue || invalidSwitch || (session && run) ||
      Object.keys(flags).some((key) => !["session", "run", "format", "fps", "once", "list", "port"].includes(key))) {
    throw new Error(`Usage: ${WATCH_USAGE}`);
  }
  if (format !== undefined && format !== "kitty" && format !== "iterm" && format !== "text") {
    throw new Error("--format must be kitty, iterm, or text");
  }
  if (typeof fps === "string" && (!Number.isFinite(Number(fps)) || Number(fps) <= 0 || Number(fps) > 5)) {
    throw new Error("--fps must be greater than 0 and at most 5");
  }
  return {
    session: typeof session === "string" ? session : undefined,
    run: typeof run === "string" ? run : undefined,
    format,
    fps: typeof fps === "string" ? fps : undefined,
    once: once === true,
    list: list === true,
  };
}

function sessionLabel(session: LiveSession): string {
  return [session.rename || session.label, session.runLabel].map(terminalText).filter(Boolean).join(" · ");
}

function isFrame(value: Partial<LiveFrame>, expected: LiveFrame["format"]): value is LiveFrame {
  return value.format === expected && Number.isSafeInteger(value.ts) && Number.isFinite(value.w) && Number.isFinite(value.h) &&
    (value.w ?? 0) > 0 && (value.h ?? 0) > 0 && typeof value.data === "string" &&
    value.data.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value.data);
}

async function saveFrame(frame: LiveFrame, signal: AbortSignal): Promise<string> {
  const path = `tabagent-frame-${frame.ts}.png`;
  let data = Buffer.from(frame.data, "base64");
  if (frame.format === "jpeg") {
    const dir = await mkdtemp(join(tmpdir(), "tabagent-frame-"));
    try {
      const source = join(dir, "frame.jpg");
      const target = join(dir, "frame.png");
      await writeFile(source, data, { mode: 0o600, signal });
      const run = promisify(execFile);
      try {
        if (process.platform === "darwin") await run("/usr/bin/sips", ["-s", "format", "png", source, "--out", target], { signal });
        else await run("convert", [source, target], { signal });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Saving JPEG as PNG requires ImageMagick (convert)");
        throw error;
      }
      data = await readFile(target, { signal });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  signal.throwIfAborted();
  await writeFile(path, data, { mode: 0o600, flag: "wx" });
  return path;
}

export async function watchCommand(opts: RestOpts, settings: WatchOptions): Promise<void> {
  const { stdin, stdout, stderr } = process;
  if (settings.list) {
    const sessions = await liveSessions(opts, AbortSignal.timeout(5000));
    for (const session of sessions) stdout.write(`${terminalText(session.sessionId)}\t${sessionLabel(session)}\n`);
    return;
  }

  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  const interactive = Boolean(stdout.isTTY && !settings.once);
  const raw = stdin.isTTY && (interactive || (!settings.format && stdout.isTTY && stderr.isTTY));
  const wasRaw = stdin.isRaw;
  const write = (value: string) => stdout.write(value);
  const target = terminalText(settings.session ?? settings.run ?? "Active session");
  let format: WatchFormat = "text";
  let session: LiveSession | undefined;
  let metadataTimer: NodeJS.Timeout | undefined;
  let entered = false;
  let paused = false;
  let frame: LiveFrame | undefined;
  let displayed: LiveFrame | undefined;
  let drawn: LiveFrame | undefined;
  let step = "";
  let displayedStep = "";
  let state = "Connecting";
  let notice = "";
  let saving: Promise<void> | undefined;
  let forceImage = false;
  let lastFrame: number | undefined;
  let rate: number | undefined;

  function render(redrawImage = false) {
    forceImage ||= redrawImage;
    if (!entered || signal.aborted || stdout.writableNeedDrain) return;
    const cols = stdout.columns || 80;
    const rows = stdout.rows || 24;
    const place = displayed?.origin ? displayed.origin + displayed.path : "";
    const headline = [session ? sessionLabel(session) || target : target, place, rate === undefined ? (settings.fps ? `≤${settings.fps} fps` : "auto fps") : `${rate.toFixed(1)} fps`,
      session?.viewers === undefined ? "" : `${session.viewers} viewers`, paused ? "Paused" : state].filter(Boolean).join(" · ");
    let output = "";
    if (forceImage || drawn !== displayed) {
      if (format === "kitty" && drawn && (!displayed || rows < 3)) output += deleteKittyImage;
      output += "\x1b[H\x1b[2J";
      if (displayed && format !== "text" && rows >= 3) {
        const [width, height] = imageCells(displayed, cols, rows);
        output += "\x1b[2;1H" + (format === "kitty" ? encodeKitty(displayed.data, width, height) : encodeIterm(displayed.data, width, height));
      }
      drawn = displayed;
      forceImage = false;
    }
    write(output + `\x1b[1;1H\x1b[2K${headline.slice(0, Math.max(1, cols - 1))}` +
      (rows > 1 ? `\x1b[${rows};1H\x1b[2K${(notice || displayedStep).slice(0, Math.max(1, cols - 1))}` : ""));
  }

  async function updateMetadata() {
    const rows = await liveSessions(opts, AbortSignal.any([signal, AbortSignal.timeout(2000)])).catch(() => undefined);
    if (signal.aborted) return;
    if (rows) {
      session = rows.filter((row) => settings.session ? row.sessionId === settings.session : !settings.run || row.runId === settings.run)
        .sort((a, b) => (b.lastActedAt ?? 0) - (a.lastActedAt ?? 0))[0];
      render();
    }
    clearTimeout(metadataTimer);
    metadataTimer = setTimeout(() => void updateMetadata(), 2000);
  }

  function onKey(chunk: Buffer) {
    for (const key of chunk.toString()) {
      if (key === "q" || key === "\x03") {
        stop();
        return;
      }
      if (key === "p") {
        paused = !paused;
        if (!paused) {
          displayed = frame;
          displayedStep = step;
        }
        render();
      }
      if (key === "s" && displayed && !saving) {
        saving = saveFrame(displayed, signal).then(
          (path) => { notice = `Saved ${path}`; },
          (error: Error) => { notice = terminalText(error.message); },
        ).finally(() => {
          saving = undefined;
          render();
        });
      }
    }
  }

  const onResize = () => render(true);
  const onDrain = () => render();

  function frameOutput(value: LiveFrame, columns: number, rows: number): string {
    const [width, height] = imageCells(value, columns, rows);
    if (format === "kitty") return encodeKitty(value.data, width, height);
    if (format === "iterm") return encodeIterm(value.data, width, height);
    return [terminalText(value.origin) + terminalText(value.path), terminalText(value.title), settings.once ? step : ""]
      .filter(Boolean).join(" · ") + "\n";
  }

  function onEvent(event: SseEvent): boolean {
    let value;
    try {
      value = JSON.parse(event.data);
    } catch {
      return false;
    }
    if (!value || typeof value !== "object") return false;
    switch (event.event) {
      case "frame":
        if (!isFrame(value, format === "kitty" ? "png" : "jpeg")) return false;
        if (settings.once) {
          write(frameOutput(value, stdout.columns || 80, stdout.rows || 24));
          return true;
        }
        frame = { ...value, origin: terminalText(value.origin), path: terminalText(value.path) };
        if (lastFrame !== undefined && frame.ts > lastFrame) rate = 1000 / (frame.ts - lastFrame);
        lastFrame = frame.ts;
        state = "Live";
        if (!paused) displayed = frame;
        if (!interactive && !stdout.writableNeedDrain) write(frameOutput(frame, 80, 24));
        break;
      case "step":
        step = [value.tool, value.action, value.outcome, value.errorCode].map(terminalText).filter(Boolean).join(" · ");
        notice = "";
        if (!paused) displayedStep = step;
        if (!interactive && !settings.once && format === "text") write(step + "\n");
        break;
      case "status":
        state = [value.state, value.reason].map(terminalText).filter(Boolean).join(" · ");
        if (value.reason === "switched" || ["no-tab", "placeholder", "offline", "waiting", "capture-failed"].includes(value.state)) {
          frame = displayed = undefined;
          rate = lastFrame = undefined;
        }
        if (value.reason === "switched") {
          session = undefined;
          step = displayedStep = "";
        }
        if (!interactive) (settings.once || format !== "text" ? stderr : stdout).write(state + "\n");
        break;
      case "end":
        if (settings.once) throw new Error(`Live view ended before a frame arrived (${terminalText(value.reason)})`);
        if (!interactive) (format === "text" ? stdout : stderr).write(`Live view ended (${terminalText(value.reason)})\n`);
        return true;
      default:
        return false;
    }
    render();
    return false;
  }

  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    if (raw) stdin.setRawMode(true);
    format = settings.format ?? await detectFormat(process.env, Boolean(stdout.isTTY),
      () => raw ? probeKitty(stdin, settings.once ? (value) => stderr.write(value) : write, signal) : Promise.resolve(false));
    if (signal.aborted) return;
    if (raw) stdin.on("data", onKey);
    if (interactive) {
      entered = true;
      write("\x1b[?1049h\x1b[?25l");
      render(true);
      stdout.on("resize", onResize);
      stdout.on("drain", onDrain);
      void updateMetadata();
    }

    const query = new URLSearchParams(settings.session ? { session: settings.session } : settings.run ? { run: settings.run } : { follow: "active" });
    query.set("format", format === "kitty" ? "png" : "jpeg");
    if (settings.fps) query.set("fps", settings.fps);
    await watchStream(opts, query, signal, onEvent, () => {
      state = "Disconnected · reconnecting";
      rate = lastFrame = undefined;
      if (interactive) render();
      else stderr.write(state + "\n");
    });
  } finally {
    stop();
    clearTimeout(metadataTimer);
    stdout.off("resize", onResize);
    stdout.off("drain", onDrain);
    if (raw) {
      stdin.off("data", onKey);
      stdin.setRawMode(wasRaw);
      stdin.pause();
    }
    if (entered) write((format === "kitty" && drawn ? deleteKittyImage : "") + "\x1b[?25h\x1b[?1049l");
    await saving;
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
