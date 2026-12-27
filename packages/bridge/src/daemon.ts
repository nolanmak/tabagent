// The bridge daemon: WebSocket for the extension at /ext, MCP Streamable HTTP at /mcp, REST at /v1.
// Binds 127.0.0.1 only. Trusted for *who is calling* (D1); the extension enforces site policy.
import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  WORKFLOW_HASH_FEATURE,
  WorkflowHashSchema,
  AGENTS_FEATURE,
  APPROVALS_FEATURE,
  EXTENSION_RELOAD_FEATURE,
  authExtraTimeout,
  captchaExtraTimeout,
  defaultTimeout,
  FilesResolveSchema,
  getTool,
  HelloSchema,
  INBOX_ACK_PATH,
  INBOX_EVENT_PATH,
  INBOX_PATH,
  InboxAckSchema,
  InboxEventSchema,
  normalizeHello,
  PROTOCOL_VERSION,
  ResultEnvelopeSchema,
  TabAgentError,
  TIMEOUTS,
  toolsForProfiles,
  toTabAgentError,
  validateParams,
  versionMismatchHint,
  wrapResponse,
  type BridgeToExt,
  type ErrorCode,
  type OutputResponse,
  type SessionMeta,
  TASK_LIMITS,
  TASKS_FEATURE,
  TASK_TAB_CLEANUP_FEATURE,
  RECORDING_UPLOAD_FEATURE,
  TasksLabelSchema,
  TasksListSchema,
  type TaskOutcome,
  MOTION_FEATURE,
  RecordingMotionSchema,
  RECORDING_CLOSE_FEATURE,
  RECORDING_FEATURE,
  RECORDING_IDLE_DEFAULT_MS,
  RECORDING_READ_FEATURE,
  GMAIL_FEATURE,
  GmailSetSchema,
  LIVE_FEATURE,
  LIVE_FORMATS,
  LiveFrameSchema,
  LiveSetSchema,
  LiveStatusSchema,
  LiveStepSchema,
  RUN_ID,
  type LiveFormat,
  RecordingStartSchema,
  RecordingStepSchema,
  RecordingStopSchema,
  runTagFromHeaders,
  type RecordMode,
  type RunTag,
  SESSION_NAMES_FEATURE,
  BROWSERS_FEATURE,
  BROWSER_SWITCH_FEATURE,
  BrowserSwitchAnswerSchema,
  type BrowserSwitchAnswer,
  BrowsersSetDefaultSchema,
  BrowserUpdateSchema,
  LEGACY_BROWSER_NAME,
  LEGACY_BROWSER_PREFIX,
  resolveBrowser,
  shortBrowserId,
  type BrowserInfo,
  type Hello,
  INBOX_HEADERS,
} from "@tabagent/protocol";
import { AgentsBridge, type AgentsOpts, type Held } from "./agents";
import { parsePidChain } from "./agents/discovery";
import { ApprovalsBridge, approveStatus } from "./approvals";
import { defaultPresenceProvider, type PresenceProvider } from "./approvals/presence";
import { createPublicApprovalsHandler, startPublicListener, type PublicListener } from "./approvals/public";
import { parseInboxHeaders, type InboxConn } from "./agents/inbox";
import { AuditWriter } from "./audit";
import { hideStaleLegacy, isLegacyBrowserId, LEGACY_REBIND_SETTLE_MS, legacyRebindTarget, legacyStuckError, type LegacyRebindTrigger } from "./legacyRebind";
import { createAuth, type Auth } from "./auth";
import { createCaptcha, type CaptchaBridge, type CaptchaOpts } from "./captcha";
import { join } from "node:path";
import { onRecordingUploadMessage } from "./recordings/ext-op";
import { awsRunner, uploadRecording } from "./recordings/s3";
import { findRecordingDir } from "./recordings/s3-cli";
import { readS3Config } from "./recordings/s3-config";
import { auditPath, configPath, home, saveConfig, taskIdleMs, type Config } from "./config";
import { hashDownload, readDownload, resolveUploads, SessionDownloads } from "./files";
import { HandoffBridge, type HandoffBridgeOpts } from "./handoff";
import { buildMcpServer } from "./mcp";
import { Pairing } from "./pairing";
import { idleCloseMsOf, motionMaxBytesOf, motionModeOf, recordModeOf, RecordingStore, retentionOf } from "./recordings";
import { gmailAllowOf, saveGmailAllow } from "./gmail";
import { LiveHub, liveClientOf, type LiveRoute, type LiveTarget } from "./live";
import { liveSettingsOf, saveLiveEnabled, type LiveSettings } from "./liveConfig";
import { onRecordingReadMessage } from "./recordingsRead";
import { onSessionNamesMessage, SessionNameStore } from "./sessionNames";
import { TaskTracker, taskLogFromFiles, type AuditLine } from "./tasks";
import { detailsToolResult } from "./details";
import { authenticate, bearerOf, principalMeta, viewerCapable, type Principal } from "./tokens";
import { ExtensionReloader } from "./extensionReload";
import { BRIDGE_VERSION } from "./version";

export { BRIDGE_VERSION };
export type { Principal };

const LIVE_OFF_HINT = "The user turns it on with `tabagent config live.enabled on` or \"Allow live view outside the browser\" in TabAgent Settings.";

export const PAIRING_HINT =
  "Open Chrome with the TabAgent extension installed, open its side panel and enter the pairing code shown by `tabagent status` (or mint one with `tabagent pair`).";

interface Pending {
  resolve: (r: OutputResponse) => void;
  timer: ReturnType<typeof setTimeout>;
  ws: WebSocket;
  meta: SessionMeta;
  tool: string;
  params: Record<string, unknown>;
  /** #158: when the bridge sent the command, for durationMs when an old extension sends none. */
  startedAt: number;
  /** Multi-profile: the browser the command went to (audit). */
  browserId?: string;
}

/** One connected browser: a Chrome profile's extension (docs/specs/multi-profile.md). */
interface ExtConn {
  ws: WebSocket;
  /** Chrome extension id (the same in every profile, because the manifest pins a key). */
  id: string;
  /** Stable per profile (MP2); "legacy-<extension id>" for an extension that sends none (MP6). */
  browserId: string;
  legacy: boolean;
  name: string;
  tabCount: number | null;
  version: string;
  /** #224: the build id from the hello (manifest version_name); null for older builds. */
  buildId: string | null;
  features: Set<string>;
  lastSeen: number;
  connectedAt: number;
  /** Sends on this socket; stable for the connection, so per-browser listeners can be found by it. */
  send: (m: BridgeToExt) => void;
}

/** MP7: a healthy connection taken over this many times within DUPLICATE_WINDOW_MS is a duplicate browserId. */
const DUPLICATE_TAKEOVERS = 3;
const DUPLICATE_WINDOW_MS = 60_000;
/** A connection pinged within this long counts as healthy (a ping is every 20 s). */
const HEALTHY_MS = 25_000;
/** MP8: names of at most this many browsers are remembered in config.json. */
const KNOWN_BROWSERS_MAX = 20;

interface RestSession {
  meta: SessionMeta;
  lastSeen: number;
  /** stdio MCP proxy sessions live until the proxy ends them (D8: one per MCP connection). */
  persistent: boolean;
  /** #237: the stdio proxy's pid chain (x-tabagent-pids), to join the session to its agent by ancestry. */
  pids?: number[];
  /** #237: when the session was created (a later agent reusing an ancestor pid is never joined to it). */
  createdAt: number;
}

export interface DaemonOpts {
  log?: (msg: string) => void;
  /** Default MCP profile for HTTP clients that don't pass ?profile=. */
  profile?: string;
  now?: () => number;
  /** How long a call waits for the extension to (re)connect before NO_EXTENSION. */
  extWaitMs?: number;
  /** Heartbeat check interval (the 45s rule itself is TIMEOUTS.silentSocket). */
  heartbeatCheckMs?: number;
  audit?: AuditWriter;
  /** M6 auth (tests inject a fake). */
  auth?: Auth;
  /** #61 CAPTCHA solving (tests inject stub settings/providers). */
  captcha?: Partial<Omit<CaptchaOpts, "inFlight" | "audit">>;
  /** #61 remote handoff: tests bind the phone listener on loopback and capture the webhook. */
  handoffListen?: HandoffBridgeOpts["listen"];
  postWebhook?: HandoffBridgeOpts["postWebhook"];
  /** Send to agent: stub `claude` binary, Codex socket path, timeouts (tests). */
  agents?: AgentsOpts;
  /**
   * #108: presence provider for `tabagent approve`. Tests only: production always uses
   * defaultPresenceProvider() (platform-chosen). No CLI flag, env var or config key reaches this.
   */
  presence?: PresenceProvider;
  /** Stage 0a: tests bind the approvals page on an ephemeral port (production: 127.0.0.1:47617). */
  approvalsListen?: (handler: RequestListener) => Promise<PublicListener>;
  /** Stage 0a: tests capture the prompt notification instead of posting to Discord. */
  postNotify?: (url: string, body: unknown) => Promise<void>;
  /** Stage 0a: tests shorten the pairing, confirmation, session and login-challenge timings. */
  approvalsTimings?: { pairingMs?: number; confirmMs?: number; sessionMs?: number; loginTtlMs?: number };
  /** #158: idle gap that ends an implicit task (default: config taskIdleMin, else 5 min). */
  taskIdleMs?: number;
  /** #171: where recordings are written (default ~/.tabagent/recordings). */
  recordings?: RecordingStore;
  /** #189: the user's session names (default ~/.tabagent/session-names.json). */
  sessionNames?: SessionNameStore;
  /** #224: how long `tabagent extension reload` waits for the extension to reconnect (default 15 s). */
  reloadWaitMs?: number;
  /** MP6a: how long a disconnected legacy browser stays listed (default LEGACY_STALE_MS). */
  legacyStaleMs?: number;
  /** MP6a (#241): how long after a browser connects the eager legacy move waits for others (default LEGACY_REBIND_SETTLE_MS). */
  legacyRebindSettleMs?: number;
  /** #248: how long a profile switch waits for the target's answer (default: the prompt timeout plus slack). */
  switchWaitMs?: number;
}

/** Optional capabilities the bridge advertises in welcome (AD16). */
export const BRIDGE_FEATURES = [AGENTS_FEATURE, APPROVALS_FEATURE, TASKS_FEATURE, RECORDING_FEATURE, RECORDING_READ_FEATURE, RECORDING_UPLOAD_FEATURE, SESSION_NAMES_FEATURE, GMAIL_FEATURE, MOTION_FEATURE, BROWSERS_FEATURE, LIVE_FEATURE, WORKFLOW_HASH_FEATURE];

/**
 * Commands that only read, so re-running one is harmless. When a newer socket from the same extension
 * replaces the current one (a reload, or a worker reconnecting), these are re-sent to the new socket
 * instead of failing; anything that may have changed a page or a tab fails fast instead, because the
 * old worker may already have run it.
 */
const RETRY_SAFE = new Set([
  "page.snapshot",
  "page.screenshot",
  "page.text",
  "page.markdown",
  "page.find",
  "form.describe",
  "form.blockers",
  "extract.table",
  "extract.links",
  "extract.schema",
  "console.list",
  "network.list",
  "downloads.list",
  "session.info",
  "session.permissions",
  "settings.get",
  "session.kill_all",
]);
export function retrySafe(tool: string, params: Record<string, unknown>): boolean {
  return RETRY_SAFE.has(tool) || (tool === "tabs" && params.action === "list");
}

/** SSE comment interval on inbox streams, so idle connections are not dropped by anything in between. */
const INBOX_PING_MS = 15_000;

/** How long a replaced socket gets to finish its close handshake before it is terminated. */
const REPLACED_CLOSE_GRACE_MS = 1_000;

const STATUS: Partial<Record<ErrorCode, number>> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  PERMISSION_DENIED: 403,
  NOT_FOUND: 404,
  TOO_LARGE: 413,
  RATE_LIMITED: 429,
  NO_EXTENSION: 503,
  VERSION_MISMATCH: 503,
  TIMEOUT: 504,
  PROMPT_TIMEOUT: 504,
  INTERNAL: 500,
};

