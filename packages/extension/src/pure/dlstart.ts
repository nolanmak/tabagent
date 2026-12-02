// downloads.start (#233): which URL to save, under which name, and the order of
// gate -> download -> claim -> wait. Pure: chrome.downloads and the gate are injected.
import { TabAgentError } from "@tabagent/protocol";
import { wireDownload, type DlRecord } from "./dlattr";

const bad = (message: string, hint?: string) => new TabAgentError("BAD_REQUEST", message, hint);
const URL_HINT = "Pass an http(s), data: or blob: URL, or no url to save the tab's current document.";

/** Chrome's own PDF viewer extension; old Chrome versions show it in the tab URL with ?src=. */
const PDF_VIEWER = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/";

/** http, https, data and blob (of an http(s) page) only: never file:, chrome:, javascript: and the like. */
export function checkDownloadUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw bad(`Not an absolute URL: ${url.slice(0, 200)}`, URL_HINT);
  }
  const ok = u.protocol === "http:" || u.protocol === "https:" || u.protocol === "data:" || (u.protocol === "blob:" && /^https?:$/.test(safeProtocol(url.slice(5))));
  if (!ok) throw bad(`downloads.start does not save ${u.protocol} URLs`, URL_HINT);
  return url;
}

function safeProtocol(s: string): string {
  try {
    return new URL(s).protocol;
  } catch {
    return "";
  }
}

const MAX_NAME = 200;

/** A plain basename for chrome.downloads (relative to the Downloads folder): no directories, no reserved characters. */
export function sanitizeFilename(name: string): string {
  const base = String(name).split(/[\\/]/).pop() ?? "";
  let n = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").trim();
  n = n.replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  if (!n) throw bad(`Not a usable file name: "${String(name).slice(0, 100)}"`, "Pass a plain name like report.pdf, without folders.");
  if (n.length > MAX_NAME) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 16 ? n.slice(dot) : "";
    n = n.slice(0, MAX_NAME - ext.length) + ext;
  }
  return n;
}

export interface FrameInfo {
  url: string;
  mimeType?: string;
  main?: boolean;
}

const isPdf = (f: FrameInfo) => f.mimeType === "application/pdf";
const fetchable = (url: string) => /^(https?:|blob:https?:)/i.test(url);

/**
 * The document a tab shows: a PDF open in Chrome's viewer is the tab (or main frame) URL; an HTML page
 * that embeds a PDF gives that PDF's frame; an old-style viewer URL carries it in ?src=.
 */
export function documentUrl(tabUrl: string, frames: FrameInfo[] = []): string {
  if (tabUrl.startsWith(PDF_VIEWER)) {
    const src = safeParam(tabUrl, "src");
    if (src) return src;
  }
  const main = frames.find((f) => f.main);
  if (main && isPdf(main) && fetchable(main.url)) return main.url;
  const embedded = frames.find((f) => !f.main && isPdf(f) && fetchable(f.url));
  if (embedded && !(main && isPdf(main))) return embedded.url;
  return tabUrl;
}

function safeParam(url: string, name: string): string | null {
  try {
    return new URL(url).searchParams.get(name);
  } catch {
    return null;
  }
}

/** The URL whose site policy covers a download: the target, a blob's page, or (data:) the tab itself. */
export function authUrlFor(target: string, tabUrl: string): string {
  if (target.startsWith("data:")) return tabUrl;
  if (target.startsWith("blob:")) return target.slice(5);
  return target;
}

const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};

export interface StartDeps {
  /** The tab's frames (best effort; may throw in lite mode). */
  frames(): Promise<FrameInfo[]>;
  /** Gate another origin than the tab's (the router already asked about the tab's). */
  authorize(url: string): Promise<unknown>;
  download(o: { url: string; filename?: string; saveAs: false; conflictAction: "uniquify" }): Promise<number>;
  /** Attribute the download to the session and its tab. */
  claim(id: number): void;
  /** The download once complete or interrupted, or null if still running after `ms`. */
  wait(id: number, ms: number): Promise<DlRecord | null>;
}

export async function startDownload(input: { url?: string; filename?: string; tabUrl: string }, deps: StartDeps, waitMs: number) {
  let target: string;
  if (input.url) target = checkDownloadUrl(input.url);
  else {
    const frames = await deps.frames().catch(() => [] as FrameInfo[]);
    target = checkDownloadUrl(documentUrl(input.tabUrl, frames));
  }
  const filename = input.filename != null ? sanitizeFilename(input.filename) : undefined;
  const auth = authUrlFor(target, input.tabUrl);
  if (originOf(auth) !== originOf(input.tabUrl)) await deps.authorize(auth);
  const id = await deps.download({ url: target, ...(filename ? { filename } : {}), saveAs: false, conflictAction: "uniquify" });
  deps.claim(id);
  const d = await deps.wait(id, waitMs);
  if (!d) return { id, state: "in_progress" };
  return wireDownload(d);
}

/** For the prompt: the name the file will likely get. */
export function displayName(p: { url?: unknown; filename?: unknown }, tabUrl: string): string {
  if (typeof p.filename === "string" && p.filename) {
    try {
      return sanitizeFilename(p.filename);
    } catch {
      return "a file";
    }
  }
  const src = typeof p.url === "string" && p.url ? p.url : tabUrl;
  if (src.startsWith("data:") || src.startsWith("blob:")) return "a generated file";
  try {
    const last = decodeURIComponent(new URL(src).pathname.split("/").pop() ?? "");
    return last ? sanitizeFilename(last) : "the page";
  } catch {
    return "the page";
  }
}

/** For the prompt: the host the file comes from. */
export function displayHost(p: { url?: unknown }, tabUrl: string): string {
  const src = typeof p.url === "string" && p.url ? authUrlFor(p.url, tabUrl) : tabUrl;
  try {
    return new URL(src).host || src.slice(0, 60);
  } catch {
    return String(src).slice(0, 60);
  }
}
