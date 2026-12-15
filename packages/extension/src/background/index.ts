// TabAgent service worker: wires the bridge client, the command router, the
// permission gate, the kill switch, the badge and the UI API together.
// Decisions live in pure modules (policy, prompts, router, audit, badge, bridgeClient).
import { buildIdOf, EXTENSION_RELOAD_FEATURE } from "@tabagent/protocol";
import { BROWSER_SWITCH_FEATURE, BrowserSwitchAskSchema, BROWSERS_FEATURE, BrowsersListSchema, SessionReleaseSchema, LIVE_FEATURE, LIVE_LIMITS, LiveConfigSchema, LiveSubscribeSchema, LiveUnsubscribeSchema, type BrowsersList } from "@tabagent/protocol";
import { AgentGrantSchema, AgentReleaseSchema, AGENTS_FEATURE, APPROVALS_FEATURE, ApprovalsLinkResultSchema, getTool, PROTOCOL_VERSION, RECORDING_CLOSE_FEATURE, RECORDING_FEATURE, RECORDING_IDLE_DEFAULT_MS, RECORDING_UPLOAD_FEATURE, RecordingCloseSchema, RecordingConfigSchema, RecordingMotionCappedSchema, SESSION_NAMES_FEATURE, GMAIL_FEATURE, GmailConfigSchema, TabAgentError, TASKS_FEATURE, TASK_TAB_CLEANUP_FEATURE, validateParams, type Agent, type RecordMode, type SessionMeta } from "@tabagent/protocol";
import { grantTab, releaseGrantedTab } from "./agentGrant";
import { authTaint, credentialGuard } from "./authTaint";
import { authTaintReady } from "./authTaintStore";
import { badgeState, badgeText, BADGE } from "./badge";
import { createBridgeClient, type Status, type WsLike } from "./bridgeClient";
import { createExtensionReload } from "./extensionReload";
import { createBrowserIdentity } from "./browserIdentity";
import { EMAIL_PERMISSIONS } from "../pure/emailNaming";
import { agentHistory, agentSendRequest, agentsSupported, listAgents, onAgentsBridgeMessage, rewatchAgents, sendToAgent, setAgentsSender, setAgentStatusListener, watchAgent, watchedAgents as watchedAgentsList } from "./bridgeAgents";
import { onFilesResolved, rejectAllFiles, setFilesSender } from "./bridgeFiles";
import { labelTask, listTasks, onTasksBridgeMessage, setTasksChangedListener, setTasksSender, tasksSupported } from "./bridgeTasks";
import { __resetSessionNames, onSessionNamesBridgeMessage, onSessionNamesChanged, renameSession, sessionNames, sessionNamesSupported, setSessionNamesSender } from "./bridgeSessionNames";
import { deleteRecording, getRecording, listRecordings, motionSupported, onRecordingsBridgeMessage, recordingFrame, recordingMotionChunk, recordingsReadSupported, recordingsUploadSupported, setRecordingsSender, uploadRecording } from "./bridgeRecordings";
import { menuItemsBuilt, onMenuClick, rebuildMenus, wireContextMenu, type CurrentAgents } from "./contextMenu";
import { agentRowView, chatPageUrl } from "../pure/agents";
import { findChatTab } from "../pure/chatTabs";
import { onAuthBridgeMessage, onHandoffBridgeMessage, setAuthSender } from "./auth"; // M6 auth (registers auth.* handlers)
import { onCaptchaBridgeMessage, setCaptchaSender } from "./captcha"; // #61 (registers captcha.solve + autoCaptcha)
import { allCdpTabs, detachAll, getCdpTab, peekCdpTab } from "./cdp";
import { activityReducer, enrichAgents, initialActivity, type ActivityEvent } from "../pure/liveView";
import { createScreencasts, type Viewer } from "./screencast";
import { CdpDriver, disposeDrivers, driverFor, peekDriver } from "./driver";
import { getDownload } from "./downloads";
import { extraHandlers, fireKilled } from "./handlerRegistry";
import { broadcast, feedAll, feedPush } from "./feed";
import { answerPrompt, authorize, clearGrants, holdApproval, onPrompt, pendingPrompts, prompts, requireSwitch } from "./permissions";
import type { PromptInfo } from "./prompts";
import { policyPrecheck } from "./handlers/policy";
import { mirrorMessage, onBridgeAnswer } from "../pure/promptMirror";
import { isPanelSender } from "../pure/uiSender";
import { createRouter } from "./router";
import { attachTarget, sessionHandlers } from "./sessionTools";
import { endAllHandoffs, endHandoff, endSession, finishTaskTabs, getSession, sessionById, listHandoffs, listSessions, onSessionEnd, onSessionsChanged, ownerOf, refreshSessionsView, resolveTab, restoreSessions, focusSessionTab, sessionsView, setRecordingLookup, setSessionViewLookups, type Session } from "./sessions";
import { createRecorder, type ActiveRecording } from "./recorder";
import { captureLiveFrame, captureMaskedFrame, livePlaceholderFrame, placeholderFrame } from "./recordCapture";
import { createLiveCapture } from "./live";
import { liveTargetTab } from "../pure/liveCapture";
import { tabState } from "./capture";
import { createMotionLoop } from "./motion";

import { recordingWanted } from "../pure/recording";
import { siteClearGuard } from "../pure/siteclear";
import { getSettings, isPaused, liteForUrl, onYoloExpired, setSettingsClockOffset, updateSettings, type Settings } from "./settings";
import { migrateSettings, settingsAuditEvents } from "./settingsModel";
import { handlers } from "./tools";
import { listWorkflowRuns, onWorkflowRun } from "./workflows";
import { onWorkflowHashed, setWorkflowHashSender } from "./workflowBridge";
import { captureAgentStep, classifyWorkflowStep, deleteWorkflow, discardAllCaptures, discardCapture, listActiveCaptures, listWorkflows, manualPageReady, onWorkflowCapture, onWorkflowEdit, parameterizeWorkflowStep, recordAgent, recordManual, recordManualNavigation, removeWorkflowStep, reviewWorkflow, runDueSchedules, startCapture, stopCapture } from "./workflows";

const VERSION = chrome.runtime.getManifest().version;
/** #224: set at build time in version_name; `tabagent extension version` shows it. */
const BUILD_ID = buildIdOf(chrome.runtime.getManifest().version_name);
const FEATURES = ["files.resolve", AGENTS_FEATURE, APPROVALS_FEATURE, TASKS_FEATURE, TASK_TAB_CLEANUP_FEATURE, RECORDING_FEATURE, RECORDING_UPLOAD_FEATURE, RECORDING_CLOSE_FEATURE, SESSION_NAMES_FEATURE, GMAIL_FEATURE, BROWSERS_FEATURE, BROWSER_SWITCH_FEATURE, LIVE_FEATURE, EXTENSION_RELOAD_FEATURE];
/** #248: feed ids for profile-switch entries, apart from the router's own sequence. */
const SWITCH_FEED_BASE = 1_000_000_000;
let switchFeedSeq = 0;

// ---------------------------------------------------------------------------
// Multi-profile (docs/specs/multi-profile.md): this Chrome profile's identity to the bridge
// ---------------------------------------------------------------------------
// EMAIL_PERMISSIONS: the optional permissions behind email naming (MP8, #227). Never required.
async function profileEmail(): Promise<string | null> {
  if (!chrome.identity?.getProfileUserInfo || !(await chrome.permissions.contains(EMAIL_PERMISSIONS).catch(() => false))) return null;
  const info = await chrome.identity.getProfileUserInfo({ accountStatus: "ANY" as chrome.identity.AccountStatus });
  return info?.email || null;
}
const browserIdentity = createBrowserIdentity({
  get: async (k) => (await chrome.storage.local.get(k))[k],
  set: (o) => chrome.storage.local.set(o),
  randomUUID: () => crypto.randomUUID(),
  countTabs: async () => (await chrome.tabs.query({})).length,
  email: profileEmail,
});
/** The bridge's last browsers.list (null until a multi-profile bridge sends one). */
let browsersList: BrowsersList | null = null;

