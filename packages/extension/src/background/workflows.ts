// Extension-owned capture state and local recipe store. Recipes are drafts until the user reviews
// them; no credentials, cookies, raw DOM, or sensitive input values are persisted.
import { TabAgentError, TIMEOUTS, type SessionMeta } from "@tabagent/protocol";
import { cronMatches, parseCron } from "../pure/cron";
import {
  agentCaptureEvent, applyDraftEdits, assertionsPass, buildRecipe, chooseLocatorCandidate, draftSummary,
  exactNameMatch, panelParameterName, repairCanPersist, replayBlock, resolveDedupeKey,
  resolveReplayInput, shouldSkipDuplicate, workflowUrlBlock, type AppliedDraftEdit, type CaptureEvent,
  type DraftEditOp, type Locator, type LocatorCandidate, type RunState, type WorkflowRecipe,
  type WorkflowRunReason, type WorkflowStep,
} from "../pure/workflow";
import { driverFor, type Driver } from "./driver";
import { setCheckState } from "./handlers/check";
import { downloadAfter, downloadsFromTabSince } from "./downloads";
import { requireSite } from "./permissions";
import { restoreSessions, sessionById, resolveTab } from "./sessions";
import { withTabLock } from "./tabctx";
import { isPaused } from "./settings";
import { hashWorkflowDownload } from "./workflowBridge";
import { pollUntil, urlMatcher } from "./wait";

type CaptureSource = "agent" | "manual";
type ActiveCapture = { source: CaptureSource; name: string; events: CaptureEvent[]; startedAt: number; sessionId?: string };
const active = new Map<number, ActiveCapture>();
let recipes: WorkflowRecipe[] | null = null;
export type WorkflowRun = { id: string; recipeId: string; startedAt: number; endedAt?: number; scheduleId?: string; state: RunState; step?: number; reason?: string; reasonCode?: WorkflowRunReason; dedupeKey?: string; artifacts?: { id: number; sha256: string; mime?: string; bytes?: number }[]; repairs: { id: string; step: number; from: Locator; to: Locator; decision?: "accept" | "reject" }[] };
export type WorkflowSchedule = { id: string; recipeId: string; tabId: number; meta: SessionMeta; inputs: Record<string, string>; cron: string; timeZone: string; enabled: boolean; lastMinute?: number; createdAt?: number };
let schedules: WorkflowSchedule[] | null = null;
const activeTabs = new Set<number>();
const activeKeys = new Set<string>();
type WorkflowRuntime = { connected: () => boolean; canHash: () => boolean; audit: (run: WorkflowRun) => void };
let runtime: WorkflowRuntime = { connected: () => false, canHash: () => false, audit: () => {} };

export function configureWorkflowRuns(configuration: WorkflowRuntime) {
  runtime = configuration;
}

// Bridge ticks and alarms can overlap before the persisted minute has been claimed.
const scheduleTicks = new Map<number, Promise<WorkflowRun[]>>();

const load = () => recipeLoad ??= chrome.storage.local.get("workflows").then(({ workflows }) => recipes = (workflows as WorkflowRecipe[] | undefined) ?? []);
let recipeLoad: Promise<WorkflowRecipe[]> | undefined;
async function save() {
  await chrome.storage.local.set({ workflows: recipes ?? [] });
}
const loadSchedules = () => scheduleLoad ??= chrome.storage.local.get("workflowSchedules").then(({ workflowSchedules }) => schedules = (workflowSchedules as WorkflowSchedule[] | undefined) ?? []);
let scheduleLoad: Promise<WorkflowSchedule[]> | undefined;
async function saveSchedules() { await chrome.storage.local.set({ workflowSchedules: schedules ?? [] }); }
let runLoad: Promise<WorkflowRun[]> | undefined;
function loadRuns() {
  return runLoad ??= chrome.storage.local.get("workflowRuns").then(async ({ workflowRuns }) => {
    const history = (workflowRuns as WorkflowRun[] | undefined) ?? [];
    const interrupted = history.filter((run) => run.state === "queued" || run.state === "running");
    for (const run of interrupted) Object.assign(run, { state: "cancelled", endedAt: Date.now(), reason: "workflow runner restarted" });
    if (interrupted.length) {
      await chrome.storage.local.set({ workflowRuns: history });
      for (const run of interrupted) runtime.audit(run);
    }
    return history;
  });
}
async function saveRuns() { await chrome.storage.local.set({ workflowRuns: await loadRuns() }); }

