/** Browser-independent recipe capture, redaction, and bounded locator healing. */
import { TabAgentError } from "@tabagent/protocol";
export type Locator = { role?: string; name?: string; label?: string; text?: string; selector?: string; context?: string };
export type InputValue = { kind: "fixed"; value: string } | { kind: "parameter"; placeholder: string } | { kind: "secret-ref"; placeholder: string } | { kind: "omit" };
/** Metadata-only expectation for a download. Names, URLs, and file contents never enter a recipe. */
export type DownloadExpectation = { extension?: string; mime?: string; bytes?: number };
export type WorkflowStep = { reviewRequired?: true; kind: "navigate" | "wait" | "click" | "input" | "select" | "press" | "download" | "check" | "scroll" | "assertion"; assertion?: WorkflowAssertion; url?: string; checked?: boolean; dx?: number; dy?: number; locator?: Locator; value?: InputValue; options?: string[]; key?: string; waitFor?: "load" | "networkidle" | "selector" | "text" | "url"; waitValue?: string; timeoutMs?: number; download?: DownloadExpectation };
export type WorkflowAssertion = { kind: "url_includes"; value: string };
export type CaptureEvent = { kind: WorkflowStep["kind"]; url?: string; checked?: boolean; dx?: number; dy?: number; target?: Locator & { value?: string; risk?: string }; values?: string[]; key?: string; waitFor?: WorkflowStep["waitFor"]; waitValue?: string; timeoutMs?: number; download?: DownloadExpectation };
export type LocatorCandidate = Required<Pick<Locator, "role" | "name" | "selector">> & Pick<Locator, "label" | "text" | "context">;
export type WorkflowRecipe = { version: 1; id: string; name: string; createdAt: string | number; source: "agent" | "manual" | "mixed"; status: "draft" | "reviewed"; inputs?: InputSpec[]; steps: WorkflowStep[]; assertions?: WorkflowAssertion[]; stopRules: string[]; /** Human-reviewed key identifying an artifact/outcome that must not repeat. */ dedupeKey?: string };
export type InputSpec = { kind: "parameter" | "secret-ref"; placeholder: string };
export type RunState = "queued" | "running" | "succeeded" | "skipped" | "blocked" | "failed" | "cancelled";
export type WorkflowRunReason = "NO_EXTENSION" | "AUTH_REQUIRED" | "AMBIGUOUS_TARGET" | "POLICY_DENIED" | "ASSERTION_FAILED" | "SENSITIVE_ACTION";

const OMIT = /pass(word|code|key)?|\bpin\b|one.?time|otp|mfa|2fa|authenticator|verification.?code|(?:cc[-_]|credit.?card|card.?number|cardholder)|cvv|cvc|security.?code|ssn|social.?security|routing|account.?number|user.?name|login|credential|\bfile\b/i;
const PRIVATE_VALUE = /(?:^\d{4,8}$|^\d{13,19}$|\b\d{3}-\d{2}-\d{4}\b|\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|AKIA[A-Z0-9]{16})\b)|(?:bearer\s+|(?:password|token|secret|cookie|api.?key)\s*[:=]\s*\S|-----BEGIN [A-Z ]*PRIVATE KEY-----)|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i;
const SECRET = /token|api.?key|secret|access.?key|private.?key/i;

export function classifyInput(name: string, value: string): InputValue {
  if (OMIT.test(name) || PRIVATE_VALUE.test(value.trim()) || /^\d{13,19}$/.test(value.replace(/[ -]/g, ""))) return { kind: "omit" };
  if (SECRET.test(name)) return { kind: "secret-ref", placeholder: `{{${panelParameterName({ kind: "input", locator: { name } })}}}` };
  return { kind: "fixed", value: value.slice(0, 1000) };
}

/** Parameters are explicitly named in recipe review; no value is retained in the recipe. */
export function resolveReplayInput(value: InputValue | undefined, inputs: Record<string, string>) {
  if (!value) return null;
  if (value.kind === "fixed") return value.value;
  if (value.kind === "parameter") return inputs[value.placeholder] ?? null;
  return null;
}

/** Drop URL components commonly used for credentials, session state and search values. */
export function captureUrl(url?: string): string | undefined {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) return;
    const segments = parsed.pathname.split("/");
    if (segments.some((part) => !safeEvidence(decodeURIComponent(part)) && part !== "") ||
        segments.slice(0, -1).some((part) => /^(?:token|secret|password|session|otp|mfa)$/i.test(part))) return;
    return parsed.origin + parsed.pathname;
  } catch {
    return undefined;
  }
}

