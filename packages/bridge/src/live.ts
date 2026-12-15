// #218 live view outside the browser, bridge side (docs/specs/live-view.md LV3-LV5). The hub keeps the viewers
// of GET /v1/live, resolves what each one watches (a session, a run, or the most recently active session),
// refcounts viewers per session and tells the session's browser to start or stop its capture loop, and relays
// the extension's masked frames, steps and status as server-sent events. Frames arrive already masked (LV1);
// they are never logged, audited or stored, and each viewer holds at most the latest unsent frame.
//
// Transport-free: daemon.ts adapts HTTP responses to LiveSink and the extension sockets to LiveRoute.
import {
  clampFps,
  LIVE_LIMITS,
  liveTitle,
  sanitizeLivePath,
  type ErrorCode,
  type LiveEndReason,
  type LiveFormat,
  type LiveFrame,
  type LiveState,
  type LiveStatus,
  type LiveStatusReason,
  type LiveStep,
  type LiveSubscribe,
  type LiveUnsubscribe,
  type RunTag,
} from "@tabagent/protocol";
import type { LiveSettings } from "./liveConfig";

/** One SSE response. write() returns false while the socket is still sending earlier bytes. */
export interface LiveSink {
  write(chunk: string): boolean;
  onDrain(fn: () => void): void;
  end(): void;
}

export type LiveTarget = { kind: "session"; sessionId: string } | { kind: "run"; runId: string } | { kind: "follow" };

/** Who is watching: the principal's name and whether it may watch sessions that are not its own (S5). */
export interface LiveWho {
  name: string;
  viewer: boolean;
}

export interface LiveOpen {
  who: LiveWho;
  /** x-tabagent-client, else the user agent's product (audit only). */
  client: string;
  target: LiveTarget;
  fps?: number;
  format: LiveFormat;
}

/** Where a session's subscription goes: its bound browser, if connected and live-capable. */
export type LiveRoute = { state: "ok"; browserId: string; send(m: LiveSubscribe | LiveUnsubscribe): void } | { state: "unbound" | "offline" | "unsupported" };

export interface LiveHubDeps {
  now(): number;
  settings(): LiveSettings;
  route(sessionId: string): LiveRoute;
  audit(event: "live.view.started" | "live.view.stopped", data: Record<string, unknown>): void;
  /** #189: the name the user gave a session (listing only). */
  nameOf?(s: { id: string; label: string }): string | undefined;
}

export interface LiveSessionInfo {
  sessionId: string;
  label: string;
  rename?: string;
  runId?: string;
  runLabel?: string;
  lastActedAt: number | null;
  viewers: number;
}

export type LiveOpenResult = { ok: true; viewer: LiveViewer } | { ok: false; status: number; code: ErrorCode; message: string; hint?: string };

interface SessionRec {
  sessionId: string;
  owner: string;
  label: string;
  runId?: string;
  runLabel?: string;
  /** When the session was tagged with its current run (the newest tagged session wins a run). */
  runAt?: number;
  lastActedAt?: number;
}

interface Sub {
  fps: number;
  formats: LiveFormat[];
  viewers: number;
  /** The browser the subscribe went to; undefined while it could not be sent. */
  browserId?: string;
  /** Latest status and frame per format, for viewers that attach later (an unchanged picture is never re-sent). */
  status?: { state: LiveState; reason?: LiveStatusReason };
  frames: Partial<Record<LiveFormat, Omit<LiveFrame, "type" | "sessionId" | "seq">>>;
}

export interface LiveViewer {
  readonly id: number;
  readonly who: LiveWho;
  readonly client: string;
  readonly target: LiveTarget;
  readonly fps: number;
  readonly format: LiveFormat;
  sessionId: string | null;
}

interface ViewerState extends LiveViewer {
  sink: LiveSink;
  seq: number;
  lastFrameAt: number;
  /** The latest frame not yet written because the socket was busy (older ones are dropped). */
  pending: string | null;
  /** The newest frame skipped by this viewer's own fps, sent when its turn comes. */
  held: Omit<LiveFrame, "type" | "sessionId" | "seq"> | null;
  blocked: boolean;
  closed: boolean;
  lastPing: number;
  since: number;
  lastSwitch: number;
  idle: boolean;
  /** The last status this viewer was sent, so repeats are not sent again. */
  lastStatus: string;
}