// ---------------------------------------------------------------------------
// Bridge connection (D4, D5, D11)
// ---------------------------------------------------------------------------
const bridge = createBridgeClient({
  makeSocket: (url) => new WebSocket(url) as unknown as WsLike,
  loadConfig: async () => {
    const s = await getSettings();
    return { port: s.port, secret: s.secret };
  },
  identity: () => browserIdentity.identity(),
  saveSecret: async (secret) => {
    await updateSettings({ secret });
  },
  onMessage: (m) => onBridgeMessage(m),
  onStatus: (status, error) => {
    broadcast({ type: "status", status, error });
    refreshBadge();
    // Multi-profile: the list is only true while connected; a new one comes after the next welcome.
    if (status !== "connected" && browsersList) {
      browsersList = null;
      broadcast({ type: "browsers", list: null });
    }
    // #92: re-validate the menu's recent agents once the bridge can list them.
    if (status === "connected") void rebuildMenus(currentAgents).catch(() => {});
    // #227: the email may have been granted (Pair click) after the hello left; send the current name.
    if (status === "connected") void sendBrowserUpdate().catch(() => {});
    if (status === "connected") flushQueuedEvents();
    if (status === "connected") void syncPrompts();
    // #151: the bridge forgets transcript watches when its socket closes; open chat pages ask again.
    if (status === "connected") rewatchAgents();
    // #173: recordings that were active before a worker restart pick their motion back up.
    if (status === "connected") motionLoop.kick();
    // #218: live state does not outlive the socket; the bridge subscribes again after the next welcome.
    if (status !== "connected") liveCapture.stopAll();
  },
  protocolVersion: PROTOCOL_VERSION,
  extensionVersion: VERSION,
  extensionId: chrome.runtime.id,
  features: FEATURES,
  buildId: BUILD_ID,
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
});
setFilesSender((m) => bridge.send(m));
setAgentsSender((m) => bridge.send(m));
setTasksSender((m) => bridge.send(m));
// #172: the Replay page and the panel's Recordings list read recordings over the paired socket only.
setRecordingsSender((m) => bridge.send(m));
setSessionNamesSender((m) => bridge.send(m));
// #158: the panel re-lists tasks when the bridge says one changed.
setTasksChangedListener(() => broadcast({ type: "tasks.changed" }));
// AD7: later delivery states go to the side panel feed, keyed by requestId.
setAgentStatusListener((m) => broadcast(m));
setAuthSender((m) => bridge.send(m));
setCaptchaSender((m) => bridge.send(m));

function sendEvent(event: string, data: Record<string, unknown> = {}) {
  bridge.send({ type: "event", event, data });
}

/** Audit events that must not be lost while the bridge is offline (a YOLO expiry at startup, #109). */
const queuedEvents: { event: string; data: Record<string, unknown> }[] = [];
function sendEventQueued(event: string, data: Record<string, unknown>) {
  if (!bridge.send({ type: "event", event, data })) queuedEvents.push({ event, data });
}
function flushQueuedEvents() {
  while (queuedEvents.length && bridge.send({ type: "event", event: queuedEvents[0].event, data: queuedEvents[0].data })) queuedEvents.shift();
}
// #107: each applied draft edit (agent or side panel) is one audit event.
onWorkflowEdit((e) => sendEvent("workflow.edit", e));
// #69: every run transition (manual or scheduled) is audited; a run recorded while the bridge was
// offline (NO_EXTENSION) is delivered when it reconnects.
onWorkflowRun((e) => sendEventQueued("workflow.run", e));
setWorkflowHashSender((m) => bridge.send(m), () => bridge.bridgeFeatures());
// Capture start/stop/discard and recipe deletion are audited (#68); an open side panel re-reads its list.
onWorkflowCapture((e) => {
  sendEventQueued("workflow.capture", e);
  broadcast({ type: "workflows" });
});

// #224: `tabagent extension reload` (the local owner's CLI only; never a tool). Ack, then reload from disk.
const onExtensionReload = createExtensionReload({ send: (m) => bridge.send(m), reload: () => chrome.runtime.reload(), setTimeout: (fn, ms) => setTimeout(fn, ms) });

function onBridgeMessage(msg: any) {
  if (onExtensionReload(msg)) return;
  if (onAgentsBridgeMessage(msg)) return;
  if (onTasksBridgeMessage(msg)) return;
  if (onRecordingsBridgeMessage(msg)) return;
  if (onSessionNamesBridgeMessage(msg)) return;
  switch (msg?.type) {
    case "browsers.list": {
      // MP9: every Chrome profile on this bridge; the panel names this one when there are several (D5).
      const r = BrowsersListSchema.safeParse(msg);
      if (r.success) {
        browsersList = { ...r.data };
        broadcast({ type: "browsers", list: browsersList });
      }
      break;
    }
    case "browsers.defaultSet":
      broadcast({ type: "browsers.defaultSet", ok: !!msg.ok });
      break;
    case "command.cancel":
      // The bridge already answered TIMEOUT; stop the command so its tab lock and prompt go away.
      if (typeof msg.id === "string") router.cancel(msg.id, typeof msg.reason === "string" ? msg.reason : undefined);
      break;
    case "command": {
      // #199: a running command holds its session's recording open past the idle window.
      const sid = typeof msg.session?.id === "string" ? (msg.session.id as string) : "";
      if (sid) recorder.commandStarted(sid);
      // #218 LV1: live capture skips a session's tab while one of its commands runs.
      if (sid) liveRunning.set(sid, (liveRunning.get(sid) ?? 0) + 1);
      router
        .handle(msg)
        .then((env) => bridge.send(env))
        .finally(() => {
          if (!sid) return;
          recorder.commandEnded(sid);
          const n = (liveRunning.get(sid) ?? 1) - 1;
          if (n > 0) liveRunning.set(sid, n);
          else liveRunning.delete(sid);
        });
      break;
    }
    case "live.config": {
      // #218 LV4: the bridge's live.* (only the user sets them).
      const r = LiveConfigSchema.safeParse(msg);
      if (r.success) {
        liveConfig = { enabled: r.data.enabled, fps: r.data.fps, allowGmail: r.data.allowGmail, unmasked: r.data.unmasked };
        liveCapture.configChanged();
        broadcast({ type: "settings" });
      }
      break;
    }
    case "live.subscribe": {
      const r = LiveSubscribeSchema.safeParse(msg);
      if (r.success) liveCapture.subscribe(r.data);
      break;
    }
    case "live.unsubscribe": {
      const r = LiveUnsubscribeSchema.safeParse(msg);
      if (r.success) liveCapture.unsubscribe(r.data.sessionId);
      break;
    }
    case "recording.config": {
      // RD12: the bridge's replay.record (off | always).
      const r = RecordingConfigSchema.safeParse(msg);
      if (r.success && r.data.record !== recordBridge) {
        recordBridge = r.data.record;
        void recorder.sync();
        recordingChanged();
      }
      // #173: replay.motion on the bridge records motion too (unattended machines).
      if (r.success && !!r.data.motion !== motionBridge) {
        motionBridge = !!r.data.motion;
        recordingChanged();
      }
      // #199: replay.idleCloseMinutes (absent from an older bridge: keep the default).
      const idle = r.success ? (r.data.idleCloseMs ?? RECORDING_IDLE_DEFAULT_MS) : idleCloseMs;
      if (idle !== idleCloseMs) {
        idleCloseMs = idle;
        scheduleIdleSweep();
      }
      break;
    }
    case "recording.close": {
      // #199 RD12: the bridge saw a new run id for this session; its next call starts a new recording.
      const r = RecordingCloseSchema.safeParse(msg);
      if (r.success) void recorder.stopSession(r.data.sessionId, r.data.reason);
      break;
    }
    case "recording.motionCapped": {
      // #173: the recording reached its motion size cap; it carries on with steps only.
      const r = RecordingMotionCappedSchema.safeParse(msg);
      if (r.success) motionLoop.capped(r.data.recordingId);
      break;
    }
    case "gmail.config": {
      // #188: the bridge's gmail.allow (null = not set there).
      const r = GmailConfigSchema.safeParse(msg);
      if (r.success) void onGmailConfig(r.data.allow);
      break;
    }
    case "session.closed":
      liveSessionEnded(msg.sessionId);
      void sessionRecordingEnded(msg.sessionId);
      void screencasts.onSessionEnded(msg.sessionId);
      activity = activityReducer(activity, { forget: msg.sessionId });
      endSession(msg.sessionId).catch(() => {});
      break;
    case "session.release": {
      // #248: the session moved to another Chrome profile. Drop its tabs here (ownership only: they stay open).
      const r = SessionReleaseSchema.safeParse(msg);
      if (!r.success) break;
      liveSessionEnded(r.data.sessionId);
      void sessionRecordingEnded(r.data.sessionId);
      void screencasts.onSessionEnded(r.data.sessionId);
      activity = activityReducer(activity, { forget: r.data.sessionId });
      endSession(r.data.sessionId, "keep").catch(() => {});
      break;
    }
    case "browser.switch.ask": {
      // #248 (MP3a): a session wants to move into this profile. Ask here (YOLO here: no prompt), and show
      // the decision in the activity feed either way, so a promptless YOLO switch is still visible. The entry
      // records the approval; the bridge may still refuse a stale one (the session moved meanwhile).
      const r = BrowserSwitchAskSchema.safeParse(msg);
      if (!r.success) break;
      const a = r.data;
      const ts = Date.now();
      const entry = (status: "ok" | "denied" | "error", decision: string, errorCode?: string) =>
        feedPush({ id: SWITCH_FEED_BASE + ++switchFeedSeq, ts, sessionId: a.session.id, label: a.session.label, tool: "browsers", action: "switch", origin: null, params: { from: a.from.name, to: a.to.name, decision }, status, ...(errorCode ? { errorCode } : {}), ms: Date.now() - ts });
      requireSwitch(a.session, a.from.name, a.to.name)
        .then((approvedBy) => {
          entry("ok", approvedBy === "yolo" ? "allowed by YOLO" : "approved");
          bridge.send({ type: "browser.switch.answer", id: a.id, ok: true, approvedBy });
        })
        .catch((e) => {
          const error = e instanceof TabAgentError ? e.toJSON() : { code: "INTERNAL" as const, message: String((e as Error)?.message ?? e).slice(0, 300) };
          entry(error.code === "PERMISSION_DENIED" ? "denied" : "error", "not approved", error.code);
          bridge.send({ type: "browser.switch.answer", id: a.id, ok: false, error });
        });
      break;
    }
    case "files.resolved":
      onFilesResolved(msg);
      break;
    case "workflow.hashed":
      onWorkflowHashed(msg);
      break;
    case "agent.grant": {
      // AD11: the only caller of the grant path. A user-initiated Send is the attach consent (no prompt).
      const g = AgentGrantSchema.safeParse(msg);
      if (!g.success) break;
      grantTab(g.data.meta, g.data.tabId)
        .catch(() => ({ ok: false as const, code: "FAILED" as const }))
        .then((r) => bridge.send({ type: "agent.granted", requestId: g.data.requestId, ...r }));
      break;
    }
    case "agent.release": {
      const r = AgentReleaseSchema.safeParse(msg);
      if (r.success) releaseGrantedTab(r.data.sessionId, r.data.tabId).catch(() => {});
      break;
    }
    case "auth.accounts.result":
    case "auth.signup.result":
    case "secret":
      onAuthBridgeMessage(msg);
      break;
    case "captcha.token":
    case "captcha.vision.answer":
      onCaptchaBridgeMessage(msg);
      break;
    case "handoff.opened":
    case "handoff.frame":
    case "handoff.input":
    case "handoff.end":
      onHandoffBridgeMessage(msg);
      break;
    case "prompt.answer":
      // #108: the bridge has checked presence (Touch ID / phone link); the queue still decides (first answer wins).
      void getSettings().then((s) => {
        const reply = onBridgeAnswer(msg, !!s.outsideApprovals, (id, answer, channel) => prompts.answerAs(id, answer, channel));
        if (reply) bridge.send(reply);
      });
      break;
    case "approvals.link.result": {
      const r = ApprovalsLinkResultSchema.safeParse(msg);
      const w = r.success ? linkWaits.get(r.data.id) : undefined;
      if (w && r.success) {
        linkWaits.delete(r.data.id);
        w(r.data);
      }
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// #108: outside approvals. With the panel setting on, the bridge gets the pending prompts (the panel's
// exact strings) so `tabagent approve` and the phone page can show them; answers come back as prompt.answer.
// ---------------------------------------------------------------------------
async function syncPrompts() {
  if (!bridge.bridgeFeatures().includes(APPROVALS_FEATURE)) return;
  const s = await getSettings().catch(() => null);
  bridge.send(mirrorMessage(!!s?.outsideApprovals, pendingPrompts().filter((p) => p.tool !== "policy.denylist_change")));
}

const linkWaits = new Map<string, (r: { ok: boolean; url?: string | null; expiresAt?: number; error?: unknown }) => void>();
function requestPhoneLink(): Promise<{ ok: boolean; url?: string | null; expiresAt?: number; error?: unknown }> {
  if (!bridge.connected() || !bridge.bridgeFeatures().includes(APPROVALS_FEATURE)) return Promise.resolve({ ok: false, error: { message: "The bridge is not connected or does not support phone approvals; update @nolmak/tabagent" } });
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      linkWaits.delete(id);
      resolve({ ok: false, error: { message: "The bridge did not answer in time" } });
    }, 15_000);
    linkWaits.set(id, (r) => {
      clearTimeout(t);
      resolve(r);
    });
    bridge.send({ type: "approvals.link", id });
  });
}

