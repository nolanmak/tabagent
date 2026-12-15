// DA8: strict one-time-code extraction, shared by the Gmail reader (extension, #34) and the SMS source
// (bridge, #36). Pure: messages and clock in, one code (or a count) out. Message text is untrusted and
// is never returned; only the digits leave this module.
import { registrableDomain } from "./auth";
import { TabAgentError } from "./errors";

export interface CodeMessage {
  /** Stable id (row id, Gmail message id). Lets callers mark a code as used. */
  id?: string;
  /** Received time, epoch ms. */
  date: number;
  text: string;
  subject?: string;
  /** Sender: email address, phone number or short code. */
  from?: string;
}

export interface ExtractOptions {
  /** Only messages received at or after this (epoch ms). */
  since: number;
  now: number;
  /** The site's stated format: a digit count (6) or a regex source for the whole code (`[A-Z0-9]{8}`). */
  format?: number | string;
  /** Sender filter: email domain (subdomains match) or exact phone/short code; several = any of them. */
  from?: string | readonly string[];
  /** Default 10 minutes (DA8). */
  maxAgeMs?: number;
  /** Message ids already consumed: a code is used once. */
  used?: ReadonlySet<string>;
}

export type ExtractResult = { code: string; messageId?: string } | { none: true } | { ambiguous: number };

export const CODE_MAX_AGE_MS = 10 * 60_000;
/** DA8 default `since`: the request moment minus 30s. */
export const CODE_SINCE_SLACK_MS = 30_000;
export const CODE_DEFAULT_TIMEOUT = 60_000;

const KEYWORD = /\b(?:code|codes|verification|verify|otp|passcode|pass\s?code|2fa|two[-\s]factor|one[-\s]time|security\s+code|login\s+code|sign[-\s]in\s+code|pin)\b/i;
/** Words that only a code mail uses; a candidate near one of these outranks one near a bare "code" or "pin". */
const STRONG = /\b(?:verification|verify|otp|passcode|pass\s?code|2fa|two[-\s]factor|one[-\s]time|security\s+code|login\s+code|sign[-\s]in\s+code)\b/gi;
const PLAIN = /\b(?:code|codes|pin)\b/gi;
/** Keyword within this many characters of the code, either side. */
const NEAR = 80;

