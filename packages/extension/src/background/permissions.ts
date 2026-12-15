// Permission gate (contract §8). The pure engine is policy.ts; this module holds
// the state, runs prompts (D19) and exposes requireSite / requireSensitive.
// Enforced here, in the extension, never in the bridge (D1).
import { TabAgentError, type SessionMeta } from "@tabagent/protocol";
import { broadcast } from "./feed";
import { applySensitiveAnswer, applySiteAnswer, clearSessionGrants, effectiveLevel, originOf, resolve, type Answer, type Level, type PolicyState, type SensitiveCategory, type SessionGrant } from "./policy";
import { CATEGORY_TEXT, PROMPT_TIMEOUT_MS, PromptQueue, type PromptEvent, type PromptInfo, type PromptKind, type PromptOutcome } from "./prompts";
import { getSettings, updateSettings } from "./settings";
import { tabLocks } from "./tabLocks";

export type { Answer, PromptInfo, PromptKind };

const err = (code: string, message: string, hint?: string) => new TabAgentError(code as any, message, hint);

// ---------------------------------------------------------------------------
// Session grants (allow once / deny), persisted in chrome.storage.session (D11)
// ---------------------------------------------------------------------------
let grants: Record<string, Record<string, SessionGrant>> | null = null;

async function loadGrants() {
  if (grants) return grants;
  try {
    grants = ((await chrome.storage.session.get("grants")).grants as typeof grants) ?? {};
  } catch {
    grants = {};
  }
  return grants!;
}

async function saveGrants() {
  await chrome.storage.session.set({ grants: grants ?? {} }).catch(() => {});
}

async function policyState(): Promise<PolicyState> {
  const s = await getSettings();
  return { paused: s.paused, sites: s.sites, denylist: s.denylist, devAllowSensitive: s.devAllowSensitive, yolo: s.yolo, allowGmail: s.allowGmail, grants: await loadGrants() };
}