// ---------------------------------------------------------------------------
// Router (#3): validate -> paused -> resolve tab -> authorize -> handler -> envelope
// ---------------------------------------------------------------------------
async function tabUrl(tabId: number) {
  const t = await chrome.tabs.get(tabId);
  return t.pendingUrl || t.url || "";
}

const SENSITIVE_NAME = /pass(word|code)?|card|cc-?num|cvv|cvc|csc|security.?code|ssn|social.?sec|iban|routing|account.?num/i;

async function refIsSensitive(tabId: number, url: string, ref: string): Promise<boolean> {
  const drv = await driverFor(tabId, url);
  const inf = (await Promise.race([drv.call("info", [], { ref }), new Promise((r) => setTimeout(() => r(null), 800))])) as { type?: string; name?: string; inputType?: string } | null;
  if (!inf) return true; // unknown: mask
  if (inf.type === "password" || inf.inputType === "password" || SENSITIVE_NAME.test(inf.name ?? "")) return true;
  // #68: one-time-code, card and similar fields by their autocomplete/type, as workflow capture sees them.
  const target = (await Promise.race([drv.call("workflowTarget", [], { ref }).catch(() => null), new Promise((r) => setTimeout(() => r(null), 800))])) as { sensitive?: boolean } | null;
  return target == null || target.sensitive === true;
}

export const router = createRouter<Session>({
  getTool: (n) => getTool(n) as any,
  validate: (t, p) => validateParams(t as any, p),
  isPaused,
  getSession: (m, taskId) => getSession(m as SessionMeta, taskId),
  finishTaskTabs,
  resolveTab: (s, id) => resolveTab(s, id),
  tabUrl,
  attachTarget: (m, id) => attachTarget(m as SessionMeta, id),
  downloadUrl: (id, sid) => {
    const d = getDownload(id);
    return d && d.sessionId === sid ? d.url : undefined;
  },
  authorize: (r) => authorize({ meta: r.meta, url: r.url, level: r.level, sensitive: r.sensitive, tool: r.action ? `${r.tool} ${r.action}` : r.tool, summary: r.summary, reasons: r.reasons, tabId: r.tabId, onDecision: r.onDecision, signal: r.signal }),
  holdApproval,
  // DA1 (review H1): credential reads on a tab TabAgent typed a secret into, and results carrying one.
  guard: async (r) => {
    await authTaintReady; // restored from storage.session after a worker restart (D11)
    credentialGuard(authTaint, r);
    // #249: site.clear_data never clears a browser page or a site holding a vault, auth-deny or
    // denylisted host; refused here, before the prompt, whatever YOLO says.
    if (r.tool === "site.clear_data") {
      const s = await getSettings();
      siteClearGuard(r.tool, r.url, { denylist: s.denylist, allowGmail: s.allowGmail });
    }
  },
  leaks: (text) => authTaint.leaks(text),
  handler: (name) => (extraHandlers[name] ?? sessionHandlers[name] ?? (handlers as Record<string, any>)[name]) as any,
  sensitivePaths: async (tool, p, tabId, url) => {
    if (tabId == null) return [];
    const out: string[] = [];
    if ((tool === "act.type" || tool === "act.fill") && typeof p.ref === "string") {
      if (await refIsSensitive(tabId, url, p.ref)) out.push(tool === "act.type" ? "text" : "value");
    }
    if (tool === "form.fill" && p.fields && typeof p.fields === "object") {
      for (const k of Object.keys(p.fields)) if (/^e\d+$/.test(k) && (await refIsSensitive(tabId, url, k))) out.push(`fields.${k}`);
    }
    return out;
  },
  // #171: a masked step (and frame) to the bridge after each command of a session that records.
  // #218: and a live step for a watched session, whether or not it records.
  afterCommand: (c) => {
    liveAfterCommand(c);
    return recorder.afterCommand({ sessionId: c.meta.id, label: c.meta.label, tool: c.tool, action: c.action, tabId: c.tabId, outcome: c.outcome, errorCode: c.errorCode, ms: c.ms });
  },
  feed: (e) => {
    feedPush(e);
    // #164: which sessions are working in the browser right now (busy badges, agentBrowser).
    activity = activityReducer(activity, { sessionId: e.sessionId, id: e.id, status: e.status, ts: e.ms != null ? e.ts + e.ms : e.ts } as ActivityEvent);
  },
  onInflight: () => refreshBadge(),
  captureWorkflowStep: captureAgentStep,
  recordWorkflowStep: recordAgent,
  policySnapshot: policyPrecheck,
  killAll: async (meta) => {
    const alreadyPaused = await isPaused();
    await kill({ caller: meta.label, session: meta.id });
    return { status: "killed", alreadyPaused };
  },
});

