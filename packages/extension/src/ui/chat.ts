// Chat page (#151, spec §7a): one agent's conversation, live, with a composer pinned to the bottom.
// History comes from ui.agent_history, live entries through the "agent-chat" port, the agent's state from
// ui.agents_list every 5 s and right after live entries (#159). All decisions and HTML live in ../pure/chat,
// ../pure/agents and ../pure/sessionPicker.
import { agentSendOverLimit, type Agent, type AgentEntries, type AgentHistoryResult } from "@tabagent/protocol";
import { AGENTS_REFRESH_MS, agentRowView, buildAgentSend, shareableTab } from "../pure/agents";
import {
  findSpawnedAgent,
  spawnFailureText,
  isHomeFolder,
  atBottom,
  chatHeaderView,
  chatItemHtml,
  chatItems,
  chatRailHtml,
  chatReducer,
  composerMode,
  editBannerHtml,
  historyErrorText,
  initialChat,
  initialRecall,
  lastSent,
  notConnectedCardHtml,
  pendingHtml,
  recallReducer,
  recentWebTabs,
  type ChatAction,
  type ChatItem,
  type ComposerMode,
} from "../pure/chat";
import { keepFocus } from "../pure/focusKeep";
import { handleOpenTabClick } from "./openTab";
import { initialLive, liveReducer, liveStripHtml, liveWant, type LiveAction } from "../pure/liveView";
import { esc } from "../pure/html";
import { icon } from "../pure/icons";
import { renameInputHtml, renameOutcome, stableOrder } from "../pure/sessionOrder";
import { matchToolSteps, tabagentTool, type RecordingSteps, type StepLink } from "../pure/replayLinks";
import { closedPicker, pickerButtonHtml, pickerListHtml, pickerReducer, sessionItems, sessionPickerView, type PickerAction, type PickerView } from "../pure/sessionPicker";

const $ = (id: string) => document.getElementById(id)!;
const send = (m: unknown): Promise<any> => chrome.runtime.sendMessage(m);

const agentId = new URLSearchParams(location.search).get("agent") ?? "";
let state = initialChat();
let agent: Agent | null = null;
/** Every running session, for the left rail (#156). */
let allAgents: Agent[] = [];
/** The bridge listed the sessions at least once (an empty rail means none, not unknown). */
let agentsListed = false;
let lastRailHtml = "";
let agentsLoaded = false;
let bridgeNote = "";
/** #202: "Tab closed" (or another failure) after Open tab, shown for a few seconds. */
let openTabNoteText = "";
/** #189: the header's rename editor is open; the rail holds its order while the pointer is over it. */
let renaming = false;
let railHover = false;
let railOrder: string[] | null = null;
let spawnChosen = false;
/** A Start that succeeded: follow the new session into this window once the bridge lists it. */
let pendingSpawn: { cwd: string; since: number; beforeIds: string[]; until: number } | null = null;
let mode: ComposerMode = "loading";
let sending = false;
/** #159: ↑ edit mode for the composer. */
let recall = initialRecall;
/** #159: the narrow-window session picker. */
let picker = closedPicker;
let pickerView: PickerView | null = null;
let lastPickerBtnHtml = "";
let lastPickerListHtml = "";
const openKeys = new Set<string>();
const rendered = new Map<string, { el: Element; html: string; item: ChatItem }>();
/** #172: steps of this session's recordings (newest few), and which tool chip opens which step. */
const recSteps = new Map<string, { stepCount: number; data: RecordingSteps }>();
let replayLinks = new Map<string, StepLink>();
/** Recordings whose steps are fetched for chip links. */
const REPLAY_RECORDINGS = 5;

const scroller = () => $("scroller");
const input = () => $("input") as HTMLTextAreaElement;