export class Daemon {
  server: Server | null = null;
  port: number;
  readonly pairing: Pairing;
  readonly audit: AuditWriter;
  readonly auth: Auth;
  readonly captcha: CaptchaBridge;
  readonly handoff: HandoffBridge;
  private readonly reloader: ExtensionReloader;
  readonly agents: AgentsBridge;
  readonly approvals: ApprovalsBridge;
  /** Stage 0a: the approvals page listener (127.0.0.1:47617), up while a phone is paired or a pairing URL is live. */
  private publicListener: PublicListener | null = null;
  private publicSync: Promise<void> = Promise.resolve();
  private publicHandler: RequestListener;
  private publicError = "";
  private stopped = false;
  readonly downloads = new SessionDownloads();
  /** #158: task summaries rebuilt from the audit log, and the tracker that opens/ends tasks. */
  readonly tasks: TaskTracker;
  /** #171: masked step recordings streamed by the extension (RD1). */
  readonly recordings: RecordingStore;
  /** #189: names the user gave sessions; read by the panel, the recordings list and the Replay page. */
  readonly sessionNames: SessionNameStore;
  private recordMode: RecordMode = "off";
  /** #173: config replay.motion. */
  private motionMode = false;
  /** #199 RD7: config replay.idleCloseMinutes, in ms (sent to the extension, which owns the timer). */
  private idleCloseMs = RECORDING_IDLE_DEFAULT_MS;
  /** #199 RD12: recordings already asked to close because their session moved to another run. */
  private closeAsked = new Set<string>();
  /** #173: recordings whose motion cap was already audited. */
  private cappedNotified = new Set<string>();
  /** #188: config gmail.allow (null = not set). */
  private gmailAllow: boolean | null = null;
  /** #218: config live.* (docs/specs/live-view.md LV4). */
  private liveSettings: LiveSettings;
  /** #218: viewers of GET /v1/live and the per-session capture subscriptions (LV3, LV5). */
  readonly liveHub: LiveHub;
  /** RD12: the run tag each session last carried (x-tabagent-run), keyed by SessionMeta.id. */
  private runs = new Map<string, RunTag>();
  /** #174: auto-uploads in flight (tests await them). */
  readonly uploads = new Set<Promise<void>>();
  private wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  /** Multi-profile: connected browsers by browserId (MP2). Replaces the single `ext` of v1. */
  private conns = new Map<string, ExtConn>();
  /** D2: the browser each session is bound to, for its lifetime. */
  private bindings = new Map<string, string>();
  /** MP3: a browser a session asked for (x-tabagent-browser, ?browser=) before its first routed call. */
  private wants = new Map<string, string>();
  /**
   * MP6a: legacy browsers that disconnected: when, and which non-legacy browsers connected since (the profile
   * may have reloaded with a newer build under a real browserId). Cleared when the legacy browser comes back.
   */
  private legacyDrops = new Map<string, { at: number; since: Set<string> }>();
  /** MP7: recent takeovers of a healthy connection, per browserId. */
  private takeovers = new Map<string, number[]>();
  private pending = new Map<string, Pending>();
  private taskCalls = new Map<string, Set<Promise<OutputResponse>>>();
  private endingTasks = new Set<string>();
  /** #248: profile-switch questions waiting for the target browser's answer, by ask id. */
  /** #248: sessions that moved away from a profile while it was offline; it releases them when it reconnects. */
  private pendingReleases = new Map<string, Set<string>>();
  private switchAsks = new Map<string, { ws: WebSocket; done: (a: Omit<BrowserSwitchAnswer, "type" | "id">) => void }>();
  private mcpSessions = new Map<string, { transport: StreamableHTTPServerTransport; meta: SessionMeta }>();
  private restSessions = new Map<string, RestSession>();
  private extWaiters = new Set<() => void>();
  private timers: ReturnType<typeof setInterval>[] = [];
  /** MP6a (#241): the pending eager legacy move after a browser connected. */
  private rebindTimer: ReturnType<typeof setTimeout> | undefined;
  private log: (m: string) => void;
  private now: () => number;
  private cfgMtime = 0;

  constructor(
    public cfg: Config,
    private opts: DaemonOpts = {},
  ) {
    this.log = opts.log ?? ((m) => process.stderr.write(m + "\n"));
    this.now = opts.now ?? Date.now;
    this.pairing = new Pairing(this.now);
    this.audit = opts.audit ?? new AuditWriter(auditPath(), { now: () => new Date(this.now()) });
    this.tasks = this.initTasks();
    this.recordings = opts.recordings ?? new RecordingStore();
    this.sessionNames = opts.sessionNames ?? new SessionNameStore();
    this.recordMode = recordModeOf(cfg);
    this.motionMode = motionModeOf(cfg);
    this.idleCloseMs = idleCloseMsOf(cfg);
    this.recordings.motionMaxBytes = motionMaxBytesOf(cfg);
    this.gmailAllow = gmailAllowOf(cfg);
    this.liveSettings = liveSettingsOf(cfg);
    this.liveHub = new LiveHub({
      now: this.now,
      settings: () => this.liveSettings,
      route: (sessionId) => this.liveRoute(sessionId),
      audit: (event, data) => this.audit.event(event, data, { caller: String(data.viewer ?? "viewer"), ...(typeof data.sessionId === "string" ? { session: data.sessionId } : {}) }),
      nameOf: (s) => this.sessionNames.forSession(s),
    });
    this.auth = opts.auth ?? createAuth({ inFlight: (id) => this.pending.get(id), audit: this.audit, log: this.log, now: this.now });
    this.captcha = createCaptcha({ log: this.log, now: this.now, ...opts.captcha, inFlight: (id) => this.pending.get(id), audit: this.audit });
    this.port = cfg.port;
    this.agents = new AgentsBridge({
      now: this.now,
      audit: this.audit,
      sendToExt: (m, browserId) => this.sendToBrowsers(m, browserId),
      bindForGrant: (sessionId, browserId) => this.bindForGrant(sessionId, browserId),
      nameOf: (key) => this.sessionNames.get(key),
      // #237: plain MCP stdio sessions, joined to their agents by process ancestry.
      sessionProcs: () => [...this.restSessions.values()].flatMap((s) => (s.pids?.length ? [{ sessionId: s.meta.id, pids: s.pids, lastSeen: s.lastSeen, createdAt: s.createdAt }] : [])),
      browserOf: (sessionId) => this.bindings.get(sessionId),
      log: this.log,
      ...opts.agents,
    });
    this.reloader = new ExtensionReloader({
      current: (browserId) => {
        const c = this.conns.get(browserId);
        return this.live(c) ? c : undefined;
      },
      onConnect: (cb) => {
        this.extWaiters.add(cb);
        return () => this.extWaiters.delete(cb);
      },
      audit: (data) => this.audit.event("extension.reloaded", data, { caller: "local", browser: { id: String(data.browserId), name: String(data.browserName) } }),
      waitMs: opts.reloadWaitMs,
    });
    this.handoff = new HandoffBridge({
      inFlight: (id) => this.pending.get(id),
      sendTo: (ws, m) => this.sendTo(ws as WebSocket, m as unknown as BridgeToExt),
      audit: { event: (e, d) => this.audit.event(e, d, { caller: "bridge" }) },
      port: () => this.port,
      log: this.log,
      now: this.now,
      listen: opts.handoffListen,
      postWebhook: opts.postWebhook,
    });
    this.approvals = new ApprovalsBridge({
      presence: opts.presence ?? defaultPresenceProvider(),
      // Multi-profile: an answer goes to the browser that mirrored the prompt.
      sendToExt: (m, source) => {
        const c = this.conns.get(source) ?? (this.conns.size <= 1 ? this.liveConns()[0] : undefined);
        if (!this.live(c)) return false;
        c.send(m as BridgeToExt);
        return true;
      },
      audit: { event: (e, d) => this.audit.event(e, d, { caller: "bridge" }) },
      remote: { ensure: () => this.handoff.ensureRemote(), release: () => this.handoff.releaseRemote() },
      log: this.log,
      now: this.now,
      syncPublic: () => this.syncApprovalsListener(),
      phones: Object.fromEntries(Object.entries(opts.approvalsTimings ?? {}).filter(([, v]) => v !== undefined)),
      // The page's Stop button does what the kill switch does, on every connected browser.
      kill: async () => {
        const r = await this.killAll({ id: "approvals:paired-phone", label: "paired phone", cap: "full", sites: [] }, {});
        return { ok: r.ok, alreadyPaused: (r.result as { alreadyPaused?: boolean } | undefined)?.alreadyPaused, ...(r.error ? { error: { code: r.error.code, message: r.error.message } } : {}) };
      },
      postNotify: opts.postNotify,
    });
    this.handoff.attachApprovals(this.approvals);
    this.publicHandler = createPublicApprovalsHandler({ bridge: this.approvals, log: this.log });
  }

  private initTasks(): TaskTracker {
    // Rebuild recent tasks from the live log only: cheap at startup, and the panel shows recent work.
    const log = taskLogFromFiles([this.audit.path], TASK_LIMITS.tasks);
    const tracker = new TaskTracker({
      log,
      event: (name, data, who) => this.audit.event(name, data, who),
      now: this.now,
      idleMs: () => this.opts.taskIdleMs ?? taskIdleMs(this.cfg),
    });
    this.audit.onWrite = (line) => {
      if (log.apply(line as AuditLine)) this.tasksChanged();
    };
    this.audit.stamp = (who, rec) => {
      const taskId = tracker.stamp(who, rec);
      return taskId ? { taskId } : undefined;
    };
    tracker.recover();
    return tracker;
  }

  /** #158: tell the panel to re-list tasks (only an extension that asked for tasks gets it). */
  private tasksChanged() {
    for (const c of this.liveConns()) if (c.features.has(TASKS_FEATURE)) c.send({ type: "tasks.changed" });
  }

  /** #158: tasks.list / tasks.label from the paired extension. */
  private onTasksMessage(ws: WebSocket, msg: unknown): boolean {
    const list = TasksListSchema.safeParse(msg);
    if (list.success) {
      // Calls only for the opened task: the panel re-lists up to once a second, and 200 x 200 calls is megabytes.
      const tasks = this.tasks.log.list(list.data.limit ?? TASK_LIMITS.tasks).map((t) => (t.taskId === list.data.calls ? t : { ...t, calls: [] }));
      this.sendTo(ws, { type: "tasks.listed", id: list.data.id, tasks });
      return true;
    }
    const label = TasksLabelSchema.safeParse(msg);
    if (label.success) {
      const r = this.tasks.label(label.data.taskId, label.data.outcome);
      this.sendTo(ws, { type: "tasks.labeled", id: label.data.id, ok: r === "ok", ...(r === "ok" ? {} : { code: r }) });
      return true;
    }
    return false;
  }

  /** #171: recording.start / step / stop from the paired extension. Frames arrive already masked (RD3). */
  private onRecordingMessage(ws: WebSocket, msg: unknown): boolean {
    const t = (msg as { type?: unknown })?.type;
    if (t !== "recording.start" && t !== "recording.step" && t !== "recording.stop" && t !== "recording.motion") return false;
    try {
      const start = RecordingStartSchema.safeParse(msg);
      if (start.success) {
        this.pruneRecordings();
        // RD12: the run the caller tagged this session with (TABAGENT_RUN_ID / x-tabagent-run). It is fixed for
        // the life of the recording; a session that switches runs gets the new one on its next recording.
        const m = this.recordings.start({ ...start.data, ...(start.data.runId ? {} : this.runIdFor(start.data.sessionId)) });
        this.audit.event("recording.started", { recordingId: m.recordingId, session: m.sessionId, source: m.source, ...(m.runId ? { runId: m.runId } : {}) }, { caller: "extension", session: m.sessionId });
        return true;
      }
      const step = RecordingStepSchema.safeParse(msg);
      if (step.success) {
        this.recordings.step(step.data);
        return true;
      }
      // #173: a batch of motion events, masked in the tab. Past the recording's cap the extension is told to stop.
      const motion = RecordingMotionSchema.safeParse(msg);
      if (motion.success) {
        const r = this.recordings.motion(motion.data);
        if (r.capped) {
          if (!this.cappedNotified.has(motion.data.recordingId)) {
            this.cappedNotified.add(motion.data.recordingId);
            this.audit.event("recording.motion_capped", { recordingId: motion.data.recordingId, maxBytes: this.recordings.motionMaxBytes }, { caller: "bridge" });
          }
          this.sendTo(ws, { type: "recording.motionCapped", recordingId: motion.data.recordingId, reason: "size" });
        }
        return true;
      }
      const stop = RecordingStopSchema.safeParse(msg);
      if (stop.success) {
        const m = this.recordings.stop(stop.data);
        this.closeAsked.delete(stop.data.recordingId);
        // #199: reason idle / run-change = closed while the session stayed open.
        if (m) this.audit.event("recording.stopped", { recordingId: m.recordingId, session: m.sessionId, steps: m.stepCount, frames: m.frameCount, bytes: m.bytes.total, maskFailed: m.maskFailed, ...(stop.data.reason ? { reason: stop.data.reason } : {}) }, { caller: "extension", session: m.sessionId });
        if (m) void this.autoUpload(m.recordingId);
      }
    } catch (e) {
      this.log(`recording: ${(e as Error).message}`);
    }
    return true;
  }

  /** RD12: the run tag of a session, if its caller sent one. */
  runIdFor(sessionId: string): Partial<RunTag> {
    const t = this.runs.get(sessionId);
    return t ? { ...t } : {};
  }

  /** RD12: remember the run tag a request carries for its session (the latest one wins). */
  private noteRun(sessionId: string, headers: IncomingMessage["headers"]) {
    const r = runTagFromHeaders(headers);
    if (!r.ok || !r.tag) return;
    this.runs.set(sessionId, r.tag);
    this.liveHub.noteRun(sessionId, r.tag);
    this.closeOtherRuns(sessionId, r.tag.runId);
  }

  /**
   * #199 RD12: a session that moved to another run closes the recording of the previous one (or an untagged
   * one) now, instead of when the session ends. Called before the request's command is forwarded, so the
   * extension closes it first and the new run's first call starts a recording tagged with the new run id.
   */
  private closeOtherRuns(sessionId: string, runId: string) {
    // Multi-profile: the recording lives in the session's own browser.
    const bound = this.bindings.get(sessionId);
    const c = bound ? this.conns.get(bound) : undefined;
    if (!this.live(c) || !c.features.has(RECORDING_CLOSE_FEATURE)) return;
    const stale = this.recordings.openFor(sessionId).filter((o) => o.runId !== runId && !this.closeAsked.has(o.recordingId));
    if (!stale.length) return;
    for (const o of stale) this.closeAsked.add(o.recordingId);
    c.send({ type: "recording.close", sessionId, reason: "run-change" });
  }