function sourceFor(c: ActiveCapture): WorkflowRecipe["source"] {
  return c.source;
}

export async function startCapture(tabId: number, source: CaptureSource, name: string, sessionId?: string) {
  if (active.has(tabId)) throw new Error("A workflow capture is already active for this tab");
  active.set(tabId, { source, name, events: [], startedAt: Date.now(), sessionId });
  if (source === "manual") await installManualListener(tabId);
}

export async function stopCapture(tabId: number): Promise<WorkflowRecipe> {
  const capture = active.get(tabId);
  if (!capture) throw new Error("No workflow capture is active for this tab");
  active.delete(tabId);
  if (capture.source === "manual") await removeManualListener(tabId);
  // A manual capture does not have a bridge command envelope for downloads.
  // Resolve only browser-attributed metadata at stop time; filenames, URLs, and bytes
  // never become raw recipe fields beyond the typed, non-sensitive expectation below.
  if (capture.source === "manual") {
    for (const output of downloadsFromTabSince(tabId, capture.startedAt)) {
      const event = downloadCaptureEvent(output);
      const existing = event?.download && capture.events.find((candidate) => candidate.kind === "download" && (
        (candidate.download?.extension && candidate.download.extension === event.download?.extension) ||
        (candidate.download?.mime && candidate.download.mime === event.download?.mime)
      ));
      // If there is exactly one declared direct-download click, it is safe to enrich
      // that checkpoint with the browser's MIME/size metadata even when Chrome hid
      // the final filename. Multiple downloads remain separate rather than guessed.
      const onlyDownload = capture.events.filter((candidate) => candidate.kind === "download").length === 1
        ? capture.events.find((candidate) => candidate.kind === "download")
        : undefined;
      if (event && (existing || onlyDownload)) (existing ?? onlyDownload)!.download = { ...event.download, ...(existing ?? onlyDownload)!.download };
      else if (event) capture.events.push(event);
    }
  }
  const recipe = buildRecipe(crypto.randomUUID(), capture.name, sourceFor(capture), capture.events, Date.now());
  const all = await load();
  all.push(recipe);
  await save();
  return recipe;
}

export function recordManual(tabId: number, event: CaptureEvent) {
  const capture = active.get(tabId);
  if (capture?.source === "manual") capture.events.push(event);
}

/** Navigation is part of manual capture even though the old document's listeners are gone. */
export function recordManualNavigation(tabId: number, url: string) {
  const capture = active.get(tabId);
  if (capture?.source === "manual" && /^https?:/i.test(url)) capture.events.push({ kind: "navigate", url });
}

/** Kill/tab close discards armed, unsaved capture material. */
export async function discardCapture(tabId: number) {
  const capture = active.get(tabId);
  if (!capture) return false;
  active.delete(tabId);
  if (capture.source === "manual") await removeManualListener(tabId).catch(() => {});
  return true;
}
export async function discardAllCaptures() { await Promise.all([...active.keys()].map(discardCapture)); }

/** Minimal capture state for the extension UI; events themselves stay private until stopped. */
export function listActiveCaptures() {
  return [...active.entries()].map(([tabId, capture]) => ({ tabId, source: capture.source, name: capture.name, startedAt: capture.startedAt }));
}

export async function captureAgentStep(tabId: number | undefined, tool: string, params: Record<string, unknown>, url: string, sessionId: string): Promise<{ tabId: number; event?: CaptureEvent; download?: true } | undefined> {
  if (tool.startsWith("workflow.")) return;
  if (tool === "downloads.wait") {
    const entry = [...active.entries()].find(([, capture]) => capture.source === "agent" && capture.sessionId === sessionId);
    return entry ? { tabId: entry[0], download: true } : undefined;
  }
  if (tabId == null) return;
  const capture = active.get(tabId);
  if (!capture || capture.source !== "agent") return;
  let target: Locator | undefined;
  if (typeof params.ref === "string" && tool.startsWith("act.")) {
    const ref = params.ref;
    const info = (await driverFor(tabId, url).then((d) => d.call("workflowTarget", [], { ref })).catch(() => null)) as Locator | null;
    if (info) {
      const { role, name, label, text, selector, context, fingerprint } = info;
      target = { role, name, label, text, selector, context, fingerprint };
    }
  }
  const event = agentCaptureEvent(tool, params, url, target);
  return event ? { tabId, event } : undefined;
}

