// Extension-owned capture state and local recipe store. Recipes are drafts until the user reviews
// them; no credentials, cookies, raw DOM, or sensitive input values are persisted.
import { TabAgentError } from "@tabagent/protocol";
import { agentCaptureEvent, applyDraftEdits, captureAssertion, captureUrl, classifyDraftStep, finalizeDraft, markForReview, normalizeCaptureEvent, publicDraft, type InputValue, type WorkflowStep, draftSummary, panelParameterName, type AppliedDraftEdit, type DraftEditOp, exactNameMatch, assertionsPass, buildRecipe, chooseLocatorCandidate, repairCanPersist, replayBlockCode, replayBlockReason, resolveDedupeKey, resolveReplayInput, shouldSkipDuplicate, type CaptureEvent, type Locator, type RunState, type WorkflowRecipe, type WorkflowRunReason } from "../pure/workflow";
import { driverFor } from "./driver";
import { setCheckState } from "./handlers/check";
import { downloadAfter, downloadsFromTabSince, getDownload } from "./downloads";
import { requireSite } from "./permissions";
import { cronMatches, parseCron } from "../pure/cron";
import { getSession, resolveTab } from "./sessions";
import { pollUntil, urlMatcher } from "./wait";

type CaptureSource = "agent" | "manual";
type WorkflowCaptureEvent = { action: string; captureId: string; tabId: number; source: CaptureSource; sessionId?: string };
type ActiveCapture = { id: string; source: CaptureSource; name: string; steps: WorkflowStep[]; downloadIds: Set<number>; startedAt: number; sessionId?: string };
const drafts = new Map<string, { recipe: WorkflowRecipe; tabId: number; source: CaptureSource; sessionId?: string }>();
const captureListeners = new Set<(event: WorkflowCaptureEvent) => void>();
export function onWorkflowCapture(fn: (event: WorkflowCaptureEvent) => void) { captureListeners.add(fn); }
function captureEvent(action: string, tabId: number, capture: Pick<ActiveCapture, "id" | "source" | "sessionId">) {
  for (const fn of captureListeners) fn({ action, tabId, captureId: capture.id, source: capture.source, sessionId: capture.sessionId });
}
const active = new Map<number, ActiveCapture>();
let recipes: WorkflowRecipe[] | null = null;
let reviewWrites: Promise<unknown> = Promise.resolve();
export type WorkflowRun = { id: string; recipeId: string; startedAt: number; endedAt?: number; state: RunState; step?: number; reason?: string; reasonCode?: WorkflowRunReason; dedupeKey?: string; repairs: { id: string; step: number; from: Locator; to: Locator; decision?: "accept" | "reject" }[] };
let runs: WorkflowRun[] | null = null;
export type WorkflowSchedule = { id: string; recipeId: string; tabId: number; meta: any; inputs: Record<string, string>; cron: string; timeZone: string; enabled: boolean; lastMinute?: number };
let schedules: WorkflowSchedule[] | null = null;
// Chrome alarms and test/manual ticks may arrive together. Loading storage is async, so the
// lastMinute guard alone is not a mutex; serialize a tick to prevent duplicate cron runs.
let scheduleTick: Promise<WorkflowRun[]> | null = null;

async function load() {
  if (!recipes) recipes = ((await chrome.storage.local.get("workflows")).workflows as WorkflowRecipe[] | undefined) ?? [];
  return recipes;
}
async function save() {
  await chrome.storage.local.set({ workflows: recipes ?? [] });
}
async function loadSchedules() { if (!schedules) schedules = ((await chrome.storage.local.get("workflowSchedules")).workflowSchedules as WorkflowSchedule[] | undefined) ?? []; return schedules; }
async function saveSchedules() { await chrome.storage.local.set({ workflowSchedules: schedules ?? [] }); }
async function loadRuns() { if (!runs) runs = ((await chrome.storage.local.get("workflowRuns")).workflowRuns as WorkflowRun[] | undefined) ?? []; return runs; }
async function saveRuns() { await chrome.storage.local.set({ workflowRuns: runs ?? [] }); }