  /** #174 (RD9): replay.s3.auto uploads a recording when it ends. Never forced; refusals and failures are audited. */
  autoUpload(recordingId: string): Promise<void> {
    const cfg = readS3Config();
    if (!cfg.auto || !cfg.bucket) return Promise.resolve();
    const dir = findRecordingDir(recordingId, this.recordings.root);
    if (!dir) return Promise.resolve();
    const done = uploadRecording(dir, { cfg, caller: "auto" }, { run: awsRunner, audit: this.audit, checkedPath: join(home(), "replay-s3-checked.json") })
      .then((r) => {
        this.log(`uploaded recording ${r.id} to ${r.s3Uri}`);
        for (const w of r.warnings) this.log(`recording upload: ${w}`);
      })
      .catch((e) => this.log(`recording upload ${recordingId}: ${(e as Error).message}`));
    this.uploads.add(done);
    return done.finally(() => this.uploads.delete(done));
  }

  /** RD7: delete recordings past the configured age or size (never one being written). */
  pruneRecordings() {
    try {
      const r = this.recordings.prune(retentionOf(this.cfg));
      if (r.deleted.length) this.audit.event("recording.pruned", { count: r.deleted.length, bytes: r.freedBytes }, { caller: "bridge" });
    } catch (e) {
      this.log(`recording prune: ${(e as Error).message}`);
    }
  }

  /** #189: every session name, to an extension that applies them (after welcome and on each change). */
  sendSessionNames(only?: ExtConn) {
    for (const c of this.targets(only)) if (c.features.has(SESSION_NAMES_FEATURE)) c.send({ type: "session.names", names: this.sessionNames.all() });
  }

  /** #189: `tabagent sessions rename` writes the file; pick the change up and tell the panel. */
  private refreshSessionNames() {
    if (this.sessionNames.load()) this.sendSessionNames();
  }

  /** RD12: tell a recording-capable extension the bridge's replay.record setting. */
  private sendRecordingConfig(only?: ExtConn) {
    for (const c of this.targets(only)) if (c.features.has(RECORDING_FEATURE)) c.send({ type: "recording.config", record: this.recordMode, motion: this.motionMode, idleCloseMs: this.idleCloseMs });
  }

  /** #188: tell a Gmail-capable extension the bridge's gmail.allow. */
  private sendGmailConfig(only?: ExtConn) {
    for (const c of this.targets(only)) if (c.features.has(GMAIL_FEATURE)) c.send({ type: "gmail.config", allow: this.gmailAllow });
  }

  /**
   * #188: the panel toggle (paired socket only). Saved as gmail.allow so the next connect agrees with
   * the panel. Agent clients never reach this socket, so this is not a path for agents.
   */
  private onGmailSet(msg: unknown): boolean {
    const r = GmailSetSchema.safeParse(msg);
    if (!r.success) return false;
    try {
      this.cfg.gmail = saveGmailAllow(r.data.allow).gmail;
      this.gmailAllow = r.data.allow;
      this.cfgMtime = statSync(configPath()).mtimeMs;
    } catch (e) {
      this.log(`gmail.allow: ${(e as Error).message}`);
    }
    return true;
  }

  /** #218 LV3: tell a live-capable extension the bridge's live.* config. */
  private sendLiveConfig(only?: ExtConn) {
    for (const c of this.targets(only)) if (c.features.has(LIVE_FEATURE)) c.send({ type: "live.config", ...this.liveSettings });
  }

  /** #218 LV3: where a session's live subscription goes: its own browser only (D2), never another one. */
  private liveRoute(sessionId: string): LiveRoute {
    const bound = this.bindings.get(sessionId);
    if (!bound) return { state: "unbound" };
    const c = this.conns.get(bound);
    if (!this.live(c)) return { state: "offline" };
    if (!c.features.has(LIVE_FEATURE)) return { state: "unsupported" };
    return { state: "ok", browserId: c.browserId, send: (m) => c.send(m) };
  }

  /**
   * #218: live.* from a paired extension socket. live.set is the panel toggle (saved as live.enabled); frames,
   * steps and status count only from the browser the session's subscription went to.
   */
  private onLiveMessage(c: ExtConn, msg: unknown): boolean {
    const t = (msg as { type?: unknown })?.type;
    if (typeof t !== "string" || !t.startsWith("live.")) return false;
    const set = LiveSetSchema.safeParse(msg);
    if (set.success) {
      try {
        this.cfg.live = saveLiveEnabled(set.data.enabled).live;
        this.cfgMtime = statSync(configPath()).mtimeMs;
        this.audit.event("live.toggled", { enabled: set.data.enabled, via: "panel" }, { caller: "extension" });
        this.applyLiveSettings();
      } catch (e) {
        this.log(`live.enabled: ${(e as Error).message}`);
      }
      return true;
    }
    const sid = (msg as { sessionId?: unknown }).sessionId;
    if (typeof sid !== "string" || this.liveHub.browserOf(sid) !== c.browserId) return true;
    const frame = LiveFrameSchema.safeParse(msg);
    if (frame.success) this.liveHub.onFrame(frame.data);
    const step = LiveStepSchema.safeParse(msg);
    if (step.success) this.liveHub.onStep(step.data);
    const status = LiveStatusSchema.safeParse(msg);
    if (status.success) this.liveHub.onStatus(status.data);
    return true;
  }

  /** #218: config.json's live.* changed (CLI or panel): tell the extensions and the viewers. */
  private applyLiveSettings() {
    const next = liveSettingsOf(this.cfg);
    if (JSON.stringify(next) === JSON.stringify(this.liveSettings)) return;
    this.liveSettings = next;
    this.sendLiveConfig();
    this.liveHub.settingsChanged();
  }

  /** #158: tools that derive their result from bridge state. */
  private async bridgeTool(meta: SessionMeta, tool: string, params: Record<string, unknown>): Promise<OutputResponse> {
    const who = { caller: meta.label, session: meta.id };
    switch (tool) {
      case "task.start":
        return { ok: true, result: this.tasks.start(who, String(params.goal ?? "")) };
      case "task.end":
        return this.endTask(meta, params);
      case "form.details":
        return { ok: true, result: detailsToolResult() };
      case "browsers":
        // D2: never binds; `bound` is this session's browser, if it has one yet.
        return { ok: true, result: { browsers: this.browserList(), bound: this.bindings.get(meta.id) ?? null } };
    }
    throw new TabAgentError("UNSUPPORTED", `${tool} is not handled by the bridge`);
  }

  private async endTask(meta: SessionMeta, params: Record<string, unknown>): Promise<OutputResponse> {
    const taskId = this.tasks.openTask(meta.id)?.taskId;
    if (!taskId) throw new TabAgentError("NOT_FOUND", "This session has no open task", "Call task.start first.");
    if (this.endingTasks.has(taskId)) throw new TabAgentError("BAD_REQUEST", "This task is already ending");
    this.endingTasks.add(taskId);
    try {
      // A command already started in the task can still open a tab before it returns.
      await Promise.allSettled(this.taskCalls.get(taskId) ?? []);
      const conn = this.conns.get(this.bindings.get(meta.id) ?? "");
      let tabs: { closedTabs: number; keptTabs?: number[] } = { closedTabs: 0 };
      if (this.live(conn) && conn.features.has(TASK_TAB_CLEANUP_FEATURE)) {
        const cleanup = await this.send(meta, "task.end", params, conn, taskId);
        if (!cleanup.ok) return cleanup;
        const { closedTabs, keptTabs } = cleanup.result as { closedTabs: number; keptTabs?: number[] };
        tabs = { closedTabs, ...(keptTabs ? { keptTabs } : {}) };
      }
      const result = this.tasks.end({ caller: meta.label, session: meta.id }, { taskId, outcome: params.outcome as TaskOutcome, note: params.note as string | undefined });
      return { ok: true, result: { ...result, ...tabs } };
    } finally {
      this.endingTasks.delete(taskId);
    }
  }

  // -------------------------------------------------------------------------
  // Browsers (docs/specs/multi-profile.md)
  // -------------------------------------------------------------------------
  /** Any browser connected. */
  get extensionConnected() {
    return this.liveConns().length > 0;
  }
  /** The default browser's extension version, else the first connected one's. */
  get extensionVersion() {
    const d = this.cfg.defaultBrowser ? this.conns.get(this.cfg.defaultBrowser) : undefined;
    return (this.live(d) ? d : this.liveConns()[0])?.version ?? null;
  }

  private live(c: ExtConn | undefined): c is ExtConn {
    return !!c && c.ws.readyState === 1;
  }

  /** Connected browsers, earliest connected first ("the first connected" of D2). */
  private liveConns(): ExtConn[] {
    return [...this.conns.values()].filter((c) => this.live(c)).sort((a, b) => a.connectedAt - b.connectedAt);
  }

  /** The current connection of a socket (undefined for a replaced or unauthenticated one). */
  private connOf(ws: WebSocket): ExtConn | undefined {
    for (const c of this.conns.values()) if (c.ws === ws) return c;
    return undefined;
  }

  private targets(only?: ExtConn): ExtConn[] {
    return only ? (this.live(only) ? [only] : []) : this.liveConns();
  }

  /** To one browser, or to every connected browser. */
  private sendToBrowsers(m: BridgeToExt, browserId?: string) {
    for (const c of browserId ? [this.conns.get(browserId)].filter((x) => this.live(x)) : this.liveConns()) c!.send(m);
  }

  private nameOf(id: string): string {
    return this.conns.get(id)?.name ?? this.cfg.browsers?.find((b) => b.id === id)?.name ?? `Profile ${shortBrowserId(id)}`;
  }

  /** Every known browser: remembered ones (config.json) in first-seen order, then any not yet saved. */
  browserList(): BrowserInfo[] {
    const ids = [...new Set([...(this.cfg.browsers ?? []).map((b) => b.id), ...this.conns.keys()])];
    const bound = new Set(this.bindings.values());
    const now = this.now();
    return ids
      .map((id) => {
        const c = this.conns.get(id);
        const on = this.live(c);
        return { id, name: this.nameOf(id), connected: on, isDefault: this.cfg.defaultBrowser === id, tabCount: on ? c.tabCount : null };
      })
      .filter((b) => !hideStaleLegacy(b, { offlineSince: this.offlineSince(b.id), bound: bound.has(b.id), now, staleMs: this.opts.legacyStaleMs }));
  }

  /** MP6a: when a browser went offline: its drop this run, else its last connect from config.json. */
  private offlineSince(id: string): number | undefined {
    const drop = this.legacyDrops.get(id)?.at;
    if (drop != null) return drop;
    const seen = Date.parse(this.cfg.browsers?.find((b) => b.id === id)?.lastSeen ?? "");
    return Number.isFinite(seen) ? seen : undefined;
  }

  /**
   * MP6a (#239): move every session bound to the disconnected legacy browser `legacyId` to the profile it most
   * likely became (legacyRebindTarget). Returns the new browserId, or undefined when it is ambiguous (or the
   * legacy browser is connected again). A deliberate exception to D2: the legacy entry never comes back.
   * `trigger`: what ran it, a session's own call (lazy) or a connect / default change (eager, #241).
   */
  private rebindLegacy(legacyId: string, trigger: LegacyRebindTrigger): string | undefined {
    if (!isLegacyBrowserId(legacyId) || this.live(this.conns.get(legacyId))) return undefined;
    const t = legacyRebindTarget({ since: this.legacyDrops.get(legacyId)?.since ?? [], live: this.liveConns().map((c) => c.browserId), defaultBrowser: this.cfg.defaultBrowser });
    if (!t.ok) return undefined;
    let n = 0;
    for (const [sid, b] of this.bindings) {
      if (b !== legacyId) continue;
      this.bindings.set(sid, t.id);
      this.liveHub.bound(sid);
      n++;
    }
    if (n) {
      this.log(`Moved ${n} session${n === 1 ? "" : "s"} from "Chrome" (the old connection) to Chrome profile "${this.nameOf(t.id)}"`);
      this.audit.event("browser.rebind", { from: legacyId, to: t.id, toName: this.nameOf(t.id), sessions: n, why: t.why, trigger }, { caller: "bridge" });
      // Side panels: the bindings changed and the dead "Chrome" entry may leave the list.
      this.pushBrowsers();
    }
    return t.id;
  }

  /** MP6a (#241): move the sessions of every disconnected legacy browser now, where that is unambiguous. */
  private rebindAllLegacy(trigger: Exclude<LegacyRebindTrigger, "call">) {
    for (const id of new Set(this.bindings.values())) if (isLegacyBrowserId(id) && !this.live(this.conns.get(id))) this.rebindLegacy(id, trigger);
  }

  /**
   * MP6a (#241): after a new browser connects, wait a moment for other profiles of the same Chrome restart, then
   * move eagerly. Each connect restarts the wait, so two profiles coming back together are both candidates.
   */
  private scheduleLegacyRebind() {
    if (!this.legacyDrops.size) return;
    clearTimeout(this.rebindTimer);
    this.rebindTimer = setTimeout(() => {
      this.rebindTimer = undefined;
      this.rebindAllLegacy("connect");
    }, this.opts.legacyRebindSettleMs ?? LEGACY_REBIND_SETTLE_MS);
    this.rebindTimer.unref?.();
  }

  /** MP9: tell every browser that asked for it what is connected. */
  private pushBrowsers() {
    const browsers = this.browserList();
    for (const c of this.liveConns()) if (c.features.has(BROWSERS_FEATURE)) c.send({ type: "browsers.list", self: c.browserId, browsers });
  }

