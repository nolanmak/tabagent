import type { ReadStream } from "node:tty";

export type WatchFormat = "kitty" | "iterm" | "text";
export interface LiveFrame {
  ts: number;
  origin: string;
  path: string;
  title: string;
  w: number;
  h: number;
  format: "png" | "jpeg";
  data: string;
}

const kitty = (params: string, data = "") => `\x1b_G${params}${data ? `;${data}` : ""}\x1b\\`;
export const deleteKittyImage = kitty("a=d,d=I,i=1");
export const kittyQuery = kitty("i=1,a=q,t=d,f=24,s=1,v=1", "AAAA");

export async function detectFormat(
  env: NodeJS.ProcessEnv,
  interactive: boolean,
  probe: () => Promise<boolean>,
): Promise<WatchFormat> {
  if (env.TERM_PROGRAM === "ghostty" || env.TERM === "xterm-kitty" || env.TERM_PROGRAM === "WezTerm") return "kitty";
  if (env.TERM_PROGRAM === "iTerm.app") return "iterm";
  return interactive && await probe() ? "kitty" : "text";
}

export function probeKitty(input: ReadStream, write: (value: string) => void, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let response = "";
    const onAbort = () => finish(false);
    const onData = (chunk: Buffer) => {
      response = (response + chunk.toString()).slice(-1024);
      if (/\x1b_Gi=1;OK\x1b\\/.test(response)) finish(true);
    };
    const finish = (supported: boolean) => {
      clearTimeout(timer);
      input.off("data", onData);
      signal.removeEventListener("abort", onAbort);
      resolve(supported);
    };
    const timer = setTimeout(onAbort, 200);
    input.on("data", onData);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else write(kittyQuery);
  });
}

export function encodeKitty(data: string, cols: number, rows: number): string {
  let result = kitty("a=d,d=i,i=1");
  for (let offset = 0; offset < data.length; offset += 4096) {
    const more = Number(offset + 4096 < data.length);
    const params = offset === 0 ? `a=T,f=100,i=1,q=2,C=1,c=${cols},r=${rows},m=${more}` : `m=${more}`;
    result += kitty(params, data.slice(offset, offset + 4096));
  }
  return result;
}

export function encodeIterm(data: string, cols: number, rows: number): string {
  return `\x1b]1337;File=inline=1;width=${cols};height=${rows};preserveAspectRatio=1:${data}\x07`;
}

/** Fit inside the image area, reserving the first and last rows. Terminal cells are roughly twice as tall as wide. */
export function imageCells(frame: LiveFrame, columns: number, lines: number): [number, number] {
  const aspect = 2 * frame.w / frame.h;
  const rows = Math.max(1, lines - 2);
  return [Math.max(1, Math.min(columns, Math.round(rows * aspect))), Math.max(1, Math.min(rows, Math.round(columns / aspect)))];
}

/** Bridge captions contain page-controlled text. Strip terminal controls, including C1 OSC/CSI. */
export function terminalText(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ") : "";
}
