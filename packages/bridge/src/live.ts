import type { IncomingMessage, ServerResponse } from "node:http";
import { LIVE_FEATURE, LIVE_MAX_DATA, LiveEventSchema, parseRunTag, TOOL_MAP, type BridgeToExt, type ErrorCode, type LiveConfig, type LiveEvent, type LiveFormat } from "@tabagent/protocol";
import type { Principal } from "./tokens";

interface Session {
  sessionId: string;
  label: string;
  rename?: string;
  runId?: string;
  runLabel?: string;
  lastActedAt: number | null;
  owner: string;
  runOrder: number;
  actOrder: number;
}

interface Connection {
  features: Set<string>;
  send(message: BridgeToExt): void;
}

interface Viewer {
  res: ServerResponse;
  who: Principal;
  authorize(): Principal | null;
  conn?: Connection;
  client: string;
  target: { session?: string; run?: string };
  fps: number;
  format: LiveFormat;
  opened: number;
  switched: number;
  waitingSince: number;
  switchedPending?: boolean;
  seq: number;
  session?: Session;
  state?: string;
  pending?: Extract<LiveEvent, { type: "live.frame" }>;
  blocked: boolean;
  lastFrame: number;
  ping: number;
}

interface Subscription {
  conn: Connection;
  fps: number;
  formats: LiveFormat[];
  viewers: number;
}