  /** MP8: remember a browser's name so it can be listed and named while offline. Saves only on a change. */
  private rememberBrowser(c: ExtConn) {
    const list = (this.cfg.browsers ??= []);
    const at = new Date(this.now()).toISOString();
    const known = list.find((b) => b.id === c.browserId);
    if (known && known.name === c.name) {
      known.lastSeen = at;
      return;
    }
    if (known) known.name = c.name;
    else list.push({ id: c.browserId, name: c.name, lastSeen: at });
    while (list.length > KNOWN_BROWSERS_MAX) {
      const offline = list.filter((b) => !this.live(this.conns.get(b.id))).sort((a, b) => a.lastSeen.localeCompare(b.lastSeen))[0];
      if (!offline) break;
      list.splice(list.indexOf(offline), 1);
    }
    this.persist();
  }

  private persist() {
    // cfgMtime is left alone so refreshConfig still picks up edits other processes made before this save.
    try {
      saveConfig(this.cfg);
    } catch (e) {
      this.log(`config: ${(e as Error).message}`);
    }
  }

  /** MP4: a `profile` value to a known browserId, or a NOT_FOUND / BAD_REQUEST error. */
  private resolveProfile(want: string): string {
    const r = resolveBrowser(want, this.browserList().map((b) => ({ id: b.id, name: b.name })));
    if (!r.ok) throw new TabAgentError(r.code, r.message, "The browsers tool lists the Chrome profiles TabAgent knows.");
    return r.id;
  }

  /** MP5: set (or clear, with null) the owner's default browser. */
  setDefaultBrowser(want: string | null): string | null {
    const id = want === null ? null : this.resolveProfile(want);
    if (id) this.cfg.defaultBrowser = id;
    else delete this.cfg.defaultBrowser;
    this.persist();
    this.audit.event("browser.default", { browserId: id, ...(id ? { browserName: this.nameOf(id) } : {}) }, { caller: "owner" });
    this.pushBrowsers();
    // MP6a (#241): the owner named the profile, so sessions stuck on a dead legacy entry can move now.
    if (id) this.rebindAllLegacy("default");
    return id;
  }

  /** AD11 + D2: a Send-to-agent tab grant from `browserId` may only go into a session bound to it (or unbound). */
  private bindForGrant(sessionId: string, browserId: string): boolean {
    const cur = this.bindings.get(sessionId);
    if (!cur) {
      this.bindings.set(sessionId, browserId);
      this.liveHub.bound(sessionId);
      return true;
    }
    return cur === browserId;
  }

  /** Audit identity of a call that went to (or is bound to) a browser (D4). */
  private whoFor(meta: SessionMeta, browserId?: string) {
    const id = browserId ?? this.bindings.get(meta.id);
    return { caller: meta.label, session: meta.id, ...(id ? { browser: { id, name: this.nameOf(id) } } : {}) };
  }

  /**
   * D2/MP3: the browser a session's call goes to, binding the session on its first routed call. Waits up to
   * extWaitMs for it to (re)connect. Never falls back from a bound or chosen browser to another one.
   */
  private async route(meta: SessionMeta, tool: string, params: Record<string, unknown>): Promise<ExtConn> {
    const sid = meta.id;
    const asked = tool === "tabs" && typeof params.profile === "string" ? params.profile : undefined;
    delete params.profile;
    if (asked !== undefined && (!asked.trim() || asked.length > 100)) throw new TabAgentError("BAD_REQUEST", "profile must be a Chrome profile name or id (1-100 characters)", "The browsers tool lists them.");
    let bound = this.bindings.get(sid);
    // MP6a: a session bound to a legacy browser that reloaded as a new build moves to it when that is unambiguous.
    if (bound && isLegacyBrowserId(bound) && !this.live(this.conns.get(bound))) bound = this.rebindLegacy(bound, "call") ?? bound;
    let id = bound;
    if (bound && asked !== undefined) {
      const want = this.resolveProfile(asked);
      if (want !== bound) throw new TabAgentError("BAD_REQUEST", `This session is bound to "${this.nameOf(bound)}"; to use "${this.nameOf(want)}", call browsers {action: "switch", profile: "${this.nameOf(want)}"} first`, "The user approves the move in that profile's TabAgent side panel (MP3a).");
    }
    let why: "bound" | "chosen" | "default" | null = bound ? "bound" : null;
    if (!id) {
      const req = asked ?? this.wants.get(sid);
      if (req !== undefined) {
        id = this.resolveProfile(req);
        why = "chosen";
      } else if (this.cfg.defaultBrowser) {
        id = this.cfg.defaultBrowser;
        why = "default";
      }
    }
    // Never route to a socket already past the silence limit: drop it now and wait for the reconnect.
    this.checkSilent();
    const pick = () => (id ? this.conns.get(id) : this.liveConns()[0]);
    let c = pick();
    if (!this.live(c)) {
      await this.waitForExtension(this.opts.extWaitMs ?? 3000, id);
      // MP6a: the upgraded profile may have connected while this call waited. An eager move (#241) during the
      // wait already changed the binding: follow it. Otherwise move lazily while it is still legacy-bound.
      const now = this.bindings.get(sid);
      if (why === "bound" && id && now !== undefined && now !== id) id = bound = now;
      else if (why === "bound" && id && isLegacyBrowserId(id) && !this.live(this.conns.get(id))) id = bound = this.rebindLegacy(id, "call") ?? id;
      c = pick();
    }
    if (!this.live(c)) {
      if (!id) throw new TabAgentError("NO_EXTENSION", "The TabAgent Chrome extension is not connected", PAIRING_HINT);
      const name = this.nameOf(id);
      const others = this.liveConns().filter((x) => !x.legacy);
      if (why === "bound" && isLegacyBrowserId(id) && others.length) {
        const e = legacyStuckError(others.map((x) => x.name));
        throw new TabAgentError("NO_EXTENSION", e.message, e.hint);
      }
      if (why === "bound") throw new TabAgentError("NO_EXTENSION", `The Chrome profile "${name}" this session uses is not connected`, "Open that Chrome profile (TabAgent reconnects on its own), or start a new session to use another profile.");
      if (why === "default") throw new TabAgentError("NO_EXTENSION", `The default Chrome profile "${name}" is not connected`, "Open it, pass profile=<name> to tabs (the browsers tool lists them), or change the default with `tabagent profiles default`.");
      throw new TabAgentError("NO_EXTENSION", `The Chrome profile "${name}" is not connected`, "Open that Chrome profile, or choose a connected one (the browsers tool lists them).");
    }
    if (!bound) {
      this.bindings.set(sid, c.browserId);
      this.wants.delete(sid);
      this.liveHub.bound(sid);
    }
    return c;
  }

  /**
   * #248 (MP3a): browsers {action: "switch", profile}. Moves the session to another Chrome profile only when the
   * owner approves it in that profile's side panel (or YOLO is on there); the profile it leaves drops its tabs'
   * ownership. Never silent: every move is asked or shown, and audited as browser.switch.
   */
  private async switchBrowser(meta: SessionMeta, params: Record<string, unknown>): Promise<OutputResponse> {
    const sid = meta.id;
    const asked = typeof params.profile === "string" ? params.profile : "";
    if (!asked.trim() || asked.length > 100) throw new TabAgentError("BAD_REQUEST", "switch needs profile: a Chrome profile name or id (1-100 characters)", "The browsers tool lists them.");
    const to = this.resolveProfile(asked);
    const done = (switched: boolean, prev: string | null): OutputResponse => ({ ok: true, result: { browsers: this.browserList(), bound: this.bindings.get(sid) ?? null, switched, from: prev } });
    if (this.bindings.get(sid) === to) return done(false, to);
    if (!this.live(this.conns.get(to))) await this.waitForExtension(this.opts.extWaitMs ?? 3000, to);
    const c = this.conns.get(to);
    if (!this.live(c)) throw new TabAgentError("NO_EXTENSION", `The Chrome profile "${this.nameOf(to)}" is not connected`, "Open that Chrome profile (TabAgent reconnects on its own), then switch again.");
    // Read the binding only now: another call may have bound the session while this one waited for the target.
    const from = this.bindings.get(sid);
    if (from === to) return done(false, to);
    // Not bound yet: no identity to leave, so this is the same choice as tabs {profile} (D2) and needs no prompt.
    if (!from) {
      this.bindings.set(sid, to);
      this.wants.delete(sid);
      this.liveHub.bound(sid);
      return done(true, null);
    }
    if (!c.features.has(BROWSER_SWITCH_FEATURE)) throw new TabAgentError("UNSUPPORTED", `The TabAgent extension in "${c.name}" is too old to approve a profile switch`, "Update the extension in that profile, or start a new session there.");
    // The profile being left must be able to drop the session's tabs; an old extension there could not.
    const src = this.conns.get(from);
    if (this.live(src) && !src.features.has(BROWSER_SWITCH_FEATURE)) throw new TabAgentError("UNSUPPORTED", `The TabAgent extension in "${src.name}" is too old to hand this session over`, "Update the extension in that profile, or start a new session in the other one.");
    const answer = await this.askSwitch(c, meta, from, to);
    if (!answer.ok) {
      const e = answer.error ?? { code: "PERMISSION_DENIED" as const, message: `The user did not approve moving to "${c.name}"` };
      throw new TabAgentError(e.code, e.message, e.hint);
    }
    // The session ended, or something else moved it, while the owner was deciding: change nothing.
    if (this.bindings.get(sid) !== from) throw new TabAgentError("BAD_REQUEST", "This session's profile changed while the switch was waiting for approval", "Call browsers to see where it is bound now.");
    this.bindings.set(sid, to);
    this.liveHub.bound(sid);
    // Download ids are per profile: the old profile's claims mean nothing in the new one.
    this.downloads.drop(sid);
    this.releaseIn(from, sid);
    const approvedBy = answer.approvedBy ?? "owner";
    this.log(`Session "${meta.label}" moved from Chrome profile "${this.nameOf(from)}" to "${c.name}" (${approvedBy === "yolo" ? "YOLO" : "approved"})`);
    this.audit.event("browser.switch", { from, fromName: this.nameOf(from), to, toName: c.name, session: sid, approvedBy }, { caller: meta.label, session: sid });
    this.pushBrowsers();
    return done(true, from);
  }

  /**
   * #248: the profile `browserId` drops `sid`'s tab ownership now, or on its next connect when it is offline
   * (its extension keeps sessions across restarts). Held only while the bridge runs.
   */
  private releaseIn(browserId: string, sid: string) {
    const c = this.conns.get(browserId);
    if (this.live(c)) {
      if (c.features.has(BROWSER_SWITCH_FEATURE)) c.send({ type: "session.release", sessionId: sid });
      return;
    }
    let set = this.pendingReleases.get(browserId);
    if (!set) this.pendingReleases.set(browserId, (set = new Set()));
    set.add(sid);
  }

  /** #248: releases queued for a profile that was offline when its session moved away. */
  private flushReleases(c: ExtConn) {
    const set = this.pendingReleases.get(c.browserId);
    if (!set || !c.features.has(BROWSER_SWITCH_FEATURE)) return;
    this.pendingReleases.delete(c.browserId);
    for (const sid of set) if (this.bindings.get(sid) !== c.browserId) c.send({ type: "session.release", sessionId: sid });
  }

