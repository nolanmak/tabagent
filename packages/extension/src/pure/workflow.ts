/** Browser-independent recipe capture, redaction, and bounded locator healing. */
import { redactUrlSecrets, TabAgentError } from "@tabagent/protocol";
/**
 * Semantic locator evidence (#68): role/name, surrounding landmark/heading context, visible text,
 * and a selector fingerprint as a fallback. `sensitive` marks a password, MFA or card field and
 * `file` a file input; both come from the page (pagelib/workflowTarget), never from a value.
 */
export type Locator = { role?: string; name?: string; label?: string; text?: string; selector?: string; context?: string; sensitive?: true; file?: true };
export type InputValue = { kind: "fixed"; value: string } | { kind: "parameter"; placeholder: string } | { kind: "secret-ref"; placeholder: string } | { kind: "omit" };
/** Metadata-only expectation for a download. Names, URLs, and file contents never enter a recipe. */
export type DownloadExpectation = { extension?: string; mime?: string; bytes?: number };
export type WorkflowStep = { kind: "navigate" | "wait" | "click" | "input" | "select" | "press" | "download" | "check" | "scroll" | "upload"; url?: string; checked?: boolean; dx?: number; dy?: number; locator?: Locator; value?: InputValue; options?: string[]; key?: string; waitFor?: "load" | "networkidle" | "selector" | "text" | "url"; waitValue?: string; timeoutMs?: number; download?: DownloadExpectation };
export type WorkflowAssertion = { kind: "url_includes"; value: string };
export type CaptureEvent = { kind: WorkflowStep["kind"]; url?: string; /** nav.back/forward/reload: the URL comes from the command result. */ fromResult?: true; checked?: boolean; dx?: number; dy?: number; target?: Locator & { value?: string }; values?: string[]; key?: string; waitFor?: WorkflowStep["waitFor"]; waitValue?: string; timeoutMs?: number; download?: DownloadExpectation };
export type LocatorCandidate = Required<Pick<Locator, "role" | "name" | "selector">> & Pick<Locator, "label" | "text" | "context">;
/** A value a run must be given (parameter) or that only a person can supply (secret-ref). */
export type InputSpec = { name: string; kind: "parameter" | "secret-ref" };
export type WorkflowRecipe = { version: 1; id: string; name: string; createdAt: number; source: "agent" | "manual" | "mixed"; status: "draft" | "reviewed"; inputs?: InputSpec[]; steps: WorkflowStep[]; assertions?: WorkflowAssertion[]; stopRules: string[]; /** Human-reviewed key identifying an artifact/outcome that must not repeat. */ dedupeKey?: string };
export type RunState = "queued" | "running" | "succeeded" | "skipped" | "blocked" | "failed" | "cancelled";
export type WorkflowRunReason = "NO_EXTENSION" | "AUTH_REQUIRED" | "AMBIGUOUS_TARGET" | "POLICY_DENIED" | "ASSERTION_FAILED" | "SENSITIVE_ACTION";

const OMIT = /pass(word)?|pin|one.?time|otp|mfa|authenticator|verification.?code|cvv|cvc|security.?code|credit.?card|card.?number|ssn|social.?security|routing|account.?number/i;
const SECRET = /token|api.?key|secret|access.?key|private.?key/i;

export function classifyInput(name: string, value: string): InputValue {
  if (OMIT.test(name) || /^\d{13,19}$/.test(value.replace(/[ -]/g, ""))) return { kind: "omit" };
  if (SECRET.test(name)) return { kind: "secret-ref", placeholder: `{{${name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_")}}}` };
  return { kind: "fixed", value: value.slice(0, 1000) };
}

/** Parameters are explicitly named in recipe review; no value is retained in the recipe. */
export function resolveReplayInput(value: InputValue | undefined, inputs: Record<string, string>) {
  if (!value) return null;
  if (value.kind === "fixed") return value.value;
  if (value.kind === "parameter") return inputs[value.placeholder] ?? null;
  return null;
}

function locator(target: CaptureEvent["target"]): Locator | undefined {
  if (!target) return undefined;
  const { role, name, label, text, selector, context, sensitive, file } = target;
  const out: Locator = { role, name, label, text, selector, context, ...(sensitive === true ? { sensitive } : {}), ...(file === true ? { file } : {}) };
  return Object.values(out).some(Boolean) ? out : undefined;
}

