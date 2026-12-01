// LV5/LV7: the client side of `GET /v1/live`. One SSE stream with reconnect and backoff; events are parsed into a
// small union the screen and `--once` consume. No browser or terminal code here.
import { createSseParser, nextBackoff } from "../inbox-client";

export const LIVE_PATH = "/v1/live";
export const LIVE_SESSIONS_PATH = "/v1/live/sessions";
/** Reconnect delays after a drop or a bridge restart. */
export const LIVE_BACKOFF = { minMs: 500, maxMs: 10_000 } as const;
/** Sent as `x-tabagent-client`, which the bridge puts in the `live.view.*` audit events. */
export const WATCH_CLIENT = "tabagent-watch";

export interface LiveFrame {
  seq: number;
  ts: number;
  tabId?: number;
  origin: string;
  path: string;
  title: string;
  w: number;
  h: number;
  format: "jpeg" | "png" | string;
  /** Base64 image bytes. */
  data: string;
}
export interface LiveStep {
  seq: number;
  ts: number;
  tool: string;
  action?: string;
  outcome: string;
  errorCode?: string;
}
export interface LiveStatus {
  state: string;
  reason?: string;
  sessionId?: string;
}

export type LiveEvent =
  | { type: "connected" }
  | { type: "frame"; frame: LiveFrame }
  | { type: "step"; step: LiveStep }
  | { type: "status"; status: LiveStatus }
  | { type: "unchanged" }
  | { type: "end"; reason: string }
  | { type: "disconnected"; retryInMs: number; error: string }
  | { type: "fatal"; status: number; code: string; message: string; hint?: string };

export interface LiveQuery {
  session?: string;
  run?: string;
  fps?: number;
  format?: "jpeg" | "png";
}

/** `/v1/live?session=` | `?run=` | `?follow=active`, plus `fps` and `format`. */
export function livePath(q: LiveQuery): string {
  const p = new URLSearchParams();
  if (q.session) p.set("session", q.session);
  else if (q.run) p.set("run", q.run);
  else p.set("follow", "active");
  if (q.fps !== undefined) p.set("fps", String(q.fps));
  if (q.format) p.set("format", q.format);
  return `${LIVE_PATH}?${p.toString()}`;
}