const HINT_ENABLE = "Live view is off. The user turns it on with `tabagent config live.enabled on` or \"Allow live view outside the browser\" in TabAgent Settings.";
const HINT_VIEWER = "A client may watch only its own sessions. Watching others needs your own CLI token or a viewer token: `tabagent token create <name> --viewer`.";
const HINT_UPDATE = "Update the TabAgent extension: this version has no live view.";

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export class LiveHub {
  private sessions = new Map<string, SessionRec>();
  private viewers = new Set<ViewerState>();
  private subs = new Map<string, Sub>();
  private nextId = 1;

  constructor(private deps: LiveHubDeps) {}

  // -------------------------------------------------------------------------
  // What the daemon tells the hub
  // -------------------------------------------------------------------------
  /** A session the bridge knows (REST, MCP or proxy), with the principal that owns it. */
  noteSession(sessionId: string, owner: string, label: string) {
    const s = this.sessions.get(sessionId);
    if (s) s.label = label;
    else this.sessions.set(sessionId, { sessionId, owner, label });
  }

  /** RD12: the run tag a request carried for its session. */
  noteRun(sessionId: string, tag: RunTag) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (s.runId !== tag.runId) s.runAt = this.deps.now();
    s.runId = tag.runId;
    if (tag.runLabel) s.runLabel = tag.runLabel;
    else delete s.runLabel;
    for (const v of this.viewers) if (v.target.kind === "run") this.resolve(v);
  }

  /** A command of this session was forwarded to the extension (A4 lastActedAt). */
  acted(sessionId: string) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    s.lastActedAt = this.deps.now();
    for (const v of this.viewers) {
      if (v.target.kind !== "follow" || !this.may(v.who, s)) continue;
      v.idle = false;
      this.resolve(v);
    }
  }

  /** The session ended: its viewers end (session=, run=) or move on (follow=active). */
  sessionEnded(sessionId: string) {
    if (!this.sessions.delete(sessionId)) return;
    for (const v of [...this.viewers]) {
      if (v.sessionId !== sessionId) continue;
      if (v.target.kind === "follow") this.resolve(v, true);
      else if (v.target.kind === "run" && this.bestRun(v)) this.resolve(v, true);
      else this.end(v, "session-ended");
    }
    this.sync(sessionId);
  }

  /** The session was bound to a browser (its first routed call): its subscription can go there now. */
  bound(sessionId: string) {
    this.sync(sessionId, true);
  }

  /** A browser (re)connected: the extension keeps no live state, so every subscription is sent again. */
  extConnected() {
    for (const id of [...this.subs.keys()]) this.sync(id, true);
  }

  /** A browser disconnected: its sessions' viewers see `offline` and stay open. */
  extGone(browserId: string) {
    for (const [id, sub] of this.subs) {
      if (sub.browserId !== browserId) continue;
      sub.browserId = undefined;
      this.setStatus(id, { state: "offline" });
    }
  }

  /** config.json changed: off ends every stream (LV5); a new fps cap re-sends the subscriptions. */
  settingsChanged() {
    if (!this.deps.settings().enabled) {
      for (const v of [...this.viewers]) this.end(v, "disabled");
      return;
    }
    for (const id of [...this.subs.keys()]) this.sync(id);
  }

  // -------------------------------------------------------------------------
  // From the extension (daemon checks the socket is the session's browser)
  // -------------------------------------------------------------------------
  /** The browser a session's subscription went to, for checking where frames come from. */
  browserOf(sessionId: string): string | undefined {
    return this.subs.get(sessionId)?.browserId;
  }

  onFrame(f: LiveFrame) {
    const sub = this.subs.get(f.sessionId);
    if (!sub) return;
    // S2 again at the edge: whatever the extension sent, captions follow the rules.
    const frame = { ts: f.ts, tabId: f.tabId, origin: f.origin, path: sanitizeLivePath(f.path), title: liveTitle(f.title), w: f.w, h: f.h, format: f.format, data: f.data };
    sub.frames[f.format] = frame;
    if (sub.status?.state !== "live" && sub.status?.state !== "placeholder") this.setStatus(f.sessionId, { state: "live" });
    const now = this.deps.now();
    for (const v of this.viewers) {
      if (v.sessionId !== f.sessionId || v.format !== f.format) continue;
      // A viewer that asked for fewer frames than the loop runs at skips some.
      // A viewer that asked for fewer frames than the loop runs at gets the newest one when its turn comes
      // (held here, since the extension sends `unchanged` instead of a picture it already sent).
      if (now - v.lastFrameAt < 750 / v.fps) {
        v.held = frame;
        continue;
      }
      v.held = null;
      v.lastFrameAt = now;
      this.sendFrame(v, frame);
    }
  }

  onStep(s: LiveStep) {
    if (!this.subs.has(s.sessionId)) return;
    for (const v of this.viewers) {
      if (v.sessionId !== s.sessionId) continue;
      this.write(v, "step", { ts: s.ts, tool: s.tool, ...(s.action ? { action: s.action } : {}), outcome: s.outcome, ...(s.errorCode ? { errorCode: s.errorCode } : {}) });
    }
  }

  onStatus(s: LiveStatus) {
    if (!this.subs.has(s.sessionId)) return;
    if (s.unchanged) {
      for (const v of this.viewers) {
        if (v.sessionId !== s.sessionId || this.flushHeld(v)) continue;
        if (!v.blocked) v.sink.write(": unchanged\n\n");
      }
      return;
    }
    this.setStatus(s.sessionId, { state: s.state, ...(s.reason ? { reason: s.reason } : {}) });
  }

  // -------------------------------------------------------------------------
  // Viewers
  // -------------------------------------------------------------------------
  open(req: LiveOpen, sink: LiveSink): LiveOpenResult {
    const settings = this.deps.settings();
    if (!settings.enabled) return { ok: false, status: 403, code: "PERMISSION_DENIED", message: "Live view outside the browser is off", hint: HINT_ENABLE };
    let first: string | null = null;
    if (req.target.kind === "session") {
      const s = this.sessions.get(req.target.sessionId);
      if (!s) return { ok: false, status: 404, code: "NOT_FOUND", message: "No session with that id", hint: "GET /v1/live/sessions lists the sessions you may watch." };
      if (!this.may(req.who, s)) return { ok: false, status: 403, code: "PERMISSION_DENIED", message: "This session belongs to another client", hint: HINT_VIEWER };
      first = s.sessionId;
    }
    if (this.viewers.size >= LIVE_LIMITS.maxViewersTotal) return { ok: false, status: 429, code: "RATE_LIMITED", message: `At most ${LIVE_LIMITS.maxViewersTotal} live viewers at a time`, hint: "Close another live view first." };
    const v: ViewerState = {
      id: this.nextId++,
      who: req.who,
      client: req.client,
      target: req.target,
      fps: clampFps(req.fps, settings.fps),
      format: req.format,
      sessionId: null,
      sink,
      seq: 0,
      lastFrameAt: 0,
      held: null,
      pending: null,
      blocked: false,
      closed: false,
      lastPing: this.deps.now(),
      since: this.deps.now(),
      lastSwitch: 0,
      idle: false,
      lastStatus: "",
    };
    if (req.target.kind !== "session") first = this.pick(v);
    if (first && this.viewersOf(first) >= LIVE_LIMITS.maxViewersPerSession) return { ok: false, status: 429, code: "RATE_LIMITED", message: `At most ${LIVE_LIMITS.maxViewersPerSession} live viewers per session`, hint: "Close another live view of this session first." };
    if (first && this.deps.route(first).state === "unsupported") return { ok: false, status: 501, code: "UNSUPPORTED", message: "The extension driving this session has no live view", hint: HINT_UPDATE };
    this.viewers.add(v);
    sink.onDrain(() => this.drained(v));
    this.deps.audit("live.view.started", this.auditData(v, first));
    this.attach(v, first, false);
    return { ok: true, viewer: v };
  }

  /** The viewer's socket closed. */
  close(viewer: LiveViewer) {
    const v = viewer as ViewerState;
    if (v.closed) return;
    v.closed = true;
    this.viewers.delete(v);
    v.pending = null;
    this.deps.audit("live.view.stopped", this.auditData(v, v.sessionId));
    if (v.sessionId) this.sync(v.sessionId);
  }

  /** GET /v1/live/sessions: the sessions this principal may watch, most recently active first. */
  list(who: LiveWho): LiveSessionInfo[] {
    return [...this.sessions.values()]
      .filter((s) => this.may(who, s))
      .sort((a, b) => (b.lastActedAt ?? 0) - (a.lastActedAt ?? 0))
      .map((s) => {
        const rename = this.deps.nameOf?.({ id: s.sessionId, label: s.label });
        return { sessionId: s.sessionId, label: s.label, ...(rename ? { rename } : {}), ...(s.runId ? { runId: s.runId } : {}), ...(s.runLabel ? { runLabel: s.runLabel } : {}), lastActedAt: s.lastActedAt ?? null, viewers: this.viewersOf(s.sessionId) };
      });
  }

  viewersOf(sessionId: string): number {
    let n = 0;
    for (const v of this.viewers) if (v.sessionId === sessionId) n++;
    return n;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  /** Once a second: pings, run waits that ran out, follow switches held back by the 2 s rule, idle. */
  tick() {
    const now = this.deps.now();
    for (const v of [...this.viewers]) {
      this.flushHeld(v);
      if (now - v.lastPing >= LIVE_LIMITS.pingMs) {
        v.lastPing = now;
        if (!v.blocked) v.sink.write(": ping\n\n");
      }
      if (v.target.kind === "run" && !v.sessionId && now - v.since >= LIVE_LIMITS.runWaitMs) {
        this.end(v, "timeout");
        continue;
      }
      if (v.target.kind === "follow") {
        this.resolve(v);
        const newest = Math.max(0, ...[...this.sessions.values()].filter((s) => this.may(v.who, s)).map((s) => s.lastActedAt ?? 0));
        if (!v.idle && now - Math.max(newest, v.since) >= LIVE_LIMITS.idleMs) {
          v.idle = true;
          this.status(v, { state: "idle" });
        }
      }
    }
  }

  /** Close every stream (bridge shutdown). */
  closeAll() {
    for (const v of [...this.viewers]) {
      this.close(v);
      v.sink.end();
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------
  private may(who: LiveWho, s: SessionRec): boolean {
    return who.viewer || s.owner === who.name;
  }

  private bestRun(v: ViewerState): SessionRec | undefined {
    if (v.target.kind !== "run") return undefined;
    const runId = v.target.runId;
    return [...this.sessions.values()].filter((s) => s.runId === runId && this.may(v.who, s)).sort((a, b) => (b.runAt ?? 0) - (a.runAt ?? 0))[0];
  }

  private bestFollow(v: ViewerState): SessionRec | undefined {
    return [...this.sessions.values()].filter((s) => s.lastActedAt != null && this.may(v.who, s)).sort((a, b) => b.lastActedAt! - a.lastActedAt!)[0];
  }

  private pick(v: ViewerState): string | null {
    if (v.target.kind === "session") return v.target.sessionId;
    return (v.target.kind === "run" ? this.bestRun(v) : this.bestFollow(v))?.sessionId ?? null;
  }

  /** Re-resolve a run= or follow= viewer; `force` skips the 2 s switch limit (its session ended). */
  private resolve(v: ViewerState, force = false) {
    if (v.target.kind === "session" || v.closed) return;
    const want = this.pick(v);
    if (want === v.sessionId) return;
    if (!force && v.target.kind === "follow" && v.sessionId && this.deps.now() - v.lastSwitch < LIVE_LIMITS.followSwitchMs) return;
    this.attach(v, want, v.sessionId !== null || force);
  }

  private attach(v: ViewerState, sessionId: string | null, switched: boolean) {
    const old = v.sessionId;
    v.sessionId = sessionId;
    v.lastSwitch = this.deps.now();
    v.pending = null;
    v.held = null;
    v.lastStatus = "";
    if (old && old !== sessionId) this.sync(old);
    if (!sessionId) {
      this.status(v, { state: "waiting" });
      return;
    }
    if (switched) this.status(v, { state: "live", reason: "switched" });
    this.sync(sessionId);
    const sub = this.subs.get(sessionId);
    if (sub?.status && !(switched && sub.status.state === "live")) this.status(v, sub.status);
    const f = sub?.frames[v.format];
    if (f) {
      v.lastFrameAt = this.deps.now();
      this.sendFrame(v, f);
    }
  }

  /** LV3: refcount the session's viewers and send subscribe / unsubscribe to its browser when that changes. */
  private sync(sessionId: string, resend = false) {
    const watching = [...this.viewers].filter((v) => v.sessionId === sessionId);
    const sub = this.subs.get(sessionId);
    if (!watching.length) {
      if (!sub) return;
      this.subs.delete(sessionId);
      const r = this.deps.route(sessionId);
      if (r.state === "ok" && sub.browserId) r.send({ type: "live.unsubscribe", sessionId });
      return;
    }
    const cap = this.deps.settings().fps;
    const fps = clampFps(Math.max(...watching.map((v) => v.fps)), cap);
    const formats = [...new Set(watching.map((v) => v.format))].sort() as LiveFormat[];
    const cur: Sub = sub ?? { fps: 0, formats: [], viewers: 0, frames: {} };
    if (!sub) this.subs.set(sessionId, cur);
    const changed = cur.fps !== fps || cur.formats.join() !== formats.join() || cur.viewers !== watching.length;
    cur.fps = fps;
    cur.formats = formats;
    cur.viewers = watching.length;
    const r = this.deps.route(sessionId);
    if (r.state !== "ok") {
      cur.browserId = undefined;
      if (r.state === "unbound") this.setStatus(sessionId, { state: "no-tab" });
      else if (r.state === "offline") this.setStatus(sessionId, { state: "offline" });
      else this.setStatus(sessionId, { state: "capture-failed", reason: "unsupported" });
      return;
    }
    if (!changed && !resend && cur.browserId === r.browserId) return;
    cur.browserId = r.browserId;
    r.send({ type: "live.subscribe", sessionId, fps, formats, viewers: watching.length });
  }

  private setStatus(sessionId: string, st: { state: LiveState; reason?: LiveStatusReason }) {
    const sub = this.subs.get(sessionId);
    if (sub) sub.status = st;
    for (const v of this.viewers) if (v.sessionId === sessionId) this.status(v, st);
  }

  private status(v: ViewerState, st: { state: LiveState; reason?: LiveStatusReason }) {
    const key = `${st.state}:${st.reason ?? ""}`;
    if (key === v.lastStatus && st.reason !== "switched") return;
    v.lastStatus = key;
    this.write(v, "status", { state: st.state, ...(st.reason ? { reason: st.reason } : {}) });
  }

  private write(v: ViewerState, event: string, data: Record<string, unknown>) {
    if (v.closed) return;
    if (!v.sink.write(sse(event, { seq: v.seq++, ...data }))) v.blocked = true;
  }

  /** Send the frame this viewer's fps held back, once its interval has passed. True when one was sent. */
  private flushHeld(v: ViewerState): boolean {
    const now = this.deps.now();
    if (!v.held || v.closed || now - v.lastFrameAt < 750 / v.fps) return false;
    const f = v.held;
    v.held = null;
    v.lastFrameAt = now;
    this.sendFrame(v, f);
    return true;
  }

  /** Latest-frame-only: while the socket is busy, a newer frame replaces the one waiting. */
  private sendFrame(v: ViewerState, frame: Omit<LiveFrame, "type" | "sessionId" | "seq">) {
    if (v.closed) return;
    const chunk = sse("frame", { seq: v.seq++, ...frame });
    if (v.blocked) {
      v.pending = chunk;
      return;
    }
    if (!v.sink.write(chunk)) v.blocked = true;
  }

  private drained(v: ViewerState) {
    if (v.closed) return;
    v.blocked = false;
    const p = v.pending;
    v.pending = null;
    if (p && !v.sink.write(p)) v.blocked = true;
  }

  private end(v: ViewerState, reason: LiveEndReason) {
    if (v.closed) return;
    this.write(v, "end", { reason });
    this.close(v);
    v.sink.end();
  }

  private auditData(v: ViewerState, sessionId: string | null) {
    const runId = v.target.kind === "run" ? v.target.runId : sessionId ? this.sessions.get(sessionId)?.runId : undefined;
    return { viewer: v.who.name, client: v.client, sessionId, ...(runId ? { runId } : {}) };
  }
}

/** The audit `client` of a request: x-tabagent-client, else the user agent's product name. */
export function liveClientOf(headers: Record<string, string | string[] | undefined>): string {
  const one = (x: string | string[] | undefined) => (Array.isArray(x) ? x[0] : x) ?? "";
  const raw = one(headers["x-tabagent-client"]) || one(headers["user-agent"]).split(/[/\s]/)[0];
  return raw.replace(/[^\w .-]/g, "").slice(0, 40) || "unknown";
}
