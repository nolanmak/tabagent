// Command router (#3). Every command goes:
//   validate -> paused check -> resolve tab -> authorize (D17 chokepoint) -> handler -> envelope + audit.
// Chrome-free: all effects are injected so the router is unit-testable.
import { redactUrls, redactUrlSecrets } from "@tabagent/protocol";
import { buildAudit, liftSide, MASK, outcomeFor, redactPolicyReason, type AuditRecord, type RedactOpts } from "./audit";
import { normalizeNavUrl, requirementsFor, type Requirements, type ToolLike } from "./authorize";
import { originOf, type Level, type SensitiveCategory } from "./policy";
import { describeModeChange, modeChangeWarnings } from "../pure/modeChange";
import { describeSiteChange } from "../pure/siteChange";
import { displayHost, displayName } from "../pure/dlstart";
import { siteLabel } from "../pure/siteclear";
import { validateDenylistChanges, type DenylistChange, type DenylistReview } from "../pure/denylistChange";
import type { PromptOutcome } from "./prompts";

/** What the agent gets instead of a result that carried a typed secret (DA1). */
const WITHHELD: ErrorJson = {
  code: "PERMISSION_DENIED",
  message: "The result was withheld because it contained a credential TabAgent typed for sign-in (DA1)",
  hint: "Read something narrower, or use another tab.",
};

export interface SessionMetaLike {
  id: string;
  label: string;
  cap: Level;
  sites: string[];
}

export interface CommandLike {
  type: "command";
  id: string;
  session: SessionMetaLike;
  tool: string;
  params: unknown;
  taskId?: string | null;
}

export interface ErrorJson {
  code: string;
  message: string;
  hint?: string;
  untrusted?: boolean;
}

export interface Envelope {
  type: "result";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: ErrorJson;
  snapshotDiff?: string;
  navigation?: { url: string; title: string; kind: string };
  dialogs?: { type: string; message: string; defaultPrompt?: string }[];
  downloads?: { id: number; filename: string; state: string }[];
  audit: AuditRecord;
}

export interface AuthorizeRequest {
  meta: SessionMetaLike;
  tool: string;
  action?: string;
  url: string;
  level: Level | null;
  sensitive?: SensitiveCategory;
  tabId?: number;
  summary: string;
  reasons: string[];
  onDecision?: (promptId: string, outcome: PromptOutcome) => void;
  /** Aborted when the command is cancelled (bridge TIMEOUT) or killed: a pending prompt is withdrawn. */
  signal?: AbortSignal;
}

export interface FeedEvent {
  id: number;
  ts: number;
  sessionId: string;
  label: string;
  tool: string;
  action?: string;
  origin: string | null;
  params: unknown;
  status: "running" | "ok" | "error" | "denied";
  errorCode?: string;
  ms?: number;
  resultSummary?: { bytes: number; sha256: string };
}