function safeEvidence(value?: string): string | undefined {
  if (typeof value !== "string") return;
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized || PRIVATE_VALUE.test(normalized) || /\d(?:[ -]?\d){12,18}/.test(normalized)) return;
  return normalized.slice(0, 120);
}

function locator(target: CaptureEvent["target"]): Locator | undefined {
  if (!target) return undefined;
  const out: Locator = {};
  for (const key of ["role", "name", "label", "text", "selector", "context"] as const) {
    const value = safeEvidence(target[key]);
    if (value && value !== target.value && !/^[\s]*https?:/i.test(value)) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function inputRisk(target?: CaptureEvent["target"]) {
  return [target?.name, target?.label, target?.selector, target?.risk].filter(Boolean).join(" ");
}

/** Strip raw high-risk values before they reach the active capture buffer. */
export function captureInput(target?: CaptureEvent["target"], value = ""): InputValue {
  const risk = classifyInput(inputRisk(target), value);
  return risk.kind === "secret-ref"
    ? { kind: "secret-ref", placeholder: `{{${panelParameterName({ kind: "input", locator: locator(target) })}}}` }
    : risk;
}

const MAX_SCROLL = 20_000;
const scrollBy = (v: unknown) => Math.max(-MAX_SCROLL, Math.min(MAX_SCROLL, Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0));
const WAIT_KINDS = new Set(["load", "networkidle", "selector", "text", "url"]);
const CAPTURE_KEYS = /^(?:Enter|Escape|Tab|Space|Arrow(?:Up|Down|Left|Right)|Home|End|PageUp|PageDown|Backspace|Delete)$/;
const SELECT_ROLES = new Set(["combobox", "listbox"]);

/**
 * Map one successful agent tool call to a capture event. `target` is the semantic
 * description of the call's ref (role/name/label), looked up by the caller. Reads and
 * tools with no replayable meaning return undefined.
 */
export function agentCaptureEvent(tool: string, params: Record<string, unknown>, url: string, target?: Locator): CaptureEvent | undefined {
  const t = target ?? { name: "captured target" };
  const hasRef = typeof params.ref === "string";
  switch (tool) {
    case "nav.goto":
      return typeof params.url === "string" ? { kind: "navigate", url: params.url } : undefined;
    case "nav.wait":
      if (!WAIT_KINDS.has(String(params.for))) return undefined;
      return { kind: "wait", waitFor: params.for as WorkflowStep["waitFor"], ...(typeof params.value === "string" ? { waitValue: params.value } : {}), timeoutMs: typeof params.timeout === "number" ? params.timeout : undefined };
    case "act.click":
      return hasRef ? { kind: "click", url, target: t } : undefined;
    case "act.type":
      return hasRef && typeof params.text === "string" ? { kind: "input", url, target: { ...t, value: params.text } } : undefined;
    case "act.fill":
      if (!hasRef || typeof params.value !== "string") return undefined;
      // act.fill on a <select> picks an option, so replay it as a select step.
      if (SELECT_ROLES.has(t.role ?? "")) return { kind: "select", url, target: t, values: [params.value] };
      return { kind: "input", url, target: { ...t, value: params.value } };
    case "act.select":
      return hasRef && Array.isArray(params.values) && params.values.every((v) => typeof v === "string") ? { kind: "select", url, target: t, values: params.values as string[] } : undefined;
    case "act.check":
      return hasRef ? { kind: "check", url, target: t, checked: params.checked !== false } : undefined;
    case "act.press":
      if (typeof params.key !== "string" || !CAPTURE_KEYS.test(params.key)) return undefined;
      return { kind: "press", url, key: params.key, ...(hasRef ? { target: t } : {}) };
    case "act.scroll":
      return { kind: "scroll", url, dx: scrollBy(params.dx), dy: scrollBy(params.dy), ...(hasRef ? { target: t } : {}) };
  }
  return undefined;
}

/** Among several find() matches, the single one whose name equals the locator's name. */
export function exactNameMatch<M extends { name?: string; role?: string }>(wanted: Locator, matches: readonly M[]): M | null {
  const want = norm(wanted.name ?? wanted.label ?? wanted.text);
  if (!want) return null;
  const hits = matches.filter((m) => norm(m.name) === want && (!wanted.role || !m.role || norm(m.role) === norm(wanted.role)));
  return hits.length === 1 ? hits[0] : null;
}

export function normalizeCaptureEvent(event: CaptureEvent): WorkflowStep {
  const target = locator(event.target);
  const url = captureUrl(event.url);
  if (event.kind === "navigate") return { kind: "navigate", url };
  if (event.kind === "wait") return { kind: "wait", waitFor: event.waitFor, waitValue: event.waitFor === "url" && /^https?:/i.test(event.waitValue ?? "") ? captureUrl(event.waitValue) : safeEvidence(event.waitValue), timeoutMs: event.timeoutMs };
  if (event.kind === "download") {
    const { extension, mime, bytes } = event.download ?? {};
    const download: DownloadExpectation = {};
    if (typeof extension === "string" && /^[a-z0-9]{1,12}$/i.test(extension)) download.extension = extension.toLowerCase();
    if (typeof mime === "string" && /^[a-z0-9!#$&^_.+-]{1,60}\/[a-z0-9!#$&^_.+-]{1,60}$/i.test(mime)) download.mime = mime;
    if (typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0) download.bytes = bytes;
    return { kind: "download", download, timeoutMs: event.timeoutMs };
  }
  if (event.kind === "input") return { kind: "input", ...(url ? { url } : {}), ...(target ? { locator: target } : {}), value: captureInput(event.target, event.target?.value) };
  if (event.kind === "select") return { kind: "select", ...(url ? { url } : {}), ...(target ? { locator: target } : {}), options: (event.values ?? []).filter((value) => typeof value === "string" && captureInput(event.target, value).kind === "fixed").map((value) => value.slice(0, 300)).slice(0, 20) };
  if (event.kind === "press") return { kind: "press", ...(url ? { url } : {}), key: safeEvidence(event.key) ?? "", ...(target ? { locator: target } : {}) };
  if (event.kind === "check") return { kind: "check", ...(url ? { url } : {}), ...(target ? { locator: target } : {}), checked: event.checked !== false };
  if (event.kind === "scroll") return { kind: "scroll", ...(url ? { url } : {}), dx: scrollBy(event.dx), dy: scrollBy(event.dy), ...(target ? { locator: target } : {}) };
  return { kind: event.kind, ...(url ? { url } : {}), ...(target ? { locator: target } : {}) };
}

export function buildRecipe(id: string, name: string, source: WorkflowRecipe["source"], events: readonly CaptureEvent[], now: number): WorkflowRecipe {
  return {
    version: 1,
    id,
    name: safeEvidence(name) || "Captured workflow",
    createdAt: new Date(now).toISOString(),
    source,
    status: "draft",
    inputs: [],
    assertions: [],
    steps: events.map(normalizeCaptureEvent).map(markForReview),
    stopRules: ["MFA or unexpected sign-in", "ambiguous target", "delete, send, purchase, transfer, upload, or account-setting action"],
  };
}

const UNSAFE = /delete|remove|destroy|send|submit|pay|purchase|buy|transfer|withdraw|deposit|wire|upload|invite|share|account|password|sign.?in|log.?in|mfa|otp|verify/i;
const STEP_KINDS = new Set<WorkflowStep["kind"]>(["navigate", "wait", "click", "input", "select", "press", "download", "check", "scroll", "assertion"]);
export function markForReview(step: WorkflowStep): WorkflowStep {
  return step.value?.kind === "fixed" ? { ...step, reviewRequired: true } : step;
}

export function publicDraft(recipe: WorkflowRecipe): WorkflowRecipe {
  return recipe.status === "draft" ? { ...recipe, steps: recipe.steps.map((step) => {
    if (step.value?.kind !== "fixed") return step;
    const { value: _value, ...rest } = step;
    return rest;
  }) } : recipe;
}

export function classifyDraftStep(recipe: WorkflowRecipe, index: number, kind: InputValue["kind"]): WorkflowRecipe {
  const step = recipe.steps[index];
  if (recipe.status !== "draft" || step?.kind !== "input" || !step.value) throw badEdit("Select an input step in a draft");
  const restricted = step.value.kind === "omit" || step.value.kind === "secret-ref";
  const placeholder = `{{${panelParameterName(step)}}}`;
  let value: InputValue;
  if (kind === "fixed" && step.value.kind === "fixed" && captureInput(step.locator, step.value.value).kind === "fixed") value = step.value;
  else if (kind === "parameter" && !restricted) value = { kind, placeholder };
  else if (kind === "secret-ref") value = { kind, placeholder };
  else if (kind === "omit") value = { kind };
  else throw badEdit("This input cannot be saved in that classification");
  const { reviewRequired: _pending, ...rest } = step;
  const steps = recipe.steps.slice();
  steps[index] = { ...rest, value };
  return { ...recipe, steps };
}

export function captureAssertion(value: string): WorkflowAssertion {
  const absolute = /^https?:/i.test(value);
  const sanitized = absolute ? captureUrl(value) : safeEvidence(value);
  if (!sanitized || (!absolute && /[?&#@]/.test(sanitized))) throw badEdit("Use a URL origin, path, or non-sensitive substring for the assertion");
  return { kind: "url_includes", value: sanitized };
}

export function finalizeDraft(recipe: WorkflowRecipe): WorkflowRecipe {
  if (recipe.version !== 1 || recipe.status !== "draft") throw badEdit("Select a version 1 draft to review");
  const inputs = new Map<string, InputSpec>();
  for (const step of recipe.steps) {
    if (!STEP_KINDS.has(step.kind)) throw badEdit("Unknown workflow step kind");
    if (step.kind === "assertion" && (!step.assertion || step.assertion.kind !== "url_includes" || captureAssertion(step.assertion.value).value !== step.assertion.value)) {
      throw badEdit("Invalid workflow assertion");
    }
    if (step.options?.some((option) => typeof option !== "string" || captureInput(step.locator, option).kind !== "fixed")) {
      throw badEdit("A select step contains a sensitive option");
    }
    if (step.reviewRequired) throw badEdit("Classify each typed value before saving");
    const value = step.value;
    if (step.kind === "input" && !value) throw badEdit("Classify each typed value before saving");
    if (!value) continue;
    if (value.kind === "fixed" && captureInput(step.locator, value.value).kind === "fixed") continue;
    if (value.kind === "omit") continue;
    if (value.kind === "parameter" || value.kind === "secret-ref") {
      if (/^\{\{[A-Z0-9][A-Z0-9_]{0,79}\}\}$/.test(value.placeholder)) {
        const previous = inputs.get(value.placeholder);
        if (previous && previous.kind !== value.kind) throw badEdit("Input and secret references need distinct names");
        inputs.set(value.placeholder, { kind: value.kind, placeholder: value.placeholder });
        continue;
      }
    }
    throw badEdit("Invalid workflow value or sensitive literal");
  }
  return { ...recipe, status: "reviewed", inputs: [...inputs.values()] };
}

/** A replay recipe is deliberately narrower than interactive agent actions. */
export function replayBlockReason(step: WorkflowStep): string | null {
  if (!STEP_KINDS.has(step.kind)) return "unknown workflow step kind";
  if (step.kind === "input" && !step.value) return "input has no value";
  if (step.kind === "input" && (step.value?.kind === "secret-ref" || step.value?.kind === "omit")) return "input needs a secret, or was intentionally omitted";
  if (step.kind === "input" && OMIT.test([step.locator?.name, step.locator?.label, step.locator?.text].filter(Boolean).join(" "))) return "input target looks sensitive, so its value cannot be replayed";
  if ((step.kind === "click" || step.kind === "check") && UNSAFE.test([step.locator?.name, step.locator?.label, step.locator?.text].filter(Boolean).join(" "))) return "target looks like a sensitive or irreversible action";
  if ((step.kind === "click" || step.kind === "input" || step.kind === "select" || step.kind === "check") && !step.locator) return "step has no semantic target";
  if (step.kind === "scroll" && !step.dx && !step.dy && !step.locator) return "scroll step has no distance or target";
  if (step.kind === "select" && !step.options?.length) return "select step has no selected option";
  if (step.kind === "assertion" && !step.assertion?.value) return "assertion has no condition";
  if (step.kind === "wait" && !step.waitFor) return "wait step has no condition";
  if (step.kind === "download" && !step.download?.extension && !step.download?.mime) return "download has no safe metadata expectation";
  if (step.kind === "navigate" && !step.url) return "navigation has no URL";
  return null;
}

/** Machine-readable counterpart to replayBlockReason for history, CLI and notifications. */
export function replayBlockCode(step: WorkflowStep): WorkflowRunReason | null {
  if (!STEP_KINDS.has(step.kind)) return "SENSITIVE_ACTION";
  if (step.kind === "input" && (!step.value || step.value.kind === "secret-ref" || step.value.kind === "omit")) return "SENSITIVE_ACTION";
  if (step.kind === "input" && OMIT.test([step.locator?.name, step.locator?.label, step.locator?.text].filter(Boolean).join(" "))) return "SENSITIVE_ACTION";
  if ((step.kind === "click" || step.kind === "check") && UNSAFE.test([step.locator?.name, step.locator?.label, step.locator?.text].filter(Boolean).join(" "))) return "SENSITIVE_ACTION";
  if ((step.kind === "click" || step.kind === "input" || step.kind === "select" || step.kind === "check") && !step.locator) return "AMBIGUOUS_TARGET";
  return null;
}

/** Only completed keys suppress a run; failed/blocked attempts remain safely retryable. */
export function shouldSkipDuplicate(key: string | undefined, priorRuns: readonly { dedupeKey?: string; state: string }[]) {
  return !!key && priorRuns.some((run) => run.state === "succeeded" && run.dedupeKey === key);
}

/** Resolve a reviewed idempotency template from explicit run inputs only. */
export function resolveDedupeKey(template: string | undefined, inputs: Record<string, string>) {
  if (!template) return undefined;
  let missing = false;
  const value = template.replace(/\{\{[A-Z][A-Z0-9_]*\}\}/g, (placeholder) => {
    const input = inputs[placeholder];
    if (input == null) { missing = true; return placeholder; }
    return input;
  });
  return missing ? null : value;
}

export function assertionsPass(assertions: readonly WorkflowAssertion[] | undefined, url: string) {
  return (assertions ?? []).every((assertion) => assertion.kind === "url_includes" && url.includes(assertion.value));
}

/** A locator patch is trustworthy only after all reviewed postconditions passed. */
export function repairCanPersist(state: RunState) {
  return state === "succeeded";
}

const norm = (v: string | undefined) => (v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const similarity = (a: string | undefined, b: string | undefined) => {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const words = new Set(x.split(" "));
  const overlap = y.split(" ").filter((w) => words.has(w)).length;
  return overlap / Math.max(words.size, new Set(y.split(" ")).size);
};

/** Returns a repair only above threshold and with a clear margin over runner-up. */
export function chooseLocatorCandidate(wanted: Locator, candidates: readonly LocatorCandidate[]): (LocatorCandidate & { score: number }) | null {
  const ranked = candidates
    .map((candidate) => {
      const role = norm(wanted.role) && norm(wanted.role) === norm(candidate.role) ? 0.25 : 0;
      const name = similarity(wanted.name ?? wanted.label ?? wanted.text, candidate.name ?? candidate.label ?? candidate.text) * 0.65;
      const context = similarity(wanted.context, candidate.context) * 0.1;
      return { ...candidate, score: role + name + context };
    })
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  // A same-role candidate sharing most of the semantic name is a bounded repair; the
  // substantial runner-up margin prevents a near-tie from becoming an unattended click.
  if (!best || best.score < 0.65 || (ranked[1] && best.score - ranked[1].score < 0.15)) return null;
  return best;
}

// ---------------- draft edits (#107) ----------------
// The side panel (ui.workflow.remove_step / parameterize_step) and the agent tool
// workflow.edit_draft both go through applyDraftEdits, so the two paths cannot drift.

export type DraftEditOp = { op: "remove_step"; index: number } | { op: "parameterize"; index: number; name: string };
export type AppliedDraftEdit = { op: "remove_step"; index: number; kind: WorkflowStep["kind"] } | { op: "parameterize"; index: number; kind: "input"; placeholder: string };
/** Parameter names become the `{{NAME}}` replay input key. */
export const PARAMETER_NAME = /^[A-Z0-9][A-Z0-9_]{0,79}$/;
const REVIEW_HINT = "Reviewed recipes are immutable. Capture the task again for a new draft, edit that, then have the user review it in the TabAgent side panel.";

const badEdit = (message: string, hint?: string) => new TabAgentError("BAD_REQUEST", message, hint);

/** The name the side panel's "Make parameter" button gives a step: its label, UPPER_SNAKE. */
export function panelParameterName(step: WorkflowStep): string {
  const label = step.locator?.name || step.locator?.label || "input";
  return label.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 80) || "INPUT";
}

/**
 * Apply edits to a draft, in order: each op's index refers to the step list left by the
 * previous ops. Validation is all-or-nothing; the input recipe is never mutated. Any edit
 * resets review state (status draft, review-only dedupe key and URL postcondition cleared),
 * so approving and replaying still need the side-panel review.
 *
 * `sharedParameters` keeps the panel's existing behaviour, where two inputs with the same
 * label share one derived parameter; an agent naming a parameter must pick a fresh name.
 */
export function applyDraftEdits(recipe: WorkflowRecipe, ops: readonly DraftEditOp[], opts: { sharedParameters?: boolean } = {}): { recipe: WorkflowRecipe; applied: AppliedDraftEdit[] } {
  if (recipe.status !== "draft") throw badEdit(`Only draft recipes can be edited; "${recipe.name}" is ${recipe.status}`, REVIEW_HINT);
  if (!ops.length) throw badEdit("workflow.edit_draft needs at least one op");
  const steps: WorkflowStep[] = structuredClone(recipe.steps);
  const applied: AppliedDraftEdit[] = [];
  ops.forEach((op, i) => {
    const where = `op ${i + 1} (${String((op as { op?: unknown }).op)})`;
    const index = (op as { index?: unknown }).index;
    if (op.op !== "remove_step" && op.op !== "parameterize") throw badEdit(`${where}: unknown op; use remove_step or parameterize`);
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= steps.length) {
      throw badEdit(`${where}: no step at index ${String(index)}; the draft has ${steps.length} steps at this point`, "Indices are 0-based and refer to the step list after the previous ops in this call.");
    }
    const step = steps[index];
    if (op.op === "remove_step") {
      steps.splice(index, 1);
      applied.push({ op: "remove_step", index, kind: step.kind });
      return;
    }
    if (typeof op.name !== "string" || !PARAMETER_NAME.test(op.name)) throw badEdit(`${where}: parameter name ${JSON.stringify(op.name)} must be UPPER_SNAKE letters, digits and _ (max 80)`);
    if (step.kind !== "input" || step.value?.kind !== "fixed") throw badEdit(`${where}: step ${index} is a ${step.kind}${step.value ? ` with a ${step.value.kind} value` : ""}; only fixed input steps can become parameters`);
    const placeholder = `{{${op.name}}}`;
    if (!opts.sharedParameters && steps.some((other) => (other.value?.kind === "parameter" || other.value?.kind === "secret-ref") && other.value.placeholder === placeholder)) {
      throw badEdit(`${where}: ${placeholder} is already used by another step; pick a different name`);
    }
    step.value = { kind: "parameter", placeholder };
    delete step.reviewRequired;
    applied.push({ op: "parameterize", index, kind: "input", placeholder });
  });
  const next: WorkflowRecipe = { ...recipe, status: "draft", steps };
  delete next.dedupeKey;
  delete next.assertions;
  return { recipe: next, applied };
}

/** One line per step, as the side panel shows it. */
export function workflowStepDetail(step: WorkflowStep): string {
  const target = step.locator?.name || step.locator?.label || step.locator?.text || step.locator?.role || "target";
  switch (step.kind) {
    case "navigate":
      return step.url ?? "";
    case "press":
      return step.locator ? `${step.key} in ${target}` : String(step.key ?? "");
    case "check":
      return `${target} → ${step.checked === false ? "off" : "on"}`;
    case "assertion":
      return step.assertion?.value ?? "";
    case "wait":
      return `${step.waitFor ?? "?"}${step.waitValue ? ` ${step.waitValue}` : ""}`;
    case "scroll":
      return `${step.locator ? `${target} ` : ""}by ${step.dx ?? 0},${step.dy ?? 0}`;
    case "download":
      return step.download?.mime ?? step.download?.extension ?? "artifact";
    default:
      return target;
  }
}

/** What workflow.edit_draft returns: enough to review the edit without a second workflow.list. */
export function draftSummary(recipe: WorkflowRecipe) {
  return {
    id: recipe.id,
    name: recipe.name,
    status: recipe.status,
    needsReview: recipe.status !== "reviewed",
    steps: recipe.steps.map((step, index) => ({ index, kind: step.kind, detail: workflowStepDetail(step), ...(step.value?.kind === "parameter" ? { parameter: step.value.placeholder } : {}) })),
  };
}