export async function startCapture(tabId: number, source: CaptureSource, name: string, sessionId?: string) {
  if (active.has(tabId)) throw new Error("A workflow capture is already active for this tab");
  if (source === "agent" && !sessionId) throw new Error("Agent capture needs a session");
  const capture: ActiveCapture = { id: crypto.randomUUID(), source, name, steps: [], downloadIds: new Set(), startedAt: Date.now(), sessionId };
  active.set(tabId, capture);
  try {
    if (source === "manual") await installManualListener(tabId, capture.id);
    if (active.get(tabId) !== capture) throw new Error("Workflow capture was cancelled");
    captureEvent("started", tabId, capture);
    return capture.id;
  } catch (error) {
    if (active.get(tabId) === capture) active.delete(tabId);
    throw error;
  }
}

export function captureTabFor(id: string, sessionId: string) {
  return [...active].find(([, capture]) => capture.id === id && capture.sessionId === sessionId)?.[0];
}

export async function stopCapture(tabId: number, id?: string, sessionId?: string): Promise<WorkflowRecipe> {
  const capture = active.get(tabId);
  if (!capture || (id && capture.id !== id) || capture.sessionId !== sessionId) throw new Error("No matching workflow capture is active for this tab");
  active.delete(tabId);
  // The browser can observe downloads even when there was no downloads.wait command.
  // Keep only tab-attributed metadata and enrich a matching direct manual checkpoint.
  for (const output of downloadsFromTabSince(tabId, capture.startedAt)) {
    if (capture.downloadIds.has(output.id)) continue;
    const event = downloadCaptureEvent(output);
    if (!event) continue;
    const checkpoints = capture.source === "manual" ? capture.steps.filter((step) => step.kind === "download") : [];
    const matching = checkpoints.find((step) => (step.download?.extension && step.download.extension === event.download?.extension) ||
      (step.download?.mime && step.download.mime === event.download?.mime));
    const checkpoint = matching ?? (checkpoints.length === 1 ? checkpoints[0] : undefined);
    if (checkpoint) checkpoint.download = { ...event.download, ...checkpoint.download };
    else capture.steps.push(normalizeCaptureEvent(event));
  }
  const recipe = {
    ...buildRecipe(capture.id, capture.name, capture.source, [], Date.now()),
    steps: capture.steps,
  };
  drafts.set(recipe.id, { recipe, tabId, source: capture.source, sessionId });
  captureEvent("stopped", tabId, capture);
  if (capture.source === "manual") await removeManualListener(tabId, capture.id).catch(() => {});
  return publicDraft(recipe);
}

export function recordManual(tabId: number, id: string, event: CaptureEvent) {
  const capture = active.get(tabId);
  if (capture?.source !== "manual" || capture.id !== id || !event) return;
  const step = markForReview(normalizeCaptureEvent(event));
  const previous = capture.steps.at(-1);
  if (step.kind === "input" && previous?.kind === "input" && step.locator?.selector &&
      previous.locator?.selector === step.locator.selector && previous.url === step.url) {
    capture.steps[capture.steps.length - 1] = step;
  } else capture.steps.push(step);
}

/** Top-frame document commits include reloads and reinstall the listener on the new document. */
export function recordManualNavigation(tabId: number, url: string, documentId?: string) {
  const capture = active.get(tabId);
  if (capture?.source !== "manual") return;
  const sanitized = captureUrl(url);
  if (sanitized) capture.steps.push({ kind: "navigate", url: sanitized });
  if (documentId && /^https?:/i.test(url)) void installManualListener(tabId, capture.id, documentId).catch(() => {});
}

/** Kill/tab close discards armed capture and its unsaved review material. */
export async function discardCapture(tabId: number) {
  for (const [id, draft] of drafts) if (draft.tabId === tabId) {
    drafts.delete(id);
    captureEvent("discarded", tabId, { id, source: draft.source, sessionId: draft.sessionId });
  }
  await discardActiveCapture(tabId);
}