// ---------------------------------------------------------------------------
// #171 Session recording (docs/specs/session-replay.md RD2-RD5, RD12). A session records when the user
// switched it on in its Sessions row, or (unless switched off there) when "Record agent sessions" is on or
// the bridge config says replay.record always. Agents have no way to change any of the three.
// ---------------------------------------------------------------------------
const RECORD_OVERRIDES = "recordOverrides";
const ACTIVE_RECORDINGS = "activeRecordings";
let recordBridge: RecordMode = "off";
let recordGlobal = false;
let recordOverrides: Record<string, boolean> = {};
/** #173: record motion too (the panel setting, or the bridge's replay.motion). */
let motionGlobal = false;
let motionBridge = false;
const recordReady = (async () => {
  const s = await getSettings();
  recordGlobal = !!s.recordSessions;
  motionGlobal = !!s.recordMotion;
  const raw = (await chrome.storage.session.get(RECORD_OVERRIDES))[RECORD_OVERRIDES];
  if (raw && typeof raw === "object") recordOverrides = raw as Record<string, boolean>;
})().catch(() => {});

function recordingFor(sessionId: string) {
  if (!bridge.bridgeFeatures().includes(RECORDING_FEATURE)) return { on: false };
  return recordingWanted({ override: recordOverrides[sessionId], global: recordGlobal, bridge: recordBridge });
}
setRecordingLookup((id) => recordingFor(id).on);
// #189: renamed sessions and running commands show in the panel's Sessions rows.
setSessionViewLookups({ names: () => sessionNames(), running: (id) => (activity.running[id]?.length ?? 0) > 0, live: (id) => liveCapture.viewers(id) });
onSessionNamesChanged(() => refreshSessionsView());

function recordingChanged() {
  refreshBadge();
  refreshSessionsView();
  motionLoop.kick();
}

/** #173 RD6: does this session's recording keep motion? Never something an agent can switch on. */
function motionFor(sessionId: string): boolean {
  if (!motionSupported(bridge.bridgeFeatures())) return false;
  return (motionGlobal || motionBridge) && recordingFor(sessionId).on;
}

const recorder = createRecorder({
  send: (m) => bridge.send(m),
  wanted: async (id) => {
    await recordReady;
    return recordingFor(id);
  },
  tabUrl,
  denylist: async () => (await getSettings()).denylist,
  lite: (_tabId, url) => liteForUrl(url),
  capture: captureMaskedFrame,
  placeholder: placeholderFrame,
  load: async () => ((await chrome.storage.session.get(ACTIVE_RECORDINGS))[ACTIVE_RECORDINGS] ?? {}) as Record<string, ActiveRecording>,
  save: (a) => chrome.storage.session.set({ [ACTIVE_RECORDINGS]: a }),
  now: () => Date.now(),
  newId: () => "r-" + Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join(""),
  onChange: () => recordingChanged(),
  idleMs: () => idleCloseMs,
});

// #199 RD7: close recordings idle for the bridge's replay.idleCloseMinutes (2 minutes on an older bridge).
// The sweep runs at a quarter of the window (1-15 s), so a recording closes at most that late.
let idleCloseMs = RECORDING_IDLE_DEFAULT_MS;
let idleSweep: ReturnType<typeof setInterval> | undefined;
function scheduleIdleSweep() {
  if (idleSweep) clearInterval(idleSweep);
  idleSweep = setInterval(() => void recorder.sweep(), Math.min(15_000, Math.max(1_000, Math.floor(idleCloseMs / 4))));
}
scheduleIdleSweep();

// #173: motion recording. The worker drains each recorded tab's page recorder (pagelib/motion.ts, in the
// isolated world of a tab the debugger is already attached to) every 250 ms; see background/motion.ts.
const motionLoop = createMotionLoop({
  send: (m) => bridge.send(m),
  buffered: () => bridge.buffered(),
  targets: async () => {
    await recordReady;
    const out: { recordingId: string; tabs: number[] }[] = [];
    for (const [sessionId, rec] of Object.entries(await recorder.active())) {
      if (!motionFor(sessionId)) continue;
      const s = sessionById(sessionId);
      if (s) out.push({ recordingId: rec.recordingId, tabs: [...s.tabIds] });
    }
    return out;
  },
  tabUrl,
  denylist: async () => (await getSettings()).denylist,
  page: (tabId) => {
    const d = peekDriver(tabId);
    return d instanceof CdpDriver ? { call: (name, args) => d.motion(name, args), sheets: (urls) => d.motionSheets(urls), assets: (urls) => d.motionAssets(urls) } : null;
  },
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
});
chrome.tabs.onRemoved.addListener((tabId) => motionLoop.forget(tabId));

/** The user's per-session choice, from the Sessions row. Audited; never reachable from a tool. */
async function setSessionRecording(sessionId: string, on: boolean) {
  await recordReady;
  recordOverrides = { ...recordOverrides, [sessionId]: on };
  await chrome.storage.session.set({ [RECORD_OVERRIDES]: recordOverrides }).catch(() => {});
  sendEvent("recording.toggled", { sessionId, on });
  await recorder.sync();
  recordingChanged();
}

onSessionEnd((id) => {
  liveSessionEnded(id);
  void sessionRecordingEnded(id);
});

// ---------------------------------------------------------------------------
// #218 Live view outside the browser (docs/specs/live-view.md LV1-LV6). The bridge subscribes a session when
// someone watches it over GET /v1/live; this loop captures that session's tab (masked like recordings) and
// sends frames, steps and status back over the paired socket. Off unless the user turned it on in the bridge
// config or the panel; with no viewer nothing is captured.
// ---------------------------------------------------------------------------
let liveConfig: { enabled: boolean; fps: number; allowGmail: boolean; unmasked: boolean } = { enabled: false, fps: LIVE_LIMITS.fpsDefault, allowGmail: false, unmasked: false };
/** The tab each session last acted on (its live view shows that one). */
const liveLastTab = new Map<string, number>();
/** Commands running per session (live capture waits for them). */
const liveRunning = new Map<string, number>();

const liveCapture = createLiveCapture({
  send: (m) => bridge.send(m),
  config: () => liveConfig,
  gmailAllowed: async () => !!(await getSettings()).allowGmail,
  targetTab: (sessionId) => liveTargetTab(sessionById(sessionId), liveLastTab.get(sessionId)),
  tabInfo: async (tabId) => {
    const t = await chrome.tabs.get(tabId);
    return { url: t.pendingUrl || t.url || "", title: t.title || "" };
  },
  denylist: async () => (await getSettings()).denylist,
  lite: (_tabId, url) => liteForUrl(url),
  busy: (sessionId, tabId) => (liveRunning.get(sessionId) ?? 0) > 0 || tabState(tabId).dialogs.current() != null,
  capture: captureLiveFrame,
  placeholder: livePlaceholderFrame,
  now: () => Date.now(),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  onChange: () => refreshSessionsView(),
});

function liveAfterCommand(c: { meta: { id: string }; tool: string; action?: string; tabId?: number; outcome: "ok" | "error" | "denied"; errorCode?: string }) {
  try {
    if (c.tabId != null) liveLastTab.set(c.meta.id, c.tabId);
    liveCapture.afterCommand({ sessionId: c.meta.id, tool: c.tool, ...(c.action ? { action: c.action } : {}), outcome: c.outcome, ...(c.errorCode ? { errorCode: c.errorCode } : {}) });
  } catch {
    /* live view never breaks a command */
  }
}

function liveSessionEnded(sessionId: string) {
  liveCapture.unsubscribe(sessionId);
  liveLastTab.delete(sessionId);
  liveRunning.delete(sessionId);
}

/** The panel toggle "Allow live view outside the browser": written to the bridge config (live.set), like Gmail's. */
function setLiveFromPanel(enabled: boolean): { ok: boolean; error?: string } {
  if (!bridge.bridgeFeatures().includes(LIVE_FEATURE)) return { ok: false, error: "The bridge does not support live view; update @nolmak/tabagent" };
  if (!bridge.send({ type: "live.set", enabled })) return { ok: false, error: "The bridge is not connected" };
  return { ok: true };
}

