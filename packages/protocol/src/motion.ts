// #173 Motion recording (docs/specs/session-replay.md RD3, RD4, RD6, RD8): the event format written to
// motion/NNNNNN.jsonl.gz, its limits, and the sanitising rules both ends apply. The recorder (pagelib) runs
// every attribute and text through these before anything leaves the tab; the players (Replay page and the
// standalone replay-player.js) run them again on whatever a recording file says, because a file on disk or
// in S3 is untrusted.
//
// No zod and no other imports: this file is bundled into the page-side recorder and the standalone player.

/** Advertised in welcome by a bridge that stores motion (recording.motion messages). */
export const MOTION_FEATURE = "recording.motion";

/** What a masked value or masked text becomes in the stream. */
export const MOTION_MASK = "•••";

/** A motion chunk inside a recording directory. Nothing else under motion/ is ever read. */
export const MOTION_CHUNK_PATH = /^motion\/\d{6}\.jsonl\.gz$/;
export const motionChunkName = (n: number) => `motion/${String(n).padStart(6, "0")}.jsonl.gz`;

export const MOTION_LIMITS = {
  /** RD6: the page recorder is drained (and mutations batched) this often. */
  batchMs: 250,
  /** Per recording, compressed bytes on disk (config replay.motionMaxMB). */
  maxBytes: 50 * 1024 * 1024,
  /** A chunk file is closed and the next one started after this many uncompressed bytes of lines. */
  chunkRawBytes: 1024 * 1024,
  /** One recording.motion message (its events as JSON). A bigger snapshot stops motion for that tab. */
  maxMessageBytes: 16 * 1024 * 1024,
  maxEventsPerMessage: 5000,
  /** Nodes in one full snapshot. */
  maxNodes: 150_000,
  /** Longer attribute values are dropped, longer text is cut. */
  maxAttrValue: 64 * 1024,
  maxText: 256 * 1024,
  /** data: URLs kept in attributes (inline images and fonts) up to this length. */
  maxDataUrl: 64 * 1024,
  /** OT3: more mutation records than this per second, for rateSeconds seconds in a row, stops motion. */
  maxRecordsPerSecond: 5000,
  rateSeconds: 3,
  /** Mutation records waiting for a drain; more than this stops motion (a page outrunning the drain). */
  maxPending: 100_000,
  /** OT3: average bytes per second per tab over rateWindowMs above which motion stops. */
  maxBytesPerSecond: 1024 * 1024,
  rateWindowMs: 10_000,
  /** Skip a drain while the socket to the bridge holds more than this (backpressure). */
  maxBufferedBytes: 8 * 1024 * 1024,
} as const;

/**
 * The recorded moment that shows "the page after step i": a step line is written when the call returns,
 * and its last DOM changes (or, after a navigation, the new page's snapshot) reach the file with one of the
 * next drains, so a step shows the page up to 700 ms later (never past halfway to the next step).
 */
export const MOTION_SETTLE_MS = 700;
export function motionMoment(stepTs: number, nextTs?: number | null): number {
  const room = nextTs != null && Number.isFinite(nextTs) ? Math.max(0, (nextTs - stepTs) / 2) : MOTION_SETTLE_MS;
  return Math.round(stepTs + Math.min(MOTION_SETTLE_MS, room));
}

/** Why motion stopped for a tab: the page changed too fast, the recording hit its size cap, or it broke. */
export type MotionStopReason = "rate" | "size" | "error";
export const MOTION_STOP_REASONS = ["rate", "size", "error"] as const;

/** Event kinds: full snapshot, mutations, input value, scroll, viewport, not recorded, stopped. */
export const MOTION_KINDS = ["f", "m", "i", "s", "v", "n", "x"] as const;
export type MotionKind = (typeof MOTION_KINDS)[number];