async function discardActiveCapture(tabId: number) {
  const capture = active.get(tabId);
  if (!capture) return;
  active.delete(tabId);
  captureEvent("discarded", tabId, capture);
  if (capture.source === "manual") await removeManualListener(tabId, capture.id).catch(() => {});
}
export async function discardAllCaptures() {
  const tabs = new Set([...active.keys(), ...[...drafts.values()].map(({ tabId }) => tabId)]);
  await Promise.all([...tabs].map(discardCapture));
}
export function discardSessionCaptures(sessionId: string) {
  for (const [tabId, capture] of active) if (capture.sessionId === sessionId) void discardActiveCapture(tabId);
}

export function listActiveCaptures() {
  return [...active.entries()].map(([tabId, capture]) => ({ id: capture.id, tabId, source: capture.source, name: capture.name, startedAt: capture.startedAt, sessionId: capture.sessionId }));
}

type AgentCapture =
  | { tabId: number; id: string; step: WorkflowStep; navigation?: true }
  | { downloadCaptures: Map<number, string> };

export async function captureAgentStep(tabId: number | undefined, tool: string, params: Record<string, unknown>, url: string, sessionId: string): Promise<AgentCapture | undefined> {
  if (tool.startsWith("workflow.")) return;
  if (tool === "downloads.wait") {
    const armed = [...active.entries()].filter(([, capture]) => capture.source === "agent" && capture.sessionId === sessionId);
    return armed.length ? { downloadCaptures: new Map(armed.map(([tab, capture]) => [tab, capture.id])) } : undefined;
  }
  if (tabId == null) return;
  const capture = active.get(tabId);
  if (capture?.source !== "agent" || capture.sessionId !== sessionId) return;
  if (["nav.goto", "nav.reload", "nav.back", "nav.forward"].includes(tool)) {
    return { tabId, id: capture.id, navigation: true, step: { kind: "navigate", url: captureUrl(url) } };
  }
  let target: CaptureEvent["target"];
  if (typeof params.ref === "string" && tool.startsWith("act.")) {
    const ref = params.ref;
    target = (await driverFor(tabId, url).then((d) => d.call("workflowTarget", [], { ref })).catch(() => null)) as CaptureEvent["target"];
    if (!target) return;
  }
  const event = agentCaptureEvent(tool, params, url, target);
  return event ? { tabId, id: capture.id, step: markForReview(normalizeCaptureEvent(event)) } : undefined;
}

export function recordAgent(captured: unknown, result?: unknown) {
  const item = captured as AgentCapture | undefined;
  if (!item) return;
  if ("downloadCaptures" in item) {
    const id = (result as { id?: number } | undefined)?.id;
    const download = id != null ? getDownload(id) : undefined;
    if (download?.tabId == null) return;
    const capture = active.get(download.tabId);
    if (!capture || id == null || capture.id !== item.downloadCaptures.get(download.tabId) || download.createdAt < capture.startedAt || capture.downloadIds.has(id)) return;
    const event = downloadCaptureEvent(result);
    if (event) {
      capture.steps.push(normalizeCaptureEvent(event));
      capture.downloadIds.add(id);
    }
    return;
  }
  const capture = active.get(item.tabId);
  if (capture?.source !== "agent" || capture.id !== item.id) return;
  const envelope = result as { url?: string; selected?: string[]; __side?: { navigation?: { url: string } } } | undefined;
  let step = item.step;
  if (item.navigation && envelope?.url) step = { kind: "navigate", url: captureUrl(envelope.url) };
  if (step.kind === "select" && step.options?.length && Array.isArray(envelope?.selected)) {
    const { options } = normalizeCaptureEvent({ kind: "select", target: step.locator, values: envelope.selected });
    step = { ...step, options };
  }
  capture.steps.push(step);
  const nextUrl = captureUrl(envelope?.__side?.navigation?.url);
  if (!item.navigation && nextUrl && nextUrl !== item.step.url) {
    capture.steps.push({ kind: "assertion", assertion: captureAssertion(nextUrl) });
  }
}

