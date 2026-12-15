// Extension-owned capture state and local recipe store. Recipes are drafts until the user reviews
// them; no credentials, cookies, raw DOM, or sensitive input values are persisted.
// #68: a draft lives only in chrome.storage.session (memory, gone with the browser session) until a
// person reviews it; only the reviewed, validated recipe is written to chrome.storage.local.
import { TabAgentError } from "@tabagent/protocol";
import { agentCaptureEvent, appendManualEvent, completeAgentEvent, recipeInputs, validateRecipe, type ValueClass, applyDraftEdits, draftSummary, panelParameterName, type AppliedDraftEdit, type DraftEditOp, exactNameMatch, assertionsPass, hasParameterizedNavigation, isReadOnlyNavigationRecipe, buildRecipe, chooseLocatorCandidate, repairCanPersist, replayBlockCode, replayBlockReason, resolveDedupeKey, resolveReplayInput, resolveReplayUrl, shouldSkipDuplicate, type CaptureEvent, type Locator, type RunState, type WorkflowRecipe, type WorkflowRunReason } from "../pure/workflow";
import { driverFor } from "./driver";
import { setCheckState } from "./handlers/check";
import { downloadAfter, downloadsFromTabSince } from "./downloads";
import { requireSite } from "./permissions";
import { cronMatches, parseCron } from "../pure/cron";
import { getSession, resolveTab } from "./sessions";
import { pollUntil, urlMatcher } from "./wait";

type CaptureSource = "agent" | "manual";
type ActiveCapture = { captureId: string; source: CaptureSource; name: string; events: CaptureEvent[]; startedAt: number; sessionId?: string };
const active = new Map<number, ActiveCapture>();
let recipes: WorkflowRecipe[] | null = null;
export type WorkflowRun = { id: string; recipeId: string; startedAt: number; endedAt?: number; state: RunState; step?: number; reason?: string; reasonCode?: WorkflowRunReason; dedupeKey?: string; repairs: { id: string; step: number; from: Locator; to: Locator; decision?: "accept" | "reject" }[] };
let runs: WorkflowRun[] | null = null;
export type WorkflowSchedule = { id: string; recipeId: string; tabId: number; meta: any; inputs: Record<string, string>; cron: string; timeZone: string; enabled: boolean; lastMinute?: number };
let schedules: WorkflowSchedule[] | null = null;
// Chrome alarms and test/manual ticks may arrive together. Loading storage is async, so the
// lastMinute guard alone is not a mutex; serialize a tick to prevent duplicate cron runs.
let scheduleTick: Promise<WorkflowRun[]> | null = null;

async function load() {
  if (!recipes) {
    const saved = ((await chrome.storage.local.get("workflows")).workflows as WorkflowRecipe[] | undefined) ?? [];
    const drafts = ((await chrome.storage.session.get("workflowDrafts")).workflowDrafts as WorkflowRecipe[] | undefined) ?? [];
    recipes = [...saved, ...drafts.filter((draft) => !saved.some((r) => r.id === draft.id))];
  }
  return recipes;
}
/** Reviewed recipes persist; drafts (which may still hold captured literals) stay in session memory. */
async function save() {
  const all = recipes ?? [];
  await chrome.storage.local.set({ workflows: all.filter((r) => r.status === "reviewed") });
  await chrome.storage.session.set({ workflowDrafts: all.filter((r) => r.status !== "reviewed") });
}
async function loadSchedules() { if (!schedules) schedules = ((await chrome.storage.local.get("workflowSchedules")).workflowSchedules as WorkflowSchedule[] | undefined) ?? []; return schedules; }
async function saveSchedules() { await chrome.storage.local.set({ workflowSchedules: schedules ?? [] }); }
async function loadRuns() { if (!runs) runs = ((await chrome.storage.local.get("workflowRuns")).workflowRuns as WorkflowRun[] | undefined) ?? []; return runs; }
async function saveRuns() { await chrome.storage.local.set({ workflowRuns: runs ?? [] }); }

function sourceFor(c: ActiveCapture): WorkflowRecipe["source"] {
  return c.source;
}

export async function startCapture(tabId: number, source: CaptureSource, name: string, sessionId?: string) {
  if (active.has(tabId)) throw new Error("A workflow capture is already active for this tab");
  const captureId = crypto.randomUUID();
  active.set(tabId, { captureId, source, name, events: [], startedAt: Date.now(), sessionId });
  if (source === "manual") await installManualListener(tabId);
  emitCapture({ action: "started", tabId, source, captureId });
  return { captureId };
}

/** The tab a capture id is recording, for workflow.capture_stop { captureId }. */
export function captureTab(captureId: string) {
  for (const [tabId, capture] of active) if (capture.captureId === captureId) return tabId;
  return undefined;
}