/** A session ended: close its recording and forget its toggle. */
async function sessionRecordingEnded(sessionId: string) {
  await recorder.stopSession(sessionId);
  if (sessionId in recordOverrides) {
    const { [sessionId]: _gone, ...rest } = recordOverrides;
    recordOverrides = rest;
    await chrome.storage.session.set({ [RECORD_OVERRIDES]: recordOverrides }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// #188 "Allow agents in Gmail". One stored setting (allowGmail), changed only by the panel toggle and the
// bridge config (`tabagent config gmail.allow on|off`); agents have no path to it. The panel writes
// through to the bridge (gmail.set) so a reconnect does not undo it; a panel change the bridge could not
// hear is sent up at the next gmail.config instead of being overwritten by the bridge's older value.
// ---------------------------------------------------------------------------
let gmailUnsynced = false;
/** Who made the pending allowGmail change, for the policy.gmail_change audit event. */
let gmailVia: "panel" | "bridge" | null = null;

async function onGmailConfig(allow: boolean | null) {
  const local = (await getSettings()).allowGmail;
  if (gmailUnsynced) {
    if (bridge.send({ type: "gmail.set", allow: local })) gmailUnsynced = false;
    return;
  }
  if (allow === null || allow === local) return;
  gmailVia = "bridge";
  await updateSettings({ allowGmail: allow });
}

/** The panel toggle or its Turn off button. */
async function setGmailFromPanel(allow: boolean) {
  gmailVia = "panel";
  await updateSettings({ allowGmail: allow });
  if (bridge.bridgeFeatures().includes(GMAIL_FEATURE)) gmailUnsynced = !bridge.send({ type: "gmail.set", allow });
  else gmailUnsynced = !bridge.connected();
}

// ---------------------------------------------------------------------------
// Badge (D40)
// ---------------------------------------------------------------------------
let lastBadge = "";
async function refreshBadge() {
  const yolo = await getSettings().then((s) => !!s.yolo, () => false);
  const recording = listSessions().some((s) => recordingFor(s.id).on);
  const paused = await isPaused().catch(() => false);
  const pendingPrompts = prompts.size;
  const st = badgeState({ connected: bridge.connected(), paused, pendingPrompts, inflight: router?.inflightCount?.() ?? 0, yolo, recording });
  const b = BADGE[st];
  const text = badgeText(st, pendingPrompts);
  const key = `${st}:${text}`;
  if (key === lastBadge) return;
  lastBadge = key;
  chrome.action.setBadgeText({ text }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: b.color }).catch(() => {});
  chrome.action.setTitle({ title: b.title }).catch(() => {});
}
onSessionsChanged(() => {
  refreshBadge();
  // #164: a tab that left its session (or a session that ended) is no longer shown live.
  void screencasts.recheck();
});

// Review M1: YOLO / devAllowSensitive toggles are audited and the badge follows, whatever wrote them.
// #109: the YOLO expiry alarm follows the stored expiry, and an open side panel re-reads the modes.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.settings) return;
  const before = migrateSettings(changes.settings.oldValue as Record<string, unknown> | undefined);
  const after = migrateSettings(changes.settings.newValue as Record<string, unknown> | undefined);
  const events = settingsAuditEvents(before, after);
  for (const e of events) {
    if (e.event === "policy.gmail_change") {
      e.data.via = gmailVia ?? "unknown";
      gmailVia = null;
    }
    sendEventQueued(e.event, e.data);
  }
  const expiryMoved = before.yoloExpiresAt !== after.yoloExpiresAt;
  if (expiryMoved) void syncYoloAlarm(after);
  const denylistChanged = JSON.stringify(before.denylist) !== JSON.stringify(after.denylist);
  if (events.length || expiryMoved || denylistChanged) broadcast({ type: "settings" });
  if (before.outsideApprovals !== after.outsideApprovals) void syncPrompts();
  if (before.recordSessions !== after.recordSessions) {
    recordGlobal = after.recordSessions;
    void recorder.sync();
    refreshSessionsView();
  }
  if (before.recordMotion !== after.recordMotion) {
    motionGlobal = after.recordMotion;
    motionLoop.kick();
  }
  refreshBadge();
});

// ---------------------------------------------------------------------------
// Timed YOLO (#109): policy.mode_change durationMin stores yoloExpiresAt. A chrome.alarms alarm
// (which survives worker restarts) fires at that time; every settings read also enforces it.
// ---------------------------------------------------------------------------
const YOLO_ALARM = "tabagent-yolo-expiry";
async function syncYoloAlarm(s: { yolo: boolean; yoloExpiresAt: number | null }) {
  if (s.yolo && s.yoloExpiresAt != null) await chrome.alarms.create(YOLO_ALARM, { when: s.yoloExpiresAt });
  else await chrome.alarms.clear(YOLO_ALARM);
}
/** The alarm handler: a settings read switches an expired YOLO off; then re-arm or clear the alarm. */
async function checkYoloExpiry() {
  await syncYoloAlarm(await getSettings());
}
onYoloExpired((expiresAt) => {
  sendEventQueued("yolo.expired", { expiresAt: new Date(expiresAt).toISOString() });
  broadcast({ type: "settings" });
});

// ---------------------------------------------------------------------------
// Prompt delivery (D19): badge "!", notification, informational in-tab banner.
// Answers come only from extension pages (side panel / prompt.html).
// ---------------------------------------------------------------------------
const BANNER_ID = "tabagent-approval-banner";

function showBanner(tabId: number, text: string) {
  chrome.scripting
    .executeScript({
      target: { tabId },
      func: (id: string, msg: string) => {
        if (document.getElementById(id)) return;
        const d = document.createElement("div");
        d.id = id;
        d.setAttribute("data-tabagent-overlay", "");
        d.setAttribute("aria-hidden", "true");
        d.textContent = msg;
        d.style.cssText = "position:fixed;top:0;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;background:#d97706;color:#fff;font:600 13px system-ui,sans-serif;padding:6px 14px;border-radius:0 0 8px 8px;box-shadow:0 2px 8px rgba(0,0,0,.25)";
        (document.body ?? document.documentElement).appendChild(d);
      },
      args: [BANNER_ID, text],
    })
    .catch(() => {});
}

function hideBanner(tabId: number) {
  chrome.scripting
    .executeScript({
      target: { tabId },
      func: (id: string) => document.getElementById(id)?.remove(),
      args: [BANNER_ID],
    })
    .catch(() => {});
}

function promptEventData(p: PromptInfo) {
  return {
    promptId: p.promptId,
    sessionId: p.sessionId,
    sessionLabel: p.sessionLabel,
    kind: p.kind,
    origin: p.origin,
    level: p.level,
    category: p.sensitive?.category,
    tool: p.tool,
    // Denylist requests carry their diff and redacted reason in the command audit.
    ...((p.sensitive?.category === "p" && p.tool !== "policy.denylist_change") || p.sensitive?.category === "s" ? { summary: p.summary } : {}),
  };
}

onPrompt((ev) => {
  const p = ev.info;
  if (ev.type === "added") {
    sendEvent("prompt", promptEventData(p));
    chrome.notifications
      ?.create(`prompt:${p.promptId}`, {
        type: "basic",
        iconUrl: chrome.runtime.getURL("icons/128.png"),
        title: "TabAgent needs your approval",
        message: `${p.sessionLabel}: ${p.kind === "site" ? `${p.level} access to ${p.origin}` : p.summary}`.slice(0, 200),
        requireInteraction: true,
        priority: 2,
      })
      .catch(() => {});
    if (p.tabId != null) showBanner(p.tabId, "TabAgent is waiting for your approval. Open the TabAgent side panel (toolbar icon) to answer.");
    void popPromptWindowIfHidden(p.promptId);
  } else {
    // #108: which channel answered (panel | cli-presence | phone | passkey); absent on timeout, kill or session end.
    sendEvent("decision", { ...promptEventData(p), answer: ev.outcome, ...(ev.channel ? { channel: ev.channel } : {}) });
    chrome.notifications?.clear(`prompt:${p.promptId}`).catch(() => {});
    void closePromptWindows(p.promptId);
    if (p.tabId != null && !prompts.list().some((x) => x.tabId === p.tabId)) hideBanner(p.tabId);
  }
  void syncPrompts();
  refreshBadge();
});

/**
 * Notifications are often blocked at the OS level (macOS ships Chrome's off), and a new tab
 * has no page for the banner, so the badge alone is easy to miss and the agent times out.
 * When no TabAgent page that can answer (side panel or prompt window) is open, pop the
 * prompt window so the request is in front of the user.
 */
async function popPromptWindowIfHidden(promptId: string) {
  try {
    const ctxs = await chrome.runtime.getContexts({});
    const answering = ctxs.some((c) => /\/(sidepanel|prompt)\.html/.test(c.documentUrl ?? ""));
    if (answering) return;
    await chrome.windows.create({ url: chrome.runtime.getURL(`prompt.html?id=${promptId}`), type: "popup", width: 460, height: 440, focused: true });
  } catch {
    /* best effort: badge + notification still stand */
  }
}