function dispatch(a: ChatAction) {
  state = chatReducer(state, a);
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function fromHtml(html: string): Element {
  const t = document.createElement("template");
  t.innerHTML = html;
  return t.content.firstElementChild!;
}

/** Keyed update: unchanged bubbles stay in the DOM, so text selection and open chips survive live updates. */
function renderLog() {
  const log = $("log");
  const keep = new Set<string>();
  let prev: Element | null = null;
  const items = chatItems(state.entries);
  replayLinks = recSteps.size ? matchToolSteps(items.flatMap((i) => (i.kind === "tool" ? [{ key: i.key, name: i.name, ts: i.ts }] : [])), [...recSteps.values()].map((r) => r.data)) : new Map();
  for (const item of items) {
    keep.add(item.key);
    const html = chatItemHtml(item, openKeys.has(item.key), replayLinks.get(item.key));
    let r = rendered.get(item.key);
    if (!r || r.html !== html) {
      const el = fromHtml(html);
      if (r) r.el.replaceWith(el);
      r = { el, html, item };
      rendered.set(item.key, r);
    }
    const want: Element | null = prev ? prev.nextElementSibling : log.firstElementChild;
    if (want !== r.el) {
      if (prev) prev.after(r.el);
      else log.prepend(r.el);
    }
    prev = r.el;
  }
  for (const [k, r] of rendered)
    if (!keep.has(k)) {
      r.el.remove();
      rendered.delete(k);
    }
}

// ---------------------------------------------------------------------------
// #164: Live view. The worker screencasts the agent's tab into the "agent-live" port; read-only.
// ---------------------------------------------------------------------------

let live = initialLive;
let lastLiveHtml = "";
/** The newest frame (base64 JPEG) for the tab being shown. Kept in memory only, never stored. */
let lastFrame: { tabId: number; data: string } | null = null;
/** What the port was last asked to watch ("" = nothing). */
let liveWatching = "";
let livePort: chrome.runtime.Port | null = null;

function liveDo(a: LiveAction) {
  live = liveReducer(live, a);
  if (lastFrame && lastFrame.tabId !== live.tabId) lastFrame = null;
  syncLiveWatch();
  renderLive();
}

function syncLiveWatch() {
  const want = liveWant(live);
  const sessionId = agent?.tabagentSessionId;
  const key = want && sessionId ? `${sessionId}|${want.tabId}` : "";
  if (key === liveWatching) return;
  if (key && !livePort) connectLivePort();
  liveWatching = key;
  try {
    livePort?.postMessage(key ? { type: "watch", sessionId, tabId: want!.tabId } : { type: "stop" });
  } catch {
    liveWatching = "";
  }
}

function connectLivePort() {
  livePort = chrome.runtime.connect({ name: "agent-live" });
  livePort.onMessage.addListener((m: any) => {
    if (m?.type === "live.frame" && typeof m.data === "string" && m.tabId === live.tabId) {
      lastFrame = { tabId: m.tabId, data: m.data };
      const wasLive = live.state === "live";
      live = liveReducer(live, { type: "frame", tabId: m.tabId });
      if (!wasLive) renderLive();
      else showFrame();
    } else if (m?.type === "live.state" && typeof m.tabId === "number") liveDo({ type: "state", tabId: m.tabId, state: m.state, reason: m.reason });
  });
  livePort.onDisconnect.addListener(() => {
    // The service worker restarted: ask again.
    livePort = null;
    liveWatching = "";
    setTimeout(() => syncLiveWatch(), 1000);
  });
}

function showFrame() {
  const img = document.getElementById("liveImg") as HTMLImageElement | null;
  if (!img || !lastFrame || lastFrame.tabId !== live.tabId) return;
  img.src = `data:image/jpeg;base64,${lastFrame.data}`;
  img.hidden = false;
}

function renderLive() {
  const wrap = $("live");
  const html = liveStripHtml(live, agent?.browser);
  wrap.hidden = !html;
  if (html !== lastLiveHtml) {
    wrap.innerHTML = html;
    lastLiveHtml = html;
  }
  showFrame();
}

function renderPending() {
  $("pending").innerHTML = state.pending.map(pendingHtml).join("");
}

function showOpenTabNote(note: string) {
  openTabNoteText = note;
  renderNotice();
  setTimeout(() => {
    if (openTabNoteText !== note) return;
    openTabNoteText = "";
    renderNotice();
  }, 4000);
  void refreshAgent();
}

function renderNotice() {
  const n = $("notice");
  let html = "";
  if (!agentId) html = `<p>No session selected. Open a session from the TabAgent side panel.</p>`;
  else if (state.loading) html = `<p class="muted"><span class="spinner" aria-hidden="true"></span> Loading conversation…</p>`;
  else if (state.error) {
    const retry = state.error.code !== "UNSUPPORTED" && state.error.code !== "AGENT_GONE" ? ` <button type="button" class="secondary" data-retry>Retry</button>` : "";
    html = `<p class="${state.error.code === "UNSUPPORTED" || state.error.code === "NO_TRANSCRIPT" ? "muted" : "err"}">${esc(historyErrorText(state.error))}${retry}</p>`;
  } else if (!state.entries.length && !state.pending.length) html = `<p class="muted">No messages yet.${mode === "send" ? " Say something below." : ""}</p>`;
  if (bridgeNote) html = `<p class="err">${esc(bridgeNote)}</p>` + html;
  if (openTabNoteText) html = `<p class="muted" role="status">${esc(openTabNoteText)}</p>` + html;
  n.hidden = !html;
  if (n.innerHTML !== html) n.innerHTML = html;
  const older = $("loadOlder") as HTMLButtonElement;
  older.hidden = !state.hasMore || state.loading;
  older.disabled = state.loadingOlder;
  older.textContent = state.loadingOlder ? "Loading…" : "Load earlier messages";
}

function renderHeader() {
  if (!agent) {
    $("title").textContent = agentsLoaded ? (agentId ? "Session not running" : "No session") : "Loading…";
    for (const id of ["status", "conn", "rcBtn", "vendor"]) $(id).hidden = true;
    $("typing").hidden = true;
    return;
  }
  const h = chatHeaderView(agent, Date.now(), { turnDone: state.turnDone });
  $("title").textContent = h.title;
  // #189: rename from the header (pencil or double-click on the title).
  const rb = $("renameBtn");
  rb.hidden = !agent.nameKey || renaming;
  if (!rb.innerHTML) rb.innerHTML = icon("pencil");
  document.title = `${h.title} · TabAgent`;
  $("folder").textContent = h.folder;
  $("folder").title = h.folder;
  const vendor = $("vendor");
  vendor.hidden = false;
  vendor.textContent = h.vendorLabel;
  vendor.className = `vendor vendor-${agent.vendor}`;
  const status = $("status");
  status.hidden = false;
  status.textContent = h.statusText;
  status.className = `status-pill${h.busy ? " busy" : ""}`;
  const conn = $("conn");
  conn.hidden = false;
  conn.textContent = h.connection.label;
  conn.className = `conn conn-${h.connection.tone}`;
  const rc = $("rcBtn") as HTMLAnchorElement;
  rc.hidden = !h.remoteControlUrl;
  if (h.remoteControlUrl) rc.href = h.remoteControlUrl;
  $("typing").hidden = !h.busy;
}

const ROUTE_HINT: Record<string, string> = {
  channel: "Delivered instantly",
  piggyback: "Delivered on its next browser action",
  queue: "Queued on the Codex thread",
};

function renderComposer() {
  mode = composerMode(agent, { loaded: agentsLoaded, spawnChosen });
  const form = $("composer");
  const opts = $("composerOpts");
  const card = $("card");
  const note = $("composerNote");
  const showForm = mode === "send" || mode === "spawn";
  form.hidden = !showForm;
  opts.hidden = !showForm;
  $("composerHints").hidden = !showForm;
  $("editBanner").hidden = !showForm || !recall.editing;
  $("recallHint").hidden = !lastSent(state);
  $("spawnCancel").hidden = mode !== "spawn";
  const v = agent ? agentRowView(agent, Date.now()) : null;
  if (mode === "spawn" && v) {
    input().placeholder = `First message for a new session in ${v.cwdBase}…`;
    ($("sendBtn") as HTMLButtonElement).textContent = "Start session";
    $("routeHint").textContent = `Starts a new background session in ${v.cwdBase}`;
  } else if (v) {
    input().placeholder = `Message ${v.title}…`;
    ($("sendBtn") as HTMLButtonElement).textContent = "Send";
    $("routeHint").textContent = ROUTE_HINT[v.route] ?? "";
  }
  let cardHtml = "";
  if (mode === "card" && agent) cardHtml = notConnectedCardHtml(agent);
  else if (mode === "gone" && agentId) cardHtml = `<div class="nc-card"><p class="nc-title">This session is no longer running.</p><p class="muted">Its conversation stays readable above. Open the side panel to pick another session.</p></div>`;
  else if (mode === "none" && v) cardHtml = `<div class="nc-card"><p class="nc-title">${esc(v.reason ?? "This agent can't take messages.")}</p></div>`;
  card.hidden = !cardHtml;
  if (card.innerHTML !== cardHtml) card.innerHTML = cardHtml;
  const over = showForm ? agentSendOverLimit({ prompt: input().value }) : null;
  note.hidden = !over;
  note.textContent = over ? `The message is ${over.length.toLocaleString("en-US")} characters; the limit is ${over.limit.toLocaleString("en-US")}.` : "";
  const homeSpawn = mode === "spawn" && !!agent && isHomeFolder(agent.cwd);
  ($("sendBtn") as HTMLButtonElement).disabled = !showForm || sending || !input().value.trim() || !!over || homeSpawn;
}

/** #156: the rail of sessions; rewritten only when it changed, so a hover or focus survives the 5 s refresh. */
function renderRail() {
  let html = "";
  if (agentsListed) {
    const now = Date.now();
    const views = allAgents.map((a) => agentRowView(a, now));
    // #189: newest activity first; the rows hold still while the pointer is over the rail.
    railOrder = stableOrder(railOrder, sessionItems(views, agentId).map((i) => i.id), railHover);
    html = chatRailHtml(views, agentId, { now, order: railOrder });
  } else if (agentsLoaded) html = `<li class="rail-empty">Sessions unavailable.</li>`;
  if (html && html !== lastRailHtml) {
    // #159: a re-render (age tick, status change) keeps keyboard focus on the same session.
    keepFocus($("railList"), "data-rail-agent", () => ($("railList").innerHTML = html));
    lastRailHtml = html;
  }
}

/** #159: the header's session picker, shown instead of the rail below 860px (CSS decides which). */
function renderPicker() {
  const btn = $("pickerBtn") as HTMLButtonElement;
  const list = $("pickerList");
  btn.hidden = !agentsListed;
  if (!agentsListed) {
    list.hidden = true;
    return;
  }
  pickerView = sessionPickerView(
    allAgents.map((a) => agentRowView(a, Date.now())),
    agentId,
    $("title").textContent ?? "",
    Date.now(),
  );
  const bHtml = pickerButtonHtml(pickerView);
  if (bHtml !== lastPickerBtnHtml) {
    btn.innerHTML = bHtml;
    lastPickerBtnHtml = bHtml;
  }
  btn.setAttribute("aria-label", `${pickerView.label}: switch session`);
  btn.setAttribute("aria-expanded", String(picker.open));
  const lHtml = pickerListHtml(pickerView);
  if (lHtml !== lastPickerListHtml) {
    keepFocus(list, "data-picker-agent", () => (list.innerHTML = lHtml));
    lastPickerListHtml = lHtml;
  }
  list.hidden = !picker.open;
}

function pickerDo(a: PickerAction): boolean {
  const count = pickerView?.items.length ?? 0;
  const r = pickerReducer(picker, a, { count, current: pickerView?.currentIndex ?? -1 });
  picker = r.state;
  renderPicker();
  if (r.focus === "button") $("pickerBtn").focus();
  else if (r.focus === "item") $("pickerList").querySelectorAll<HTMLElement>("a[data-picker-agent]")[picker.active]?.focus();
  return r.handled;
}

/** Re-render everything; keep the view pinned to the bottom when it was there, else offer the pill. */
function render(o: { stick?: boolean; newContent?: boolean } = {}) {
  const sc = scroller();
  const wasBottom = atBottom(sc);
  renderHeader();
  renderRail();
  renderPicker();
  renderComposer();
  renderLog();
  renderPending();
  renderNotice();
  renderLive();
  if (o.stick || wasBottom) {
    sc.scrollTop = sc.scrollHeight;
    $("newPill").hidden = true;
  } else if (o.newContent) $("newPill").hidden = false;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------

async function loadHistory() {
  if (!agentId) return render();
  dispatch({ type: "loading" });
  render({ newContent: false });
  let r: AgentHistoryResult | { error?: string };
  try {
    r = await send({ type: "ui.agent_history", agentId });
  } catch (e) {
    r = { error: String((e as Error)?.message ?? e) };
  }
  if ("ok" in r && r.ok) dispatch({ type: "history", entries: r.entries, hasMore: r.hasMore, before: r.before });
  else dispatch({ type: "historyError", code: "code" in r ? r.code : undefined, detail: ("detail" in r && r.detail) || ("error" in r && r.error) || "TabAgent did not answer" });
  render({ stick: true });
}

async function loadOlder() {
  if (!state.hasMore || state.loadingOlder) return;
  dispatch({ type: "loadingOlder" });
  renderNotice();
  const sc = scroller();
  const fromBottom = sc.scrollHeight - sc.scrollTop;
  let r: any;
  try {
    r = await send({ type: "ui.agent_history", agentId, before: state.before });
  } catch {
    r = null;
  }
  if (r?.ok) dispatch({ type: "history", entries: r.entries, hasMore: r.hasMore, before: r.before, older: true });
  else dispatch({ type: "historyError", detail: r?.detail ?? "TabAgent did not answer", older: true });
  render({ newContent: false });
  // Keep the message the user was reading where it was.
  sc.scrollTop = sc.scrollHeight - fromBottom;
}

async function refreshAgent() {
  // Without an agent id the page still lists the running sessions in the rail (#156).
  if (document.hidden) return;
  try {
    const r = await send({ type: "ui.agents_list" });
    if (r?.supported === false) bridgeNote = "The TabAgent bridge does not support agents. Update @nolmak/tabagent.";
    else if (r?.error) throw new Error(r.error);
    else {
      bridgeNote = "";
      allAgents = (r?.agents as Agent[] | undefined) ?? [];
      agentsListed = true;
      agent = allAgents.find((a) => a.id === agentId) ?? null;
      live = liveReducer(live, { type: "agent", browser: agent?.browser });
      syncLiveWatch();
      if (pendingSpawn) {
        const hit = findSpawnedAgent(pendingSpawn.beforeIds, allAgents, pendingSpawn);
        if (hit) {
          pendingSpawn = null;
          location.replace(`${location.pathname}?agent=${encodeURIComponent(hit.id)}`);
          return;
        }
        if (Date.now() > pendingSpawn.until) pendingSpawn = null;
      }
    }
  } catch (e) {
    bridgeNote = `TabAgent can't reach the bridge: ${String((e as Error)?.message ?? e)}`;
  }
  agentsLoaded = true;
  render({ newContent: false });
  void refreshReplaySteps();
}

/**
 * #172: the recorded steps of this agent's TabAgent session, so tool chips can open the Replay page at the
 * step they became. Only when the transcript has TabAgent calls and the bridge can read recordings.
 */
let replayInFlight = false;
async function refreshReplaySteps() {
  const sessionId = agent?.tabagentSessionId;
  if (!sessionId || replayInFlight || document.hidden) return;
  if (!state.entries.some((e) => e.role === "tool" && e.tool && !e.tool.result && tabagentTool(e.tool.name))) return;
  replayInFlight = true;
  try {
    const r = await send({ type: "ui.recordings_list", sessionId });
    if (!r?.supported || !Array.isArray(r.recordings)) return;
    let changed = false;
    const want = (r.recordings as { recordingId: string; stepCount: number }[]).slice(0, REPLAY_RECORDINGS);
    for (const id of [...recSteps.keys()]) if (!want.some((w) => w.recordingId === id)) changed = recSteps.delete(id) || changed;
    for (const w of want) {
      if (recSteps.get(w.recordingId)?.stepCount === w.stepCount) continue;
      const got = await send({ type: "ui.recording_get", recordingId: w.recordingId });
      if (!got?.ok || !Array.isArray(got.steps)) continue;
      recSteps.set(w.recordingId, { stepCount: w.stepCount, data: { recordingId: w.recordingId, steps: got.steps } });
      changed = true;
    }
    if (changed) render({ newContent: false });
  } catch {
    /* no links: the chips stay as they are */
  } finally {
    replayInFlight = false;
  }
}

let statusTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleStatusRefresh() {
  if (statusTimer) return;
  statusTimer = setTimeout(() => {
    statusTimer = null;
    void refreshAgent();
  }, 300);
}

// Live entries: a port the worker pushes this agent's appended transcript entries into.
let port: chrome.runtime.Port | null = null;
function connectPort() {
  if (!agentId) return;
  port = chrome.runtime.connect({ name: "agent-chat" });
  port.onMessage.addListener((m: AgentEntries) => {
    if (m?.type !== "agent.entries" || m.agentId !== agentId) return;
    if (m.reset) return void loadHistory();
    if (!m.entries.length) return;
    dispatch({ type: "entries", entries: m.entries });
    render({ newContent: true });
    // #159: status is polled; ask again now so the header catches up with what the transcript shows.
    scheduleStatusRefresh();
  });
  port.onDisconnect.addListener(() => {
    // The service worker restarted: watch again, and reload in case entries were missed meanwhile.
    port = null;
    setTimeout(() => {
      connectPort();
      void loadHistory();
    }, 1000);
  });
  port.postMessage({ type: "watch", agentId });
}

chrome.runtime.onMessage.addListener((m: any) => {
  if (m?.type === "agent.status") {
    dispatch({ type: "status", msg: m });
    renderPending();
  }
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

async function sharedTab() {
  const id = Number(($("shareTab") as HTMLSelectElement).value);
  if (!id) return null;
  const tab = await chrome.tabs.get(id).catch(() => undefined);
  return shareableTab(tab);
}

async function refreshShareTabs() {
  const sel = $("shareTab") as HTMLSelectElement;
  const cur = sel.value;
  let tabs: chrome.tabs.Tab[] = [];
  try {
    const win = await chrome.windows.getCurrent();
    tabs = recentWebTabs(await chrome.tabs.query({ windowId: win.id }));
  } catch {
    /* no tabs API */
  }
  sel.innerHTML = `<option value="">No tab</option>` + tabs.map((t) => `<option value="${t.id}">${esc((t.title || t.url || "").slice(0, 80))}</option>`).join("");
  if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
}

async function submit() {
  if (!agent || sending || (mode !== "send" && mode !== "spawn")) return;
  const prompt = input().value;
  if (!prompt.trim() || agentSendOverLimit({ prompt })) return;
  const forceSpawn = mode === "spawn";
  const clickedAt = Date.now();
  const share = await sharedTab();
  const requestId = crypto.randomUUID();
  dispatch({ type: "sending", requestId, text: prompt, ts: Date.now(), ...(forceSpawn ? { spawn: true } : {}) });
  recall = recallReducer(recall, { type: "sent" }).state;
  input().value = "";
  autosize();
  sending = true;
  render({ stick: true });
  let r: any;
  try {
    r = await send(buildAgentSend({ requestId, agentId: agent.id, prompt, share, forceSpawn }));
  } catch (e) {
    r = { error: String((e as Error)?.message ?? e) };
  }
  sending = false;
  if (r?.type === "agent.sent" && forceSpawn && r.state === "failed") r = { ...r, detail: spawnFailureText(r, agent?.cwd ?? "") };
  if (r?.type === "agent.sent") dispatch({ type: "sent", msg: r });
  else dispatch({ type: "sent", msg: { requestId, route: forceSpawn ? "spawn" : (agent?.delivery ?? "none"), state: "failed", detail: r?.error ?? "TabAgent did not answer" } });
  if (forceSpawn && r?.state === "started") {
    spawnChosen = false;
    // The new session is a different agent: switch this window to it as soon as it shows up.
    if (agent) pendingSpawn = { cwd: agent.cwd, since: clickedAt - 2_000, beforeIds: allAgents.map((a) => a.id), until: Date.now() + 90_000 };
    setTimeout(() => void refreshAgent(), 1_500);
  }
  render({ stick: true });
  input().focus();
}

function autosize() {
  const el = input();
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  void submit();
});
input().addEventListener("keydown", (e) => {
  // #159: ↑ in an empty composer recalls the last message sent from this page; Esc cancels the edit.
  const r = recallReducer(recall, { type: "key", key: e.key, value: input().value, modified: e.shiftKey || e.altKey || e.metaKey || e.ctrlKey, composing: e.isComposing, lastSent: lastSent(state) });
  recall = r.state;
  if (r.handled) {
    e.preventDefault();
    e.stopPropagation();
    if (r.value !== undefined) {
      input().value = r.value;
      autosize();
      input().setSelectionRange(r.value.length, r.value.length);
    }
    renderComposer();
    return;
  }
  // Enter sends; Shift+Enter is a newline; never while an IME is composing.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submit();
  }
});
input().addEventListener("input", () => {
  recall = recallReducer(recall, { type: "input", value: input().value }).state;
  autosize();
  renderComposer();
});
$("shareTab").addEventListener("focus", () => void refreshShareTabs());
$("spawnCancel").addEventListener("click", () => {
  spawnChosen = false;
  render({ newContent: false });
});
$("card").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("[data-spawn-start]");
  if (!b) return;
  spawnChosen = true;
  render({ newContent: false });
  input().focus();
});
$("notice").addEventListener("click", (e) => {
  if ((e.target as HTMLElement).closest("[data-retry]")) void loadHistory();
});
$("pending").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const edit = t.closest<HTMLElement>("[data-edit]")?.dataset.edit;
  const dismiss = t.closest<HTMLElement>("[data-dismiss]")?.dataset.dismiss;
  if (edit) {
    const p = state.pending.find((x) => x.requestId === edit);
    if (p) input().value = p.text;
    dispatch({ type: "dismiss", requestId: edit });
    autosize();
    render({ newContent: false });
    input().focus();
  } else if (dismiss) {
    dispatch({ type: "dismiss", requestId: dismiss });
    render({ newContent: false });
  }
});
$("loadOlder").addEventListener("click", () => void loadOlder());
$("live").addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  if (handleOpenTabClick(t, send, showOpenTabNote)) return;
  if (t.closest("[data-live-toggle]")) liveDo({ type: "toggle" });
  else if (t.closest("[data-live-expand]")) liveDo({ type: "expand" });
});
$("live").addEventListener("change", (e) => {
  const sel = (e.target as HTMLElement).closest<HTMLSelectElement>("[data-live-pick]");
  if (sel) liveDo({ type: "pick", tabId: Number(sel.value) });
});
$("log").addEventListener(
  "toggle",
  (e) => {
    const d = e.target as HTMLDetailsElement;
    const key = d.dataset?.key;
    if (!key) return;
    if (d.open) openKeys.add(key);
    else openKeys.delete(key);
    const r = rendered.get(key);
    if (r) r.html = chatItemHtml(r.item, d.open, replayLinks.get(key));
  },
  true,
);
scroller().addEventListener("scroll", () => {
  if (atBottom(scroller())) $("newPill").hidden = true;
});
$("newPill").addEventListener("click", () => {
  scroller().scrollTo({ top: scroller().scrollHeight, behavior: "smooth" });
  $("newPill").hidden = true;
});
// #156: the current session's rail row keeps you here (no reload, the draft stays); the others navigate.
$("railList").addEventListener("mouseenter", () => (railHover = true));
$("railList").addEventListener("mouseleave", () => {
  railHover = false;
  renderRail();
});