/** A serialized node. `i` is the node id, unique within one tab's stream for the life of a document. */
export interface SNode {
  i: number;
  /** nodeType: 1 element, 3 text, 8 comment, 9 document, 10 doctype, 11 shadow root. */
  t: 1 | 3 | 8 | 9 | 10 | 11;
  /** Element local name or doctype name. */
  n?: string;
  ns?: "svg" | "math";
  /** Attributes, already sanitised (and masked). */
  a?: Record<string, string>;
  /** Text of a text node (masked text is MOTION_MASK). */
  x?: string;
  c?: SNode[];
  /** Open shadow root. */
  sh?: SNode;
  /** Form control state: value (masked as MOTION_MASK), checked, selectedIndex. */
  v?: string;
  ch?: boolean;
  si?: number;
  /** Shown as a grey placeholder: iframe, canvas, video, ... (never their content). */
  p?: string;
  /** Element scroll offsets. */
  sx?: number;
  sy?: number;
}

export type MotionRef = number | SNode;

/** The body of one event (what the page recorder emits; the bridge adds `tab`). */
export type MotionEvent =
  | { ts: number; k: "f"; url: string; w: number; h: number; sx: number; sy: number; doc: SNode }
  | {
      ts: number;
      k: "m";
      /** New child lists: existing node ids, or new subtrees. */
      c?: { p: number; c: MotionRef[] }[];
      /** Replaced attribute sets. */
      a?: { id: number; a: Record<string, string> }[];
      /** New text. */
      x?: { id: number; v: string }[];
    }
  | { ts: number; k: "i"; id: number; v?: string; ch?: boolean; si?: number }
  | { ts: number; k: "s"; id: number; x: number; y: number }
  | { ts: number; k: "v"; w: number; h: number }
  | { ts: number; k: "n"; reason: string; url: string }
  | { ts: number; k: "x"; reason: MotionStopReason };

/** One line of a motion chunk. */
export type MotionLine = MotionEvent & { tab: number };

// ---------------------------------------------------------------------------
// Sanitising (RD3, RD8)
// ---------------------------------------------------------------------------

/** Never rendered with content: shown as a grey box of the same size. */
export const PLACEHOLDER_TAGS = new Set(["iframe", "frame", "frameset", "object", "embed", "applet", "portal", "fencedframe", "canvas", "video", "audio"]);
/** Elements whose children are never recorded. */
export const CHILDLESS_TAGS = new Set(["script", "noscript", "template", "textarea", ...PLACEHOLDER_TAGS]);

const URL_ATTRS = new Set(["href", "src", "action", "formaction", "poster", "data", "xlink:href", "background", "cite", "longdesc", "codebase", "icon", "lowsrc", "dynsrc", "manifest", "profile", "usemap", "archive", "classid"]);
const DROP_ATTRS = new Set(["nonce", "integrity", "ping", "srcdoc", "crossorigin", "attributionsrc", "autofocus"]);
/** The only attributes kept inside a masked element (no value, title, alt, aria-label, data-*...). */
const MASKED_KEEP = new Set(["class", "id", "style", "type", "hidden", "dir", "lang", "width", "height", "rows", "cols", "size", "role"]);
/** What a placeholder element keeps. */
const PLACEHOLDER_KEEP = new Set(["class", "id", "style", "width", "height", "hidden", "title"]);
const LINK_RELS = /(^|\s)(stylesheet|icon|shortcut|apple-touch-icon|mask-icon)(\s|$)/i;
const ATTR_NAME = /^[A-Za-z_:][-A-Za-z0-9_:.]*$/;
const DATA_OK = /^data:(image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml)|font\/[a-z0-9.+-]+|application\/(font-[a-z0-9.+-]+|x-font-[a-z0-9.+-]+|vnd\.ms-fontobject))[;,]/i;
const SCRIPT_URL = /^[\u0000- ]*(javascript|vbscript|livescript)[\u0000- ]*:/i;

/** Page URL as recorded: origin + path, no query, fragment or credentials (the RD4 rule). */
export function motionPageUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? `${u.origin}${u.pathname}`.slice(0, 2048) : u.protocol;
  } catch {
    return "";
  }
}

