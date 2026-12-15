// LV7: the terminal side of `tabagent watch`. Image escape sequences (kitty graphics protocol, iTerm2 inline
// images), cell sizing, and terminal detection. Written by hand: no npm dependency. Pure, except `probeTerminal`,
// which talks to the terminal through an injected IO.

export type WatchFormat = "kitty" | "iterm" | "text";
export const WATCH_FORMATS: readonly WatchFormat[] = ["kitty", "iterm", "text"];

/** Kitty sends base64 payloads in chunks of at most 4096 bytes. */
export const KITTY_CHUNK = 4096;
/** The one image id `tabagent watch` uses, so each frame replaces the last and terminal memory stays flat. */
export const KITTY_IMAGE_ID = 1;

const ESC = "\x1b";
const ST = `${ESC}\\`;

export interface CellBox {
  cols: number;
  rows: number;
}

/** Delete the placements of image `id` (`a=d,d=i`). `q=2` keeps the terminal from answering on stdin. */
export function kittyDelete(id = KITTY_IMAGE_ID): string {
  return `${ESC}_Ga=d,d=i,i=${id},q=2${ST}`;
}

/**
 * Transmit and display a PNG (`a=T,f=100`) as image `id`, scaled to `cols`×`rows` cells. The base64 payload goes
 * in 4096-byte chunks: the first carries the keys, the rest only `m` (1 = more follow, 0 = last). `C=1` leaves the
 * cursor where it was; `q=2` suppresses the terminal's OK/error replies.
 */
export function kittyImage(pngBase64: string, box: CellBox, id = KITTY_IMAGE_ID): string {
  const chunks: string[] = [];
  for (let i = 0; i < pngBase64.length; i += KITTY_CHUNK) chunks.push(pngBase64.slice(i, i + KITTY_CHUNK));
  if (!chunks.length) chunks.push("");
  return chunks
    .map((c, i) => {
      const m = i < chunks.length - 1 ? 1 : 0;
      const keys = i === 0 ? `a=T,f=100,i=${id},c=${box.cols},r=${box.rows},C=1,q=2,m=${m}` : `m=${m}`;
      return `${ESC}_G${keys};${c}${ST}`;
    })
    .join("");
}

/** Replace the previous frame: delete image `id`'s placement, then transmit the new one under the same id. */
export function kittyReplace(pngBase64: string, box: CellBox, id = KITTY_IMAGE_ID): string {
  return kittyDelete(id) + kittyImage(pngBase64, box, id);
}

/** Decoded byte length of a base64 string, without decoding it. */
export function base64Bytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad);
}

/** iTerm2 inline image (OSC 1337), `width`/`height` in cells, aspect ratio kept. */
export function itermImage(base64: string, box: CellBox): string {
  return `${ESC}]1337;File=inline=1;size=${base64Bytes(base64)};width=${box.cols};height=${box.rows};preserveAspectRatio=1:${base64}\x07`;
}

/** A terminal cell's size in pixels. Without an answer from the terminal, cells are taken as twice as tall as wide. */
export interface CellPx {
  w: number;
  h: number;
}
export const DEFAULT_CELL: CellPx = { w: 1, h: 2 };

/** The largest cell box inside `max` that keeps the image's aspect ratio. */
export function fitCells(img: { w: number; h: number }, max: CellBox, cell: CellPx = DEFAULT_CELL): CellBox {
  const maxCols = Math.max(1, Math.floor(max.cols));
  const maxRows = Math.max(1, Math.floor(max.rows));
  if (!(img.w > 0) || !(img.h > 0)) return { cols: maxCols, rows: maxRows };
  // Rows needed per column of image width.
  const ratio = (img.h / img.w) * (cell.w / cell.h);
  let cols = maxCols;
  let rows = Math.round(cols * ratio);
  if (rows > maxRows) {
    rows = maxRows;
    cols = Math.round(rows / ratio);
  }
  return { cols: Math.min(maxCols, Math.max(1, cols)), rows: Math.min(maxRows, Math.max(1, rows)) };
}