export function recordAgent(captured: unknown, result?: unknown) {
  const item = captured as { tabId?: number; event?: CaptureEvent; download?: boolean } | undefined;
  const capture = item?.tabId == null ? undefined : active.get(item.tabId);
  if (!capture || capture.source !== "agent") return;
  if (item?.event) capture.events.push(item.event);
  if (item?.download) {
    const event = downloadCaptureEvent(result);
    if (event) capture.events.push(event);
  }
}

function downloadCaptureEvent(result: unknown): CaptureEvent | undefined {
  const output = result as { filename?: unknown; mime?: unknown; bytes?: unknown } | undefined;
  const filename = typeof output?.filename === "string" ? output.filename : "";
  const extension = filename.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase();
  const mime = typeof output?.mime === "string" ? output.mime.slice(0, 120) : undefined;
  const bytes = typeof output?.bytes === "number" && Number.isFinite(output.bytes) && output.bytes >= 0 ? output.bytes : undefined;
  return extension || mime ? { kind: "download", download: { ...(extension ? { extension } : {}), ...(mime ? { mime } : {}), ...(bytes != null ? { bytes } : {}) } } : undefined;
}

export async function listWorkflows() {
  return (await load()).map((r) => ({ ...r, steps: [...r.steps] }));
}

export async function reviewWorkflow(id: string, approve: boolean, dedupeKey?: string, urlIncludes?: string, repairThreshold?: number) {
  const all = await load();
  const recipe = all.find((r) => r.id === id);
  if (!recipe) throw new Error(`No workflow recipe "${id}"`);
  if (approve) {
    if (repairThreshold !== undefined) {
      if (!Number.isFinite(repairThreshold) || repairThreshold < 0.65 || repairThreshold > 1) {
        throw new TabAgentError("BAD_REQUEST", "Repair confidence must be between 0.65 and 1");
      }
      recipe.repairThreshold = repairThreshold;
    }
    recipe.status = "reviewed";
    const key = dedupeKey?.trim().slice(0, 200);
    if (key) recipe.dedupeKey = key;
    else delete recipe.dedupeKey;
    const expectedUrl = urlIncludes?.trim().slice(0, 500);
    recipe.assertions = expectedUrl ? [{ kind: "url_includes", value: expectedUrl }] : [];
  }
  await save();
  return recipe;
}

export type WorkflowEditEvent = AppliedDraftEdit & { recipeId: string; source: "agent" | "panel"; sessionId?: string };
const editListeners = new Set<(e: WorkflowEditEvent) => void>();
/** The service worker forwards each applied op to the bridge audit log. */
export function onWorkflowEdit(fn: (e: WorkflowEditEvent) => void) {
  editListeners.add(fn);
  return () => editListeners.delete(fn);
}

/**
 * The one write path for draft edits, shared by the side panel and workflow.edit_draft.
 * Reviewed recipes are immutable except repairs; applyDraftEdits enforces that, validates
 * every op before anything changes, and resets review state.
 */
async function editDraft(id: string, ops: (recipe: WorkflowRecipe) => DraftEditOp[], source: WorkflowEditEvent["source"], opts: { sharedParameters?: boolean; sessionId?: string } = {}) {
  const all = await load();
  const at = all.findIndex((entry) => entry.id === id);
  if (at < 0) throw new TabAgentError("NOT_FOUND", `No workflow recipe "${id}"`, "workflow.list shows the stored recipes and their ids.");
  const { recipe, applied } = applyDraftEdits(all[at], ops(all[at]), opts);
  all[at] = recipe;
  await save();
  for (const edit of applied) for (const fn of editListeners) fn({ ...edit, recipeId: id, source, ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) });
  return { recipe, applied };
}

/** workflow.edit_draft: an agent cleans up a draft it captured. The user still reviews it. */
export async function editDraftWorkflow(id: string, ops: DraftEditOp[], sessionId?: string) {
  const { recipe, applied } = await editDraft(id, () => ops, "agent", { sessionId });
  return { ...draftSummary(recipe), applied };
}