/** One SSE event (or `: unchanged` comment) from the bridge as a `LiveEvent`; anything unknown is dropped. */
export function parseLiveEvent(event: string, data: string): LiveEvent | null {
  let j: any;
  try {
    j = JSON.parse(data);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object") return null;
  switch (event) {
    case "frame":
      return typeof j.data === "string" ? { type: "frame", frame: { origin: "", path: "", title: "", w: 0, h: 0, format: "jpeg", ...j } } : null;
    case "step":
      return typeof j.tool === "string" ? { type: "step", step: j } : null;
    case "status":
      return typeof j.state === "string" ? { type: "status", status: j } : null;
    case "end":
      return { type: "end", reason: typeof j.reason === "string" ? j.reason : "ended" };
    default:
      return null;
  }
}

/** Statuses that will not change by retrying: stop instead of reconnecting. */
const FATAL_HTTP = new Set([400, 401, 403, 404, 501]);

export interface LiveStreamOpts {
  /** `http://127.0.0.1:<port>`. */
  base: string;
  token: string;
  query: LiveQuery;
  onEvent: (e: LiveEvent) => void;
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  backoff?: { minMs: number; maxMs: number };
}

/**
 * Keeps `/v1/live` open. A dropped stream or an unreachable bridge reconnects with backoff (reset once a stream
 * delivered something). `end` and non-retryable HTTP errors stop it. `run()` resolves when it stops.
 */
export class LiveStream {
  private stopped = false;
  private ac: AbortController | null = null;
  private wake: (() => void) | null = null;

  constructor(private o: LiveStreamOpts) {}

  stop(): void {
    this.stopped = true;
    this.ac?.abort();
    this.wake?.();
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  async run(): Promise<void> {
    const backoff = this.o.backoff ?? LIVE_BACKOFF;
    let delay: number | undefined;
    while (!this.stopped) {
      let error = "";
      let healthy = false;
      try {
        const r = await this.once();
        if (r.kind === "stop") return void (this.stopped = true);
        healthy = r.healthy;
        error = r.error;
      } catch (e) {
        if (this.stopped) break;
        error = (e as Error).message || "cannot reach the bridge";
      }
      if (this.stopped) break;
      delay = healthy ? backoff.minMs : nextBackoff(delay, backoff);
      this.o.onEvent({ type: "disconnected", retryInMs: delay, error });
      await this.pause(delay);
    }
  }

  private pause(ms: number): Promise<void> {
    if (this.o.sleep) return this.o.sleep(ms);
    return new Promise<void>((r) => {
      const t = setTimeout(() => {
        this.wake = null;
        r();
      }, ms);
      this.wake = () => {
        clearTimeout(t);
        this.wake = null;
        r();
      };
    });
  }

  private async once(): Promise<{ kind: "stop" } | { kind: "retry"; healthy: boolean; error: string }> {
    const f = this.o.fetch ?? fetch;
    const ac = (this.ac = new AbortController());
    const res = await f(this.o.base + livePath(this.o.query), {
      headers: { "x-tabagent-client": WATCH_CLIENT, ...(this.o.headers ?? {}), authorization: `Bearer ${this.o.token}`, accept: "text/event-stream" },
      signal: ac.signal,
    });
    if (res.status !== 200 || !res.body) {
      const text = await res.text().catch(() => "");
      let err: { code?: string; message?: string; hint?: string } = {};
      try {
        err = (JSON.parse(text) as { error?: typeof err }).error ?? {};
      } catch {
        /* not JSON */
      }
      const message = err.message ?? `the bridge answered HTTP ${res.status}`;
      if (FATAL_HTTP.has(res.status)) {
        this.o.onEvent({ type: "fatal", status: res.status, code: err.code ?? `HTTP_${res.status}`, message, ...(err.hint ? { hint: err.hint } : {}) });
        return { kind: "stop" };
      }
      return { kind: "retry", healthy: false, error: err.code ? `${err.code}: ${message}` : message };
    }
    this.o.onEvent({ type: "connected" });
    let healthy = false;
    let ended = false;
    // After stop() (or `end`), events still buffered in the same chunk are dropped.
    const feed = createSseParser(
      (e) => {
        const ev = parseLiveEvent(e.event, e.data);
        if (!ev || ended || this.stopped) return;
        healthy = true;
        if (ev.type === "end") ended = true;
        this.o.onEvent(ev);
      },
      (comment) => {
        healthy = true;
        if (comment.trim() === "unchanged" && !ended && !this.stopped) this.o.onEvent({ type: "unchanged" });
      },
    );
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        feed(dec.decode(value, { stream: true }));
        if (ended || this.stopped) break;
      }
    } catch {
      /* aborted or dropped */
    } finally {
      ac.abort();
    }
    if (ended) return { kind: "stop" };
    return { kind: "retry", healthy, error: "the live stream closed" };
  }
}

export interface LiveSessionRow {
  sessionId: string;
  label?: string;
  rename?: string;
  runId?: string;
  runLabel?: string;
  lastActedAt?: number;
  viewers?: number;
}

/** `GET /v1/live/sessions` body → rows. Accepts a bare array or `{sessions: [...]}`; an error body throws. */
export function parseLiveSessions(body: unknown): LiveSessionRow[] {
  const b = body as { ok?: boolean; sessions?: unknown; error?: { code?: string; message?: string; hint?: string } } | unknown[] | null;
  if (Array.isArray(b)) return b.filter((r): r is LiveSessionRow => !!r && typeof (r as LiveSessionRow).sessionId === "string");
  if (b && typeof b === "object" && Array.isArray(b.sessions)) return parseLiveSessions(b.sessions);
  const e = (b as { error?: { code?: string; message?: string; hint?: string } } | null)?.error;
  const err = new Error(e ? `${e.code ?? "ERROR"}: ${e.message ?? ""}`.trim() : "the bridge returned no session list") as Error & { hint?: string };
  if (e?.hint) err.hint = e.hint;
  throw err;
}