/**
 * Detection from the environment alone. Kitty graphics for Ghostty, kitty and WezTerm; iTerm2 inline images for
 * iTerm2. `undefined` means "ask the terminal". Inside tmux or screen the outer terminal's variables are stale and
 * the multiplexer would swallow the images, so nothing is assumed there.
 */
export function formatFromEnv(env: Record<string, string | undefined>): WatchFormat | undefined {
  if (env.TMUX || env.STY) return undefined;
  const tp = env.TERM_PROGRAM ?? "";
  const term = env.TERM ?? "";
  if (/^ghostty$/i.test(tp) || term === "xterm-ghostty" || term === "xterm-kitty" || env.KITTY_WINDOW_ID || tp === "WezTerm") return "kitty";
  if (tp === "iTerm.app" || env.LC_TERMINAL === "iTerm2") return "iterm";
  return undefined;
}

/** Sent to the terminal: a kitty graphics query, a cell-size report request (`CSI 16 t`) and DA1 as a sentinel. */
export const PROBE_QUERY = `${ESC}_Gi=${KITTY_IMAGE_ID},s=1,v=1,a=q,t=d,f=24;AAAA${ST}${ESC}[16t${ESC}[c`;
export const PROBE_TIMEOUT_MS = 200;

export interface ProbeResult {
  kitty: boolean;
  cell?: CellPx;
  /** DA1 answered: every earlier reply has arrived, so there is no need to wait out the timeout. */
  done: boolean;
}

/** Parse what the terminal answered to `PROBE_QUERY` so far. Terminals answer in order, DA1 last. */
export function parseProbeReply(buf: string): ProbeResult {
  const kitty = new RegExp(`${ESC}_Gi=${KITTY_IMAGE_ID};OK${ESC}\\\\`).test(buf);
  const m = /\x1b\[6;(\d+);(\d+)t/.exec(buf);
  const h = m ? Number(m[1]) : 0;
  const w = m ? Number(m[2]) : 0;
  const done = /\x1b\[\?[\d;]*c/.test(buf);
  return { kitty, ...(h > 0 && w > 0 ? { cell: { w, h } } : {}), done };
}

export interface ProbeIO {
  write(s: string): void;
  /** Subscribe to stdin bytes (already in raw mode); returns the unsubscribe. */
  onData(cb: (s: string) => void): () => void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (t: unknown) => void;
}

/** Ask the terminal whether it speaks the kitty graphics protocol and how big a cell is. Waits at most `timeoutMs`. */
export function probeTerminal(io: ProbeIO, timeoutMs = PROBE_TIMEOUT_MS): Promise<ProbeResult> {
  const st = io.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
  const ct = io.clearTimeout ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  return new Promise((resolve) => {
    let buf = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      off();
      ct(timer);
      resolve(parseProbeReply(buf));
    };
    const off = io.onData((s) => {
      buf += s;
      if (parseProbeReply(buf).done) finish();
    });
    const timer = st(finish, timeoutMs);
    io.write(PROBE_QUERY);
  });
}

/**
 * LV7 detection order: `--format`, then the environment, then the kitty query (only on an interactive terminal),
 * else text. Kitty also needs the cell size, so the probe runs for kitty from the environment too.
 */
export async function detectFormat(o: { flag?: WatchFormat; env: Record<string, string | undefined>; probe?: () => Promise<ProbeResult> }): Promise<{ format: WatchFormat; cell?: CellPx }> {
  const fromEnv = o.flag ?? formatFromEnv(o.env);
  if (fromEnv === "text" || fromEnv === "iterm") return { format: fromEnv };
  if (!o.probe) return { format: fromEnv ?? "text" };
  const r = await o.probe().catch(() => ({ kitty: false, done: false }) as ProbeResult);
  return { format: fromEnv ?? (r.kitty ? "kitty" : "text"), ...(r.cell ? { cell: r.cell } : {}) };
}

/** Cut `s` to `n` columns (counting code points; captions are plain text). */
export function clip(s: string, n: number): string {
  const cps = [...s];
  if (cps.length <= n) return s;
  return n <= 1 ? cps.slice(0, Math.max(0, n)).join("") : cps.slice(0, n - 1).join("") + "…";
}