export interface RouterDeps<S = unknown> {
  getTool(name: string): (ToolLike & { params?: unknown }) | undefined;
  /** Throws a BAD_REQUEST error on invalid params; returns parsed params. */
  validate(tool: ToolLike, params: unknown): Record<string, unknown>;
  isPaused(): boolean | Promise<boolean>;
  getSession(meta: SessionMetaLike, taskId?: string | null): Promise<S>;
  finishTaskTabs?(sessionId: string, taskId: string, mode: "finished" | "keep" | "all"): Promise<{ closedTabs: number; keptTabs: number[] }>;
  /** Session tab for this command; throws NOT_FOUND / TAB_BUSY. */
  resolveTab(session: S, tabId: number | undefined): Promise<number>;
  tabUrl(tabId: number): Promise<string>;
  /** tabs attach target (no tabId = active tab of last-focused window). Throws TAB_BUSY if owned by someone else. */
  attachTarget(meta: SessionMetaLike, tabId: number | undefined): Promise<{ tabId: number; url: string; title: string }>;
  downloadUrl(id: number, sessionId: string): string | undefined;
  authorize(req: AuthorizeRequest): Promise<unknown>;
  /** Mark a static sensitive approval as valid for the duration of this command. */
  holdApproval?(sessionId: string, origin: string, category: SensitiveCategory): () => void;
  handler(name: string): ((ctx: { s: S; meta: SessionMetaLike; p: any; tool: any; tabId?: number; url?: string; cmdId: string; taskId?: string; policySnapshot?: string; denylistReview?: DenylistReview; assertActive: () => void; auditNote: (n: AuditNote) => void; signal: AbortSignal }) => Promise<unknown>) | undefined;
  /**
   * DA1 (review H1): runs before authorize; throws to refuse a credential read on a tab
   * TabAgent typed a secret into. Nothing (YOLO, pre-approval) overrides it.
   */
  guard?(req: { tool: string; sensitive?: SensitiveCategory; tabId?: number; url: string }): void | Promise<void>;
  /** DA1 (review H1): true when serialised output carries a typed secret; the result is withheld. */
  leaks?(text: string): boolean;
  /** Param paths whose values are password/card fields (masked in feed + audit). */
  sensitivePaths?(tool: string, params: Record<string, unknown>, tabId: number | undefined, url: string): Promise<string[]>;
  feed?(e: FeedEvent): void;
  onInflight?(n: number): void;
  /** Optional workflow recorder. It only receives a successful, already-authorized command. */
  captureWorkflowStep?(tabId: number | undefined, tool: string, params: Record<string, unknown>, url: string, sessionId: string): unknown | Promise<unknown>;
  recordWorkflowStep?(captured: unknown, result: unknown): void | Promise<void>;
  /**
   * #171 session recording: runs after every command, before the result is returned, so a recorded frame
   * shows the page the agent's call left behind. Errors are swallowed; it is cut off after RECORD_HOOK_MS.
   */
  afterCommand?(c: { meta: SessionMetaLike; tool: string; action?: string; tabId?: number; outcome: "ok" | "error" | "denied"; errorCode?: string; ms: number }): void | Promise<void>;
  /**
   * Policy tools only: check the request against hard boundaries (throwing refuses it before any
   * prompt) and snapshot the state the prompt is shown against, so a stale approval is rejected.
   */
  policySnapshot?(tool: string, params: Record<string, unknown>): Promise<string | DenylistReview | undefined>;
  /**
   * session.kill_all (#106): engage the kill switch. Stopping can only make things safer, so it runs
   * with no session, no prompt and no token-cap check, and answers even when already paused. There is
   * deliberately no resume counterpart: resuming is panel-only.
   */
  killAll?(meta: SessionMetaLike): Promise<{ status: "killed"; alreadyPaused: boolean }>;
  now?(): number;
}

/** Facts a handler adds to its command's audit record: a sign-in allowed by authAuto (#131). */
export interface AuditNote {
  authAuto?: true;
  /** Resolved values merged into the audited params, e.g. the site site.clear_data cleared (#249). */
  params?: Record<string, unknown>;
}

/** Error helper that works with any TabAgentError shape. */
export class RouterError extends Error {
  constructor(
    public code: string,
    message: string,
    public hint?: string,
  ) {
    super(message);
  }
  toJSON(): ErrorJson {
    return { code: this.code, message: this.message, ...(this.hint ? { hint: this.hint } : {}) };
  }
}

function toErrorJson(e: unknown, tool: string): ErrorJson {
  const any = e as { code?: unknown; message?: unknown; toJSON?: () => ErrorJson };
  if (any && typeof any === "object" && typeof any.code === "string" && typeof any.toJSON === "function") {
    const j = any.toJSON();
    return { ...j };
  }
  const msg = String((any as Error)?.message ?? e ?? "")
    .split("\n")[0]
    .slice(0, 300);
  return { code: "INTERNAL", message: `Internal error in ${tool}${msg ? `: ${msg}` : ""}` };
}