const MAX_SCROLL = 20_000;
const scrollBy = (v: unknown) => Math.max(-MAX_SCROLL, Math.min(MAX_SCROLL, Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0));
const WAIT_KINDS = new Set(["load", "networkidle", "selector", "text", "url"]);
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
    case "nav.reload":
    case "nav.back":
    case "nav.forward":
      // Represented, not dropped (#68): replay navigates to the page the command landed on.
      return { kind: "navigate", url, fromResult: true };
    case "act.upload":
      // The file paths are never recorded; replay always stops at this step for a person.
      return hasRef ? { kind: "upload", url, target: t } : undefined;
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
      if (typeof params.key !== "string") return undefined;
      return { kind: "press", url, key: params.key, ...(hasRef ? { target: t } : {}) };
    case "act.scroll":
      return { kind: "scroll", url, dx: scrollBy(params.dx), dy: scrollBy(params.dy), ...(hasRef ? { target: t } : {}) };
  }
  return undefined;
}

/** Fill a navigation event's URL from its command result; undefined when there is no web page to replay. */
export function completeAgentEvent(event: CaptureEvent, result: unknown): CaptureEvent | undefined {
  if (!event.fromResult) return event;
  const url = (result as { url?: unknown } | null)?.url;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? { kind: "navigate", url } : undefined;
}

const sameControl = (a: CaptureEvent["target"], b: CaptureEvent["target"]) => !!a && !!b && a.selector === b.selector && a.name === b.name && a.role === b.role;
/**
 * Manual capture (#68): consecutive changes to the same select or field collapse to the last
 * one, so keyboard selection that steps through options records the option the user settled on.
 */
export function appendManualEvent(events: readonly CaptureEvent[], event: CaptureEvent): CaptureEvent[] {
  const last = events.at(-1);
  if (last && (event.kind === "select" || event.kind === "input") && last.kind === event.kind && last.url === event.url && sameControl(last.target, event.target)) return [...events.slice(0, -1), event];
  return [...events, event];
}

/** Among several find() matches, the single one whose name equals the locator's name. */
export function exactNameMatch<M extends { name?: string; role?: string }>(wanted: Locator, matches: readonly M[]): M | null {
  const want = norm(wanted.name ?? wanted.label ?? wanted.text);
  if (!want) return null;
  const hits = matches.filter((m) => norm(m.name) === want && (!wanted.role || !m.role || norm(m.role) === norm(wanted.role)));
  return hits.length === 1 ? hits[0] : null;
}

export function normalizeCaptureEvent(event: CaptureEvent): WorkflowStep {
  if (event.url) event = { ...event, url: redactUrlSecrets(event.url) };
  if (event.waitFor === "url" && event.waitValue) event = { ...event, waitValue: redactUrlSecrets(event.waitValue) };
  const target = locator(event.target);
  if (event.kind === "navigate") return { kind: "navigate", url: event.url };
  if (event.kind === "wait") return { kind: "wait", waitFor: event.waitFor, ...(typeof event.waitValue === "string" ? { waitValue: event.waitValue } : {}), timeoutMs: event.timeoutMs };
  if (event.kind === "download") return { kind: "download", download: event.download, timeoutMs: event.timeoutMs };
  if (event.kind === "input") {
    // A field the page marks sensitive is omitted whatever its label says; its value never enters the step.
    const value: InputValue = event.target?.sensitive === true ? { kind: "omit" } : classifyInput(event.target?.name ?? event.target?.label ?? "input", event.target?.value ?? "");
    return { kind: "input", ...(event.url ? { url: event.url } : {}), ...(target ? { locator: target } : {}), value };
  }
  if (event.kind === "upload") return { kind: "upload", ...(event.url ? { url: event.url } : {}), ...(target ? { locator: target } : {}) };
  if (event.kind === "select") return { kind: "select", ...(event.url ? { url: event.url } : {}), ...(target ? { locator: target } : {}), options: (event.values ?? []).filter((value) => typeof value === "string").map((value) => value.slice(0, 300)).slice(0, 20) };
  if (event.kind === "press") return { kind: "press", ...(event.url ? { url: event.url } : {}), key: event.key ?? "", ...(target ? { locator: target } : {}) };
  if (event.kind === "check") return { kind: "check", ...(event.url ? { url: event.url } : {}), ...(target ? { locator: target } : {}), checked: event.checked !== false };
  if (event.kind === "scroll") return { kind: "scroll", ...(event.url ? { url: event.url } : {}), dx: scrollBy(event.dx), dy: scrollBy(event.dy), ...(target ? { locator: target } : {}) };
  return { kind: event.kind, ...(event.url ? { url: event.url } : {}), ...(target ? { locator: target } : {}) };
}