/** A manual capture's tab finished loading a new document (navigation or reload): re-arm its listener. */
export async function manualPageReady(tabId: number) {
  if (active.get(tabId)?.source !== "manual") return;
  await installManualListener(tabId).catch(() => {});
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
  recipes = [...all, recipe];
  await save();
  emitCapture({ action: "stopped", tabId, source: capture.source, captureId: capture.captureId, recipeId: recipe.id, steps: recipe.steps.length });
  return recipe;
}

export function recordManual(tabId: number, event: CaptureEvent) {
  const capture = active.get(tabId);
  if (capture?.source === "manual") capture.events = appendManualEvent(capture.events, event);
}

/** Navigation is part of manual capture even though the old document's listeners are gone. */
export function recordManualNavigation(tabId: number, url: string) {
  const capture = active.get(tabId);
  if (capture?.source !== "manual" || !/^https?:/i.test(url)) return;
  const last = capture.events.at(-1);
  if (last?.kind === "navigate" && last.url === url) return; // one navigation reported twice
  capture.events.push({ kind: "navigate", url });
}

export type WorkflowCaptureEvent = { action: "started" | "stopped" | "discarded" | "deleted"; tabId?: number; source?: CaptureSource; captureId?: string; recipeId?: string; steps?: number; reason?: string };
const captureListeners = new Set<(e: WorkflowCaptureEvent) => void>();
/** The service worker forwards capture lifecycle changes to the bridge audit log. */
export function onWorkflowCapture(fn: (e: WorkflowCaptureEvent) => void) {
  captureListeners.add(fn);
  return () => captureListeners.delete(fn);
}
const emitCapture = (e: WorkflowCaptureEvent) => { for (const fn of captureListeners) fn(e); };

/** Kill/tab close discards armed, unsaved capture material. */
export async function discardCapture(tabId: number, reason = "tab closed") {
  const capture = active.get(tabId);
  if (!capture) return false;
  active.delete(tabId);
  if (capture.source === "manual") await removeManualListener(tabId).catch(() => {});
  emitCapture({ action: "discarded", tabId, source: capture.source, reason });
  return true;
}
export async function discardAllCaptures(reason = "kill switch") { await Promise.all([...active.keys()].map((tabId) => discardCapture(tabId, reason))); }

/** Minimal capture state for the extension UI; events themselves stay private until stopped. */
export function listActiveCaptures() {
  return [...active.entries()].map(([tabId, capture]) => ({ tabId, captureId: capture.captureId, source: capture.source, name: capture.name, startedAt: capture.startedAt }));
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
    // The same in-page description manual capture uses, so both sources give equal evidence.
    target = ((await driverFor(tabId, url).then((d) => d.call("workflowTarget", [], { ref })).catch(() => null)) as Locator | null) ?? undefined;
  }
  const event = agentCaptureEvent(tool, params, url, target);
  return event ? { tabId, event } : undefined;
}