  /** #248: ask the target browser (its panel, or YOLO there) and wait for the answer, a timeout or its disconnect. */
  private askSwitch(c: ExtConn, meta: SessionMeta, from: string, to: string): Promise<Omit<BrowserSwitchAnswer, "type" | "id">> {
    const id = randomUUID();
    const ms = this.opts.switchWaitMs ?? TIMEOUTS.prompt + 15_000;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish({ ok: false, error: { code: "PROMPT_TIMEOUT", message: `Nobody answered the profile switch to "${c.name}" in time`, hint: "Ask the user to open the TabAgent side panel in that profile and answer, then retry." } }), ms);
      const finish = (a: Omit<BrowserSwitchAnswer, "type" | "id">) => {
        if (!this.switchAsks.delete(id)) return;
        clearTimeout(timer);
        resolve(a);
      };
      this.switchAsks.set(id, { ws: c.ws, done: finish });
      c.send({ type: "browser.switch.ask", id, session: meta, from: { id: from, name: this.nameOf(from) }, to: { id: to, name: c.name } });
    });
  }

  /** #248: the target browser's answer; accepted only from the socket that was asked. */
  private onSwitchAnswer(ws: WebSocket, msg: unknown): boolean {
    const r = BrowserSwitchAnswerSchema.safeParse(msg);
    if (!r.success) return false;
    const w = this.switchAsks.get(r.data.id);
    if (w && w.ws === ws) w.done({ ok: r.data.ok, ...(r.data.approvedBy ? { approvedBy: r.data.approvedBy } : {}), ...(r.data.error ? { error: r.data.error } : {}) });
    return true;
  }

  /** MP11: the kill switch goes to every connected browser. */
  private async killAll(meta: SessionMeta, params: Record<string, unknown>): Promise<OutputResponse> {
    if (!this.extensionConnected && !(await this.waitForExtension(this.opts.extWaitMs ?? 3000))) {
      throw new TabAgentError("NO_EXTENSION", "The TabAgent Chrome extension is not connected", PAIRING_HINT);
    }
    const all = await Promise.all(this.liveConns().map((c) => this.send(meta, "session.kill_all", { ...params }, c)));
    const ok = all.filter((r) => r.ok);
    if (!ok.length) return all[0];
    const paused = ok.every((r) => (r.result as { alreadyPaused?: boolean } | undefined)?.alreadyPaused === true);
    return { ...ok[0], result: { ...(ok[0].result as object), alreadyPaused: paused } };
  }
  /**
   * Stage 0a: bind the approvals page while approvals.publicName is set and a phone is paired or a pairing
   * URL is live; close it otherwise. Serialized, so overlapping calls never bind twice.
   */
  syncApprovalsListener(): Promise<void> {
    const run = async () => {
      const cfg = this.approvals.paired.config();
      const want = !!this.server && !this.stopped && !!cfg.publicName && (cfg.phones.length > 0 || this.approvals.paired.pairingLive());
      if (want && !this.publicListener) {
        this.publicListener = await (this.opts.approvalsListen ?? ((h: RequestListener) => startPublicListener(h)))(this.publicHandler);
        this.audit.event("approval.page", { state: "open", port: this.publicListener.port }, { caller: "bridge" });
      } else if (!want && this.publicListener) {
        const l = this.publicListener;
        this.publicListener = null;
        await l.close();
        this.audit.event("approval.page", { state: "closed" }, { caller: "bridge" });
      }
    };
    const p = this.publicSync.then(run, run);
    this.publicSync = p.catch(() => {});
    return p;
  }

  private tickApprovalsListener() {
    this.syncApprovalsListener().then(
      () => (this.publicError = ""),
      (e) => {
        const m = (e as Error).message;
        if (m !== this.publicError) this.log(`approvals: the approvals page could not start (${m})`);
        this.publicError = m;
      },
    );
  }

  get pairCode() {
    return this.pairing.current();
  }
  newPairCode() {
    return this.pairing.mint();
  }

  async start(): Promise<void> {
    const server = createServer((req, res) =>
      this.onHttp(req, res).catch((e) => this.sendJson(res, 500, { ok: false, error: toTabAgentError(e).toJSON() })),
    );
    server.on("upgrade", (req, socket, head) => {
      if (!this.hostOk(req) || new URL(req.url ?? "/", "http://x").pathname !== "/ext") {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      const origin = String(req.headers.origin ?? "");
      const m = origin.match(/^chrome-extension:\/\/([a-p]{32}|[\w-]+)\/?$/);
      if (!m) {
        // Web pages can open WebSockets to loopback; only extensions may connect.
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onExtSocket(ws, m[1]));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.cfg.port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    try {
      this.cfgMtime = statSync(configPath()).mtimeMs;
    } catch {
      /* no file yet */
    }
    this.timers.push(setInterval(() => this.gcRestSessions(), 60_000));
    this.timers.push(setInterval(() => this.handoff.sweep(), 15_000));
    this.timers.push(setInterval(() => this.checkSilent(), this.opts.heartbeatCheckMs ?? 5_000));
    this.timers.push(setInterval(() => this.tasks.sweep(), 15_000));
    // #171: replay.record changes reach the extension without waiting for an HTTP call; retention runs hourly.
    this.timers.push(setInterval(() => this.refreshConfig(), 5_000));
    this.timers.push(setInterval(() => this.refreshSessionNames(), 2_000));
    this.timers.push(setInterval(() => this.pruneRecordings(), 60 * 60_000));
    // #218: live view pings, run waits, follow switches and idle.
    this.timers.push(setInterval(() => this.liveHub.tick(), 1_000));
    // Stage 0a: a pairing URL expiring, or a phone paired or revoked from another process.
    this.timers.push(setInterval(() => this.tickApprovalsListener(), 5_000));
    this.pruneRecordings();
    for (const t of this.timers) t.unref();
    this.tickApprovalsListener();
    await this.auth.start();
  }

  async stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    clearTimeout(this.rebindTimer);
    this.liveHub.closeAll();
    await this.auth.stop();
    this.agents.stop();
    this.captcha.abortAll();
    this.approvals.stop();
    await this.publicSync;
    if (this.publicListener) {
      const l = this.publicListener;
      this.publicListener = null;
      await l.close();
    }
    await this.handoff.stop();
    for (const { transport } of this.mcpSessions.values()) await transport.close().catch(() => {});
    for (const c of this.conns.values()) c.ws.terminate();
    for (const c of this.wss.clients) c.terminate();
    const closed = new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    // Drop lingering sockets (a dropped inbox stream can leave one half-open) so close() does not wait on them.
    this.server?.closeAllConnections?.();
    await closed;
  }

  // -------------------------------------------------------------------------
  // Extension link (D4, D5, D11)
  // -------------------------------------------------------------------------
  private sendTo(ws: WebSocket, m: BridgeToExt) {
    if (ws.readyState === 1) ws.send(JSON.stringify(m));
  }

  private refuse(ws: WebSocket, code: ErrorCode, message: string, hint?: string) {
    this.sendTo(ws, { type: "error", error: { code, message, ...(hint ? { hint } : {}) } });
    setTimeout(() => ws.close(4001, message.slice(0, 100)), 50);
  }

  private onExtSocket(ws: WebSocket, extId: string) {
    let authed = false;
    const helloTimer = setTimeout(() => !authed && ws.close(4000, "no hello"), 5000);
    ws.on("message", (data) => {
      let raw: unknown;
      try {
        raw = JSON.parse(String(data));
      } catch {
        return;
      }
      if (authed) {
        const c = this.connOf(ws);
        if (c) c.lastSeen = this.now();
        this.onExtMessage(ws, raw);
        return;
      }
      clearTimeout(helloTimer);
      authed = this.onHello(ws, extId, raw);
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      const c = this.connOf(ws);
      if (c) this.dropConn(c, "disconnected");
      this.failPending(ws, c && this.conns.size ? `The Chrome profile "${c.name}" disconnected` : "The TabAgent extension disconnected");
      this.handoff.onSocketClosed(ws);
    });
    ws.on("error", () => {});
  }

  /** Returns true when the socket is now the authenticated extension link. */
  private onHello(ws: WebSocket, extId: string, raw: unknown): boolean {
    const h = HelloSchema.safeParse(normalizeHello(raw));
    if (!h.success) {
      this.refuse(ws, "UNAUTHORIZED", "Expected hello as the first message");
      return false;
    }
    const hello = h.data;
    this.auth.bridge.onHello(raw);
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      const hint = versionMismatchHint(hello.protocolVersion);
      this.refuse(ws, "VERSION_MISMATCH", `Protocol version mismatch: extension ${hello.protocolVersion}, bridge ${PROTOCOL_VERSION}`, hint);
      this.log(`Refused extension ${extId}: ${hint}`);
      return false;
    }
    // MP6: a legacy extension (no browserId) keeps v1's rule against another legacy extension id.
    const otherLegacy = hello.browserId ? undefined : this.liveConns().find((c) => c.legacy && c.id !== extId);
    if (otherLegacy) {
      this.refuse(
        ws,
        "UNAUTHORIZED",
        `Another TabAgent extension (${otherLegacy.id}) is already connected to this bridge; v1 allows one connection.`,
        "Disable the other TabAgent extension or close that Chrome profile, then reconnect.",
      );
      return false;
    }
    const known = this.cfg.extensionIds.includes(extId);
    if (hello.secret && hello.secret === this.cfg.secret && known) {
      if (this.refuseDuplicate(ws, hello)) return false;
      const c = this.attachExt(ws, extId, hello);
      this.sendTo(ws, { type: "welcome", protocolVersion: PROTOCOL_VERSION, bridgeVersion: BRIDGE_VERSION, features: BRIDGE_FEATURES });
      this.afterWelcome(c);
      return true;
    }
    if (hello.pairCode) {
      const r = this.pairing.check(hello.pairCode);
      if (r !== "ok") {
        const msg =
          r === "wrong"
            ? "Wrong pairing code."
            : r === "expired"
              ? "The pairing code expired."
              : "No valid pairing code (it was used, or invalidated after 5 wrong attempts).";
        this.refuse(ws, "UNAUTHORIZED", msg, "Run `tabagent pair` for a new code.");
        return false;
      }
      if (this.refuseDuplicate(ws, hello)) return false;
      if (!known) this.cfg.extensionIds.push(extId);
      saveConfig(this.cfg);
      const c = this.attachExt(ws, extId, hello);
      this.sendTo(ws, { type: "welcome", protocolVersion: PROTOCOL_VERSION, bridgeVersion: BRIDGE_VERSION, secret: this.cfg.secret, features: BRIDGE_FEATURES });
      this.afterWelcome(c);
      this.log(`Paired with extension ${extId}${hello.browserId ? ` (Chrome profile "${c.name}")` : ""}`);
      return true;
    }
    if (hello.secret && hello.secret === this.cfg.secret) {
      this.refuse(ws, "UNAUTHORIZED", `Extension ${extId} is not paired with this bridge.`, "Pair it with a code from `tabagent pair`.");
    } else if (hello.secret) {
      this.refuse(ws, "UNAUTHORIZED", "Unknown secret; pair again with a code from `tabagent pair`.");
    } else {
      this.refuse(ws, "UNAUTHORIZED", "Not paired. Enter the pairing code from `tabagent status` or `tabagent pair`.");
    }
    return false;
  }

  /**
   * MP7: refuse a hello that takes over a healthy connection of the same browserId for the third time in a
   * minute (a copied profile). An ordinary reload does not count: the old worker's socket is closed or silent.
   */
  private refuseDuplicate(ws: WebSocket, hello: Hello): boolean {
    if (!hello.browserId) return false;
    // #224: the extension reloading itself on the owner's request is not a copied profile.
    if (this.reloader.reloading(hello.browserId)) return false;
    const old = this.conns.get(hello.browserId);
    const t = this.now();
    if (!this.live(old) || t - old.lastSeen > HEALTHY_MS) return false;
    const recent = (this.takeovers.get(hello.browserId) ?? []).filter((x) => t - x < DUPLICATE_WINDOW_MS);
    if (recent.length + 1 >= DUPLICATE_TAKEOVERS) {
      this.takeovers.set(hello.browserId, recent);
      this.audit.event("browser.duplicate", { browserId: hello.browserId, browserName: hello.browserName ?? null }, { caller: "bridge" });
      this.refuse(
        ws,
        "UNAUTHORIZED",
        `Two Chrome profiles report the same TabAgent browser id (${shortBrowserId(hello.browserId)}), probably a copied profile.`,
        "In the newer profile, open the TabAgent side panel and use Reset profile id, then reconnect.",
      );
      return true;
    }
    recent.push(t);
    this.takeovers.set(hello.browserId, recent);
    return false;
  }

  private attachExt(ws: WebSocket, extId: string, hello: Hello): ExtConn {
    const legacy = !hello.browserId;
    const browserId = hello.browserId ?? LEGACY_BROWSER_PREFIX + extId;
    const old = this.conns.get(browserId);
    const now = this.now();
    const name = legacy ? LEGACY_BROWSER_NAME : (hello.browserName ?? this.cfg.browsers?.find((b) => b.id === browserId)?.name ?? `Profile ${shortBrowserId(browserId)}`);
    const c: ExtConn = {
      ws,
      id: extId,
      browserId,
      legacy,
      name,
      tabCount: hello.tabCount ?? null,
      version: hello.extensionVersion,
      buildId: hello.buildId ?? null,
      features: new Set(hello.features ?? []),
      lastSeen: now,
      connectedAt: old ? old.connectedAt : now,
      send: (m) => this.sendTo(ws, m),
    };
    this.conns.set(browserId, c);
    // MP6a: a legacy browser back again keeps its sessions; a new browser may be what a dropped legacy one became.
    if (legacy) this.legacyDrops.delete(browserId);
    else for (const drop of this.legacyDrops.values()) drop.since.add(browserId);
    this.log(legacy ? `Extension connected (v${c.version})` : `Extension connected (v${c.version}, Chrome profile "${name}")`);
    this.rememberBrowser(c);
    this.audit.event("browser.connected", { browserId, browserName: name, version: c.version }, { caller: "bridge" });
    if (old && old.ws !== ws) {
      // Same browser reconnecting (D4, per browser since MP2): the newest socket wins and the old one is
      // closed at once. Its read-only in-flight commands move to the new socket; the rest fail fast.
      this.handOver(old.ws, ws);
      this.agents.onExtGone(old.send);
      old.ws.close(4002, "replaced by a newer connection");
      const t = setTimeout(() => old.ws.readyState !== 3 && old.ws.terminate(), REPLACED_CLOSE_GRACE_MS);
      t.unref?.();
    }
    for (const w of [...this.extWaiters]) w();
    return c;
  }

  /** Per-browser state the extension needs right after its welcome, then everyone's browser list. */
  private afterWelcome(c: ExtConn) {
    this.sendRecordingConfig(c);
    this.sendSessionNames(c);
    this.sendGmailConfig(c);
    this.sendLiveConfig(c);
    this.flushReleases(c);
    // #218: the extension keeps no live state across restarts; active subscriptions are sent again.
    this.liveHub.extConnected();
    this.pushBrowsers();
    // MP6a (#241): this may be what a dropped legacy browser became.
    if (!c.legacy) this.scheduleLegacyRebind();
  }

  /** A browser's current connection closed or went silent: only its own state ends (MP12). */
  private dropConn(c: ExtConn, why: "disconnected" | "silent") {
    if (this.conns.get(c.browserId) !== c) return;
    this.conns.delete(c.browserId);
    if (c.legacy) this.legacyDrops.set(c.browserId, { at: this.now(), since: new Set() });
    this.log(c.legacy ? "Extension disconnected" : `Extension disconnected (Chrome profile "${c.name}")`);
    this.audit.event("browser.disconnected", { browserId: c.browserId, browserName: c.name, reason: why }, { caller: "bridge" });
    this.approvals.onExtGone(c.browserId);
    this.agents.onExtGone(c.send);
    this.liveHub.extGone(c.browserId);
    this.pushBrowsers();
  }

  /** MP8/MP10/MP5: name, tab count and "Make default" from a browser's side panel. */
  private onBrowserMessage(c: ExtConn, msg: unknown): boolean {
    const u = BrowserUpdateSchema.safeParse(msg);
    if (u.success) {
      let changed = false;
      if (u.data.tabCount !== undefined && u.data.tabCount !== c.tabCount) {
        c.tabCount = u.data.tabCount;
        changed = true;
      }
      if (!c.legacy && u.data.browserName && u.data.browserName !== c.name) {
        c.name = u.data.browserName;
        this.rememberBrowser(c);
        changed = true;
      }
      if (changed) this.pushBrowsers();
      return true;
    }
    const d = BrowsersSetDefaultSchema.safeParse(msg);
    if (d.success) {
      let ok = true;
      try {
        this.setDefaultBrowser(d.data.browserId);
      } catch {
        ok = false;
      }
      c.send({ type: "browsers.defaultSet", id: d.data.id, ok });
      return true;
    }
    return false;
  }

  /** Move retry-safe in-flight commands from a replaced socket to its successor; fail the others now. */
  private handOver(from: WebSocket, to: WebSocket) {
    for (const [id, p] of this.pending) {
      if (p.ws !== from) continue;
      if (!retrySafe(p.tool, p.params)) {
        clearTimeout(p.timer);
        this.pending.delete(id);
        this.handoff.commandEnded(id);
        p.resolve({
          ok: false,
          error: { code: "NO_EXTENSION", message: "The TabAgent extension reconnected while the command was running; it was not re-sent because it may have already run", hint: "Check the page state, then retry." },
        });
        continue;
      }
      p.ws = to;
      this.sendTo(to, { type: "command", id, session: p.meta, tool: p.tool, params: p.params });
    }
  }

  private failPending(ws: WebSocket, message: string) {
    // #248: a profile switch waiting on this socket fails too; the session stays where it was.
    for (const w of [...this.switchAsks.values()]) if (w.ws === ws) w.done({ ok: false, error: { code: "NO_EXTENSION", message, hint: "The session stays in its current profile. Reopen that profile, then switch again." } });
    for (const [id, p] of this.pending) {
      if (p.ws !== ws) continue;
      clearTimeout(p.timer);
      this.pending.delete(id);
      this.handoff.commandEnded(id);
      p.resolve({ ok: false, error: { code: "NO_EXTENSION", message, hint: PAIRING_HINT } });
    }
  }

  /** D11: close a socket silent for 45s and fail its in-flight commands with NO_EXTENSION. */
  checkSilent(now = this.now()) {
    // Multi-profile: every browser has its own clock; a silent one never takes the others down.
    for (const e of [...this.conns.values()]) {
      if (now - e.lastSeen <= TIMEOUTS.silentSocket) continue;
      this.log(e.legacy ? "Extension silent for 45s; closing the socket" : `Chrome profile "${e.name}" silent for 45s; closing its socket`);
      this.dropConn(e, "silent");
      this.failPending(e.ws, "The TabAgent extension stopped responding (no ping for 45s)");
      this.handoff.onSocketClosed(e.ws);
      e.ws.terminate();
    }
  }

  private onExtMessage(ws: WebSocket, msg: any) {
    if (this.auth.bridge.onExtMessage(msg, ws, (m) => this.sendTo(ws, m as unknown as BridgeToExt))) return;
    if (this.captcha.onExtMessage(msg, ws, (m) => this.sendTo(ws, m as unknown as BridgeToExt))) return;
    if (this.handoff.onExtMessage(msg, ws)) return;
    // Multi-profile: "the paired extension socket" is now any browser's current socket (MP12).
    const c = this.connOf(ws);
    // #108: prompt mirror and answers only from a current paired socket, kept per browser.
    if (this.approvals.onExtMessage(msg, c ? c.browserId : false, (m) => this.sendTo(ws, m as BridgeToExt))) return;
    // AD2/AD14: agents.* only on a current paired extension socket.
    if (c && this.agents.onExtMessage(msg, c.send, c.browserId)) return;
    if (c && this.onBrowserMessage(c, msg)) return;
    if (this.onSwitchAnswer(ws, msg)) return;
    // #224: the ack for `tabagent extension reload`; also from a socket the reload already replaced.
    if (this.reloader.onExtMessage(msg)) return;
    if (c && this.onTasksMessage(ws, msg)) return;
    // #174: the Replay page's Upload to S3 button; paired socket only, never forced (RD10, RD11).
    if (c && onRecordingUploadMessage(msg, (m) => this.sendTo(ws, m), { audit: this.audit })) return;
    if (c && this.onRecordingMessage(ws, msg)) return;
    if (c && this.onGmailSet(msg)) return;
    if (c && this.onLiveMessage(c, msg)) return;
    // #172: the Replay page and the panel's Recordings list read (and delete) only over this socket (RD8).
    // #189: renames come only from the user's extension pages, over this socket; no tool can rename.
    if (c && onSessionNamesMessage(msg, { store: this.sessionNames, send: (m) => this.sendTo(ws, m as BridgeToExt), changed: () => this.sendSessionNames(), audited: (data) => this.audit.event("session.renamed", data, { caller: "extension" }) })) return;
    if (c && onRecordingReadMessage(msg, { store: this.recordings, nameOf: (s) => this.sessionNames.forSession(s), send: (m) => this.sendTo(ws, m as BridgeToExt), audited: (event, data, session) => this.audit.event(event, data, { caller: "extension", ...(session ? { session } : {}) }) })) return;
    switch (msg?.type) {
      case "ping":
        this.sendTo(ws, { type: "pong" });
        return;
      case "result":
        return this.onResult(ws, msg);
      case "event":
        this.audit.event(String(msg.event), msg.data && typeof msg.data === "object" ? msg.data : undefined, { caller: "extension", ...(c ? { browser: { id: c.browserId, name: c.name } } : {}) });
        // The user ended a session from the side panel: its open task ends with it.
        if (msg.event === "session.ended" && typeof msg.data?.sessionId === "string") this.tasks.sessionEnded(msg.data.sessionId);
        this.log(`extension event: ${msg.event}`);
        return;
      case "files.resolve":
        return this.onFilesResolve(ws, msg);
      case "workflow.hash":
        return this.onWorkflowHash(ws, msg);
    }
  }

  /** #69: digest of a completed workflow download for the run manifest; never its path or bytes. */
  private onWorkflowHash(ws: WebSocket, raw: unknown) {
    const r = WorkflowHashSchema.safeParse(raw);
    if (!r.success) return;
    const { id, filename, bytes } = r.data;
    void hashDownload(filename, bytes).then(
      (sha256) => this.sendTo(ws, { type: "workflow.hashed", id, sha256 }),
      () => this.sendTo(ws, { type: "workflow.hashed", id }),
    );
  }

  /** #11: validate upload paths only once the extension (after its gates) asks for them. */
  private onFilesResolve(ws: WebSocket, raw: unknown) {
    const r = FilesResolveSchema.safeParse(raw);
    if (!r.success) return;
    const { id, commandId, paths } = r.data;
    const reply = (m: Omit<Extract<BridgeToExt, { type: "files.resolved" }>, "type" | "id">) => this.sendTo(ws, { type: "files.resolved", id, ...m });
    const p = this.pending.get(commandId);
    if (!p || p.ws !== ws || p.tool !== "act.upload") return reply({ ok: false, error: { code: "BAD_REQUEST", message: "No in-flight act.upload with that id" } });
    const asked = new Set((p.params.paths as string[]) ?? []);
    if (!paths.every((x) => asked.has(x))) return reply({ ok: false, error: { code: "BAD_REQUEST", message: "Paths differ from the act.upload command" } });
    try {
      reply({ ok: true, paths: resolveUploads(paths, this.cfg.uploadDirs) });
    } catch (e) {
      reply({ ok: false, error: toTabAgentError(e).toJSON() });
    }
  }

  private onResult(ws: WebSocket, raw: any) {
    const p = this.pending.get(String(raw?.id));
    // A result counts only from the socket the command went to: no cross-talk between browsers (D3).
    if (!p || p.ws !== ws) return;
    this.pending.delete(raw.id);
    clearTimeout(p.timer);
    this.handoff.commandEnded(raw.id);
    // The task's own start/end events are its audit records.
    if (p.tool === "task.end") {
      p.resolve(raw.ok ? { ok: true, result: raw.result } : { ok: false, error: TabAgentError.from(raw.error ?? {}).toJSON() });
      return;
    }
    const who = this.whoFor(p.meta, p.browserId);
    const env = ResultEnvelopeSchema.safeParse(raw);
    if (env.success) this.audit.record({ ...env.data.audit, durationMs: env.data.audit.durationMs ?? Math.max(0, this.now() - p.startedAt) }, who);
    else {
      // Legacy extension (no audit record): log a minimal record without params (D20).
      const code = raw?.error?.code;
      this.audit.minimal(p.tool, raw?.ok ? "ok" : code === "PERMISSION_DENIED" ? "denied" : "error", who, raw?.ok ? undefined : TabAgentError.from(raw?.error ?? {}).code, "extension sent no audit record", this.now() - p.startedAt);
    }
    const out: OutputResponse = { ok: !!raw.ok };
    if (raw.ok) out.result = raw.result;
    else out.error = TabAgentError.from(raw.error ?? {}).toJSON();
    if (typeof raw.snapshotDiff === "string") out.snapshotDiff = raw.snapshotDiff;
    if (raw.navigation && typeof raw.navigation === "object") out.navigation = raw.navigation;
    if (Array.isArray(raw.dialogs)) out.dialogs = raw.dialogs;
    if (Array.isArray(raw.downloads)) out.downloads = raw.downloads;
    // Pre-D14 extensions put the diff inside the result; lift it so it is wrapped the same way.
    const res = out.result as Record<string, unknown> | undefined;
    if (res && typeof res === "object" && typeof res.snapshotDiff === "string" && out.snapshotDiff === undefined) {
      const { snapshotDiff, ...rest } = res;
      out.snapshotDiff = snapshotDiff as string;
      out.result = rest;
    }
    p.resolve(out);
  }

  /** Wait for a browser (by id), or for any browser, to connect. */
  waitForExtension(ms: number, browserId?: string): Promise<boolean> {
    const ready = () => (browserId ? this.live(this.conns.get(browserId)) : this.extensionConnected);
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const check = () => {
        if (!ready()) return;
        clearTimeout(t);
        this.extWaiters.delete(check);
        resolve(true);
      };
      const t = setTimeout(() => {
        this.extWaiters.delete(check);
        resolve(false);
      }, ms);
      this.extWaiters.add(check);
    });
  }

  // -------------------------------------------------------------------------
  // Dispatch
  // -------------------------------------------------------------------------
  /** Run one tool call; never throws. The response is NOT yet wrapped. */
  async dispatchRaw(meta: SessionMeta, toolName: string, rawParams: unknown): Promise<OutputResponse> {
    const tool = getTool(toolName);
    const started = this.now();
    try {
      if (!tool) throw new TabAgentError("BAD_REQUEST", `Unknown tool "${toolName}"`, "GET /v1/tools lists tools.");
      const params = validateParams(tool, rawParams);
      if (tool.name === "browsers" && params.action === "switch") return await this.switchBrowser(meta, params);
      if (tool.handledBy === "bridge") return await this.bridgeTool(meta, tool.name, params);
      if (tool.name === "session.kill_all") return await this.killAll(meta, params);
      const task = this.tasks.openTask(meta.id);
      const taskId = task?.explicit && !this.endingTasks.has(task.taskId) ? task.taskId : null;
      const call = this.dispatchBrowser(meta, tool.name, params, taskId);
      if (!taskId) return await call;
      let calls = this.taskCalls.get(taskId);
      if (!calls) this.taskCalls.set(taskId, (calls = new Set()));
      calls.add(call);
      try {
        return await call;
      } finally {
        calls.delete(call);
        if (calls.size === 0) this.taskCalls.delete(taskId);
      }
    } catch (e) {
      const err = toTabAgentError(e);
      this.audit.minimal(tool?.name ?? String(toolName).slice(0, 64), err.code === "PERMISSION_DENIED" ? "denied" : "error", this.whoFor(meta), err.code, undefined, this.now() - started);
      return { ok: false, error: err.toJSON() };
    }
  }

  private async dispatchBrowser(meta: SessionMeta, tool: string, params: Record<string, unknown>, taskId: string | null): Promise<OutputResponse> {
    // D2: the session's own browser (bound on its first routed call); never another one.
    const conn = await this.route(meta, tool, params);
    this.liveHub.acted(meta.id);
    if (tool === "act.upload" && !conn.features.has("files.resolve")) params.paths = resolveUploads(params.paths as string[], this.cfg.uploadDirs);
    const resp = await this.send(meta, tool, params, conn, conn.features.has(TASK_TAB_CLEANUP_FEATURE) ? taskId : undefined);
    if (resp.ok && tool === "session.end") this.tasks.sessionEnded(meta.id);
    // #248: a result after a profile switch must not re-add the old profile's download ids.
    return resp.ok ? this.afterResult(meta, tool, resp, this.bindings.get(meta.id) !== conn.browserId) : resp;
  }

  /** Wrapped response for the output edge (D21). MCP, REST and CLI all go through here. */
  async call(meta: SessionMeta, toolName: string, params: unknown): Promise<OutputResponse> {
    return wrapResponse(await this.dispatchRaw(meta, toolName, params), getTool(toolName)).response;
  }

  private afterResult(meta: SessionMeta, tool: string, resp: OutputResponse, movedAway = false): OutputResponse {
    const r = resp.result as Record<string, any> | undefined;
    if (!movedAway) {
      this.downloads.note(meta.id, resp.downloads);
      if ((tool === "downloads.wait" || tool === "downloads.start") && r) this.downloads.noteOne(meta.id, r);
      if (tool === "downloads.list" && r) this.downloads.note(meta.id, r.downloads);
      if (r && typeof r === "object" && Array.isArray(r.downloads) && tool !== "downloads.list") this.downloads.note(meta.id, r.downloads);
    }
    if (r && typeof r === "object" && r.__bridgeRead) {
      const { __bridgeRead: br, ...rest } = r;
      try {
        const id = Number(br.id ?? rest.id);
        const path = this.downloads.check(meta.id, id, String(br.path));
        const content = readDownload(path, this.cfg.maxReadBytes);
        return { ...resp, result: { id, mime: br.mime ?? rest.mime, ...content } };
      } catch (e) {
        const err = toTabAgentError(e);
        this.audit.minimal(tool, "error", this.whoFor(meta), err.code, "bridge file read");
        return { ok: false, error: err.toJSON() };
      }
    }
    return resp;
  }

  /** How long the bridge waits for a command. auth.handoff waits as long as the configured handoff timeout (#61). */
  commandTimeoutMs(tool: string, params: Record<string, unknown>, meta?: SessionMeta): number {
    const t = Number(params.timeout ?? 0) || defaultTimeout(tool);
    const extra = tool === "auth.handoff" ? Math.max(authExtraTimeout(tool), this.handoff.timeoutMs()) : authExtraTimeout(tool);
    // Generous: a permission prompt (120s) plus the tool's own timeout plus slack.
    return TIMEOUTS.prompt + Math.min(t, TIMEOUTS.max) + 15_000 + extra + (meta ? captchaExtraTimeout(tool, meta) : 0);
  }

  private send(meta: SessionMeta, tool: string, params: Record<string, unknown>, conn: ExtConn, taskId?: string | null): Promise<OutputResponse> {
    const id = randomUUID();
    const ms = this.commandTimeoutMs(tool, params, meta);
    const ws = conn.ws;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.handoff.commandEnded(id);
        const message = `${tool} did not finish in ${Math.round(ms / 1000)}s`;
        // The caller has its answer; the extension must stop too, or the command keeps its tab lock
        // and every later call on that tab queues behind it until it times out as well.
        this.sendTo(ws, { type: "command.cancel", id, reason: message });
        resolve({ ok: false, error: { code: "TIMEOUT", message } });
      }, ms);
      this.pending.set(id, { resolve, timer, ws, meta, tool, params, startedAt: this.now(), browserId: conn.browserId });
      this.sendTo(ws, { type: "command", id, session: meta, tool, params, taskId });
    });
  }

  endSession(sessionId: string) {
    this.liveHub.sessionEnded(sessionId);
    // #242: a Codex thread joined to this session on timing loses the link.
    this.agents.discovery.sessionEnded(sessionId);
    this.runs.delete(sessionId);
    this.downloads.drop(sessionId);
    this.tasks.sessionEnded(sessionId);
    this.bindings.delete(sessionId);
    this.wants.delete(sessionId);
    // Session ids are unique, so a browser that never saw this one ignores it.
    this.sendToBrowsers({ type: "session.closed", sessionId });
  }

  gcRestSessions(now = this.now()) {
    for (const [k, s] of this.restSessions) {
      // A session with a live inbox stream is in use even when it makes no calls (AD4).
      if (!s.persistent && !this.agents.inbox.get(k) && now - s.lastSeen > TIMEOUTS.restSessionIdle) {
        this.restSessions.delete(k);
        this.endSession(s.meta.id);
      }
    }
  }

  // -------------------------------------------------------------------------
  // HTTP (D2)
  // -------------------------------------------------------------------------
  private hostOk(req: IncomingMessage) {
    const host = String(req.headers.host ?? "");
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`;
  }

  /** Browser Origin allowed only if it is the paired extension. No Origin (CLI, agents) is fine. */
  private originOk(req: IncomingMessage) {
    const origin = req.headers.origin;
    if (!origin) return true;
    return this.cfg.extensionIds.some((id) => origin === `chrome-extension://${id}`);
  }

  /** Live reload of tokens, upload dirs and the task idle gap (#158) when the CLI edits config.json. */
  private refreshConfig() {
    try {
      const m = statSync(configPath()).mtimeMs;
      if (m === this.cfgMtime) return;
      this.cfgMtime = m;
      const raw = JSON.parse(readFileSync(configPath(), "utf8"));
      this.cfg.tokens = raw.tokens ?? [];
      if (Array.isArray(raw.uploadDirs)) this.cfg.uploadDirs = raw.uploadDirs;
      this.cfg.taskIdleMin = raw.taskIdleMin;
      // MP5: a default set by another process (an older CLI writing config.json directly).
      const before = this.cfg.defaultBrowser;
      if (typeof raw.defaultBrowser === "string") this.cfg.defaultBrowser = raw.defaultBrowser;
      else delete this.cfg.defaultBrowser;
      if (this.cfg.defaultBrowser && this.cfg.defaultBrowser !== before) this.rebindAllLegacy("default");
      this.cfg.replay = raw.replay && typeof raw.replay === "object" ? raw.replay : undefined;
      const mode = recordModeOf(this.cfg);
      const motion = motionModeOf(this.cfg);
      const idle = idleCloseMsOf(this.cfg);
      this.recordings.motionMaxBytes = motionMaxBytesOf(this.cfg);
      if (mode !== this.recordMode || motion !== this.motionMode || idle !== this.idleCloseMs) {
        this.recordMode = mode;
        this.motionMode = motion;
        this.idleCloseMs = idle;
        this.sendRecordingConfig();
      }
      // #188: `tabagent config gmail.allow on|off` reaches the extension without waiting for a request.
      if (raw.gmail && typeof raw.gmail === "object") this.cfg.gmail = raw.gmail;
      else delete this.cfg.gmail;
      const gmail = gmailAllowOf(this.cfg);
      if (gmail !== this.gmailAllow) {
        this.gmailAllow = gmail;
        this.sendGmailConfig();
      }
      // #218: `tabagent config live.*` reaches the extension and the viewers without waiting for a request.
      if (raw.live && typeof raw.live === "object") this.cfg.live = raw.live;
      else delete this.cfg.live;
      this.applyLiveSettings();
    } catch {
      /* keep current */
    }
  }

  principal(req: IncomingMessage): Principal | null {
    this.refreshConfig();
    return authenticate(this.cfg, bearerOf(req.headers.authorization));
  }

  private sendJson(res: ServerResponse, status: number, body: unknown) {
    if (res.headersSent) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  private err(res: ServerResponse, code: ErrorCode, message: string, status = STATUS[code] ?? 200) {
    this.sendJson(res, status, { ok: false, error: { code, message } });
  }

  private async readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 10 * 1024 * 1024) throw new TabAgentError("TOO_LARGE", "Body too large");
      chunks.push(c as Buffer);
    }
    const s = Buffer.concat(chunks).toString("utf8");
    if (!s) return undefined;
    try {
      return JSON.parse(s);
    } catch {
      throw new TabAgentError("BAD_REQUEST", "Body is not valid JSON");
    }
  }

  private async onHttp(req: IncomingMessage, res: ServerResponse) {
    if (!this.hostOk(req)) return this.err(res, "UNAUTHORIZED", "Bad Host header", 403);
    if (!this.originOk(req)) return this.err(res, "UNAUTHORIZED", "Browser origins are not allowed", 403);
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.port}`);
    const path = url.pathname;

    if (path === "/v1/health" && req.method === "GET") {
      return this.sendJson(res, 200, { ok: true, bridgeVersion: BRIDGE_VERSION, protocolVersion: PROTOCOL_VERSION });
    }

    const who = this.principal(req);
    if (!who) return this.err(res, "UNAUTHORIZED", "Missing or invalid bearer token", 401);

    if (path.startsWith("/v1/admin/")) return this.auth.onAdmin(req, res, who.kind === "secret", path, () => this.readBody(req));
    // RD12: a malformed run id is refused, not dropped: the caller expects to find its recordings by it.
    const run = runTagFromHeaders(req.headers);
    if (!run.ok) return this.err(res, "BAD_REQUEST", `x-tabagent-run: ${run.error}`);
    if (path === "/mcp") return this.onMcp(req, res, who, url);
    if (path === INBOX_PATH && req.method === "GET") return this.onInbox(req, res, who, url);
    if (path === "/v1/live" && req.method === "GET") return this.onLive(req, res, who, url);
    if (path === "/v1/live/sessions" && req.method === "GET") {
      if (!this.liveSettings.enabled) return this.sendJson(res, 403, { ok: false, error: { code: "PERMISSION_DENIED", message: "Live view outside the browser is off", hint: LIVE_OFF_HINT } });
      return this.sendJson(res, 200, { ok: true, sessions: this.liveHub.list({ name: who.name, viewer: viewerCapable(who) }) });
    }

    if (path === "/v1/tools" && req.method === "GET") {
      let list;
      try {
        list = toolsForProfiles(url.searchParams.get("profile") ?? "full");
      } catch (e) {
        return this.err(res, "BAD_REQUEST", (e as Error).message);
      }
      const tools = list.map((t) => ({ name: t.name, group: t.group, description: t.description, level: t.level, sensitive: t.sensitive ?? null, profiles: t.profiles }));
      return this.sendJson(res, 200, { ok: true, tools });
    }
    if (path === "/v1/status" && req.method === "GET") {
      return this.sendJson(res, 200, {
        ok: true,
        bridgeVersion: BRIDGE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        extension: this.extensionConnected,
        extensionVersion: this.extensionVersion,
        paired: this.cfg.extensionIds.length > 0,
        pairCode: who.kind === "secret" ? this.pairCode : undefined,
        mcpSessions: this.mcpSessions.size,
        restSessions: this.restSessions.size,
        browsers: this.browserList(),
        defaultBrowser: this.cfg.defaultBrowser ?? null,
      });
    }
    if (path === "/v1/browsers" && req.method === "GET") {
      return this.sendJson(res, 200, { ok: true, browsers: this.browserList(), defaultBrowser: this.cfg.defaultBrowser ?? null });
    }
    if (path === "/v1/browsers/default" && req.method === "POST") {
      if (who.kind !== "secret") return this.err(res, "UNAUTHORIZED", "Only the local owner can set the default Chrome profile", 403);
      let body: any;
      try {
        body = (await this.readBody(req)) ?? {};
        const want = body.browser;
        if (want !== null && typeof want !== "string") throw new TabAgentError("BAD_REQUEST", "Expected {browser: <name or id> | null}");
        const id = this.setDefaultBrowser(want);
        return this.sendJson(res, 200, { ok: true, defaultBrowser: id, browsers: this.browserList() });
      } catch (e) {
        const er = toTabAgentError(e);
        return this.err(res, er.code, er.message);
      }
    }
    // #224: `tabagent extension reload | version`. Local owner only; never a tool, so no agent token or MCP client reaches it.
    if (path === "/v1/extension" || path === "/v1/extension/reload") {
      if (who.kind !== "secret") return this.err(res, "UNAUTHORIZED", "Only the local owner can reload or inspect the extension", 403);
      if (path === "/v1/extension" && req.method === "GET") {
        const browsers = this.liveConns().map((c) => ({ browserId: c.browserId, name: c.name, version: c.version, buildId: c.buildId, reload: c.features.has(EXTENSION_RELOAD_FEATURE) }));
        return this.sendJson(res, 200, { ok: true, browsers });
      }
      if (path === "/v1/extension/reload" && req.method === "POST") {
        try {
          const body = ((await this.readBody(req)) ?? {}) as { browser?: unknown };
          if (body.browser !== undefined && typeof body.browser !== "string") throw new TabAgentError("BAD_REQUEST", "Expected {browser?: <name or id>}");
          let targets = this.liveConns();
          if (typeof body.browser === "string") {
            const id = this.resolveProfile(body.browser);
            targets = targets.filter((c) => c.browserId === id);
            if (!targets.length) throw new TabAgentError("NO_EXTENSION", `The Chrome profile "${this.nameOf(id)}" is not connected`);
          }
          if (!targets.length) throw new TabAgentError("NO_EXTENSION", "No TabAgent extension is connected", PAIRING_HINT);
          const results = await this.reloader.reloadAll(targets);
          return this.sendJson(res, 200, { ok: results.every((r) => r.outcome === "reloaded"), results });
        } catch (e) {
          const er = toTabAgentError(e);
          return this.err(res, er.code, er.message);
        }
      }
      return this.err(res, "NOT_FOUND", `No route ${req.method} ${path}`);
    }
    if (path === "/v1/pair" && req.method === "POST") {
      if (who.kind !== "secret") return this.err(res, "UNAUTHORIZED", "Only the local owner can create pairing codes", 403);
      return this.sendJson(res, 200, { ok: true, pairCode: this.newPairCode(), expiresInSec: TIMEOUTS.pairCode / 1000 });
    }
    let body: any;
    if (req.method === "POST") {
      try {
        body = (await this.readBody(req)) ?? {};
      } catch (e) {
        const er = toTabAgentError(e);
        return this.err(res, er.code, er.message);
      }
    }
    // #108: approvals outside the side panel. Local owner only; every answer needs presence (approvals/index.ts).
    if (path === "/v1/approvals" || path.startsWith("/v1/approvals/")) {
      if (who.kind !== "secret") return this.err(res, "UNAUTHORIZED", "Only the local owner can see or answer prompts", 403);
      if (path === "/v1/approvals" && req.method === "GET") return this.sendJson(res, 200, { ok: true, ...this.approvals.view() });
      if (path === "/v1/approvals/answer" && req.method === "POST") {
        // Only promptId and answer are read: nothing in the request can stand in for presence.
        const r = await this.approvals.answerWithPresence(body?.promptId, body?.answer);
        return this.sendJson(res, approveStatus(r), r);
      }
      // Stage 0a: paired phones.
      if (path === "/v1/approvals/phones" && req.method === "GET") return this.sendJson(res, 200, { ok: true, ...this.approvals.listPhones(), listening: !!this.publicListener });
      if (path === "/v1/approvals/phones/pair" && req.method === "POST") {
        // Only the name is read: the bridge runs the pair-phone presence check itself.
        const r = await this.approvals.pairPhoneWithPresence(body?.name);
        return this.sendJson(res, r.ok ? 200 : approveStatus({ ok: false, outcome: r.outcome ?? "bad_request" }), r);
      }
      if (path === "/v1/approvals/phones/pair/status" && req.method === "POST") {
        const r = this.approvals.pairStatus(body?.pairingId);
        return this.sendJson(res, r.ok ? 200 : 404, r);
      }
      if (path === "/v1/approvals/phones/pair/confirm" && req.method === "POST") {
        // Sent by `tabagent approve --pair-phone` after the owner typed y (or anything else) at the machine.
        const r = await this.approvals.confirmPairing(body?.pairingId, body?.confirm);
        return this.sendJson(res, 200, r);
      }
      if (path === "/v1/approvals/phones/revoke" && req.method === "POST") {
        const r = await this.approvals.revokePhone(body?.name);
        return this.sendJson(res, r.ok ? 200 : 404, r);
      }
      if (path === "/v1/approvals/phone" && req.method === "POST") {
        const r = await this.approvals.phoneLinkWithPresence(body?.ttlMin);
        return this.sendJson(res, r.ok ? 200 : approveStatus({ ok: false, outcome: r.outcome ?? "bad_request" }), r);
      }
      return this.err(res, "NOT_FOUND", `No route ${req.method} ${path}`);
    }
    if (path === INBOX_ACK_PATH && req.method === "POST") {
      const a = InboxAckSchema.safeParse(body);
      if (!a.success) return this.err(res, "BAD_REQUEST", "Expected {msgId}");
      if (!this.agents.inbox.ack(this.restKey(req, who, url), a.data.msgId)) return this.err(res, "NOT_FOUND", "No unacked push with that msgId for this session");
      return this.sendJson(res, 200, { ok: true });
    }
    if (path === INBOX_EVENT_PATH && req.method === "POST") {
      // AD9: the proxy ignored a channel permission-relay method. Audit only; nothing is relayed.
      const e = InboxEventSchema.safeParse(body);
      if (!e.success) return this.err(res, "BAD_REQUEST", 'Expected {event: "channel.permission_ignored", method}');
      const meta = this.restMeta(req, who, url);
      this.audit.event("agent.channel_permission_ignored", { method: e.data.method, session: meta.id }, { caller: meta.label, session: meta.id });
      return this.sendJson(res, 200, { ok: true });
    }
    if (path === "/v1/session/end" && req.method === "POST") {
      const meta = this.restMeta(req, who, url, body?.session ?? body?.sessionId);
      const key = this.restKey(req, who, url, body?.session ?? body?.sessionId);
      this.restSessions.delete(key);
      this.agents.onSessionEnd(key);
      this.endSession(meta.id);
      return this.sendJson(res, 200, { ok: true });
    }
    // POST /v1/<tool> (canonical: body = params), /v1/call/<tool> and /v1/call {tool, params} (legacy).
    const m = path.match(/^\/v1\/call(?:\/([\w.]+))?$/) ?? path.match(/^\/v1\/([\w.]+)$/);
    if (m && req.method === "POST") {
      const legacy = path.startsWith("/v1/call");
      const toolName = m[1] ?? body.tool;
      if (!getTool(String(toolName ?? ""))) return this.err(res, "NOT_FOUND", `No tool "${toolName}"`);
      const params = legacy ? (body.params ?? (m[1] ? body : {})) : body;
      const meta = this.restMeta(req, who, url, legacy ? body.session : undefined);
      // #242: a stdio proxy's commands are the evidence for joining a Codex thread to its session on timing.
      if (req.headers["x-tabagent-mcp"] === "1") this.agents.discovery.noteCommand(meta.id, String(toolName));
      const out = await this.call(meta, String(toolName), params);
      // AD8: held panel messages ride on the session's next successful result, outside the PAGE_DATA wrapping.
      if (out.ok) this.attachHeld(res, this.restKey(req, who, url, legacy ? body.session : undefined), out);
      return this.sendJson(res, out.ok ? 200 : (STATUS[out.error!.code] ?? 200), out);
    }
    return this.err(res, "NOT_FOUND", `No route ${req.method} ${path}`);
  }

  /** AD8: attach held messages; `delivered` once the response is written, held again if it never is. */
  private attachHeld(res: ServerResponse, key: string, out: OutputResponse) {
    const held: Held[] = this.agents.takeHeld(key);
    if (!held.length) return;
    out.userMessages = held.map((h) => h.text);
    let written = false;
    res.once("finish", () => {
      written = true;
      this.agents.delivered(held);
    });
    res.once("close", () => {
      if (!written) this.agents.restoreHeld(key, held);
    });
  }

  /**
   * AD4/AD5: `GET /v1/inbox`, the stdio proxy's registration stream. Opening it creates the bridge session
   * eagerly (same restKey as the proxy's calls) and links the agent; closing it unlinks the agent at once.
   */
  private onInbox(req: IncomingMessage, res: ServerResponse, who: Principal, url: URL) {
    const key = this.restKey(req, who, url);
    const meta = this.restMeta(req, who, url);
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
    let open = true;
    const conn: InboxConn = {
      write: (event, data) => {
        if (open) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      },
      close: () => {
        if (!open) return;
        open = false;
        res.end();
      },
    };
    const ping = setInterval(() => open && res.write(": ping\n\n"), INBOX_PING_MS);
    ping.unref();
    res.on("close", () => {
      open = false;
      clearInterval(ping);
      this.agents.inbox.close(key, conn);
    });
    const info = { sessionId: meta.id, meta, ...parseInboxHeaders(req.headers) };
    this.agents.inbox.open(key, info, conn);
    conn.write("ready", { sessionId: meta.id });
  }

  /**
   * #218 LV5: `GET /v1/live?session=|run=|follow=active[&fps=][&format=jpeg|png]`, a server-sent event stream of
   * masked frames, steps and status. Bearer auth only (never a token in the query), behind hostOk/originOk.
   */
  private onLive(req: IncomingMessage, res: ServerResponse, who: Principal, url: URL) {
    const q = url.searchParams;
    const session = q.get("session");
    const run = q.get("run");
    const follow = q.get("follow");
    const given = [session, run, follow].filter((x) => x !== null).length;
    if (given !== 1) return this.err(res, "BAD_REQUEST", "Pass exactly one of session=<id>, run=<id> or follow=active");
    let target: LiveTarget;
    if (session !== null) {
      if (!session || session.length > 300) return this.err(res, "BAD_REQUEST", "session must be a session id from GET /v1/live/sessions");
      target = { kind: "session", sessionId: session };
    } else if (run !== null) {
      if (!RUN_ID.test(run)) return this.err(res, "BAD_REQUEST", "run must be 1-128 characters of A-Z a-z 0-9 : _ -");
      target = { kind: "run", runId: run };
    } else {
      if (follow !== "active") return this.err(res, "BAD_REQUEST", "follow must be active");
      target = { kind: "follow" };
    }
    const format = (q.get("format") ?? "jpeg") as LiveFormat;
    if (!(LIVE_FORMATS as readonly string[]).includes(format)) return this.err(res, "BAD_REQUEST", "format must be jpeg or png");
    const fpsRaw = q.get("fps");
    const fps = fpsRaw === null ? undefined : Number(fpsRaw);
    if (fps !== undefined && (!Number.isInteger(fps) || fps < 1)) return this.err(res, "BAD_REQUEST", "fps must be a whole number from 1 to 5");
    let open = true;
    const r = this.liveHub.open(
      { who: { name: who.name, viewer: viewerCapable(who) }, client: liveClientOf(req.headers), target, fps, format },
      {
        write: (chunk) => {
          if (!open) return true;
          if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close", "x-accel-buffering": "no" });
          return res.write(chunk);
        },
        onDrain: (fn) => res.on("drain", fn),
        end: () => {
          if (!open) return;
          open = false;
          if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
          res.end();
        },
      },
    );
    if (!r.ok) return this.sendJson(res, r.status, { ok: false, error: { code: r.code, message: r.message, ...(r.hint ? { hint: r.hint } : {}) } });
    if (!res.headersSent) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close", "x-accel-buffering": "no" });
      res.flushHeaders();
    }
    res.on("close", () => {
      open = false;
      this.liveHub.close(r.viewer);
    });
  }

  private restKey(req: IncomingMessage, who: Principal, url: URL, bodySession?: string) {
    const sess = String(req.headers["x-tabagent-session"] ?? url.searchParams.get("session") ?? bodySession ?? "default").slice(0, 100);
    return `${who.name}:${sess}`;
  }

  /**
   * D8 sessions for REST/CLI: one per credential name plus an optional session name, 30 min idle expiry.
   * The stdio MCP proxy marks its session persistent (x-tabagent-mcp: 1) and ends it on exit.
   */
  restMeta(req: IncomingMessage, who: Principal, url: URL, bodySession?: string): SessionMeta {
    const key = this.restKey(req, who, url, bodySession);
    const proxy = req.headers["x-tabagent-mcp"] === "1";
    const client = String(req.headers["x-tabagent-client"] ?? "").replace(/[^\w .-]/g, "").slice(0, 40);
    let s = this.restSessions.get(key);
    if (!s) {
      const label = who.kind === "token" ? who.name : (proxy && client) || "local";
      s = { meta: { id: `${proxy ? "mcp" : "rest"}:${key}`, label, ...principalMeta(who) }, lastSeen: this.now(), createdAt: this.now(), persistent: proxy };
      this.restSessions.set(key, s);
    } else if (proxy && who.kind === "secret" && client && s.meta.label === "local") s.meta.label = client;
    // `tabagent token auto-captcha` takes effect on the session's next call.
    if (who.autoCaptcha) s.meta.autoCaptcha = true;
    else delete s.meta.autoCaptcha;
    s.lastSeen = this.now();
    if (proxy) {
      // A header that turns malformed clears the chain: a bad header never joins.
      const raw = req.headers[INBOX_HEADERS.pids];
      if (raw !== undefined) s.pids = parsePidChain(String(raw));
    }
    this.liveHub.noteSession(s.meta.id, who.name, s.meta.label);
    this.noteRun(s.meta.id, req.headers);
    // MP3: the Chrome profile this session asked for; read only until it is bound.
    const browser = String(req.headers["x-tabagent-browser"] ?? "").trim().slice(0, 100);
    if (browser && !this.bindings.has(s.meta.id)) this.wants.set(s.meta.id, browser);
    return s.meta;
  }

  private async onMcp(req: IncomingMessage, res: ServerResponse, who: Principal, url: URL) {
    const sid = req.headers["mcp-session-id"] as string | undefined;
    let entry = sid ? this.mcpSessions.get(sid) : undefined;
    let body: unknown;
    if (req.method === "POST") body = await this.readBody(req);
    if (!entry) {
      if (sid) return this.sendJson(res, 404, { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });
      const isInit = Array.isArray(body) ? body.some((m: any) => m?.method === "initialize") : (body as any)?.method === "initialize";
      if (req.method !== "POST" || !isInit) return this.sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32000, message: "No session; send initialize first" }, id: null });
      const profile = url.searchParams.get("profile") ?? this.opts.profile ?? "core";
      try {
        toolsForProfiles(profile);
      } catch (e) {
        return this.sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32602, message: (e as Error).message }, id: null });
      }
      const meta: SessionMeta = { id: `mcp-${randomUUID().slice(0, 8)}`, label: who.kind === "token" ? who.name : "local", ...principalMeta(who) };
      this.liveHub.noteSession(meta.id, who.name, meta.label);
      // MP3: /mcp?browser=<name> (or the header) picks the Chrome profile for this whole MCP session.
      const browser = String(url.searchParams.get("browser") ?? req.headers["x-tabagent-browser"] ?? "").trim().slice(0, 100);
      if (browser) this.wants.set(meta.id, browser);
      const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          this.mcpSessions.set(id, { transport, meta });
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) this.mcpSessions.delete(transport.sessionId);
        this.endSession(meta.id);
      };
      const server = buildMcpServer({
        call: (tool, args) => this.call(meta, tool, args),
        profile,
        onClientInfo: (name) => {
          const n = String(name ?? "").replace(/[^\w .-]/g, "").slice(0, 40);
          if (who.kind === "secret" && n) meta.label = n;
        },
      });
      await server.connect(transport);
      entry = { transport, meta };
    }
    this.noteRun(entry.meta.id, req.headers);
    await entry.transport.handleRequest(req, res, body);
  }
}