function summaryFor(tool: string, p: Record<string, unknown>, attach?: { title: string }, url = ""): string {
  switch (tool) {
    case "nav.goto":
      return `open ${redactUrlSecrets(String(p.url))}`;
    case "js.eval":
      return `run JavaScript: ${String(p.expression ?? "").slice(0, 120)}`;
    case "nav.wait":
      return `wait for a JavaScript condition: ${String(p.value ?? "").slice(0, 120)}`;
    case "cookies.get":
      return "read cookies";
    case "storage.get":
      return `read ${p.kind ?? "web"}Storage`;
    case "network.get":
      return "read a network request body and headers";
    case "act.upload":
      return `upload ${Array.isArray(p.paths) ? p.paths.length : 0} local file(s)`;
    case "downloads.read":
      return "read a downloaded file";
    case "downloads.start":
      return `download ${displayName(p, url)} from ${displayHost(p, url)}`;
    case "site.clear_data":
      return `clear cookies and site data for ${siteLabel(url)}: you'll be signed out there`;
    case "tabs":
      if (p.action === "attach") return `take over your tab "${redactUrlSecrets(attach?.title ?? "").slice(0, 60)}"`;
      return `tabs ${p.action}`;
    case "policy.denylist_change":
      return `change denylist: ${(p.changes as DenylistChange[]).map(({ op, glob }) => `${op} ${glob}`).join(", ")}`;
    case "policy.site_change":
      return describeSiteChange(p);
    case "policy.mode_change":
      return describeModeChange(p);
    default:
      return tool;
  }
}

const REASONS: Record<string, string> = {
  c: "Runs code in the page with access to its data",
  d: "Can include session credentials",
  e: "Moves a local file between your computer and the page",
  f: "Adopting a tab you opened gives the agent your page and its sign-ins",
  p: "Changes which sites every agent is blocked from using",
};
/** Category p covers two tools; the per-site one gets its own reason line. */
const TOOL_REASONS: Record<string, string> = {
  "policy.site_change": "Changes what every agent may do on this site, including signing in",
  "downloads.start": "Saves a file from the site, using your sign-in, to your Downloads folder",
};
/** Reason lines that name the site being acted on. */
const URL_REASONS: Record<string, (url: string) => string> = {
  "site.clear_data": (url) => `Deletes cookies and storage for ${siteLabel(url)} and its subdomains`,
};
const POLICY_TOOLS = new Set(["policy.denylist_change", "policy.site_change", "policy.mode_change"]);
const DENYLIST_DECISIONS = {
  once: "approve_once",
  deny: "denied",
  timeout: "expired",
  killed: "killed",
  always: "not_asked",
} as const satisfies Record<PromptOutcome, string>;

/** The reason lines a prompt shows; policy.mode_change spells out what each mode being turned on allows. */
function reasonsFor(tool: string, sensitive: SensitiveCategory | undefined, p: Record<string, unknown>, url = ""): string[] {
  if (!sensitive) return [];
  if (URL_REASONS[tool]) return [URL_REASONS[tool](url)];
  if (tool === "policy.denylist_change") {
    const changes = p.changes as DenylistChange[];
    const globs = (op: DenylistChange["op"]) => changes.filter((change) => change.op === op).map(({ glob }) => glob).join(", ") || "none";
    return [
      `Before (affected entries): ${globs("remove")}`,
      `After (affected entries): ${globs("add")}`,
      `Reason: ${p.reason}`,
      REASONS.p,
    ];
  }
  if (tool === "policy.mode_change") return modeChangeWarnings(p);
  const r = TOOL_REASONS[tool] ?? REASONS[sensitive];
  return r ? [r] : [];
}

/** The longest a recording hook may hold up a command's result. */
export const RECORD_HOOK_MS = 4_000;

/** Params that carry text typed into the page; masked when their fields' sensitivity is unknown. */
export function typedValuePaths(tool: string): string[] {
  if (tool === "act.type") return ["text"];
  if (tool === "act.fill") return ["value"];
  if (tool === "form.fill") return ["fields"];
  return [];
}