/** Digits 4-8 long, optionally one space or dash in the middle of 6 or 8 ("123 456", "1234-5678"). */
// "-" right before the digits means "not a bare code", except one capital letter + "-" (Google's "G-123456", #83 D9).
const DIGIT_CODE = /(?<![\d+()./:,$#])(?<!(?<!(?:^|[^A-Za-z0-9])[A-Z])-)(?<!\d[ -])(?:(\d{3})[ -](\d{3})|(\d{4})[ -](\d{4})|(\d{4,8}))(?![\d\-/:%]|[.,]\d|[ -]\d)/g;

/**
 * Sites whose code mail comes from a sibling (parent company) domain. Keyed and valued by registrable
 * domain. Albertsons Companies sends the one-time codes for all of its banners from albertsons.com
 * (e.g. no-reply@groceries.albertsons.com for a safeway.com sign-in).
 */
const ALBERTSONS_BANNERS = ["safeway.com", "vons.com", "albertsons.com", "jewelosco.com", "acmemarkets.com", "shaws.com", "pavilions.com", "randalls.com", "tomthumb.com", "kingssupermarkets.com"];
export const CODE_SENDER_SIBLINGS: Readonly<Record<string, readonly string[]>> = Object.fromEntries(ALBERTSONS_BANNERS.map((d) => [d, ["albertsons.com"]]));

/**
 * The sender filter auth.code uses for email when the caller passes `from`: `from` itself, the tab's site
 * (registrable domain), and the known sibling sender domains of both, de-duplicated in that order. A
 * `from` that names the wrong company still finds the site's own mail. No `from` → no filter (undefined).
 */
export function codeSenders(from: string | undefined, siteHost: string): string[] | undefined {
  const f = from?.trim().toLowerCase().replace(/^@/, "");
  if (!f) return undefined;
  const out: string[] = [];
  const add = (d: string) => {
    if (d && !out.includes(d)) out.push(d);
  };
  const site = registrableDomain(siteHost);
  add(f);
  for (const d of CODE_SENDER_SIBLINGS[registrableDomain(f)] ?? []) add(d);
  add(site);
  for (const d of CODE_SENDER_SIBLINGS[site] ?? []) add(d);
  return out;
}

function anySenderMatches(filter: string | readonly string[], from: string | undefined): boolean {
  return typeof filter === "string" ? senderMatches(filter, from) : filter.some((f) => senderMatches(f, from));
}

/** Sender filter: an email domain (subdomains match) or an exact phone number / short code. */
export function senderMatches(filter: string, from: string | undefined): boolean {
  if (!from) return false;
  const f = filter.trim().toLowerCase().replace(/^@/, "");
  const s = from.trim().toLowerCase();
  const email = s.match(/@([a-z0-9.-]+)>?$/);
  if (email) {
    const d = email[1];
    return d === f || d.endsWith("." + f);
  }
  return s.replace(/[\s()-]/g, "") === f.replace(/[\s()-]/g, "");
}

function isYear(n: string): boolean {
  return n.length === 4 && /^(19|20)\d\d$/.test(n);
}

/**
 * What a reader would see: HTML mail (or a snippet of one) reduced to its text. Markup and the digits in
 * it are never codes: <style>/<script>/<head> blocks, comments, tags with their attributes, URLs, hex and
 * rgb()/hsl() colours and `color: 757575`-style values all become a space. Plain text passes unchanged.
 */
export function visibleText(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/\b(?:https?|ftp):\/\/\S+|\bmailto:\S+|\bwww\.\S+/gi, " ")
    .replace(/\b(?:rgba?|hsla?)\([^)]*\)/gi, " ")
    .replace(/#[0-9a-f]{3,8}\b/gi, " ")
    .replace(/\b(?:colou?r|bgcolor|background(?:-colou?r)?|fill|stroke)\s*[:=]\s*["']?[0-9a-f]{3,8}\b/gi, " ");
}

interface Candidate {
  code: string;
  /** Lower is better: distance to a strong code word, or NEAR + distance to a bare "code"/"pin". */
  score: number;
}

/** Candidate codes in one piece of text, each with a keyword nearby, scored by how close that keyword is. */
function candidatesIn(raw: string, format?: number | string): Candidate[] {
  const out: Candidate[] = [];
  if (!raw) return out;
  const text = visibleText(raw);
  if (typeof format === "string") {
    const re = new RegExp(`(?<![A-Za-z0-9])(?:${format})(?![A-Za-z0-9])`, "g");
    for (const m of text.matchAll(re)) if (nearKeyword(text, m.index!, m[0].length)) out.push({ code: m[0], score: score(text, m.index!, m[0].length) });
    return out;
  }
  for (const m of text.matchAll(DIGIT_CODE)) {
    const code = m[1] ? m[1] + m[2] : m[3] ? m[3] + m[4] : m[5];
    if (typeof format === "number" && code.length !== format) continue;
    if (format === undefined && isYear(code)) continue;
    if (!nearKeyword(text, m.index!, m[0].length)) continue;
    out.push({ code, score: score(text, m.index!, m[0].length) });
  }
  return out;
}

/** Characters between the candidate and the closest match of `re` within NEAR, either side; Infinity if none. */
function distance(text: string, at: number, len: number, re: RegExp): number {
  const lo = Math.max(0, at - NEAR);
  const hi = Math.min(text.length, at + len + NEAR);
  let best = Infinity;
  for (const k of text.slice(lo, hi).matchAll(re)) {
    const ks = lo + k.index!;
    const ke = ks + k[0].length;
    const d = ke <= at ? at - ke : ks >= at + len ? ks - (at + len) : Infinity;
    if (d < best) best = d;
  }
  return best;
}

function score(text: string, at: number, len: number): number {
  const strong = distance(text, at, len, STRONG);
  return Number.isFinite(strong) ? strong : NEAR + distance(text, at, len, PLAIN);
}

/** The best candidate of one message: the lowest score; two different codes tied for it → ambiguous. */
function bestOf(cands: Candidate[]): { code: string } | { tied: string[] } | null {
  if (!cands.length) return null;
  const min = Math.min(...cands.map((c) => c.score));
  const top = [...new Set(cands.filter((c) => c.score === min).map((c) => c.code))];
  return top.length === 1 ? { code: top[0] } : { tied: top };
}

function nearKeyword(text: string, at: number, len: number): boolean {
  const window = text.slice(Math.max(0, at - NEAR), at) + " " + text.slice(at + len, at + len + NEAR);
  return KEYWORD.test(window);
}

/** Who sent it, coarsely: the registrable domain of an email sender, digits of a phone; null if unknown. */
function senderKey(from: string | undefined): string | null {
  if (!from?.trim()) return null;
  const s = from.trim().toLowerCase();
  const email = s.match(/@([a-z0-9.-]+)>?$/);
  return email ? registrableDomain(email[1]) : s.replace(/[\s()-]/g, "") || null;
}

/**
 * DA8. Messages newer than `since` and younger than `maxAgeMs`, optional sender filter; a 4-8 digit
 * number (or `format`) near a keyword, in the message's visible text (markup, URLs and colours are not
 * codes). Within a message, the candidate closest to a code word wins (equally close different codes:
 * ambiguous).
 *
 * Across messages, a resend supersedes the code before it: the newest message with a candidate decides,
 * when the candidates are known to be resends: a `from` filter is in force, or every candidate message
 * has the same known sender (registrable domain / number). Otherwise (mixed or unknown senders, e.g.
 * SMS with no filter) different codes are a collision: ambiguous: n, never a guess (google-signin R4).
 * Different codes arriving at the same moment are always ambiguous.
 */
export function extractCode(messages: readonly CodeMessage[], opts: ExtractOptions): ExtractResult {
  const maxAge = opts.maxAgeMs ?? CODE_MAX_AGE_MS;
  const hits: { date: number; id?: string; from?: string; codes: string[] }[] = [];
  for (const m of messages) {
    if (!Number.isFinite(m.date) || m.date < opts.since || opts.now - m.date > maxAge) continue;
    if (m.id !== undefined && opts.used?.has(m.id)) continue;
    if (opts.from && !anySenderMatches(opts.from, m.from)) continue;
    const best = bestOf([...candidatesIn(m.subject ?? "", opts.format), ...candidatesIn(m.text ?? "", opts.format)]);
    if (best) hits.push({ date: m.date, id: m.id, from: m.from, codes: "code" in best ? [best.code] : best.tied });
  }
  if (!hits.length) return { none: true };
  hits.sort((a, b) => b.date - a.date);
  const keys = new Set(hits.map((h) => senderKey(h.from)));
  const resends = !!opts.from || (keys.size === 1 && !keys.has(null));
  // Resends: only the newest moment counts. Otherwise every candidate message counts.
  const counted = resends ? hits.filter((h) => h.date === hits[0].date) : hits;
  const found = new Map<string, string | undefined>();
  for (const h of counted) for (const c of h.codes) if (!found.has(c)) found.set(c, h.id);
  if (found.size > 1) return { ambiguous: found.size };
  const [[code, messageId]] = [...found];
  return messageId === undefined ? { code } : { code, messageId };
}

export interface PollOptions extends Omit<ExtractOptions, "now"> {
  /** Total wait, ms (default 60000). */
  timeout?: number;
  /** Re-poll interval, ms (default 2000). */
  interval?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Stop early (kill switch, command cancelled). */
  signal?: AbortSignal;
}

/** Resolve with `p`, or with `fallback` after `ms` of real time (a read that never returns can't hang the wait). */
function within<T>(p: Promise<T> | T, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((r) => (timer = setTimeout(() => r(fallback), Math.max(0, ms))));
  return Promise.race([Promise.resolve(p), late]).finally(() => clearTimeout(timer));
}

function sendersLabel(from: string | readonly string[] | undefined): string {
  if (!from || !from.length) return "any sender";
  return typeof from === "string" ? from : from.join(", ");
}

/**
 * Re-poll `read` until exactly one code appears. none → wait and retry until `timeout` → TIMEOUT naming the
 * senders searched (a read that never returns is cut off at the same deadline); ambiguous → BAD_REQUEST with
 * the count (never the values).
 */
export async function pollCode(read: () => Promise<readonly CodeMessage[]> | readonly CodeMessage[], opts: PollOptions): Promise<{ code: string; messageId?: string }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeout = opts.timeout ?? CODE_DEFAULT_TIMEOUT;
  const interval = opts.interval ?? 2000;
  const deadline = now() + timeout;
  for (;;) {
    if (opts.signal?.aborted) throw new TabAgentError("KILLED", "Code wait was cancelled");
    const NO_READ: readonly CodeMessage[] = [];
    const msgs = await within(read(), Math.max(0, deadline - now()), NO_READ);
    const r = extractCode(msgs, { ...opts, now: now() });
    if ("code" in r) return r;
    if ("ambiguous" in r) {
      throw new TabAgentError("BAD_REQUEST", `${r.ambiguous} different codes arrived since the request; refusing to guess`, "Wait for a single fresh code and call auth.code again.");
    }
    const left = deadline - now();
    if (left <= 0 || msgs === NO_READ) {
      throw new TabAgentError("TIMEOUT", `No one-time code found within ${Math.round(timeout / 1000)}s (searched messages from ${sendersLabel(opts.from)} received since the request)`, "Check that the code was sent and who sent it, then call auth.code again (with from= the sender's domain, or a longer timeout).");
    }
    await sleep(Math.min(interval, left));
  }
}