/**
 * A resource or link URL as recorded: absolute http(s) with the query string, fragment and credentials
 * removed (signed asset URLs and tokens live there, so such an image may not load in a replay: accepted).
 * A fragment-only reference ("#icon", SVG sprites) is kept. Small inline images and fonts (data:) are kept.
 * Everything else (javascript:, blob:, file:, other schemes, unparsable) is dropped: null.
 */
export function resourceUrl(value: string, base?: string): string | null {
  const v = String(value ?? "").trim();
  if (!v) return null;
  if (v.startsWith("#")) return v.length <= 256 ? v : null;
  if (SCRIPT_URL.test(v)) return null;
  if (/^data:/i.test(v)) return v.length <= MOTION_LIMITS.maxDataUrl && DATA_OK.test(v) ? v : null;
  let u: URL;
  try {
    u = base ? new URL(v, base) : new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  return `${u.origin}${u.pathname}`.slice(0, 4096);
}

/** srcset: each candidate URL through resourceUrl; candidates that don't survive are dropped. */
export function cleanSrcset(value: string, base?: string): string {
  const out: string[] = [];
  const s = String(value ?? "");
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /[\s,]/.test(s[i])) i++;
    let url = "";
    while (i < s.length && !/\s/.test(s[i])) url += s[i++];
    let desc = "";
    if (url.endsWith(",")) url = url.replace(/,+$/, "");
    else {
      while (i < s.length && s[i] !== ",") desc += s[i++];
      i++;
    }
    if (!url) continue;
    const u = resourceUrl(url, base);
    if (u) out.push(desc.trim() ? `${u} ${desc.trim()}` : u);
  }
  return out.join(", ");
}