/** Side panel: the user trims a draft before review. */
export async function removeWorkflowStep(id: string, index: number) {
  return (await editDraft(id, () => [{ op: "remove_step", index }], "panel")).recipe;
}

/** Side panel: replace a saved draft literal with a placeholder named after the step's label. */
export async function parameterizeWorkflowStep(id: string, index: number) {
  const ops = (recipe: WorkflowRecipe): DraftEditOp[] => [{ op: "parameterize", index, name: recipe.steps[index] ? panelParameterName(recipe.steps[index]) : "INPUT" }];
  return (await editDraft(id, ops, "panel", { sharedParameters: true })).recipe;
}

export async function listWorkflowRuns(recipeId?: string) {
  return (await loadRuns()).filter((r) => !recipeId || r.recipeId === recipeId).map((r) => ({ ...r, repairs: [...r.repairs] }));
}
export async function reviewRepair(recipeId: string, repairId: string, decision: "accept" | "reject") {
  const run = (await loadRuns()).find((r) => r.recipeId === recipeId && r.repairs.some((x) => x.id === repairId));
  const repair = run?.repairs.find((x) => x.id === repairId);
  const recipe = (await load()).find((r) => r.id === recipeId);
  if (!run || !repair || !recipe) throw new TabAgentError("NOT_FOUND", "Repair proposal not found");
  if (repair.decision === decision) return { repair, recipe };
  if (repair.decision) throw new TabAgentError("BAD_REQUEST", "This repair proposal has already been reviewed");
  const step = recipe.steps[repair.step];
  const original = step?.locator;
  if (decision === "accept") {
    if (!repairCanPersist(run.state) || recipe.status !== "reviewed" || !step?.locator ||
        JSON.stringify(step.locator) !== JSON.stringify(repair.from)) {
      throw new TabAgentError("BAD_REQUEST", "The proposal must come from a successful verified run and match the current reviewed locator");
    }
    step.locator = repair.to;
  }
  repair.decision = decision;
  try {
    await chrome.storage.local.set({ workflows: await load(), workflowRuns: await loadRuns() });
  } catch (error) {
    delete repair.decision;
    if (decision === "accept" && step.locator === repair.to) step.locator = original;
    throw error;
  }
  return { repair, recipe };
}
export async function listWorkflowSchedules() { return (await loadSchedules()).map((s) => ({ ...s, meta: undefined })); }
const WORKFLOW_ALARM = "tabagent-workflows";

export async function ensureWorkflowAlarm() {
  if ((await loadSchedules()).some((s) => s.enabled) && !await chrome.alarms.get(WORKFLOW_ALARM)) {
    const nextMinute = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    await chrome.alarms.create(WORKFLOW_ALARM, { when: nextMinute, periodInMinutes: 1 });
  }
}

export async function scheduleWorkflow(recipeId: string, tabId: number, meta: SessionMeta, cron: string, timeZone: string, inputs: Record<string, string> = {}) {
  const recipe = (await load()).find((r) => r.id === recipeId);
  if (!recipe) throw new TabAgentError("NOT_FOUND", "Workflow recipe not found");
  if (recipe.status !== "reviewed") throw new TabAgentError("BAD_REQUEST", "Only reviewed recipes can be scheduled");
  try {
    parseCron(cron);
    new Intl.DateTimeFormat("en-US", { timeZone }).format();
    if (/^[+-]/.test(timeZone)) throw new Error("Expected an IANA timezone name");
  } catch (error) {
    throw new TabAgentError("BAD_REQUEST", String((error as Error).message));
  }
  const storedInputs = Object.fromEntries(Object.entries(inputs).filter(([key]) =>
    (/^\{\{[A-Z][A-Z0-9_]*\}\}$/.test(key) && recipe.dedupeKey?.includes(key)) || recipe.steps.some((step) => step.value?.kind === "parameter" && step.value.placeholder === key)));
  const schedule: WorkflowSchedule = { id: crypto.randomUUID(), recipeId, tabId, meta: { id: meta.id, label: meta.label, cap: meta.cap, sites: meta.sites }, inputs: storedInputs, cron, timeZone, enabled: true, createdAt: Date.now() };
  (await loadSchedules()).push(schedule);
  await saveSchedules();
  await ensureWorkflowAlarm();
  return { ...schedule, meta: undefined };
}