/** A settled prompt's window is stale; close it so it neither lingers nor masks the next prompt. */
async function closePromptWindows(promptId: string) {
  try {
    const ctxs = await chrome.runtime.getContexts({});
    for (const c of ctxs) {
      if (c.windowId >= 0 && (c.documentUrl ?? "").includes(`/prompt.html?id=${promptId}`)) await chrome.windows.remove(c.windowId).catch(() => {});
    }
  } catch {
    /* best effort */
  }
}

chrome.notifications?.onClicked.addListener((nid) => {
  if (!nid.startsWith("prompt:")) return;
  const id = nid.slice("prompt:".length);
  chrome.windows
    .getLastFocused()
    .then((w) => (w?.id != null ? chrome.sidePanel.open({ windowId: w.id }) : Promise.reject()))
    .catch(() => chrome.windows.create({ url: chrome.runtime.getURL(`prompt.html?id=${id}`), type: "popup", width: 460, height: 440, focused: true }))
    .catch(() => {});
});

// ---------------------------------------------------------------------------
// Kill switch (D12)
// ---------------------------------------------------------------------------
/** `by` is set when an agent pressed the switch (session.kill_all / `tabagent kill`, #106). */
async function kill(by?: { caller: string; session: string }) {
  await updateSettings({ paused: true });
  prompts.dropAll("killed");
  router.abortAll();
  rejectAllFiles(new TabAgentError("KILLED", "The user stopped all agents with the TabAgent kill switch"));
  fireKilled();
  await discardAllCaptures();
  endAllHandoffs();
  for (const t of allCdpTabs()) disposeDrivers(t.tabId);
  await detachAll();
  await clearGrants();
  sendEvent("killed", by ? { source: "agent", ...by } : { source: "user" });
  broadcast({ type: "paused", paused: true });
  refreshBadge();
}

async function resume() {
  await updateSettings({ paused: false });
  sendEvent("resumed");
  broadcast({ type: "paused", paused: false });
  refreshBadge();
}

chrome.commands.onCommand.addListener((c) => {
  if (c === "kill-switch") void kill();
});
chrome.tabs.onRemoved.addListener((tabId) => void discardCapture(tabId));
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading" && change.url) recordManualNavigation(tabId, change.url);
  // #68: a new document has no capture listener yet; re-arm it so steps after a navigation are kept.
  if (change.status === "complete") void manualPageReady(tabId);
});
// A reload keeps the URL, so onUpdated reports no change.url; record it as navigation explicitly.
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.frameId === 0 && d.transitionType === "reload") recordManualNavigation(d.tabId, d.url);
});

// ---------------------------------------------------------------------------
// UI API (side panel + prompt window). Only our own extension pages may call it.
// ---------------------------------------------------------------------------
const UI_KEYS = ["sites", "denylist", "devAllowSensitive", "yolo", "outsideApprovals", "onSessionEnd", "beforeUnload", "showOverlay", "forceLite", "liteSites", "recordSessions", "recordMotion"] as const;

function publicSettings(s: Settings) {
  const { secret: _s, autoAcceptBeforeUnload: _a, sensitiveAllowed: _x, ...rest } = s;
  return rest;
}

function stoppedTabs() {
  return allCdpTabs()
    .filter((t) => t.userDetached)
    .map((t) => t.tabId);
}

async function uiState() {
  const s = await getSettings();
  const workflowTabs = (await chrome.tabs.query({})).filter((tab) => tab.id != null && /^https?:/i.test(tab.pendingUrl || tab.url || "")).map((tab) => ({ id: tab.id!, title: tab.title || tab.url || `Tab ${tab.id}`, url: tab.pendingUrl || tab.url || "" }));
  return { status: bridge.status(), error: bridge.lastError(), paired: !!s.secret, settings: publicSettings(s), sessions: await sessionsView(), prompts: pendingPrompts(), feed: feedAll(), workflows: await listWorkflows(), activeCaptures: listActiveCaptures(), workflowTabs, stoppedTabs: stoppedTabs(), handoffs: listHandoffs(), agentsSupported: agentsSupported(FEATURES, bridge.bridgeFeatures()), tasksSupported: tasksSupported(FEATURES, bridge.bridgeFeatures()), recording: { supported: bridge.bridgeFeatures().includes(RECORDING_FEATURE), bridge: recordBridge, read: recordingsReadSupported(bridge.bridgeFeatures()), motion: motionSupported(bridge.bridgeFeatures()), motionBridge }, live: { supported: bridge.bridgeFeatures().includes(LIVE_FEATURE), ...liveConfig }, version: VERSION, extensionId: chrome.runtime.id, authRestartLockedUntil: authTaint.restartLockedUntil(), profile: await profileState() };
}

/** Multi-profile: the panel's Profile row (MP8) and, with several connected, the names it shows (D5). */
async function profileState() {
  const emailOn = await chrome.permissions.contains(EMAIL_PERMISSIONS).catch(() => false);
  return {
    browserId: await browserIdentity.browserId(),
    name: await browserIdentity.name(),
    label: await browserIdentity.label(),
    emailOn,
    emailPromptDismissed: await browserIdentity.emailPromptDismissed(),
    supported: bridge.bridgeFeatures().includes(BROWSERS_FEATURE),
    list: browsersList,
  };
}