export class LiveStreams {
  private viewers = new Set<Viewer>();
  private subscriptions = new Map<string, Subscription>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private deps: {
    now(): number;
    config(): LiveConfig;
    sessions(): Session[];
    connection(id: string): Connection | undefined;
    authorize(header: string | undefined): Principal | null;
    audit(event: string, data: Record<string, unknown>): void;
  }) {}

  private allowed(who: Principal, session: Session) {
    return who.name === session.owner || who.kind === "secret" || who.viewer === true;
  }

  private count(id: string) {
    return [...this.viewers].filter((v) => v.session?.sessionId === id).length;
  }

  list(who: Principal) {
    return this.deps.sessions().filter((s) => this.allowed(who, s)).map(({ owner: _owner, runOrder: _runOrder, actOrder: _actOrder, ...s }) => ({ ...s, viewers: this.count(s.sessionId) }));
  }

  open(req: IncomingMessage, res: ServerResponse, who: Principal, params: URLSearchParams, error: (code: ErrorCode, message: string, http: number, hint?: string) => void) {
    if (!this.deps.config().enabled) return error("PERMISSION_DENIED", "Live view is disabled", 403, "Run tabagent config live.enabled on.");
    const session = params.get("session");
    const rawRun = params.get("run");
    const parsedRun = parseRunTag(rawRun);
    const run = parsedRun.ok ? parsedRun.tag?.runId : undefined;
    const follow = params.get("follow");
    const format = params.get("format") ?? "jpeg";
    const rate = params.get("fps");
    const fps = rate === null ? 5 : Number(rate);
    if ([session, rawRun, follow].filter((v) => v !== null).length !== 1 ||
        session === "" || (rawRun !== null && !run) ||
        (follow !== null && follow !== "active") || (format !== "jpeg" && format !== "png") ||
        !Number.isFinite(fps) || fps <= 0 || fps > 5) {
      return error("BAD_REQUEST", "Choose session, run or follow=active with optional fps (greater than 0, up to 5) and format=jpeg|png", 400);
    }
    const sessions = this.deps.sessions();
    const direct = session === null ? undefined : sessions.find((s) => s.sessionId === session);
    if (session !== null && !direct) return error("NOT_FOUND", "Live session not found", 404);
    if (direct && !this.allowed(who, direct)) return error("PERMISSION_DENIED", "This token cannot watch that session", 403);
    const tagged = run ? sessions.filter((s) => s.runId === run) : [];
    if (tagged.length && !tagged.some((s) => this.allowed(who, s))) {
      return error("PERMISSION_DENIED", "This token cannot watch that run", 403);
    }
    const now = this.deps.now();
    const v: Viewer = {
      res, who, authorize: () => this.deps.authorize(req.headers.authorization), client: String(req.headers["x-tabagent-client"] ?? String(req.headers["user-agent"] ?? "").split(/[ /]/)[0]).slice(0, 80),
      target: { ...(session ? { session } : {}), ...(run ? { run } : {}) },
      fps, format, opened: now, waitingSince: now, switched: -Infinity, seq: 0, blocked: false, lastFrame: -Infinity, ping: now,
    };
    const initial = this.resolve(v, sessions, now);
    const conn = initial && this.deps.connection(initial.sessionId);
    if (conn && !conn.features.has(LIVE_FEATURE)) return error("UNSUPPORTED", "This extension does not support live view", 501, "Update the TabAgent extension.");
    if (this.viewers.size >= 8 || (initial && this.count(initial.sessionId) >= 4)) return error("TAB_BUSY", "Too many live viewers", 429);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-store", "x-accel-buffering": "no" });
    res.flushHeaders();
    this.viewers.add(v);
    res.on("close", () => { this.close(v); this.refresh(); });
    res.on("drain", () => {
      v.blocked = false;
      const frame = v.pending;
      v.pending = undefined;
      if (frame && this.viewers.has(v)) this.relay(v, frame);
    });
    this.timer ??= setInterval(() => this.refresh(), 250);
    this.timer.unref();
    this.refresh();
  }

  private resolve(v: Viewer, sessions: Session[], now: number) {
    const allowed = sessions.filter((s) => this.allowed(v.who, s));
    if (v.target.session) return allowed.find((s) => s.sessionId === v.target.session);
    if (v.target.run) return allowed.filter((s) => s.runId === v.target.run).sort((a, b) => b.runOrder - a.runOrder)[0];
    const newest = allowed.filter((s) => s.lastActedAt !== null).sort((a, b) => b.actOrder - a.actOrder)[0];
    if (!newest || now - newest.lastActedAt! >= 60_000) return undefined;
    return now - v.switched < 2_000 && v.session ? allowed.find((s) => s.sessionId === v.session?.sessionId) ?? newest : newest;
  }

  private audit(v: Viewer, event: "started" | "stopped") {
    if (!v.session) return;
    const { sessionId, runId } = v.session;
    this.deps.audit(`live.view.${event}`, { viewer: v.who.name, client: v.client, sessionId, ...(runId ? { runId } : {}) });
  }

  private close(v: Viewer, reason?: "session-ended" | "timeout" | "disabled") {
    if (!this.viewers.delete(v)) return;
    this.audit(v, "stopped");
    if (reason) v.res.end(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
    if (!this.viewers.size) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private write(v: Viewer, event: string, data: unknown) {
    // Control events are small. Queue them behind the in-flight frame, with a hard bound for a stalled client.
    if (v.res.writableLength >= 2 * LIVE_MAX_DATA) {
      v.res.destroy();
      return;
    }
    if (!v.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) v.blocked = true;
  }

  private comment(v: Viewer, text: string) {
    if (!v.blocked) v.blocked = !v.res.write(`: ${text}\n\n`);
  }

  refresh() {
    if (!this.viewers.size && !this.subscriptions.size) return;
    const config = this.deps.config();
    const sessions = this.deps.sessions();
    const now = this.deps.now();
    for (const v of this.viewers) {
      if (!config.enabled) { this.close(v, "disabled"); continue; }
      const who = v.authorize();
      if (!who) { this.close(v); v.res.end(); continue; }
      v.who = who;
      let target = this.resolve(v, sessions, now);
      if (!target && v.target.session) { this.close(v, "session-ended"); continue; }
      if (!target && v.target.run && now - v.waitingSince >= 600_000) { this.close(v, "timeout"); continue; }
      if (target && target.sessionId !== v.session?.sessionId && this.count(target.sessionId) >= 4) {
        target = v.session && sessions.find((s) =>
          s.sessionId === v.session?.sessionId && this.allowed(v.who, s) && (!v.target.run || s.runId === v.target.run));
      }
      const changed = target?.sessionId !== v.session?.sessionId;
      if (changed) {
        this.audit(v, "stopped");
        v.pending = undefined;
        v.lastFrame = -Infinity;
        if (target) {
          v.switchedPending = v.switched !== -Infinity || now !== v.opened;
          v.switched = now;
        } else {
          v.waitingSince = now;
        }
      }
      v.session = target;
      if (changed) this.audit(v, "started");
      const conn = target && this.deps.connection(target.sessionId);
      if (v.conn !== conn) {
        v.pending = undefined;
        v.lastFrame = -Infinity;
        v.conn = conn;
      }
      const state = target ? (conn?.features.has(LIVE_FEATURE) ? "live" : "offline") : v.target.run ? "waiting" : "idle";
      if (state !== v.state || changed || (state === "live" && v.switchedPending)) {
        v.state = state;
        if (state !== "live") v.pending = undefined;
        this.write(v, "status", { state, ...(state === "live" && v.switchedPending ? { reason: "switched" } : {}) });
        if (state === "live") v.switchedPending = false;
      }
      if (state === "live" && !v.blocked && v.pending) {
        const frame = v.pending;
        v.pending = undefined;
        this.relay(v, frame);
      }
      if (now - v.ping >= 15_000) { v.ping = now; this.comment(v, "ping"); }
    }
    this.sync(config);
  }

  private sync(config: LiveConfig) {
    const next = new Map<string, Subscription>();
    for (const v of this.viewers) {
      const id = v.session?.sessionId;
      const conn = id && this.deps.connection(id);
      if (!id || !conn || !conn.features.has(LIVE_FEATURE)) continue;
      const s: Subscription = next.get(id) ?? { conn, fps: 0, formats: [], viewers: 0 };
      s.viewers++;
      s.fps = Math.max(s.fps, Math.min(config.fps, v.fps));
      if (!s.formats.includes(v.format)) s.formats.push(v.format);
      next.set(id, s);
    }
    for (const [sessionId, s] of this.subscriptions) {
      if (next.has(sessionId)) continue;
      s.conn.send({ type: "live.unsubscribe", sessionId });
      s.conn.send({ type: "live.viewers", sessionId, viewers: 0 });
    }
    for (const [sessionId, s] of next) {
      const old = this.subscriptions.get(sessionId);
      if (old?.conn !== s.conn || old.fps !== s.fps || old.formats.length !== s.formats.length || s.formats.some((f) => !old.formats.includes(f))) {
        s.conn.send({ type: "live.subscribe", sessionId, fps: s.fps, formats: s.formats });
      }
      if (old?.conn !== s.conn || old.viewers !== s.viewers) s.conn.send({ type: "live.viewers", sessionId, viewers: s.viewers });
    }
    this.subscriptions = next;
  }

  clearPendingFrames() {
    for (const v of this.viewers) v.pending = undefined;
  }

  receive(conn: Connection, raw: unknown) {
    if (!this.deps.config().enabled) return;
    const parsed = LiveEventSchema.safeParse(raw);
    if (!parsed.success) return;
    const m = parsed.data;
    if (m.type === "live.step" && (!TOOL_MAP.has(m.tool) || (m.action !== undefined && m.tool !== `act.${m.action}`))) return;
    if (this.deps.connection(m.sessionId) !== conn || this.subscriptions.get(m.sessionId)?.conn !== conn) return;
    for (const v of this.viewers) if (v.session?.sessionId === m.sessionId) this.relay(v, m);
  }

  private relay(v: Viewer, m: LiveEvent) {
    const { type, sessionId: _id, ...data } = m;
    if (type === "live.status") {
      if (m.unchanged) {
        if (!m.format || v.format === m.format) this.comment(v, "unchanged");
      } else {
        if (m.state !== "live") v.pending = undefined;
        this.write(v, "status", data);
      }
      return;
    }
    if (type === "live.frame") {
      if (m.format !== v.format) return;
      if (v.blocked) { v.pending = m; return; }
      const now = this.deps.now();
      if (now - v.lastFrame + 5 < 1000 / v.fps) { v.pending = m; return; }
      v.pending = undefined;
      v.lastFrame = now;
    }
    this.write(v, type === "live.frame" ? "frame" : "step", { ...data, seq: ++v.seq });
  }
}