export async function unscheduleWorkflow(id: string) {
  const all = await loadSchedules();
  const schedule = all.find((entry) => entry.id === id);
  if (!schedule) return;
  schedule.enabled = false;
  all.splice(all.indexOf(schedule), 1);
  await saveSchedules();
}

async function runDueSchedulesOnce(now: Date, minute: number, connected: () => boolean) {
  const due = (await loadSchedules()).filter((schedule) => schedule.enabled && (schedule.lastMinute ?? -1) < minute &&
    now.getTime() >= (schedule.createdAt ?? 0) && cronMatches(schedule.cron, now, schedule.timeZone));
  if (!due.length) return [];
  // Claim the nominal minute before launching work. A restarted worker never replays it.
  for (const schedule of due) schedule.lastMinute = minute;
  await saveSchedules();
  return Promise.all(due.filter((schedule) => schedule.enabled).map((schedule) =>
    runWorkflow(schedule.recipeId, schedule.tabId, schedule.meta, schedule.inputs, { connected, scheduleId: schedule.id })));
}

export function runDueSchedules(now = new Date(), connected: boolean | (() => boolean) = runtime.connected) {
  const minute = Math.floor(now.getTime() / 60_000);
  const pending = scheduleTicks.get(minute);
  if (pending) return pending;
  const checkConnection = typeof connected === "function" ? connected : () => connected;
  const available = checkConnection();
  const tick = runDueSchedulesOnce(now, minute, () => available && checkConnection())
    .finally(() => { scheduleTicks.delete(minute); });
  scheduleTicks.set(minute, tick);
  return tick;
}

type LiveTarget = LocatorCandidate & { ref: string; compatible: boolean; selectorMatches: boolean; reason: WorkflowRunReason | null; url: string; destination?: string };

async function findTarget(drv: Driver, step: WorkflowStep, threshold: number | undefined) {
  const locator = step.locator!;
  const by = locator.role ? "role" : locator.label ? "label" : locator.text ? "text" : locator.selector ? "css" : "text";
  const value = locator.role || locator.label || locator.text || locator.selector || locator.name;
  if (!value) return null;
  const inspect = async (name?: string) => {
    const result = await drv.find({ by, value, name });
    if (result.truncated) return null;
    return Promise.all(result.matches.filter((match) => !match.hidden).map(async ({ ref }) =>
      ({ ...await drv.call("workflowTarget", [step.kind, locator.selector], { ref }), ref }) as LiveTarget));
  };
  const narrow = await inspect(locator.role ? locator.name : undefined);
  if (!narrow) return null;
  const exact = (locator.name || locator.label || locator.text)
    ? exactNameMatch(locator, narrow)
    : narrow.length === 1 ? narrow[0] : null;
  if ((exact?.compatible || exact?.reason) && (!locator.selector || exact.selectorMatches)) return { target: exact };
  if (!locator.role) return null;
  const candidates = locator.name ? await inspect() : narrow;
  if (!candidates) return null;
  const repaired = chooseLocatorCandidate(locator, candidates.filter((candidate) => candidate.compatible || candidate.reason), threshold);
  if (!repaired || (!repaired.compatible && !repaired.reason)) return null;
  const { role, name, text, selector, context, fingerprint } = repaired;
  return { target: repaired, repair: { role, name, text, selector, context, fingerprint } };
}