/** MP8/MP10: tell the bridge this profile's current name and tab count (multi-profile bridges only). */
async function sendBrowserUpdate() {
  if (!bridge.bridgeFeatures().includes(BROWSERS_FEATURE)) return;
  const me = await browserIdentity.identity();
  bridge.send({ type: "browser.update", browserName: me.browserName, ...(me.tabCount !== undefined ? { tabCount: me.tabCount } : {}) });
}
let tabCountTimer: ReturnType<typeof setTimeout> | null = null;
function tabCountChanged() {
  if (tabCountTimer) clearTimeout(tabCountTimer);
  tabCountTimer = setTimeout(() => {
    tabCountTimer = null;
    void sendBrowserUpdate().catch(() => {});
  }, 1_000);
}
chrome.tabs.onCreated.addListener(tabCountChanged);
chrome.tabs.onRemoved.addListener(tabCountChanged);

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const manualEvent = msg?.type === "workflow.manual_event" && sender.id === chrome.runtime.id && sender.tab?.id != null;
  // Resume (and every other ui.* message) is reachable only from our own extension pages (#106).
  if (!manualEvent && !isPanelSender(sender, chrome.runtime.id, chrome.runtime.getURL(""))) return false;
  (async () => {
    if (manualEvent) {
      recordManual(sender.tab!.id!, msg.event);
      return { ok: true };
    }
    switch (msg?.type) {
      case "ui.state":
        return uiState();
      case "ui.pair":
        if (msg.port) await updateSettings({ port: Number(msg.port) });
        await bridge.pair(String(msg.code ?? ""));
        return { ok: true };
      case "ui.unpair":
        await updateSettings({ secret: null });
        bridge.disconnect("unpaired");
        return { ok: true };
      case "ui.reconnect":
        await bridge.reconnect();
        return { ok: true };
      // Multi-profile (MP5, MP7, MP8, #227). The panel requests or removes the optional email permission itself
      // (it needs the click, on Pair or the one-time prompt); these only store, re-send the name, or reset the id.
      case "ui.profile.label":
        await browserIdentity.setLabel(String(msg.label ?? ""));
        await sendBrowserUpdate();
        return { ok: true, profile: await profileState() };
      case "ui.profile.refresh":
        await sendBrowserUpdate();
        return { ok: true, profile: await profileState() };
      case "ui.profile.email_prompt_dismiss":
        await browserIdentity.dismissEmailPrompt();
        return { ok: true, profile: await profileState() };
      case "ui.profile.default":
        return { ok: bridge.send({ type: "browsers.setDefault", id: crypto.randomUUID(), browserId: msg.clear ? null : await browserIdentity.browserId() }) };
      case "ui.profile.reset":
        await browserIdentity.reset();
        // The bridge keys this profile by its id: reconnect with the new one.
        bridge.disconnect("disconnected");
        await bridge.reconnect();
        return { ok: true, profile: await profileState() };
      case "ui.kill":
        await kill();
        return { ok: true };
      case "ui.resume":
        await resume();
        return { ok: true };
      case "ui.endRestartLock":
        await authTaintReady;
        authTaint.endRestartLock();
        return { ok: true };
      case "ui.recordSession": {
        // #171 RD2: only the panel turns recording on or off for a session.
        if (typeof msg.id !== "string" || !msg.id || typeof msg.on !== "boolean") return { ok: false, error: "bad request" };
        if (!bridge.bridgeFeatures().includes(RECORDING_FEATURE)) return { ok: false, error: "The bridge does not support recording; update @nolmak/tabagent" };
        await setSessionRecording(msg.id, msg.on);
        return { ok: true, recording: recordingFor(msg.id).on };
      }
      // #172 Replay page and Recordings list (RD8): reads only through the paired socket, never REST.
      case "ui.recordings_list": {
        const f = bridge.bridgeFeatures();
        if (!recordingsReadSupported(f)) return { supported: false, recordings: [] };
        return { supported: true, upload: recordingsUploadSupported(f, FEATURES), recordings: await listRecordings(typeof msg.sessionId === "string" && msg.sessionId ? msg.sessionId : undefined) };
      }
      case "ui.recording_get": {
        const f = bridge.bridgeFeatures();
        if (!recordingsReadSupported(f)) return { supported: false, ok: false, code: "UNSUPPORTED" };
        return { supported: true, upload: recordingsUploadSupported(f, FEATURES), ...(await getRecording(String(msg.recordingId ?? ""))) };
      }
      case "ui.recording_frame":
        if (!recordingsReadSupported(bridge.bridgeFeatures())) return { ok: false, code: "UNSUPPORTED" };
        return recordingFrame(String(msg.recordingId ?? ""), String(msg.frame ?? ""));
      case "ui.recording_motion":
        // #173: one motion chunk (base64 .jsonl.gz) for the Replay page.
        if (!motionSupported(bridge.bridgeFeatures())) return { ok: false, code: "UNSUPPORTED" };
        return recordingMotionChunk(String(msg.recordingId ?? ""), String(msg.chunk ?? ""));
      case "ui.recording_delete":
        if (!recordingsReadSupported(bridge.bridgeFeatures())) return { ok: false, code: "UNSUPPORTED" };
        return deleteRecording(String(msg.recordingId ?? ""));
      case "ui.recording_upload":
        // #174 RD9/RD11: only the user's click on an extension page reaches this; there is no force here.
        if (!recordingsUploadSupported(bridge.bridgeFeatures(), FEATURES)) return { ok: false, error: { code: "UNSUPPORTED", message: "The bridge does not support Upload to S3; update @nolmak/tabagent" } };
        return uploadRecording(String(msg.recordingId ?? ""));
      case "ui.endSession":
        liveSessionEnded(msg.id);
        await sessionRecordingEnded(msg.id);
        await screencasts.onSessionEnded(msg.id);
        activity = activityReducer(activity, { forget: msg.id });
        await endSession(msg.id);
        sendEvent("session.ended", { sessionId: msg.id });
        return { ok: true };
      case "ui.focusTab":
        return focusSessionTab(msg.tabId);
      case "ui.agents_list": {
        // AD1/AD16: the panel lists agents through the worker; the bridge answers only on this socket.
        if (!agentsSupported(FEATURES, bridge.bridgeFeatures())) return { supported: false, agents: [], sources: { claude: "unavailable", codex: "unavailable" } };
        const listed = await listAgents();
        // #164: linked agents get `browser` (their session's tabs, busy) joined on tabagentSessionId.
        return { supported: true, ...listed, agents: await withBrowser(listed.agents) };
      }
      case "ui.tasks_list": {
        // #158: the panel's Tasks section; the bridge builds summaries from the audit log.
        if (!tasksSupported(FEATURES, bridge.bridgeFeatures())) return { supported: false, tasks: [] };
        return { supported: true, tasks: await listTasks(typeof msg.limit === "number" ? msg.limit : undefined, typeof msg.calls === "string" ? msg.calls : undefined) };
      }
      case "ui.tasks_label": {
        if (!tasksSupported(FEATURES, bridge.bridgeFeatures())) return { ok: false, code: "UNSUPPORTED" };
        if (msg.outcome !== "success" && msg.outcome !== "failed") return { ok: false, code: "BAD_REQUEST" };
        return labelTask(String(msg.taskId ?? ""), msg.outcome);
      }
      case "ui.agent_send": {
        // AD14: only extension pages reach here (gate above). AD17: paused -> PAUSED, nothing is sent.
        const req = agentSendRequest(msg, await isPaused());
        if (!req.ok) return req.reply;
        if (!agentsSupported(FEATURES, bridge.bridgeFeatures()))
          return { type: "agent.sent", requestId: req.msg.requestId, route: "none", state: "failed", code: "NO_EXTENSION", detail: "The bridge does not support Send to agent; update @nolmak/tabagent" };
        // #189: a message sent to an agent is activity; its row moves up.
        sentAt[req.msg.agentId] = Date.now();
        return sendToAgent(req.msg);
      }
      case "ui.agent_history": {
        // #151: transcript pages for the chat page; only over the paired socket (AD2), never logged.
        if (!agentsSupported(FEATURES, bridge.bridgeFeatures())) return { type: "agent.history.result", requestId: "", agentId: String(msg.agentId ?? ""), ok: false, entries: [], hasMore: false, code: "NO_EXTENSION", detail: "The bridge does not support Send to agent; update @nolmak/tabagent" };
        return agentHistory({ agentId: msg.agentId, before: msg.before, limit: msg.limit });
      }
      case "ui.session_rename": {
        // #189: only the user renames, from an extension page (gate above); no tool reaches this.
        if (!sessionNamesSupported(bridge.bridgeFeatures())) return { ok: false, error: "The bridge does not support renaming sessions; update @nolmak/tabagent" };
        return renameSession(msg.key, typeof msg.name === "string" ? msg.name : null).catch((e) => ({ ok: false, error: String((e as Error)?.message ?? e) }));
      }
      case "ui.agent_open_chat":
        return openChatTab(String(msg.agentId ?? ""));
      case "ui.answer":
        // #108: same path as Touch ID / phone answers; first answer wins, the panel's is recorded as "panel".
        return prompts.answerAs(String(msg.promptId ?? msg.id), msg.answer, "panel");
      case "ui.approvals.phoneLink": {
        const s = await getSettings();
        if (!s.outsideApprovals) return { ok: false, error: { message: "Turn on “Answer prompts outside this panel” first" } };
        return requestPhoneLink();
      }
      case "ui.prompt.get":
        return pendingPrompts().find((p) => p.promptId === msg.id) ?? null;
      case "ui.handoff":
        return { ok: endHandoff(Number(msg.tabId), msg.result === "done" ? "done" : "cancel") };
      case "ui.resumeTab": {
        const t = peekCdpTab(Number(msg.tabId));
        if (t) t.userDetached = false;
        broadcast({ type: "stoppedTabs", tabs: stoppedTabs() });
        return { ok: !!t };
      }
      case "ui.settings": {
        const patch: Record<string, unknown> = {};
        for (const k of UI_KEYS) if (msg.patch && k in msg.patch) patch[k] = msg.patch[k];
        const s = await updateSettings(patch);
        return { ok: true, settings: publicSettings(s) };
      }
      case "ui.live": {
        // #218 LV4: "Allow live view outside the browser". Only extension pages reach ui.*; agents never do.
        if (typeof msg.enabled !== "boolean") return { ok: false, error: "bad request" };
        return setLiveFromPanel(msg.enabled);
      }
      case "ui.gmail": {
        // #188: "Allow agents in Gmail" and the banner's Turn off. Only extension pages reach ui.*.
        if (typeof msg.allow !== "boolean") return { ok: false, error: "bad request" };
        await setGmailFromPanel(msg.allow);
        return { ok: true, settings: publicSettings(await getSettings()) };
      }
      case "ui.workflow.list":
        return { workflows: await listWorkflows() };
      case "ui.workflow.review":
      {
        const workflow = await reviewWorkflow(String(msg.id), msg.approve === true, typeof msg.dedupeKey === "string" ? msg.dedupeKey : undefined, typeof msg.urlIncludes === "string" ? msg.urlIncludes : undefined);
        sendEvent("workflow.review", { recipeId: workflow.id, status: workflow.status, decision: msg.approve === true ? "approved" : "draft" });
        return { workflow };
      }
      case "ui.workflow.remove_step":
        return { workflow: await removeWorkflowStep(String(msg.id), Number(msg.index)) };
      case "ui.workflow.classify_step":
        return { workflow: await classifyWorkflowStep(String(msg.id), Number(msg.index), String(msg.as) as "fixed" | "parameter" | "secret" | "omit") };
      case "ui.workflow.delete":
        return deleteWorkflow(String(msg.id));
      case "ui.workflow.parameterize_step":
        return { workflow: await parameterizeWorkflowStep(String(msg.id), Number(msg.index)) };
      case "ui.workflow.manual_start": {
        const tabId = Number(msg.tabId);
        const tab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => undefined) : undefined;
        if (!tab?.id || !/^https?:/i.test(tab.pendingUrl || tab.url || "")) throw new Error("Select a normal web tab before starting manual capture");
        await startCapture(tab.id, "manual", "Manual browser task");
        return { capture: { tabId: tab.id, source: "manual" } };
      }
      case "ui.workflow.manual_stop": {
        const capture = listActiveCaptures().find((entry) => entry.source === "manual");
        if (!capture) throw new Error("No manual capture is active");
        const recipe = await stopCapture(capture.tabId);
        return { recipe };
      }
    }
    return { error: "unknown message" };
  })().then(reply, (e) => reply({ error: String((e as Error)?.message ?? e) }));
  return true;
});