/** Kill switch / session end: allow-once (and deny) answers go away. */
export async function clearGrants(sessionId?: string) {
  const st = clearSessionGrants({ paused: false, sites: {}, denylist: [], grants: await loadGrants() }, sessionId);
  grants = st.grants;
  await saveGrants();
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------
export const prompts = new PromptQueue({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  newId: () => crypto.randomUUID(),
});

type PromptHook = (ev: PromptEvent) => void;
const hooks = new Set<PromptHook>();
/** index.ts registers delivery (badge, notification, banner, bridge events). */
export function onPrompt(fn: PromptHook) {
  hooks.add(fn);
}
prompts.on((ev) => {
  broadcast({ type: "prompts", prompts: prompts.list() });
  for (const h of hooks) {
    try {
      h(ev);
    } catch {
      /* delivery is best effort */
    }
  }
});

// Calls queued on a tab whose lock holder waits on one of these prompts fail fast (TAB_BUSY).
tabLocks.setApprovals(prompts);

export function pendingPrompts(): PromptInfo[] {
  return prompts.list();
}

export function answerPrompt(id: string, answer: Answer): boolean {
  return prompts.answer(id, answer);
}

export function denyAllPrompts() {
  prompts.dropAll("killed");
}

function outcomeError(outcome: PromptOutcome, what: string, tool: string, origin: string): TabAgentError | null {
  if (outcome === "timeout") {
    return err(
      "PROMPT_TIMEOUT",
      `approval needed in the TabAgent side panel (${tool} on ${origin}): nobody answered the prompt for ${what} within ${Math.round(PROMPT_TIMEOUT_MS / 1000)}s, so it expired`,
      "Tell the user an approval is waiting in the TabAgent side panel; retry once they say they will answer. Do not retry in a loop.",
    );
  }
  if (outcome === "killed") return err("KILLED", "The user stopped all agents with the TabAgent kill switch", "Ask the user to press Resume in the TabAgent side panel.");
  if (outcome === "deny") return err("PERMISSION_DENIED", `The user denied ${what}`);
  return null;
}

// ---------------------------------------------------------------------------
// Per-command approvals: the router holds a static-category approval while the
// handler runs, so a handler re-checking the same gate doesn't prompt twice.
// ---------------------------------------------------------------------------
const held = new Map<string, number>();
export function holdApproval(sessionId: string, origin: string, category: SensitiveCategory): () => void {
  const k = `${sessionId}|${origin}|${category}`;
  held.set(k, (held.get(k) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (held.get(k) ?? 1) - 1;
    if (n <= 0) held.delete(k);
    else held.set(k, n);
  };
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------
export interface GateRequest {
  meta: SessionMeta | { id: string; label: string; cap: string; sites: string[] };
  url: string;
  level: Level | null;
  sensitive?: SensitiveCategory;
  tool: string;
  summary: string;
  reasons: string[];
  tabId?: number;
  onDecision?: (promptId: string, outcome: PromptOutcome) => void;
  /** Category g only. For signups (#112), "Always" neither skips the prompt nor is stored. */
  auth?: { accountId: string; accountMasked: string; provider: string; signup?: boolean };
  /** The asking command's: aborting it (bridge TIMEOUT, kill) withdraws the prompt and ends the wait. */
  signal?: AbortSignal;
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : err("TIMEOUT", "The command was cancelled while it waited for approval");
}

/** How a request was let through without a prompt, when that is worth auditing (#131). */
export type AllowedVia = "authAuto" | undefined;

/** Resolve -> prompt -> apply answer, until allowed or denied. */
export async function authorize(g: GateRequest): Promise<AllowedVia> {
  const meta = g.meta;
  for (let round = 0; round < 4; round++) {
    throwIfAborted(g.signal);
    const st = await policyState();
    const signup = !!g.auth?.signup;
    // #112 D1: a sign-up has no saved account to be "Always" for, and authAuto never skips it either.
    const localQaSignup = signup && g.tool === "auth.signup" && g.auth?.provider === "local-qa";
    const d = resolve(st, { sessionId: meta.id, cap: (meta.cap as Level) ?? "full", sites: meta.sites ?? [], url: g.url, level: g.level, sensitive: g.sensitive, accountId: signup ? undefined : g.auth?.accountId, signup, localQaSignup });
    if (d.decision === "allow") return d.via;
    if (d.decision === "deny") throw err(d.code, d.message, d.hint);
    if (d.kind === "sensitive" && !signup && held.has(`${meta.id}|${d.origin}|${d.category}`)) return undefined;
    if (d.kind === "site") {
      const { outcome } = prompts.request({ kind: "site", sessionId: meta.id, sessionLabel: meta.label, origin: d.origin, level: d.level, tool: g.tool, summary: g.summary, reasons: d.reason ? [d.reason] : [], tabId: g.tabId }, g.signal);
      const o = await outcome;
      throwIfAborted(g.signal);
      if (o === "once" || o === "always" || o === "deny") {
        const next = applySiteAnswer(st, meta.id, d.origin, d.level, o);
        if (o === "always") await updateSettings({ sites: next.sites });
        else {
          grants = next.grants;
          await saveGrants();
        }
      }
      const e = outcomeError(o, `${d.level} access to ${d.origin}`, g.tool, d.origin);
      if (e) throw e;
      continue;
    }
    // sensitive
    const cat = d.category;
    const kind: PromptKind = cat === "f" ? "attach" : "sensitive";
    const summary = cat === "g" && g.auth && !signup ? `sign in to ${d.origin} as ${g.auth.accountMasked} with ${g.auth.provider}` : g.summary;
    const { promptId, outcome } = prompts.request({ kind, sessionId: meta.id, sessionLabel: meta.label, origin: d.origin, sensitive: { category: cat, description: CATEGORY_TEXT[cat] }, ...(cat === "g" && g.auth ? { auth: g.auth } : {}), tool: g.tool, summary, reasons: g.reasons, tabId: g.tabId }, g.signal);
    const o = await outcome;
    throwIfAborted(g.signal);
    g.onDecision?.(promptId, o);
    if (o === "always" && !signup) {
      const next = applySensitiveAnswer(st, d.origin, cat, o, g.auth?.accountId);
      if (next !== st) await updateSettings({ sites: next.sites });
    }
    const e = outcomeError(o, `this action (${CATEGORY_TEXT[cat].toLowerCase()})`, g.tool, d.origin);
    if (e) throw e;
    return undefined; // once / always: this action may proceed
  }
  throw err("PERMISSION_DENIED", "Permission could not be settled");
}

/** Ensure the session may use `level` on `url`. May prompt the user. */
export async function requireSite(meta: SessionMeta, url: string, level: Level, tool: string, summary: string, opts: { tabId?: number; signal?: AbortSignal } = {}): Promise<void> {
  await authorize({ meta, url, level, tool, summary, reasons: [], tabId: opts.tabId, signal: opts.signal });
}

/**
 * #248 (multi-profile MP3a): may this session move into this Chrome profile from `fromName`? Asked in this
 * profile's panel every time (Deny / Allow once); YOLO here lets it through without a prompt. Throws
 * PERMISSION_DENIED, PROMPT_TIMEOUT or KILLED; resolves with who approved it.
 */
export async function requireSwitch(meta: SessionMeta | GateRequest["meta"], fromName: string, toName: string): Promise<"owner" | "yolo"> {
  let asked = false;
  await authorize({
    meta,
    url: "",
    level: null,
    sensitive: "s",
    tool: "browsers",
    summary: `move from "${fromName}" to "${toName}"`,
    reasons: [`It leaves "${fromName}" and acts with the accounts signed in here`],
    onDecision: () => (asked = true),
  });
  return asked ? "owner" : "yolo";
}

const CATS = new Set(["a", "b", "c", "d", "e", "f", "g", "p", "r", "s"]);

export interface SensitiveOpts {
  tabId?: number;
  /** Category g: the account (masked for display) and provider; `signup` for auth.signup (#112). */
  auth?: { accountId: string; accountMasked: string; provider: string; signup?: boolean };
  /** The asking command's signal (see GateRequest.signal). */
  signal?: AbortSignal;
}

/**
 * Sensitive gate (D18). New signature: (meta, url, category, tool, summary, reasons).
 * The spike's (meta, url, tool, summary, reasons, kind?) form is still accepted.
 */
export function requireSensitive(meta: SessionMeta, url: string, category: SensitiveCategory, tool: string, summary: string, reasons: string[], opts?: SensitiveOpts): Promise<AllowedVia>;
/** @deprecated legacy spike signature */
export function requireSensitive(meta: SessionMeta, url: string, tool: string, summary: string, reasons: string[], kind?: PromptKind): Promise<AllowedVia>;
export async function requireSensitive(meta: SessionMeta, url: string, a: string, b: string, c: string | string[], d?: string[] | PromptKind, opts?: SensitiveOpts): Promise<AllowedVia> {
  let category: SensitiveCategory;
  let tool: string;
  let summary: string;
  let reasons: string[];
  if (CATS.has(a)) {
    category = a as SensitiveCategory;
    tool = b;
    summary = c as string;
    reasons = (d as string[]) ?? [];
  } else {
    tool = a;
    summary = b;
    reasons = (c as string[]) ?? [];
    category = d === "attach" ? "f" : legacyCategory(tool, reasons);
  }
  if (category === "g" && !opts?.auth) throw err("BAD_REQUEST", "Sign-in confirmation needs the account");
  return authorize({ meta, url, level: null, sensitive: category, tool, summary, reasons, tabId: opts?.tabId, auth: opts?.auth, signal: opts?.signal });
}

function legacyCategory(tool: string, reasons: string[]): SensitiveCategory {
  const stat: Record<string, SensitiveCategory> = { "js.eval": "c", "nav.wait": "c", "cookies.get": "d", "storage.get": "d", "network.get": "d", "act.upload": "e", "downloads.read": "e", "downloads.start": "e", "site.clear_data": "b", tabs: "f" };
  if (stat[tool]) return stat[tool];
  if (reasons.some((r) => /password|card|ssn|bank account|form with/i.test(r))) return "a";
  return "b";
}

/** Effective level for display (session.permissions + legacy callers). */
export async function effectivePolicy(url: string, meta?: { id: string; cap: string; sites: string[] }): Promise<{ origin: string | null; policy: string; source: string }> {
  const st = await policyState();
  const e = effectiveLevel(st, { sessionId: meta?.id ?? "", cap: (meta?.cap as Level) ?? "full", sites: meta?.sites ?? [], url });
  return { origin: e.origin, policy: e.level, source: e.source };
}

export async function preapprovalsFor(url: string) {
  const o = originOf(url);
  const s = await getSettings();
  return (o && s.sites[o]?.preapproved) || {};
}