/** CSS text with every url(...) and @import "..." through resourceUrl (a dropped one becomes url("")). */
export function cleanCss(text: string, base?: string): string {
  let s = String(text ?? "");
  if (s.length > MOTION_LIMITS.maxText) s = s.slice(0, MOTION_LIMITS.maxText);
  s = s.replace(/url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi, (_m, _q, u: string) => `url("${(resourceUrl(u, base) ?? "").replace(/["\\\n]/g, "")}")`);
  s = s.replace(/@import\s+(['"])([^'"]*)\1/gi, (_m, _q, u: string) => `@import "${(resourceUrl(u, base) ?? "").replace(/["\\\n]/g, "")}"`);
  // Old engines ran script from CSS; nothing current does, but none of it is needed in a replay either.
  return s.replace(/expression\s*\(|javascript\s*:|-moz-binding|behavior\s*:/gi, "/*x*/");
}

export interface CleanAttrsOpts {
  /** Inside a masked element (or the element itself): only layout attributes survive. */
  masked?: boolean;
}

/**
 * The attributes a recorded (or replayed) element keeps, sanitised: no event handlers, no script URLs,
 * resource URLs stripped (resourceUrl), no nonce/integrity/srcdoc, `<meta http-equiv>` and `<base>` made
 * inert, only stylesheet and icon `<link>`s keep their href, placeholders keep only their box, and an
 * `<input>` never keeps a value attribute when it is masked, hidden, a password or a file.
 */
export function cleanAttrs(tag: string, attrs: Iterable<[string, string]>, base?: string, o: CleanAttrsOpts = {}): Record<string, string> {
  const t = tag.toLowerCase();
  const list = [...attrs];
  const get = (n: string) => list.find(([k]) => k.toLowerCase() === n)?.[1];
  const out: Record<string, string> = {};
  if (t === "script" || t === "base") return out;
  const httpEquiv = t === "meta" && get("http-equiv") != null;
  const type = (get("type") ?? "").toLowerCase();
  const placeholder = PLACEHOLDER_TAGS.has(t);
  for (const [name, raw] of list) {
    if (!ATTR_NAME.test(name)) continue;
    const n = name.toLowerCase();
    const value = String(raw ?? "");
    if (n.startsWith("on") || DROP_ATTRS.has(n)) continue;
    if (value.length > MOTION_LIMITS.maxAttrValue) continue;
    if (o.masked && !MASKED_KEEP.has(n)) continue;
    if (placeholder && !PLACEHOLDER_KEEP.has(n)) continue;
    if (httpEquiv && (n === "http-equiv" || n === "content")) continue;
    if (t === "link" && (n === "href" || n === "imagesrcset") && !LINK_RELS.test(get("rel") ?? "")) continue;
    if (t === "input" && n === "value" && (type === "hidden" || type === "password" || type === "file")) continue;
    if ((t === "a" || t === "area") && n === "target") continue;
    let v: string | null = value;
    if (n === "style") v = cleanCss(value, base);
    else if (n === "srcset" || n === "imagesrcset") v = cleanSrcset(value, base);
    else if (URL_ATTRS.has(n)) v = resourceUrl(value, base);
    else if (SCRIPT_URL.test(value)) v = null;
    if (v == null) continue;
    out[name] = v;
  }
  return out;
}

const NET_URL = /^\s*(https?:)?\/\//i;

/**
 * Replays with page resources off: CSS with every network url() emptied and network @imports removed, so
 * nothing in it can make a request (data: and #fragment references stay).
 */
export function offlineCss(text: string): string {
  return String(text ?? "")
    .replace(/@import\s+(url\([^)]*\)|(['"])[^'"]*\2)[^;]*;?/gi, (m) => (/https?:|\/\//i.test(m) ? "" : m))
    .replace(/url\(\s*(['"]?)([^'")]*?)\1\s*\)/gi, (m, _q, u: string) => (NET_URL.test(u) ? 'url("")' : m));
}

/**
 * Replays with page resources off: attributes without any network URL. A recorded hostile page could have
 * planted image or stylesheet URLs (beacons, path-only GET actions) that would fire with the viewer's cookies;
 * the player removes them itself instead of relying only on the iframe's CSP.
 */
export function offlineAttrs(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [n, v] of Object.entries(attrs)) {
    const l = n.toLowerCase();
    if (l === "style") out[n] = offlineCss(v);
    else if (l === "srcset" || l === "imagesrcset") {
      if (!/https?:|\/\//i.test(v)) out[n] = v;
    } else if (!NET_URL.test(v)) out[n] = v;
  }
  return out;
}

/** Text of a text node as recorded: masked text is MOTION_MASK (whitespace stays), CSS is cleaned, long text cut. */
export function cleanText(text: string, o: { masked?: boolean; parentTag?: string; base?: string } = {}): string {
  const s = String(text ?? "");
  if (o.masked) return /\S/.test(s) ? MOTION_MASK : s;
  if (o.parentTag === "style") return cleanCss(s, o.base);
  return s.length > MOTION_LIMITS.maxText ? s.slice(0, MOTION_LIMITS.maxText) : s;
}

/** Parse motion chunk text (JSON lines); lines that don't parse or lack ts/tab/k are skipped. */
export function parseMotionText(text: string): MotionLine[] {
  const out: MotionLine[] = [];
  for (const l of String(text ?? "").split("\n")) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l);
      if (v && typeof v === "object" && typeof v.ts === "number" && typeof v.tab === "number" && (MOTION_KINDS as readonly string[]).includes(v.k)) out.push(v as MotionLine);
    } catch {
      /* torn line */
    }
  }
  return out;
}

/** Content-Security-Policy of the replay iframe. No script, no connections, no frames, no forms, no base. */
export function motionCsp(resources: boolean): string {
  const net = resources ? " https: http:" : "";
  return [
    "default-src 'none'",
    "script-src 'none'",
    `img-src data:${net}`,
    `style-src 'unsafe-inline'${net}`,
    `font-src data:${net}`,
    "media-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}