/** Execute a reviewed recipe inside the original session's already-owned tab. */
export async function runWorkflow(recipeId: string, tabId: number, meta: SessionMeta, inputs: Record<string, string> = {}, options: { connected?: () => boolean; scheduleId?: string; assertActive?: () => void } = {}): Promise<WorkflowRun> {
  const { connected = runtime.connected, scheduleId, assertActive } = options;
  const history = await loadRuns();
  const stored = (await load()).find((r) => r.id === recipeId);
  const recipe = stored ? structuredClone(stored) : undefined;
  const dedupeKey = resolveDedupeKey(recipe?.dedupeKey, inputs);
  const run: WorkflowRun = { id: crypto.randomUUID(), recipeId, startedAt: Date.now(), state: "queued", scheduleId, ...(typeof dedupeKey === "string" ? { dedupeKey } : {}), repairs: [] };
  history.push(run);
  const persist = async () => {
    await saveRuns();
    runtime.audit(run);
    return run;
  };
  const finish = (state: RunState, reason?: string, reasonCode?: WorkflowRunReason) => {
    Object.assign(run, { state, endedAt: Date.now(), reason, reasonCode });
    return persist();
  };
  const block = (code: WorkflowRunReason, reason: string) => finish("blocked", reason, code);
  await persist();
  if (!connected()) return block("NO_EXTENSION", "the paired extension bridge is offline");
  if (!recipe || recipe.status !== "reviewed") return block("POLICY_DENIED", "recipe has not been reviewed in the extension");
  if (dedupeKey === null) return block("ASSERTION_FAILED", "a required dedupe-key input was not provided");
  if (shouldSkipDuplicate(dedupeKey, history.filter((candidate) => candidate.recipeId === recipeId))) return finish("skipped", "a completed run already has this recipe's dedupe key");
  if (recipe.steps.some((step) => step.value?.kind === "parameter" && resolveReplayInput(step.value, inputs) == null)) {
    return block("ASSERTION_FAILED", "a required replay input was not provided");
  }
  if (recipe.steps.some((step) => step.kind === "download") && !runtime.canHash()) return block("POLICY_DENIED", "the paired bridge cannot verify download artifacts");
  const key = dedupeKey ? JSON.stringify([recipeId, dedupeKey]) : undefined;
  if (activeTabs.has(tabId) || (key && activeKeys.has(key))) return block("POLICY_DENIED", "another workflow is in progress for this tab or dedupe key");
  activeTabs.add(tabId);
  if (key) activeKeys.add(key);

  const remaining = (limit: number) => Math.max(1, Math.min(limit, run.startedAt + TIMEOUTS.max - Date.now()));
  const assertRunning = async () => {
    assertActive?.();
    if (Date.now() - run.startedAt >= TIMEOUTS.max) throw new TabAgentError("TIMEOUT", "workflow reached its execution deadline");
    if (!connected()) throw new TabAgentError("NO_EXTENSION", "the paired extension bridge disconnected");
    if (await isPaused()) throw new TabAgentError("KILLED", "the user paused browser automation");
    await restoreSessions();
    const session = sessionById(meta.id);
    if (!session) throw new TabAgentError("PERMISSION_DENIED", "the workflow no longer has an active session");
    await resolveTab(session, tabId);
    return session.meta;
  };
  const authorizeUrl = async (url: string) => {
    const current = await assertRunning();
    if (current.cap !== meta.cap || JSON.stringify(current.sites) !== JSON.stringify(meta.sites)) {
      await requireSite(meta, url, "act", "workflow.run", "replay a reviewed workflow");
    }
    await requireSite(current, url, "act", "workflow.run", "replay a reviewed workflow");
    await assertRunning();
  };
  const proposals: WorkflowRun["repairs"] = [];
  const usedDownloads = new Set<number>();
  const execute = async () => {
    run.state = "running";
    await persist();
    await assertRunning();
    for (const [i, step] of recipe.steps.entries()) {
      run.step = i;
      const blocked = replayBlock(step);
      if (blocked) return block(blocked.code, `step ${i + 1}: ${blocked.reason}`);
      const tab = await chrome.tabs.get(tabId);
      if (tab.pendingUrl && tab.pendingUrl !== tab.url) {
        return block(workflowUrlBlock(tab.pendingUrl) ?? "POLICY_DENIED", "a navigation is already in progress");
      }
      const url = tab.url ?? "";
      if (step.kind === "navigate") {
        if (/^https?:/i.test(url)) {
          await authorizeUrl(url);
          const reason = await (await driverFor(tabId, url)).call("workflowPage", []);
          if (reason) return block(reason, "current page requires authentication or is restricted");
        }
        await authorizeUrl(step.url!);
        await assertRunning();
        await (await driverFor(tabId, step.url!)).navigate(step.url!, "load", remaining(30_000));
        continue;
      }
      const restricted = workflowUrlBlock(url);
      if (restricted) return block(restricted, "current page is restricted");
      if (step.url && new URL(step.url).origin !== new URL(url).origin) {
        return block("POLICY_DENIED", "the current origin differs from the reviewed step origin");
      }
      await authorizeUrl(url);
      const drv = await driverFor(tabId, url);
      const pageReason = await drv.call("workflowPage", []);
      if (pageReason) return block(pageReason, "current page requires authentication or is restricted");
      if (step.kind === "download") {
        const timeout = remaining(step.timeoutMs ?? 30_000);
        const expected = step.download!;
        const output = await downloadAfter(meta.id, tabId, run.startedAt, timeout, (item) => {
          const extension = item.filename.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase();
          return !usedDownloads.has(item.id) && (!expected.extension || extension === expected.extension) &&
            (!expected.mime || item.mime === expected.mime);
        });
        await assertRunning();
        if (!output) return block("ASSERTION_FAILED", `step ${i + 1}: expected download artifact did not arrive`);
        usedDownloads.add(output.id);
        const sha256 = await hashWorkflowDownload(output.filename, output.bytes, remaining(30_000));
        (run.artifacts ??= []).push({ id: output.id, sha256, mime: output.mime, bytes: output.bytes });
        continue;
      }
      if (step.kind === "wait") {
        const timeout = remaining(step.timeoutMs ?? 30_000);
        const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
        let ok = false;
        if (step.waitFor === "load") ok = await drv.waitLoad(timeout);
        else if (step.waitFor === "networkidle") ok = await drv.networkIdle(500, timeout);
        else if (step.waitFor === "selector") ok = await pollUntil(async () => !!(await drv.call("waitSelector", [step.waitValue])), timeout, clock);
        else if (step.waitFor === "text") ok = await pollUntil(async () => !!(await drv.call("waitText", [step.waitValue])), timeout, clock);
        else if (step.waitFor === "url") ok = await pollUntil(async () => urlMatcher(step.waitValue ?? "")(await drv.currentUrl()), timeout, clock);
        await assertRunning();
        if (!ok) return block("ASSERTION_FAILED", `step ${i + 1}: wait condition did not complete`);
        continue;
      }
      const found = step.locator ? await findTarget(drv, step, recipe.repairThreshold) : null;
      if (step.locator && !found) return block("AMBIGUOUS_TARGET", `step ${i + 1}: target was missing or ambiguous`);
      if (found?.target.reason) return block(found.target.reason, `step ${i + 1}: live target is restricted`);
      if (found?.repair && !recipe.assertions?.length && !recipe.steps.slice(i + 1).some((next) => next.kind === "download" || (next.kind === "wait" && ["selector", "text", "url"].includes(next.waitFor ?? "")))) {
        return block("ASSERTION_FAILED", `step ${i + 1}: a repaired target requires a reviewed postcondition`);
      }
      const ref = found?.target.ref;
      if (found) {
        await authorizeUrl(found.target.url);
        if (found.target.destination) await authorizeUrl(found.target.destination);
        await assertRunning();
        const targetPageReason = await drv.call("workflowPage", [], { ref });
        if (targetPageReason) return block(targetPageReason, `step ${i + 1}: target page is restricted`);
        const live = await drv.call("workflowTarget", [step.kind, step.locator?.selector], { ref }) as LiveTarget;
        if (live.reason) return block(live.reason, `step ${i + 1}: live target is restricted`);
        if (!live.compatible || (["role", "name", "text", "context", "fingerprint", "selector", "url", "destination"] as const).some((field) => live[field] !== found.target[field])) {
          return block("AMBIGUOUS_TARGET", `step ${i + 1}: target changed before the action`);
        }
      } else await assertRunning();
      if (step.kind === "click") await drv.click(ref!);
      else if (step.kind === "input") {
        const value = resolveReplayInput(step.value, inputs);
        if (value == null) return block("ASSERTION_FAILED", `step ${i + 1}: required input parameter was not provided`);
        await drv.fill(ref!, value);
      } else if (step.kind === "select") await drv.call("selectOptions", [step.options!], { ref });
      else if (step.kind === "check") await setCheckState(drv, ref!, step.checked !== false);
      else if (step.kind === "press") {
        await drv.focus(ref!, true);
        await assertRunning();
        await drv.press(step.key ?? "");
      } else if (step.kind === "scroll") await drv.scroll(ref, step.dx ?? 0, step.dy ?? 0);
      if (found?.repair && step.locator) proposals.push({ id: crypto.randomUUID(), step: i, from: step.locator, to: found.repair });
    }
    await assertRunning();
    const finalUrl = (await chrome.tabs.get(tabId)).url ?? "";
    const restricted = workflowUrlBlock(finalUrl);
    if (restricted) return block(restricted, "final page is restricted");
    await authorizeUrl(finalUrl);
    const reason = await (await driverFor(tabId, finalUrl)).call("workflowPage", []);
    if (reason) return block(reason, "final page requires authentication or is restricted");
    if (!assertionsPass(recipe.assertions, finalUrl)) return block("ASSERTION_FAILED", "one or more reviewed postconditions did not pass");
    run.repairs = proposals;
    return finish("succeeded");
  };
  try {
    return await withTabLock(tabId, execute);
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === "NO_EXTENSION") return block("NO_EXTENSION", "the paired extension bridge disconnected");
    if (code === "KILLED") return finish("cancelled", "the user paused browser automation");
    if (code && ["PERMISSION_DENIED", "UNAUTHORIZED", "TAB_BUSY", "NOT_FOUND", "PROMPT_TIMEOUT"].includes(String(code))) return block("POLICY_DENIED", "workflow session or site access was denied");
    if (code === "TIMEOUT") return finish("failed", "workflow reached its execution deadline");
    if (code === "REF_STALE") return block("AMBIGUOUS_TARGET", "the workflow target changed before the action");
    return finish("failed", "workflow step could not complete");
  } finally {
    activeTabs.delete(tabId);
    if (key) activeKeys.delete(key);
  }
}