function downloadCaptureEvent(result: unknown): CaptureEvent | undefined {
  const output = result as { filename?: unknown; mime?: unknown; bytes?: unknown } | undefined;
  const filename = typeof output?.filename === "string" ? output.filename : "";
  const extension = filename.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase();
  const mime = typeof output?.mime === "string" && /^[a-z0-9!#$&^_.+-]{1,60}\/[a-z0-9!#$&^_.+-]{1,60}$/i.test(output.mime) ? output.mime : undefined;
  const bytes = typeof output?.bytes === "number" && Number.isFinite(output.bytes) && output.bytes >= 0 ? output.bytes : undefined;
  return extension || mime ? { kind: "download", download: { ...(extension ? { extension } : {}), ...(mime ? { mime } : {}), ...(bytes != null ? { bytes } : {}) } } : undefined;
}

export async function listWorkflows(forPanel = false) {
  const all = await load();
  return [
    ...all.map((recipe) => forPanel ? recipe : publicDraft(recipe)),
    ...[...drafts.values()].map(({ recipe }) => forPanel ? { ...recipe, pendingCapture: true } : publicDraft(recipe)),
  ];
}

export async function cancelWorkflowDraft(id: string) {
  if (drafts.delete(id)) return;
  const all = await load();
  const index = all.findIndex((recipe) => recipe.id === id && recipe.status === "draft");
  if (index < 0) throw new Error("Workflow draft not found");
  all.splice(index, 1);
  await save();
}

export function classifyWorkflowStep(id: string, index: number, kind: InputValue["kind"]) {
  const draft = drafts.get(id);
  if (!draft) throw new Error("Workflow draft not found");
  draft.recipe = classifyDraftStep(draft.recipe, index, kind);
}

export function reviewWorkflow(id: string, dedupeKey?: string, urlIncludes?: string) {
  const write = reviewWrites.then(async () => {
    const all = await load();
    const draft = drafts.get(id);
    const legacy = all.find((entry) => entry.id === id && entry.status === "draft");
    const candidate = draft?.recipe ?? legacy;
    if (!candidate) throw new Error(`No workflow draft "${id}"`);
    const recipe = finalizeDraft(candidate);
    const key = dedupeKey?.trim().slice(0, 200);
    if (key) recipe.dedupeKey = key;
    recipe.assertions = (urlIncludes ?? "").slice(0, 500).split("\n")
      .map((value) => value.trim()).filter(Boolean).map(captureAssertion);
    const next = legacy ? all.map((entry) => entry === legacy ? recipe : entry) : [...all, recipe];
    await chrome.storage.local.set({ workflows: next });
    recipes = next;
    drafts.delete(id);
    return recipe;
  });
  reviewWrites = write.catch(() => {});
  return write;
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
  const draft = drafts.get(id);
  const at = all.findIndex((entry) => entry.id === id);
  if ((!draft && at < 0) || (draft && source === "agent" && (!opts.sessionId || draft.sessionId !== opts.sessionId))) throw new TabAgentError("NOT_FOUND", `No workflow recipe "${id}"`, "workflow.list shows the stored recipes and their ids.");
  const current = draft?.recipe ?? all[at];
  const { recipe, applied } = applyDraftEdits(current, ops(current), opts);
  if (draft) draft.recipe = recipe;
  else {
    all[at] = recipe;
    await save();
  }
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
  if (!run || !repair || !recipe) throw new Error("Repair proposal not found");
  if (decision === "accept" && !repairCanPersist(run.state)) throw new Error("Only repairs from a successful, postcondition-verified run can be accepted");
  repair.decision = decision;
  if (decision === "accept" && recipe.steps[repair.step]) recipe.steps[repair.step].locator = repair.to;
  await save();
  await saveRuns();
  return { repair, recipe };
}
export async function listWorkflowSchedules() { return (await loadSchedules()).map((s) => ({ ...s, meta: undefined })); }
export async function scheduleWorkflow(recipeId: string, tabId: number, meta: any, cron: string, timeZone: string, inputs: Record<string, string> = {}) {
  const recipe = (await load()).find((r) => r.id === recipeId);
  if (!recipe) throw new Error(`No workflow recipe "${recipeId}"`);
  if (recipe.status !== "reviewed") throw new Error("Only reviewed recipes can be scheduled");
  parseCron(cron); new Intl.DateTimeFormat("en-US", { timeZone }).format();
  const schedule: WorkflowSchedule = { id: crypto.randomUUID(), recipeId, tabId, meta: { id: meta.id, label: meta.label, cap: meta.cap, sites: meta.sites }, inputs, cron, timeZone, enabled: true };
  schedules = [...await loadSchedules(), schedule]; await saveSchedules();
  await chrome.alarms.create("tabagent-workflows", { periodInMinutes: 1 });
  return schedule;
}
export async function unscheduleWorkflow(id: string) { schedules = (await loadSchedules()).filter((s) => s.id !== id); await saveSchedules(); }
/** Invoked from the extension alarm. A missed minute is never replayed (no catch-up). */
async function recordScheduledBlock(recipeId: string, reasonCode: WorkflowRunReason, reason: string) {
  const run: WorkflowRun = { id: crypto.randomUUID(), recipeId, startedAt: Date.now(), endedAt: Date.now(), state: "blocked", reasonCode, reason, repairs: [] };
  runs = [...(await loadRuns()).slice(-99), run];
  await saveRuns();
  return run;
}

async function runDueSchedulesOnce(now: Date, extensionConnected: boolean) {
  const minute = Math.floor(now.getTime() / 60_000); const due: WorkflowRun[] = [];
  for (const s of await loadSchedules()) if (s.enabled && s.lastMinute !== minute && cronMatches(s.cron, now, s.timeZone)) {
    s.lastMinute = minute;
    due.push(extensionConnected ? await runWorkflow(s.recipeId, s.tabId, s.meta, s.inputs) : await recordScheduledBlock(s.recipeId, "NO_EXTENSION", "the paired extension bridge is offline"));
  }
  await saveSchedules(); return due;
}

export function runDueSchedules(now = new Date(), extensionConnected = true) {
  if (scheduleTick) return scheduleTick;
  scheduleTick = runDueSchedulesOnce(now, extensionConnected).finally(() => { scheduleTick = null; });
  return scheduleTick;
}

async function findRef(tabId: number, url: string, locator: Locator): Promise<{ ref: string; repair?: Locator } | null> {
  const drv = await driverFor(tabId, url);
  const by = locator.role ? "role" : locator.label ? "label" : locator.text ? "text" : locator.selector ? "css" : "text";
  const value = locator.role ?? locator.label ?? locator.text ?? locator.selector ?? locator.name ?? "";
  let matches = await drv.find({ by, value, ...(locator.role && locator.name ? { name: locator.name } : {}) } as any);
  if (matches.matches.length === 1) return { ref: matches.matches[0].ref };
  // find() matches names by substring ("new" also hits "Hacker News"); one exact name is not a repair.
  const exact = exactNameMatch(locator, matches.matches as { ref: string; name?: string; role?: string }[]);
  if (exact) return { ref: exact.ref };
  // Exact role/name lookup failed or is ambiguous. Search only within the original role
  // before scoring a repair; never broaden to arbitrary controls on the page.
  if (locator.role) matches = await drv.find({ by: "role", value: locator.role } as any);
  const candidates = matches.matches.map((m: any) => ({ role: m.role ?? locator.role ?? "", name: m.name ?? "", selector: m.selector ?? "" }));
  const repaired = chooseLocatorCandidate(locator, candidates);
  if (!repaired) return null;
  const hit = matches.matches.find((m: any) => m.name === repaired.name && (m.role ?? "") === repaired.role);
  return hit ? { ref: hit.ref, repair: repaired } : null;
}

/** Execute a reviewed, low-risk recipe in an already-owned tab. Every navigated origin is re-authorized. */
export async function runWorkflow(recipeId: string, tabId: number, meta: any, inputs: Record<string, string> = {}): Promise<WorkflowRun> {
  const recipe = drafts.get(recipeId)?.recipe ?? (await load()).find((r) => r.id === recipeId);
  if (!recipe) throw new Error(`No workflow recipe "${recipeId}"`);
  const priorRuns = await loadRuns();
  const resolvedDedupeKey = resolveDedupeKey(recipe.dedupeKey, inputs);
  const run: WorkflowRun = { id: crypto.randomUUID(), recipeId, startedAt: Date.now(), state: "queued", ...(typeof resolvedDedupeKey === "string" ? { dedupeKey: resolvedDedupeKey } : {}), repairs: [] };
  runs = [...priorRuns.slice(-99), run];
  const finish = async <T extends Partial<WorkflowRun>>(patch: T) => { Object.assign(run, patch); await saveRuns(); return run; };
  if (recipe.status !== "reviewed") return finish({ state: "blocked" as const, endedAt: Date.now(), reason: "recipe has not been reviewed in the extension" });
  if (resolvedDedupeKey === null) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: "a required dedupe-key input was not provided", reasonCode: "ASSERTION_FAILED" });
  if (shouldSkipDuplicate(resolvedDedupeKey, priorRuns.filter((candidate) => candidate.recipeId === recipeId))) return finish({ state: "skipped" as const, endedAt: Date.now(), reason: "a completed run already has this recipe's dedupe key" });
  run.state = "running";
  try {
    // A scheduled recipe never gains access merely because it remembers a tab id.
    // The original session must still exist and still own that tab.
    await resolveTab(await getSession(meta), tabId);
    for (let i = 0; i < recipe.steps.length; i++) {
      run.step = i;
      const step = recipe.steps[i];
      const blocked = replayBlockReason(step);
      if (blocked) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: `step ${i + 1}: ${blocked}`, reasonCode: replayBlockCode(step) ?? "SENSITIVE_ACTION" });
      const tab = await chrome.tabs.get(tabId);
      const url = tab.pendingUrl || tab.url || "";
      if (step.kind === "assertion") {
        if (!assertionsPass([step.assertion!], url)) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: `step ${i + 1}: expected URL did not match`, reasonCode: "ASSERTION_FAILED" });
        continue;
      }
      if (step.kind === "navigate") {
        await requireSite(meta, step.url!, "act", "workflow.run", `replay workflow navigation to ${step.url}`);
        await (await driverFor(tabId, step.url!)).navigate(step.url!, "load", 30_000);
        continue;
      }
      await requireSite(meta, url, "act", "workflow.run", `replay workflow step ${i + 1}`);
      if (step.kind === "download") {
        const timeout = Math.min(Math.max(1, step.timeoutMs ?? 30_000), 120_000);
        const output = await downloadAfter(meta.id, run.startedAt, timeout);
        const filename = typeof output?.filename === "string" ? output.filename : "";
        const extension = filename.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase();
        const expected = step.download!;
        if (!output || (expected.extension && extension !== expected.extension) || (expected.mime && output.mime !== expected.mime)) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: `step ${i + 1}: expected download artifact did not arrive`, reasonCode: "ASSERTION_FAILED" });
        continue;
      }
      if (step.kind === "wait") {
        const timeout = Math.min(Math.max(1, step.timeoutMs ?? 30_000), 120_000);
        const drv = await driverFor(tabId, url);
        const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
        let ok = false;
        if (step.waitFor === "load") ok = await drv.waitLoad(timeout);
        else if (step.waitFor === "networkidle") ok = await drv.networkIdle(500, timeout);
        else if (step.waitFor === "selector") ok = await pollUntil(async () => !!(await drv.call("waitSelector", [step.waitValue])), timeout, clock);
        else if (step.waitFor === "text") ok = await pollUntil(async () => !!(await drv.call("waitText", [step.waitValue])), timeout, clock);
        else if (step.waitFor === "url") ok = await pollUntil(async () => urlMatcher(step.waitValue ?? "")(await drv.currentUrl()), timeout, clock);
        if (!ok) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: `step ${i + 1}: wait condition did not complete`, reasonCode: "ASSERTION_FAILED" });
        continue;
      }
      const found = step.locator ? await findRef(tabId, url, step.locator) : null;
      if ((step.kind === "click" || step.kind === "input" || step.kind === "select" || step.kind === "check" || (step.kind === "press" && step.locator)) && !found) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: `step ${i + 1}: target was missing or ambiguous`, reasonCode: "AMBIGUOUS_TARGET" });
      if (found?.repair && step.locator) run.repairs.push({ id: crypto.randomUUID(), step: i, from: step.locator, to: found.repair });
      const drv = await driverFor(tabId, url);
      if (step.kind === "click") await drv.click(found!.ref);
      else if (step.kind === "input") {
        const value = resolveReplayInput(step.value!, inputs);
        if (value == null) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: `step ${i + 1}: required input parameter was not provided`, reasonCode: "ASSERTION_FAILED" });
        await drv.fill(found!.ref, value);
      }
      else if (step.kind === "select") await drv.call("selectOptions", [step.options!], { ref: found!.ref });
      else if (step.kind === "check") await setCheckState(drv, found!.ref, step.checked !== false);
      else if (step.kind === "press") {
        if (found) await drv.focus(found.ref, true);
        await drv.press(step.key ?? "");
      }
      else if (step.kind === "scroll") await drv.scroll(found?.ref, step.dx ?? 0, step.dy ?? 0);
    }
    const finalTab = await chrome.tabs.get(tabId);
    const finalUrl = finalTab.pendingUrl || finalTab.url || "";
    if (!assertionsPass(recipe.assertions, finalUrl)) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: "one or more reviewed postconditions did not pass", reasonCode: "ASSERTION_FAILED" });
    return finish({ state: "succeeded" as const, endedAt: Date.now() });
  } catch (e) {
    const reason = String((e as Error).message ?? e).slice(0, 300);
    const reasonCode: WorkflowRunReason | undefined = /sign.?in|auth|mfa|passkey/i.test(reason) ? "AUTH_REQUIRED" : /permission|deny|scope/i.test(reason) ? "POLICY_DENIED" : undefined;
    return finish({ state: reasonCode ? "blocked" as const : "failed" as const, endedAt: Date.now(), reason, ...(reasonCode ? { reasonCode } : {}) });
  }
}

async function installManualListener(tabId: number, captureId: string, documentId?: string) {
  const target = documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [0] };
  const [probe] = await chrome.scripting.executeScript({
    target,
    func: () => !!(globalThis as unknown as { __ta?: unknown }).__ta,
  });
  if (!probe?.documentId || active.get(tabId)?.id !== captureId) return;
  const documentTarget = { tabId, documentIds: [probe.documentId] };
  if (!probe.result) await chrome.scripting.executeScript({ target: documentTarget, files: ["pagelib.js"] });
  if (active.get(tabId)?.id !== captureId) return;
  await chrome.scripting.executeScript({
    target: documentTarget,
    args: [captureId],
    func: (id) => (globalThis as unknown as { __ta: import("../pagelib").PageLib }).__ta.workflowManualStart(null, id),
  });
  if (active.get(tabId)?.id !== captureId) await removeManualListener(tabId, captureId);
}

async function removeManualListener(tabId: number, captureId: string) {
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    args: [captureId],
    func: (id) => (globalThis as unknown as { __ta?: import("../pagelib").PageLib }).__ta?.workflowManualStop(null, id),
  });
}