export function recordAgent(captured: unknown, result?: unknown) {
  const item = captured as { tabId?: number; event?: CaptureEvent; download?: boolean } | undefined;
  const capture = item?.tabId == null ? undefined : active.get(item.tabId);
  if (!capture || capture.source !== "agent") return;
  const event = item?.event && completeAgentEvent(item.event, result);
  if (event) capture.events.push(event);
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

export async function reviewWorkflow(id: string, approve: boolean, dedupeKey?: string, urlIncludes?: string) {
  const all = await load();
  const recipe = all.find((r) => r.id === id);
  if (!recipe) throw new Error(`No workflow recipe "${id}"`);
  if (approve) {
    // Nothing is saved unless the whole recipe passes the schema check: no literal secrets.
    const problems = validateRecipe(recipe);
    if (problems.length) throw new TabAgentError("BAD_REQUEST", `This recipe cannot be saved: ${problems.join("; ")}`);
    recipe.status = "reviewed";
    recipe.inputs = recipeInputs(recipe);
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

/** Side panel (#68): classify one typed value as fixed, parameter, secret reference or omit. */
export async function classifyWorkflowStep(id: string, index: number, as: ValueClass) {
  return (await editDraft(id, () => [{ op: "classify", index, as }], "panel", { sharedParameters: true })).recipe;
}

/** Side panel: discard a draft (all of its capture material) or delete a reviewed recipe and its schedules. */
export async function deleteWorkflow(id: string) {
  const all = await load();
  const recipe = all.find((r) => r.id === id);
  if (!recipe) throw new TabAgentError("NOT_FOUND", `No workflow recipe "${id}"`);
  recipes = all.filter((r) => r.id !== id);
  await save();
  const before = await loadSchedules();
  if (before.some((s) => s.recipeId === id)) {
    schedules = before.filter((s) => s.recipeId !== id);
    await saveSchedules();
  }
  emitCapture({ action: "deleted", recipeId: id });
  return { deleted: true };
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
  if (hasParameterizedNavigation(recipe.steps) && !isReadOnlyNavigationRecipe(recipe.steps)) throw new Error("Parameterized navigation requires a read-only recipe");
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
  const recipe = (await load()).find((r) => r.id === recipeId);
  if (!recipe) throw new Error(`No workflow recipe "${recipeId}"`);
  const privateNavigation = hasParameterizedNavigation(recipe.steps);
  const key = resolveDedupeKey(recipe.dedupeKey, inputs);
  // Parameterized destinations can contain personal identifiers. Retain only a digest
  // for duplicate detection in run history.
  const resolvedDedupeKey = privateNavigation && typeof key === "string"
    ? `sha256:${Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))), (byte) => byte.toString(16).padStart(2, "0")).join("")}`
    : key;
  const priorRuns = await loadRuns();
  const run: WorkflowRun = { id: crypto.randomUUID(), recipeId, startedAt: Date.now(), state: "queued", ...(typeof resolvedDedupeKey === "string" ? { dedupeKey: resolvedDedupeKey } : {}), repairs: [] };
  runs = [...priorRuns.slice(-99), run];
  const finish = async <T extends Partial<WorkflowRun>>(patch: T) => { Object.assign(run, patch); await saveRuns(); return run; };
  if (recipe.status !== "reviewed") return finish({ state: "blocked" as const, endedAt: Date.now(), reason: "recipe has not been reviewed in the extension" });
  if (privateNavigation && !isReadOnlyNavigationRecipe(recipe.steps)) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: "parameterized navigation requires a read-only recipe", reasonCode: "SENSITIVE_ACTION" });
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
      if (step.kind === "navigate") {
        const destination = resolveReplayUrl(step, inputs);
        if (!destination) return finish({ state: "blocked" as const, endedAt: Date.now(), reason: `step ${i + 1}: navigation requires a valid HTTP(S) URL parameter`, reasonCode: "ASSERTION_FAILED" });
        await requireSite(meta, destination, "act", "workflow.run", privateNavigation ? "replay workflow navigation" : `replay workflow navigation to ${destination}`);
        await (await driverFor(tabId, destination)).navigate(destination, "load", 30_000);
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
    return finish({ state: reasonCode ? "blocked" as const : "failed" as const, endedAt: Date.now(), reason: privateNavigation ? "parameterized navigation workflow could not complete" : reason, ...(reasonCode ? { reasonCode } : {}) });
  }
}

async function installManualListener(tabId: number) {
  // pagelib's workflowTarget describes targets exactly as agent capture does (#68).
  const [probe] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: () => !!(globalThis as any).__ta?.workflowTarget });
  if (!probe?.result) await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["pagelib.js"] });
  await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => {
      const key = "__tabagentWorkflowCapture";
      if ((window as any)[key]) return;
      const lib = (globalThis as any).__ta;
      // The value of a sensitive field (password, one-time code, card) never leaves the page.
      const target = (el: Element, withValue = false) => {
        const evidence = lib.workflowTarget(el);
        return withValue && !evidence.sensitive ? { ...evidence, value: String((el as HTMLInputElement).value ?? "").slice(0, 1000) } : evidence;
      };
      const send = (event: unknown) => chrome.runtime.sendMessage({ type: "workflow.manual_event", event });
      // Only trusted (user-generated) events are recorded; a page script cannot forge steps.
      const click = (e: Event) => {
        if (!e.isTrusted || !(e.target instanceof Element)) return;
        // A click on a form field's own text box is a focus, not a step; select/inputs record on change.
        // Checkboxes, radios and file inputs record their change (check/upload steps) instead.
        if (e.target.matches("select, option, textarea, input:not([type=button]):not([type=submit]):not([type=reset]):not([type=image])")) return;
        send({ kind: "click", url: location.href, target: target(e.target) });
        // Direct download anchors expose an extension without retaining their href or name.
        // Response-triggered downloads are additionally collected from chrome.downloads at stop.
        const anchor = e.target.closest("a[download]") as HTMLAnchorElement | null;
        const candidate = anchor?.getAttribute("download") || anchor?.pathname || "";
        const extension = candidate.match(/\.([a-z0-9]{1,12})$/i)?.[1]?.toLowerCase();
        if (extension) send({ kind: "download", download: { extension } });
      };
      const change = (e: Event) => {
        if (!e.isTrusted || !(e.target instanceof Element)) return;
        if (e.target instanceof HTMLSelectElement) {
          const values = Array.from(e.target.selectedOptions).map((option) => option.value || option.textContent || "").filter(Boolean);
          send({ kind: "select", url: location.href, target: target(e.target), values });
        } else if (e.target instanceof HTMLInputElement && (e.target.type === "checkbox" || e.target.type === "radio")) {
          send({ kind: "check", url: location.href, target: target(e.target), checked: e.target.checked });
        } else if (e.target instanceof HTMLInputElement && e.target.type === "file") {
          send({ kind: "upload", url: location.href, target: target(e.target) });
        } else send({ kind: "input", url: location.href, target: target(e.target, true) });
      };
      const keydown = (e: KeyboardEvent) => e.isTrusted && ["Enter", "Escape", "Tab"].includes(e.key) && send({ kind: "press", url: location.href, key: e.key });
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