// ---------------------------------------------------------------------------
// #189: rename this session from the header. Enter saves, Esc cancels, an empty name resets to the default.
// ---------------------------------------------------------------------------
function startHeaderRename() {
  if (!agent?.nameKey || renaming) return;
  const v = agentRowView(agent, Date.now());
  renaming = true;
  $("title").hidden = true;
  $("renameBtn").hidden = true;
  $("title").insertAdjacentHTML("afterend", renameInputHtml(agent.nameKey, v.userName ?? v.defaultTitle, v.defaultTitle));
  const box = document.querySelector<HTMLInputElement>(".chat-head input[data-rename-input]")!;
  const done = () => {
    renaming = false;
    box.remove();
    $("title").hidden = false;
    renderHeader();
  };
  box.addEventListener("keydown", async (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      return done();
    }
    if (e.key !== "Enter") return;
    e.preventDefault();
    const out = renameOutcome(box.value, { userName: v.userName, defaultName: v.defaultTitle });
    if (out.kind === "cancel") return done();
    box.disabled = true;
    const key = box.dataset.renameInput!;
    const r = await send({ type: "ui.session_rename", key, name: out.kind === "save" ? out.name : null }).catch((err) => ({ ok: false, error: String(err) }));
    if (r?.ok) {
      const patch = (a: Agent) => (a.nameKey === key ? { ...a, userName: r.name ?? undefined } : a);
      if (agent) agent = patch(agent);
      allAgents = allAgents.map(patch);
      lastRailHtml = "";
    } else {
      bridgeNote = `Could not rename: ${r?.error ?? r?.code ?? "the bridge did not answer"}`;
    }
    done();
    render();
  });
  box.addEventListener("blur", () => {
    if (!box.disabled && renaming) done();
  });
  box.focus();
  box.select();
}
$("renameBtn").addEventListener("click", () => startHeaderRename());
$("title").addEventListener("dblclick", () => startHeaderRename());