export function buildRecipe(id: string, name: string, source: WorkflowRecipe["source"], events: readonly CaptureEvent[], now: number): WorkflowRecipe {
  return {
    version: 1,
    id,
    name: name.trim().slice(0, 120) || "Captured workflow",
    createdAt: now,
    source,
    status: "draft",
    steps: events.map(normalizeCaptureEvent),
    stopRules: ["MFA or unexpected sign-in", "ambiguous target", "delete, send, purchase, transfer, upload, or account-setting action"],
  };
}

const UNSAFE = /delete|remove|destroy|send|submit|pay|purchase|buy|transfer|withdraw|deposit|wire|upload|invite|share|account|password|sign.?in|log.?in|mfa|otp|verify/i;
const STEP_KINDS = new Set<WorkflowStep["kind"]>(["navigate", "wait", "click", "input", "select", "press", "download", "check", "scroll", "upload"]);
const labelText = (step: WorkflowStep) => [step.locator?.name, step.locator?.label, step.locator?.text].filter(Boolean).join(" ");
/** A password, MFA, card or similar field: its value may only be omitted or a secret reference. */
export function isSensitiveStep(step: WorkflowStep) {
  return step.locator?.sensitive === true || OMIT.test(labelText(step));
}
const CARD_LIKE = (value: string) => /^\d{13,19}$/.test(value.replace(/[ -]/g, ""));
/** A replay recipe is deliberately narrower than interactive agent actions. */
export function replayBlockReason(step: WorkflowStep): string | null {
  if (!STEP_KINDS.has(step.kind)) return "unknown workflow step kind";
  if (step.kind === "upload" || step.locator?.file === true) return "uploading a file needs a person to choose it";
  if (step.kind === "input" && !step.value) return "input has no value";
  if (step.kind === "input" && (step.value?.kind === "secret-ref" || step.value?.kind === "omit")) return "input needs a secret, or was intentionally omitted";
  if (step.kind === "input" && isSensitiveStep(step)) return "input target looks sensitive, so its value cannot be replayed";
  if ((step.kind === "click" || step.kind === "check") && UNSAFE.test([step.locator?.name, step.locator?.label, step.locator?.text].filter(Boolean).join(" "))) return "target looks like a sensitive or irreversible action";
  if ((step.kind === "click" || step.kind === "input" || step.kind === "select" || step.kind === "check") && !step.locator) return "step has no semantic target";
  if (step.kind === "scroll" && !step.dx && !step.dy && !step.locator) return "scroll step has no distance or target";
  if (step.kind === "select" && !step.options?.length) return "select step has no selected option";
  if (step.kind === "wait" && !step.waitFor) return "wait step has no condition";
  if (step.kind === "download" && !step.download?.extension && !step.download?.mime) return "download has no safe metadata expectation";
  if (step.kind === "navigate" && !step.url && step.value?.kind !== "parameter") return "navigation has no URL";
  return null;
}

/**
 * Schema check for a recipe about to be saved (#68). Returns problems, empty when valid:
 * unknown step kinds, and any literal or run-time value for a sensitive field or that looks
 * like a card number. A high-risk value may only be omitted or a secret reference.
 */
export function validateRecipe(recipe: WorkflowRecipe): string[] {
  const problems: string[] = [];
  if (recipe.version !== 1) problems.push(`unsupported recipe version ${String(recipe.version)}`);
  recipe.steps.forEach((step, i) => {
    const at = `step ${i + 1}`;
    if (!STEP_KINDS.has(step.kind)) return void problems.push(`${at}: unknown step kind ${JSON.stringify(step.kind)}`);
    const value = step.value;
    if (!value) return;
    if (value.kind === "fixed" && CARD_LIKE(value.value)) problems.push(`${at}: a literal that looks like a card number cannot be saved`);
    else if ((value.kind === "fixed" || value.kind === "parameter") && isSensitiveStep(step)) problems.push(`${at}: a sensitive field can only be omitted or a secret reference`);
  });
  return problems;
}