export function createRouter<S>(deps: RouterDeps<S>) {
  let seq = 0;
  const inflight = new Map<string, (e: RouterError) => void>();
  const now = deps.now ?? Date.now;

  function setInflight() {
    deps.onInflight?.(inflight.size);
  }

  async function handle(cmd: CommandLike): Promise<Envelope> {
    const started = now();
    const feedId = ++seq;
    let toolName = cmd.tool;
    let action: string | undefined;
    let origin: string | null = null;
    let params: Record<string, unknown> = (cmd.params ?? {}) as Record<string, unknown>;
    let isDenylistChange = false;
    let denylistAuditParams: Record<string, unknown> = {};
    let decision: { promptId: string; outcome: PromptOutcome } | undefined;
    const redact: RedactOpts = {};
    /** #171: the tab this command ran on, for the recording hook. */
    let cmdTab: number | undefined;
    const note: AuditNote = {};
    const auditNote = (n: AuditNote) => {
      if (n.authAuto) note.authAuto = true;
      if (n.params) note.params = { ...note.params, ...n.params };
    };
    const feedBase = () => ({ id: feedId, ts: started, sessionId: cmd.session.id, label: cmd.session.label, tool: toolName, action, origin });
    let release: (() => void) | undefined;
    let abortReject: ((e: RouterError) => void) | undefined;
    const aborted = new Promise<never>((_, rej) => (abortReject = rej));
    aborted.catch(() => {});
    let abortError: RouterError | undefined;
    const assertActive = () => { if (abortError) throw abortError; };
    // Handed to authorize() and the handler: aborting it withdraws this command's approval prompt and
    // frees (or leaves the queue for) its tab lock, so a stuck command cannot hold the tab.
    const ac = new AbortController();
    inflight.set(cmd.id, (e) => {
      abortError = e;
      abortReject!(e);
      ac.abort(e);
    });
    setInflight();

    const finish = async (ok: boolean, result: unknown, err?: ErrorJson): Promise<Envelope> => {
      let { result: clean, side } = ok ? liftSide(result) : { result: undefined as unknown, side: {} };
      // DA1 (review H1): no result or error may carry a credential TabAgent typed.
      if (deps.leaks?.(JSON.stringify({ clean, side, err }) ?? "")) {
        ok = false;
        clean = undefined;
        side = {};
        err = { ...WITHHELD };
      }
      clean = redactUrls(clean);
      side = redactUrls(side);
      err = redactUrls(err);
      const ms = now() - started;
      const { params: noteParams, ...noteRest } = note;
      const audited = isDenylistChange ? denylistAuditParams : noteParams ? { ...params, ...noteParams } : params;
      const audit = await buildAudit({ tool: toolName, action, origin, params: audited, outcome: ok ? "ok" : outcomeFor(err?.code), errorCode: err?.code, result: clean, redact, ...noteRest, durationMs: ms });
      if (isDenylistChange) {
        audit.denylistChange = {
          requestId: cmd.id,
          ...(decision ? { promptId: decision.promptId } : {}),
          decision: decision ? DENYLIST_DECISIONS[decision.outcome] : err?.code === "KILLED" ? "killed" : "not_asked",
          persistedApproval: false,
        };
      }
      deps.feed?.({ ...feedBase(), params: audit.params, status: ok ? "ok" : audit.outcome === "denied" ? "denied" : "error", errorCode: err?.code, ms, resultSummary: audit.resultSummary });
      if (deps.afterCommand && toolName !== "task.end") {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const hook = Promise.resolve()
          .then(() => deps.afterCommand!({ meta: cmd.session, tool: toolName, ...(action ? { action } : {}), ...(cmdTab != null ? { tabId: cmdTab } : {}), outcome: audit.outcome, ...(err?.code ? { errorCode: err.code } : {}), ms }))
          .catch(() => {});
        await Promise.race([hook, new Promise<void>((r) => (timer = setTimeout(r, RECORD_HOOK_MS)))]);
        clearTimeout(timer);
      }
      const env: Envelope = { type: "result", id: cmd.id, ok, ...(ok ? { result: clean } : { error: err }), ...side, audit };
      return env;
    };

    try {
      const tool = deps.getTool(cmd.tool);
      if (!tool) throw new RouterError("BAD_REQUEST", `Unknown tool "${cmd.tool}"`, "tools/list shows the available tools.");
      toolName = tool.name;
      isDenylistChange = toolName === "policy.denylist_change";
      params = deps.validate(tool, cmd.params);
      if (isDenylistChange) {
        redact.maxString = 500;
        const reason = String(params.reason);
        denylistAuditParams = { reason: deps.leaks?.(reason) ? MASK : redactPolicyReason(reason) };
        try {
          params = { changes: validateDenylistChanges(params.changes as DenylistChange[]), reason };
        } catch {
          throw new RouterError("BAD_REQUEST", "Use exact hostname globs such as example.com or *.example.com.");
        }
        denylistAuditParams.changes = params.changes;
      }
      if (tool.name === "tabs") action = String(params.action);
      if (tool.name === "session.kill_all") {
        if (!deps.killAll) throw new RouterError("UNSUPPORTED", "This extension version has no session.kill_all; use the kill switch in the side panel");
        // Not in flight: the kill aborts every in-flight command, and this one must still answer.
        inflight.delete(cmd.id);
        setInflight();
        return await finish(true, await deps.killAll(cmd.session));
      }
      const paused = await deps.isPaused();
      if (tool.name === "task.end" && cmd.taskId && deps.finishTaskTabs) {
        // A task that did not succeed leaves its tabs for the user to look at, unless the agent says otherwise.
        const keep = paused || (params.keepTabs ?? params.outcome !== "success") === true;
        const mode = keep ? "keep" : params.keepTabs === false ? "all" : "finished";
        return await finish(true, await deps.finishTaskTabs(cmd.session.id, cmd.taskId, mode));
      }
      if (paused) throw new RouterError("KILLED", "The user stopped all agents with the TabAgent kill switch", "Ask the user to press Resume in the TabAgent side panel.");

      const req: Requirements = requirementsFor(tool, params);
      const session = await deps.getSession(cmd.session, cmd.taskId);
      const run = async () => {
        let tabId: number | undefined;
        let url = "";
        let attach: { tabId: number; url: string; title: string } | undefined;
        if (req.needsTab || (req.tabOptional && params.tabId != null)) {
          tabId = await deps.resolveTab(session, params.tabId as number | undefined);
          if ("tabId" in ((tool as any).params?.shape ?? { tabId: 1 })) params.tabId = tabId;
          url = await deps.tabUrl(tabId);
        }
        switch (req.urlSource) {
          case "param":
            url = tool.name === "nav.goto" ? normalizeNavUrl(String(params.url ?? "")) : String(params.url ?? "");
            break;
          case "tab-or-param":
            // site.clear_data takes a bare host or origin too (#249), read as https like nav.goto.
            if (params.url) url = tool.name === "site.clear_data" ? normalizeNavUrl(String(params.url)) : String(params.url);
            break;
          case "download":
            url = deps.downloadUrl(Number(params.id), cmd.session.id) ?? "";
            break;
          case "attach-target":
            attach = await deps.attachTarget(cmd.session, params.tabId as number | undefined);
            tabId = attach.tabId;
            params.tabId = attach.tabId;
            url = attach.url;
            break;
        }
        origin = url ? originOf(url) : null;
        cmdTab = tabId;
        await deps.guard?.({ tool: tool.name, sensitive: req.sensitive, tabId, url });
        const review = POLICY_TOOLS.has(tool.name) ? await deps.policySnapshot?.(tool.name, params) : undefined;
        const policySnapshot = typeof review === "string" ? review : undefined;
        const denylistReview = typeof review === "object" ? review : undefined;
        if (isDenylistChange) {
          if (!denylistReview) throw new RouterError("UNSUPPORTED", "This extension cannot review denylist changes");
          params = { ...params, changes: denylistReview.changes };
          denylistAuditParams.changes = denylistReview.changes;
          if (!denylistReview.changes.length) throw new RouterError("BAD_REQUEST", "Nothing to change in the denylist");
        }
        assertActive();
        // The D17 chokepoint: exactly one authorize() per command, before any handler.
        // authorize() asks about the site first and the sensitive category second.
        await deps.authorize({
          meta: cmd.session, tool: tool.name, action, url, level: req.level, sensitive: req.sensitive, tabId,
          summary: summaryFor(tool.name, params, attach, url),
          reasons: reasonsFor(tool.name, req.sensitive, params, url),
          ...(isDenylistChange ? { onDecision: (promptId, outcome) => { decision = { promptId, outcome }; } } : {}),
          signal: ac.signal,
        });
        if (isDenylistChange && decision?.outcome !== "once") throw new RouterError("PERMISSION_DENIED", "The exact denylist change requires extension approval");
        // nav.goto resolves its tab inside the handler, so look up the session's current tab here
        // for capture only. No tab yet means nothing can be capturing; the handler still runs.
        let captureTab = tabId;
        if (captureTab == null && tool.name === "nav.goto" && deps.captureWorkflowStep) captureTab = await deps.resolveTab(session, params.tabId as number | undefined).catch(() => undefined);
        const captured = await deps.captureWorkflowStep?.(captureTab, tool.name, params, url, cmd.session.id);
        if (req.sensitive && deps.holdApproval && origin) release = deps.holdApproval(cmd.session.id, origin, req.sensitive);
        if (deps.sensitivePaths) {
          try {
            redact.sensitivePaths = await deps.sensitivePaths(tool.name, params, tabId, url);
          } catch {
            // Fail closed: if we cannot tell whether the target is a password/MFA/card field, mask
            // every value this command types rather than audit it in the clear.
            redact.sensitivePaths = typedValuePaths(tool.name);
          }
        }
        deps.feed?.({ ...feedBase(), params: (await buildAudit({ tool: tool.name, action, origin, params: isDenylistChange ? denylistAuditParams : params, outcome: "ok", redact })).params, status: "running" });
        const h = deps.handler(tool.name);
        if (!h) throw new RouterError("UNSUPPORTED", `No handler for ${tool.name} in this extension version`);
        assertActive();
        const result = await h({ s: session, meta: cmd.session, p: params, tool, tabId, url, cmdId: cmd.id, taskId: cmd.taskId ?? undefined, policySnapshot, denylistReview, assertActive, auditNote, signal: ac.signal });
        await deps.recordWorkflowStep?.(captured, result);
        // nav.goto and tabs new find or open their tab inside the handler.
        if (deps.afterCommand && (tool.name === "tabs" || tool.name.startsWith("nav."))) {
          const fromResult = (result as { tabId?: unknown } | null)?.tabId;
          cmdTab = typeof fromResult === "number" ? fromResult : (cmdTab ?? captureTab ?? (await deps.resolveTab(session, undefined).catch(() => undefined)));
          if (tool.name === "tabs" && action === "close") cmdTab = undefined;
        }
        return result;
      };
      const result = await Promise.race([run(), aborted]);
      return await finish(true, result);
    } catch (e) {
      return await finish(false, undefined, toErrorJson(e, toolName));
    } finally {
      release?.();
      inflight.delete(cmd.id);
      setInflight();
    }
  }

  /** Kill switch: every in-flight command resolves KILLED now. */
  function abortAll(message = "The user stopped all agents with the TabAgent kill switch") {
    for (const rej of inflight.values()) rej(new RouterError("KILLED", message, "Ask the user to press Resume in the TabAgent side panel."));
  }

  /**
   * The bridge stopped waiting for this command (command.cancel after its TIMEOUT). End it now with
   * TIMEOUT so its prompt is withdrawn and its tab lock released. False when it is not in flight.
   */
  function cancel(id: string, reason?: string): boolean {
    const abort = inflight.get(id);
    if (!abort) return false;
    abort(new RouterError("TIMEOUT", reason ? `${reason}; the extension stopped it` : "The bridge stopped waiting for this command; the extension stopped it", "If it waited on an approval, tell the user to answer in the TabAgent side panel, then retry."));
    return true;
  }

  return { handle, abortAll, cancel, inflightCount: () => inflight.size };
}