$("railList").addEventListener("click", (e) => {
  if (!(e.target as HTMLElement).closest("a[aria-current='page']")) return;
  e.preventDefault();
  if (!$("composer").hidden) input().focus();
});
$("editBanner").innerHTML = editBannerHtml();
// #159: the narrow-window session picker.
$("pickerBtn").addEventListener("click", () => void pickerDo({ type: "toggle" }));
$("pickerBtn").addEventListener("keydown", (e) => {
  if (pickerDo({ type: "key", key: e.key, from: "button" })) e.preventDefault();
});
$("pickerList").addEventListener("keydown", (e) => {
  if (pickerDo({ type: "key", key: e.key, from: "list" })) e.preventDefault();
});
$("pickerList").addEventListener("click", (e) => {
  // The current session keeps you here (the draft stays); the others navigate.
  if (!(e.target as HTMLElement).closest("a[aria-current='page']")) return;
  e.preventDefault();
  pickerDo({ type: "close" });
  if (!$("composer").hidden) input().focus();
});
document.addEventListener("pointerdown", (e) => {
  if (!picker.open) return;
  const t = e.target as Node;
  if ($("pickerBtn").contains(t) || $("pickerList").contains(t)) return;
  pickerDo({ type: "close" });
});
matchMedia("(min-width: 861px)").addEventListener("change", (e) => {
  if (e.matches && picker.open) pickerDo({ type: "close" });
});
if (!/Mac|iPhone|iPad/.test(navigator.platform)) $("focusKey").textContent = "Ctrl+K";
// #156: Cmd/Ctrl+K or / focuses the composer; Esc leaves it.
document.addEventListener("keydown", (e) => {
  const t = e.target as HTMLElement;
  const typing = t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName);
  if (e.key === "Escape" && t === input()) {
    input().blur();
    return;
  }
  const want = ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") || (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !e.altKey);
  if (!want || $("composer").hidden) return;
  e.preventDefault();
  input().focus();
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refreshAgent();
});

render({ newContent: false });
connectPort();
void refreshAgent();
void loadHistory();
void refreshShareTabs();
setInterval(() => void refreshAgent(), AGENTS_REFRESH_MS);
export {};