/** #151: focus the agent's chat page if one is open, else open it in a new tab. */
async function openChatTab(agentId: string) {
  if (!agentId) return { ok: false };
  const base = chrome.runtime.getURL("");
  const hit = findChatTab(await chrome.tabs.query({}), base, agentId);
  if (hit?.id != null) {
    await chrome.tabs.update(hit.id, { active: true });
    if (hit.windowId != null) await chrome.windows.update(hit.windowId, { focused: true }).catch(() => {});
    return { ok: true, tabId: hit.id, reused: true };
  }
  const tab = await chrome.tabs.create({ url: chatPageUrl(base, agentId) });
  return { ok: true, tabId: tab.id, reused: false };
}

// #151: a chat page holds a port open while it shows an agent; entries for that agent are pushed into it.
// Same gate as ui.* (our own extension pages only), and the watch ends when the page closes.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "agent-chat") return;
  if (!isPanelSender(port.sender, chrome.runtime.id, chrome.runtime.getURL(""))) {
    port.disconnect();
    return;
  }
  let unwatch: (() => void) | null = null;
  port.onMessage.addListener((m: any) => {
    if (m?.type !== "watch" || typeof m.agentId !== "string" || !m.agentId || m.agentId.length > 300) return;
    unwatch?.();
    unwatch = watchAgent(m.agentId, (e) => {
      try {
        port.postMessage(e);
      } catch {
        /* page gone */
      }
    });
  });
  port.onDisconnect.addListener(() => {
    unwatch?.();
    unwatch = null;
  });
});

// ---------------------------------------------------------------------------
// #164: live view and "working in browser". Frames go only to the chat pages' ports: never to the bridge,
// storage, logs or the audit.
// ---------------------------------------------------------------------------
let activity = initialActivity;
/** #189: when an extension page last sent each agent a message (activity for ordering). */
const sentAt: Record<string, number> = {};

async function withBrowser(agents: Agent[]): Promise<Agent[]> {
  await restoreSessions();
  const sessions = listSessions();
  const wanted = new Set(agents.map((a) => a.tabagentSessionId).filter(Boolean));
  const tabs: Record<number, { title?: string; url?: string }> = {};
  await Promise.all(
    sessions
      .filter((s) => wanted.has(s.id))
      .flatMap((s) => s.tabIds)
      .map(async (id) => {
        const t = await chrome.tabs.get(id).catch(() => undefined);
        if (t) tabs[id] = { title: t.title, url: t.pendingUrl || t.url };
      }),
  );
  // #237: a session bound to another profile shows that profile's name instead of tabs.
  const browserNames = Object.fromEntries((browsersList?.browsers ?? []).map((b) => [b.id, b.name]));
  return enrichAgents(agents, { sessions, tabs, activity, sentAt, selfBrowserId: browsersList?.self, browserNames }, Date.now());
}

const screencasts = createScreencasts({
  ownerOf,
  url: (tabId) => tabUrl(tabId),
  currentUrl: (tabId) => peekCdpTab(tabId)?.url || undefined,
  lite: async (tabId) => liteForUrl(await tabUrl(tabId)),
  attach: (tabId) => getCdpTab(tabId).ensure(),
  send: (tabId, method, params) => getCdpTab(tabId).send(method, params ?? {}),
});
chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Page.screencastFrame" && source.tabId != null && !(source as { sessionId?: string }).sessionId) void screencasts.onFrame(source.tabId, (params ?? {}) as { data?: unknown; sessionId?: unknown });
});
chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId != null) screencasts.onDetached(source.tabId, String(reason));
});
chrome.tabs.onRemoved.addListener((tabId) => screencasts.onTabClosed(tabId));

// The chat page's "Live view" strip holds this port while it shows a tab. Same gate as ui.*.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "agent-live") return;
  if (!isPanelSender(port.sender, chrome.runtime.id, chrome.runtime.getURL(""))) {
    port.disconnect();
    return;
  }
  let open = true;
  const viewer: Viewer = {
    post: (m) => {
      if (open) port.postMessage(m);
    },
  };
  port.onMessage.addListener((m: any) => {
    if (m?.type === "stop") return void screencasts.unwatch(viewer);
    if (m?.type !== "watch" || typeof m.sessionId !== "string" || !m.sessionId || m.sessionId.length > 300 || !Number.isInteger(m.tabId)) return;
    void screencasts.watch(viewer, m.sessionId, m.tabId);
  });
  port.onDisconnect.addListener(() => {
    open = false;
    void screencasts.unwatch(viewer);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle (D11): alarm-driven reconnect every 30s; ping every 20s once welcomed.
// ---------------------------------------------------------------------------
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.alarms.create("tabagent-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "tabagent-reconnect") bridge.tick();
  if (a.name === YOLO_ALARM) void checkYoloExpiry();
  if (a.name === "tabagent-workflows") void workflowAlarm(new Date());
});
/** The schedule tick: runs execute only while the bridge (the paired local runner) is connected. */
function workflowAlarm(now: Date) {
  return runDueSchedules(now, bridge.connected());
}
// #92: "Send to agent ▸" context menu (AD14: it only writes an intent and opens the panel).
async function currentAgents(): ReturnType<CurrentAgents> {
  if (!agentsSupported(FEATURES, bridge.bridgeFeatures())) return null;
  const now = Date.now();
  return (await listAgents()).agents.map((a) => ({ id: a.id, title: agentRowView(a, now).title }));
}
wireContextMenu(currentAgents);
chrome.runtime.onStartup.addListener(() => bridge.connect());
chrome.runtime.onInstalled.addListener(() => bridge.connect());

(async () => {
  await restoreSessions();
  await checkYoloExpiry();
  refreshBadge();
  bridge.connect();
})();

// Exposed for e2e tests via serviceWorker.evaluate.
(globalThis as any).__tabagent = {
  getSettings,
  updateSettings,
  connect: () => bridge.connect(),
  kill,
  resume,
  status: () => bridge.status(),
  features: FEATURES,
  bridgeFeatures: () => bridge.bridgeFeatures(),
  pendingPrompts,
  answerPrompt,
  listSessions,
  feed: feedAll,
  inflight: () => router.inflightCount(),
  badge: async () => ({ text: await chrome.action.getBadgeText({}), state: lastBadge }),
  stoppedTabs,
  debugTabs: async () => Promise.all(allCdpTabs().map(async (t) => ({ tabId: t.tabId, attached: t.attached, children: [...t.children.entries()], inflight: [...t.inflight.keys()].map((k) => [k, t.network.get(k)?.url, t.network.get(k)?.resourceType]), frames: t.attached ? await t.frames().catch((e) => String(e)) : null }))),
  attachedTabs: () => allCdpTabs().filter((t) => t.attached).map((t) => t.tabId),
  runDueSchedules,
  /** #69 e2e: the alarm path with a fake clock, and run history readable while the bridge is down. */
  workflowAlarm: (now: Date) => workflowAlarm(new Date(now)),
  workflowRuns: (id?: string) => listWorkflowRuns(id),
  rebuildMenus: () => rebuildMenus(currentAgents),
  menuItems: menuItemsBuilt,
  watchedAgents: () => watchedAgentsList(),
  screencasts: () => screencasts.casts(),
  contextMenuClick: onMenuClick,
  checkYoloExpiry,
  advanceClock: (ms: number) => setSettingsClockOffset(ms),
  activeRecordings: () => recorder.activeSessions(),
  /** #207 OT1 spike: the recorder's masked capture of a tab, as a step would take it. */
  recordFrame: (tabId: number, url: string) => captureMaskedFrame(tabId, url),
  recordingFor: (id: string) => recordingFor(id).on,
  /** #218: live capture count (0 with no viewers) and capture times (LOT2), and the sessions being watched. */
  liveStats: () => liveCapture.stats(),
  liveSubscribed: () => liveCapture.subscribed(),
  liveConfig: () => liveConfig,
  /** #218 e2e: drop the bridge socket (the extension reconnects on connect() or the next alarm). */
  dropBridge: () => bridge.disconnect("disconnected"),
  sessionNames: () => sessionNames(),
  /** #189 e2e: drop the worker's copy of the names, so only the bridge can bring them back. */
  forgetSessionNames: () => {
    __resetSessionNames();
    refreshSessionsView();
  },
};
export type { Status };