async function installManualListener(tabId: number) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const key = "__tabagentWorkflowCapture";
      if ((window as any)[key]) return;
      const target = (el: Element) => {
        const html = el as HTMLElement;
        const control = el as HTMLInputElement;
        const label = control.labels?.[0]?.textContent?.trim();
        const name = el.getAttribute("aria-label") || label || el.getAttribute("name") || html.innerText?.trim().slice(0, 120) || undefined;
        const role = el.getAttribute("role") || (el.matches("button") ? "button" : el.matches("a") ? "link" : el.matches("input,textarea") ? "textbox" : undefined);
        const id = el.id ? `#${CSS.escape(el.id)}` : el.getAttribute("data-testid") ? `[data-testid=${JSON.stringify(el.getAttribute("data-testid"))}]` : undefined;
        return { role, name, label, selector: id, value: control.value };
      };
      const send = (event: unknown) => chrome.runtime.sendMessage({ type: "workflow.manual_event", event });
      const click = (e: Event) => {
        if (!(e.target instanceof Element)) return;
        send({ kind: "click", url: location.href, target: target(e.target) });
        // Direct download anchors expose an extension without retaining their href or name.
        // Response-triggered downloads are additionally collected from chrome.downloads at stop.
        const anchor = e.target.closest("a[download]") as HTMLAnchorElement | null;
        const candidate = anchor?.getAttribute("download") || anchor?.pathname || "";
        const extension = candidate.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase();
        if (extension) send({ kind: "download", download: { extension } });
      };
      const change = (e: Event) => {
        if (!(e.target instanceof Element)) return;
        if (e.target instanceof HTMLSelectElement) {
          const values = Array.from(e.target.selectedOptions).map((option) => option.value || option.textContent || "").filter(Boolean);
          send({ kind: "select", url: location.href, target: target(e.target), values });
        } else send({ kind: "input", url: location.href, target: target(e.target) });
      };
      const keydown = (e: KeyboardEvent) => ["Enter", "Escape", "Tab"].includes(e.key) && send({ kind: "press", url: location.href, key: e.key });
      document.addEventListener("click", click, true);
      document.addEventListener("change", change, true);
      document.addEventListener("keydown", keydown, true);
      (window as any)[key] = { click, change, keydown };
    },
  });
}

async function removeManualListener(tabId: number) {
  await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const saved = (window as any).__tabagentWorkflowCapture;
      if (!saved) return;
      document.removeEventListener("click", saved.click, true);
      document.removeEventListener("change", saved.change, true);
      document.removeEventListener("keydown", saved.keydown, true);
      delete (window as any).__tabagentWorkflowCapture;
    },
  });
}