/** The inputs a reviewed recipe declares, in first-use order. */
export function recipeInputs(recipe: Pick<WorkflowRecipe, "steps">): InputSpec[] {
  const out: InputSpec[] = [];
  for (const step of recipe.steps) {
    const value = step.value;
    if ((value?.kind === "parameter" || value?.kind === "secret-ref") && !out.some((input) => input.name === value.placeholder)) out.push({ name: value.placeholder, kind: value.kind });
  }
  return out;
}

export function hasParameterizedNavigation(steps: readonly WorkflowStep[]) {
  return steps.some((step) => step.kind === "navigate" && step.value?.kind === "parameter");
}

/** A runtime destination may only be used by recipes that do not interact with page controls. */
export function isReadOnlyNavigationRecipe(steps: readonly WorkflowStep[]) {
  return steps.every((step) => step.kind === "navigate" || step.kind === "wait" || (step.kind === "scroll" && !step.locator));
}

export function resolveReplayUrl(step: WorkflowStep, inputs: Record<string, string>) {
  if (step.value?.kind !== "parameter") return step.url ?? null;
  const value = resolveReplayInput(step.value, inputs);
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Machine-readable counterpart to replayBlockReason for history, CLI and notifications. */
export function replayBlockCode(step: WorkflowStep): WorkflowRunReason | null {
  if (!STEP_KINDS.has(step.kind)) return "SENSITIVE_ACTION";
  if (step.kind === "upload" || step.locator?.file === true) return "SENSITIVE_ACTION";
  if (step.kind === "input" && (!step.value || step.value.kind === "secret-ref" || step.value.kind === "omit")) return "SENSITIVE_ACTION";
  if (step.kind === "input" && isSensitiveStep(step)) return "SENSITIVE_ACTION";
  if ((step.kind === "click" || step.kind === "check") && UNSAFE.test([step.locator?.name, step.locator?.label, step.locator?.text].filter(Boolean).join(" "))) return "SENSITIVE_ACTION";
  if ((step.kind === "click" || step.kind === "input" || step.kind === "select" || step.kind === "check") && !step.locator) return "AMBIGUOUS_TARGET";
  return null;
}

/** Only completed keys suppress a run; failed/blocked attempts remain safely retryable. */
export function shouldSkipDuplicate(key: string | undefined, priorRuns: readonly { dedupeKey?: string; state: string }[]) {
  return !!key && priorRuns.some((run) => run.state === "succeeded" && run.dedupeKey === key);
}

/** Dedupe-key token for the SHA-256 of the run's downloaded artifact. */
export const ARTIFACT_KEY = "{{ARTIFACT_SHA256}}";
export const needsArtifactKey = (key: string | null | undefined) => typeof key === "string" && key.includes(ARTIFACT_KEY);
export const withArtifactKey = (key: string, sha256: string) => key.split(ARTIFACT_KEY).join(sha256);

/** Resolve a reviewed idempotency template from explicit run inputs only. */
export function resolveDedupeKey(template: string | undefined, inputs: Record<string, string>) {
  if (!template) return undefined;
  let missing = false;
  const value = template.replace(/\{\{[A-Z][A-Z0-9_]*\}\}/g, (placeholder) => {
    // Filled from the downloaded file after hashing (#69); a run input cannot supply it.
    if (placeholder === ARTIFACT_KEY) return placeholder;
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

/** Default confidence a repair must reach; a run may only make it stricter. */
export const REPAIR_THRESHOLD = 0.65;
const MIN_NAME_SIMILARITY = 0.6;
const TEXT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const ACTION_ROLES: Partial<Record<WorkflowStep["kind"], (role: string) => boolean>> = {
  input: (role) => TEXT_ROLES.has(role),
  select: (role) => role === "combobox" || role === "listbox",
  check: (role) => role === "checkbox" || role === "radio" || role === "switch" || role === "menuitemcheckbox",
  click: (role) => !TEXT_ROLES.has(role) || role === "combobox",
};

/**
 * Returns a repair only above threshold and with a clear margin over runner-up. With `kind`, a
 * candidate that cannot take the step's action (a button for an input step) is never chosen.
 */
export function chooseLocatorCandidate(wanted: Locator, candidates: readonly LocatorCandidate[], opts: { kind?: WorkflowStep["kind"]; threshold?: number } = {}): (LocatorCandidate & { score: number }) | null {
  const threshold = Math.max(REPAIR_THRESHOLD, Math.min(1, opts.threshold ?? REPAIR_THRESHOLD));
  const fits = (opts.kind && ACTION_ROLES[opts.kind]) || (() => true);
  const ranked = candidates
    .filter((candidate) => fits(norm(candidate.role)))
    .map((candidate) => {
      const role = norm(wanted.role) && norm(wanted.role) === norm(candidate.role) ? 0.25 : 0;
      const nameSimilarity = similarity(wanted.name ?? wanted.label ?? wanted.text, candidate.name ?? candidate.label ?? candidate.text);
      const context = similarity(wanted.context, candidate.context) * 0.1;
      // Role and context alone never carry a repair: most of the name must still match.
      return { ...candidate, score: nameSimilarity < MIN_NAME_SIMILARITY ? 0 : role + nameSimilarity * 0.65 + context };
    })
    .sort((a, b) => b.score - a.score);
  const best = ranked[0];
  // A same-role candidate sharing most of the semantic name is a bounded repair; the
  // substantial runner-up margin prevents a near-tie from becoming an unattended click.
  if (!best || best.score < threshold || (ranked[1] && best.score - ranked[1].score < 0.15)) return null;
  return best;
}

/**
 * A repaired target is only acted on when something after it can prove the repair right (#69):
 * a reviewed URL postcondition, a later download, or a later wait for specific text/selector/URL.
 */
export function repairVerifiable(recipe: Pick<WorkflowRecipe, "steps" | "assertions">, index: number) {
  if (recipe.assertions?.length) return true;
  return recipe.steps.slice(index + 1).some((step) => step.kind === "download" || (step.kind === "wait" && (step.waitFor === "text" || step.waitFor === "selector" || step.waitFor === "url") && !!step.waitValue));
}

/**
 * The live element a step resolved to, checked just before acting (#69). The recorded locator
 * passed review, but the page may have changed: a file input, a sensitive field, or a control
 * that now reads as (or sits inside) a delete/send/pay/transfer/sign-in action stops the run.
 */
export function liveTargetBlock(step: WorkflowStep, live: Locator | null | undefined): string | null {
  if (!live) return null;
  if (live.file === true) return "the target is now a file upload, which needs a person";
  if (step.kind === "input" && live.sensitive === true) return "the target is now a sensitive field, so its value cannot be replayed";
  if (step.kind === "click" || step.kind === "check" || step.kind === "press" || step.kind === "select") {
    if (UNSAFE.test([live.name, live.label, live.text].filter(Boolean).join(" "))) return "the target now looks like a sensitive or irreversible action";
    if (live.context && UNSAFE.test(live.context) && !(step.locator?.context && UNSAFE.test(step.locator.context))) return "the target now sits in a sensitive or irreversible action";
  }
  return null;
}

// ---------------- draft edits (#107) ----------------
// The side panel (ui.workflow.remove_step / parameterize_step) and the agent tool
// workflow.edit_draft both go through applyDraftEdits, so the two paths cannot drift.

/** #68 review: how a person classifies one typed value. */
export type ValueClass = "fixed" | "parameter" | "secret" | "omit";
export type DraftEditOp = { op: "remove_step"; index: number } | { op: "parameterize"; index: number; name: string } | { op: "classify"; index: number; as: ValueClass; name?: string };
export type AppliedDraftEdit = { op: "remove_step"; index: number; kind: WorkflowStep["kind"] } | { op: "parameterize"; index: number; kind: "input" | "navigate"; placeholder: string } | { op: "classify"; index: number; kind: "input"; as: ValueClass; placeholder?: string };
/** Parameter names become the `{{NAME}}` replay input key. */
export const PARAMETER_NAME = /^[A-Z0-9][A-Z0-9_]{0,79}$/;
const REVIEW_HINT = "Reviewed recipes are immutable. Capture the task again for a new draft, edit that, then have the user review it in the TabAgent side panel.";

const badEdit = (message: string, hint?: string) => new TabAgentError("BAD_REQUEST", message, hint);

export function canParameterizeStep(step: WorkflowStep) {
  return (step.kind === "input" && step.value?.kind === "fixed") || (step.kind === "navigate" && !!step.url && !step.value);
}

/** The name the side panel's "Make parameter" button gives a step: its label, UPPER_SNAKE. */
export function panelParameterName(step: WorkflowStep): string {
  if (step.kind === "navigate") return "PROFILE_URL";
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
    if (op.op !== "remove_step" && op.op !== "parameterize" && op.op !== "classify") throw badEdit(`${where}: unknown op; use remove_step or parameterize`);
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= steps.length) {
      throw badEdit(`${where}: no step at index ${String(index)}; the draft has ${steps.length} steps at this point`, "Indices are 0-based and refer to the step list after the previous ops in this call.");
    }
    const step = steps[index];
    if (op.op === "remove_step") {
      steps.splice(index, 1);
      applied.push({ op: "remove_step", index, kind: step.kind });
      return;
    }
    if (op.op === "classify") {
      applied.push(classifyStep(step, index, op, where, steps, opts));
      return;
    }
    if (typeof op.name !== "string" || !PARAMETER_NAME.test(op.name)) throw badEdit(`${where}: parameter name ${JSON.stringify(op.name)} must be UPPER_SNAKE letters, digits and _ (max 80)`);
    if ((step.kind !== "input" && step.kind !== "navigate") || !canParameterizeStep(step)) throw badEdit(`${where}: step ${index} is a ${step.kind}${step.value ? ` with a ${step.value.kind} value` : ""}; only fixed input steps and fixed navigation URLs can become parameters`);
    const placeholder = `{{${op.name}}}`;
    if (!opts.sharedParameters && steps.some((other) => (other.value?.kind === "parameter" || other.value?.kind === "secret-ref") && other.value.placeholder === placeholder)) {
      throw badEdit(`${where}: ${placeholder} is already used by another step; pick a different name`);
    }
    step.value = { kind: "parameter", placeholder };
    if (step.kind === "navigate") delete step.url;
    applied.push({ op: "parameterize", index, kind: step.kind, placeholder });
  });
  if (hasParameterizedNavigation(steps)) {
    for (const step of steps) if (step.kind === "scroll") delete step.url;
  }
  const next: WorkflowRecipe = { ...recipe, status: "draft", steps };
  delete next.dedupeKey;
  delete next.assertions;
  return { recipe: next, applied };
}

function classifyStep(step: WorkflowStep, index: number, op: Extract<DraftEditOp, { op: "classify" }>, where: string, steps: WorkflowStep[], opts: { sharedParameters?: boolean }): AppliedDraftEdit {
  if (step.kind !== "input") throw badEdit(`${where}: step ${index} is a ${step.kind}; only input steps hold a typed value to classify`);
  if (!["fixed", "parameter", "secret", "omit"].includes(op.as)) throw badEdit(`${where}: classify as fixed, parameter, secret or omit`);
  if ((op.as === "fixed" || op.as === "parameter") && isSensitiveStep(step)) throw badEdit(`${where}: step ${index} is a sensitive field; it can only be a secret reference or omitted`);
  if (op.as === "omit") {
    step.value = { kind: "omit" };
    return { op: "classify", index, kind: "input", as: "omit" };
  }
  if (op.as === "fixed") {
    if (step.value?.kind !== "fixed") throw badEdit(`${where}: step ${index} has no captured value to keep as fixed`, "Capture the task again to record a new value.");
    return { op: "classify", index, kind: "input", as: "fixed" };
  }
  const name = op.name ?? panelParameterName(step);
  if (!PARAMETER_NAME.test(name)) throw badEdit(`${where}: name ${JSON.stringify(name)} must be UPPER_SNAKE letters, digits and _ (max 80)`);
  const placeholder = `{{${name}}}`;
  if (!opts.sharedParameters && steps.some((other) => other !== step && (other.value?.kind === "parameter" || other.value?.kind === "secret-ref") && other.value.placeholder === placeholder)) {
    throw badEdit(`${where}: ${placeholder} is already used by another step; pick a different name`);
  }
  step.value = op.as === "parameter" ? { kind: "parameter", placeholder } : { kind: "secret-ref", placeholder };
  return { op: "classify", index, kind: "input", as: op.as, placeholder };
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
