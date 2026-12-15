// LV7 drawing: alternate screen, header on line 1, the frame in the middle (sized to the pane, aspect kept),
// the last step on the last line. Keys: q / Ctrl-C quit, p pause, s save. The terminal is an injected writer.
import type { LiveEvent, LiveFrame, LiveStep } from "./stream";
import { clip, fitCells, itermImage, kittyDelete, kittyReplace, type CellBox, type CellPx, type WatchFormat } from "./term";

const ESC = "\x1b";
export const ENTER_SCREEN = `${ESC}[?1049h${ESC}[?25l${ESC}[2J`;
export const LEAVE_SCREEN = `${ESC}[2J${ESC}[?25h${ESC}[?1049l`;
export const KEYS_HINT = "q quit · p pause · s save";

export interface ScreenIO {
  write(s: string): void;
  size(): { cols: number; rows: number };
}

export interface ScreenOpts {
  format: WatchFormat;
  io: ScreenIO;
  cell?: CellPx;
  /** The fps asked for, shown in the header. */
  fps?: number;
  /** What is being watched before the session's name is known ("active session", "run …"). */
  target: string;
  /** `s`: writes the frame and returns the path it used. */
  saveFrame?: (bytes: Buffer, ext: "png" | "jpg") => string;
}

/** A status from `/v1/live` as the header's state text. */
export function stateText(state: string, reason?: string): string {
  switch (state) {
    case "live":
      return reason === "switched" ? "live (switched session)" : "live";
    case "waiting":
      return "waiting for the run's session";
    case "idle":
      return "idle";
    case "no-tab":
      return "no tab yet";
    case "placeholder":
      return reason ? `placeholder (${reason})` : "placeholder";
    case "capture-failed":
      return "capture failed";
    case "offline":
      return "browser offline";
    default:
      return reason ? `${state} (${reason})` : state;
  }
}

export function stepText(s: LiveStep): string {
  return `${s.tool}${s.action ? ` ${s.action}` : ""} → ${s.outcome}${s.errorCode ? ` ${s.errorCode}` : ""}`;
}

export class WatchScreen {
  label?: string;
  runLabel?: string;
  state = "connecting";
  paused = false;
  frame?: LiveFrame;
  step?: LiveStep;
  note?: string;
  private drawnSeq?: number;
  private drawnBox?: CellBox & { col: number };

  constructor(private o: ScreenOpts) {}

  enter(): void {
    this.o.io.write(ENTER_SCREEN);
    this.render(true);
  }

  leave(): void {
    this.o.io.write((this.o.format === "kitty" ? kittyDelete() : "") + LEAVE_SCREEN);
  }

  header(): string {
    const parts = ["TabAgent live", this.label ?? this.o.target];
    if (this.runLabel) parts.push(this.runLabel);
    if (this.frame?.origin) parts.push(`${this.frame.origin}${this.frame.path ?? ""}`);
    if (this.o.fps !== undefined) parts.push(`${this.o.fps} fps`);
    parts.push(this.paused ? "paused" : this.state);
    return parts.join(" · ");
  }

  caption(): string {
    return this.note ?? (this.step ? `last: ${stepText(this.step)}` : "no steps yet");
  }

  /** Apply one stream event and redraw what changed. */
  handle(e: LiveEvent): void {
    switch (e.type) {
      case "connected":
        this.state = "connected";
        break;
      case "frame":
        this.frame = e.frame;
        this.state = "live";
        if (this.o.format === "kitty" && e.frame.format !== "png") this.note = "the browser sent JPEG only; update the TabAgent extension for kitty images";
        break;
      case "unchanged":
        this.state = "live";
        break;
      case "step":
        this.step = e.step;
        this.note = undefined;
        break;
      case "status":
        this.state = stateText(e.status.state, e.status.reason);
        break;
      case "disconnected":
        this.state = `reconnecting in ${Math.max(1, Math.round(e.retryInMs / 1000))}s`;
        this.note = e.error ? `disconnected: ${e.error}` : this.note;
        break;
      case "end":
        this.state = `ended (${e.reason})`;
        break;
      case "fatal":
        this.state = e.code;
        break;
    }
    this.render(false);
  }

  /** Keys from stdin in raw mode. Returns "quit" for q / Ctrl-C / Ctrl-D. Escape sequences are ignored. */
  key(s: string): "quit" | undefined {
    if (s.startsWith(ESC)) return undefined;
    for (const ch of s) {
      if (ch === "q" || ch === "Q" || ch === "\x03" || ch === "\x04") return "quit";
      if (ch === "p" || ch === "P") {
        this.paused = !this.paused;
        if (!this.paused) this.drawnSeq = undefined;
        this.render(false);
      } else if (ch === "s" || ch === "S") {
        this.save();
        this.render(false);
      }
    }
    return undefined;
  }

  save(): void {
    const f = this.frame;
    if (!f) {
      this.note = "no frame to save yet";
      return;
    }
    if (!this.o.saveFrame) return;
    try {
      const path = this.o.saveFrame(Buffer.from(f.data, "base64"), f.format === "png" ? "png" : "jpg");
      this.note = `saved ${path}`;
    } catch (e) {
      this.note = `could not save: ${(e as Error).message}`;
    }
  }

  /** Redraw. `full` clears the screen first (start, SIGWINCH). */
  render(full: boolean): void {
    const { cols, rows } = this.o.io.size();
    let out = "";
    if (full) {
      out += `${ESC}[2J` + (this.o.format === "kitty" ? kittyDelete() : "");
      this.drawnBox = undefined;
      this.drawnSeq = undefined;
    }
    out += `${ESC}[1;1H${ESC}[2K${ESC}[7m${clip(this.header(), cols).padEnd(cols)}${ESC}[0m`;
    if (this.frame && !this.paused && this.frame.seq !== this.drawnSeq) out += this.body(this.frame, cols, rows);
    const cap = this.caption();
    const gap = cols - [...cap].length - [...KEYS_HINT].length;
    const line = gap >= 3 ? `${cap}${" ".repeat(gap)}${KEYS_HINT}` : clip(cap, cols);
    out += `${ESC}[${Math.max(2, rows)};1H${ESC}[2K${line}`;
    this.o.io.write(out);
  }

  private clearBody(rows: number): string {
    let s = "";
    for (let r = 2; r < rows; r++) s += `${ESC}[${r};1H${ESC}[2K`;
    return s;
  }

  private body(f: LiveFrame, cols: number, rows: number): string {
    const area = { cols, rows: Math.max(1, rows - 2) };
    if (this.o.format === "text") {
      this.drawnSeq = f.seq;
      const lines = [f.title || "(no title)", `${f.origin}${f.path ?? ""}`, f.w && f.h ? `frame ${f.w}×${f.h}` : "frame"];
      return this.clearBody(rows) + lines.slice(0, area.rows).map((l, i) => `${ESC}[${i + 2};1H${clip(l, cols)}`).join("");
    }
    if (this.o.format === "kitty" && f.format !== "png") return "";
    const box = fitCells({ w: f.w, h: f.h }, area, this.o.cell);
    const col = 1 + Math.floor((cols - box.cols) / 2);
    let out = "";
    const prev = this.drawnBox;
    if (!prev || prev.cols !== box.cols || prev.rows !== box.rows || prev.col !== col) out += this.clearBody(rows);
    out += `${ESC}[2;${col}H` + (this.o.format === "kitty" ? kittyReplace(f.data, box) : itermImage(f.data, box));
    this.drawnBox = { ...box, col };
    this.drawnSeq = f.seq;
    return out;
  }
}
