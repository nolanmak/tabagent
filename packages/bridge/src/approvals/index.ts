// #108: bridge side of answering prompts outside the side panel.
//
//   extension --prompts.sync--> PendingPrompts (a view; the extension decides)
//   tabagent approve --POST /v1/approvals/answer--> presence check (Touch ID) --> submit() --prompt.answer--> extension
//   phone page (tailnet, one-time link + cookie) --POST /approve/<id>/answer--> submit() --prompt.answer--> extension
//   paired phone (stage 0a, https://<tailnet name>/approve) --passkey over a single-use nonce--> submit() --> extension
//
// submit() is the only code that sends `prompt.answer`, and it requires a proof: a verified presence
// challenge (CLI), the cookie of a claimed phone link (which itself was handed out only after a presence
// check or a click in the side panel), or a paired phone's passkey assertion over a nonce bound to the prompt
// and answer (the phone was paired only after the pair-phone presence check). The extension applies the
// answer through the same queue as a panel click, so the first answer wins and a late one never executes.
import { randomUUID } from "node:crypto";
import {
  answerLabel,
  ApprovalsLinkRequestSchema,
  HANDOFF_TIMEOUT_MIN_MAX,
  PROMPT_ANSWERS,
  PromptAnswerResultSchema,
  PromptsSyncSchema,
  type AnswerOutcome,
  type ApprovalChannel,
  type ErrorCode,
  type MirroredPrompt,
  type OutsideChannel,
  type PromptAnswer,
} from "@tabagent/protocol";
import { readHandoffConfig, type HandoffConfig } from "../handoff/config";
import { HandoffRegistry, type HandoffEntry } from "../handoff/registry";
import { DEFAULT_SOURCE, PendingPrompts } from "./mirror";
import { notifyPayload, notifyText, postNotify as realPostNotify } from "./notify";
import { NONCE_MAX_MS, PairedPhones, type PairState, type PairedPhonesOpts, type VerifyFail } from "./paired";
import { tailscaleServeCommand, validatePhoneName, type PairedPhone } from "./phones";
import { PresenceGate, type PresenceProvider, type PresencePurpose } from "./presence";

export type ApproveOutcome = AnswerOutcome | "presence_failed" | "presence_unavailable" | "busy" | "no_extension" | "bad_request";

export interface ApproveResult {
  ok: boolean;
  outcome: ApproveOutcome;
  channel?: OutsideChannel;
  by?: ApprovalChannel;
  error?: { code: ErrorCode; message: string; hint?: string };
}

/**
 * The proof submit() checks itself. "passkey" carries the paired phone's credential id and its assertion over
 * a nonce from passkeyChallenge(); submit() uses the nonce up and verifies the assertion before anything else.
 */
export type SubmitProof =
  | { kind: "local"; challengeId: string; mac: string }
  | { kind: "phone"; linkId: string; cookie: string }
  | { kind: "passkey"; credentialId: string; assertion: unknown };

export interface RemoteHost {
  /** Bind (or reuse) the tailnet listener. */
  ensure(): Promise<{ ip: string; port: number }>;
  /** Close it if nothing (handoff or approval link) is live any more. */
  release(): void;
}

export interface ApprovalsOpts {
  presence: PresenceProvider;
  /** Send to the current extension socket; false when none is connected. */
  /** Multi-profile: `source` is the browser that owns the prompt (DEFAULT_SOURCE with a single browser). */
  sendToExt: (m: unknown, source: string) => boolean;
  audit: { event(event: string, data: Record<string, unknown>): void };
  remote: RemoteHost;
  config?: () => HandoffConfig;
  now?: () => number;
  log?: (m: string) => void;
  answerTimeoutMs?: number;
  /** After a cancelled or failed presence check, further checks are refused this long (dialog spam). */
  cooldownMs?: number;
  presenceTimeoutMs?: number;
  /** Stage 0a: paired-phone state (tests inject a clock or config). */
  phones?: PairedPhonesOpts;
  /** Stage 0a: bind or close the approvals page listener to match the paired phones and live pairing URLs. */
  syncPublic?: () => Promise<void>;
  /** Stage 0a: the kill switch, for the page's Stop button. */
  kill?: () => Promise<{ ok: boolean; alreadyPaused?: boolean; error?: { code: string; message: string } }>;
  /** Stage 0a: the Discord post (tests capture it). */
  postNotify?: (url: string, body: unknown) => Promise<void>;
}

export const PHONE_LINK_DEFAULT_MIN = 60;
const NOTIFIED_KEEP_MS = 30 * 60_000;
const SERVE_HINT = (port?: number) => `Set it with \`tabagent config approvals.publicName <machine>.<tailnet>.ts.net\` (this machine's Tailscale HTTPS name), then run \`${tailscaleServeCommand(port)}\`.`;
const NO_PAIR_PRESENCE =
  "Pairing a phone needs a presence check on this machine (Touch ID or the login password, macOS only). This machine has no presence provider, and pairing from a “Pair a phone” button in the side panel (stage 0b) is not built yet.";
const PANEL_HINT = "Answer in the TabAgent side panel, or open a phone approval link from the side panel (Settings → Phone link for approvals).";

export class ApprovalsBridge {
  readonly prompts: PendingPrompts;
  readonly gate: PresenceGate;
  readonly links: HandoffRegistry;
  /** Stage 0a: pairing URLs, nonces and page sessions (phones themselves are in config.json). */
  readonly paired: PairedPhones;
  private notified = new Map<string, number>();
  private waits = new Map<string, { resolve: (r: ApproveResult) => void; timer: ReturnType<typeof setTimeout>; source: string }>();
  private presenceBusy = false;
  private cooldownUntil = 0;
  private now: () => number;
  private config: () => HandoffConfig;

  constructor(private o: ApprovalsOpts) {
    this.now = o.now ?? Date.now;
    this.config = o.config ?? (() => readHandoffConfig());
    this.prompts = new PendingPrompts(this.now);
    this.paired = new PairedPhones({ now: this.now, ...o.phones });
    this.gate = new PresenceGate({ now: this.now });
    this.links = new HandoffRegistry({
      now: this.now,
      // A link is only good while the user keeps outside approvals on in the side panel.
      alive: () => this.prompts.enabled,
      onRevoke: (e) => this.auditLink("approval.phone.revoke", e),
      onChange: (n) => {
        if (n === 0) o.remote.release();
      },
    });
  }

  get presenceKind() {
    return this.o.presence.kind;
  }

  // -------------------------------------------------------------------------
  // Extension -> bridge
  // -------------------------------------------------------------------------
  /** True when the message was an approvals message. Only the current paired extension socket counts. */
  onExtMessage(msg: unknown, isCurrent: boolean | string, reply: (m: unknown) => void): boolean {
    // Multi-profile: a string names the browser (prompt source); true is the single-browser default.
    const source = typeof isCurrent === "string" ? isCurrent : DEFAULT_SOURCE;
    const m = msg as { type?: string; event?: unknown; data?: { kind?: unknown } } | null;
    if (m?.type === "event" && (m.event === "killed" || m.event === "kill" || m.data?.kind === "kill")) {
      this.links.revokeAll();
      return false;
    }
    switch (m?.type) {
      case "prompts.sync": {
        const p = PromptsSyncSchema.safeParse(msg);
        if (!isCurrent || !p.success) return true;
        const { added } = this.prompts.sync(p.data, source);
        if (!p.data.enabled) this.links.revokeAll();
        if (added.length) this.notifyNew(added);
        return true;
      }
      case "prompt.answer.result": {
        const p = PromptAnswerResultSchema.safeParse(msg);
        if (!isCurrent || !p.success) return true;
        const w = this.waits.get(p.data.id);
        if (!w || w.source !== source) return true;
        this.waits.delete(p.data.id);
        clearTimeout(w.timer);
        w.resolve({ ok: p.data.ok, outcome: p.data.outcome, ...(p.data.by ? { by: p.data.by } : {}) });
        return true;
      }
      case "approvals.link": {
        const p = ApprovalsLinkRequestSchema.safeParse(msg);
        if (!isCurrent || !p.success) return true;
        // A click in the side panel (only extension pages can ask) is the presence proof for this link.
        void this.mintLink("panel", PHONE_LINK_DEFAULT_MIN).then((r) => reply({ type: "approvals.link.result", id: p.data.id, ...r }));
        return true;
      }
    }
    return false;
  }

  /**
   * An extension socket closed or went silent. Multi-profile: only that browser's prompts and waits end;
   * without a source, all of them (shutdown).
   */
  onExtGone(source?: string) {
    this.prompts.clear(source);
    for (const [id, w] of this.waits) {
      if (source !== undefined && w.source !== source) continue;
      clearTimeout(w.timer);
      this.waits.delete(id);
      w.resolve({ ok: false, outcome: "no_extension", error: { code: "NO_EXTENSION", message: "The TabAgent extension disconnected before it answered" } });
    }
  }

  stop() {
    this.links.revokeAll();
    this.paired.clear();
    this.onExtGone();
  }

  // -------------------------------------------------------------------------
  // Presence
  // -------------------------------------------------------------------------
  private async withPresence(purpose: PresencePurpose, binding: string, reason: string): Promise<{ ok: true; challengeId: string; mac: string } | { ok: false; result: ApproveResult }> {
    if (this.presenceBusy) return { ok: false, result: { ok: false, outcome: "busy", error: { code: "BAD_REQUEST", message: "Another approval is waiting for Touch ID or your password" } } };
    if (this.now() < this.cooldownUntil) return { ok: false, result: { ok: false, outcome: "busy", error: { code: "BAD_REQUEST", message: `The last presence check was not confirmed; wait ${Math.ceil((this.cooldownUntil - this.now()) / 1000)}s and try again` } } };
    this.presenceBusy = true;
    try {
      const c = this.gate.issue(purpose, binding);
      const r = await this.o.presence.prove({ reason, message: c.message, key: c.key, timeoutMs: this.o.presenceTimeoutMs ?? 60_000 });
      if (!r.ok) {
        this.audit("approval.presence", { purpose, outcome: r.error, provider: this.o.presence.kind });
        if (r.error === "unavailable") return { ok: false, result: { ok: false, outcome: "presence_unavailable", error: { code: "UNSUPPORTED", message: r.detail ?? "Presence cannot be checked on this machine", hint: PANEL_HINT } } };
        this.cooldownUntil = this.now() + (this.o.cooldownMs ?? 10_000);
        return { ok: false, result: presenceFailed(r.error === "timeout" ? "Touch ID or password was not confirmed in time" : "Touch ID or password was not confirmed") };
      }
      this.audit("approval.presence", { purpose, outcome: "ok", provider: this.o.presence.kind });
      return { ok: true, challengeId: c.challengeId, mac: r.mac };
    } finally {
      this.presenceBusy = false;
    }
  }

  // -------------------------------------------------------------------------
  // CLI: GET /v1/approvals, POST /v1/approvals/answer, POST /v1/approvals/phone
  // -------------------------------------------------------------------------
  view() {
    return { enabled: this.prompts.enabled, presence: this.o.presence.kind, prompts: this.prompts.list() };
  }

  /** Checks that need no presence, so a doomed request never pops a dialog. */
  private precheck(promptId: unknown, answer: unknown): { ok: true; prompt: MirroredPrompt; answer: PromptAnswer } | { ok: false; result: ApproveResult } {
    if (typeof promptId !== "string" || !promptId || typeof answer !== "string" || !(PROMPT_ANSWERS as readonly string[]).includes(answer)) {
      return { ok: false, result: { ok: false, outcome: "bad_request", error: { code: "BAD_REQUEST", message: "Expected {promptId, answer: once|always|deny}" } } };
    }
    if (!this.prompts.enabled) return { ok: false, result: { ok: false, outcome: "disabled", error: { code: "PERMISSION_DENIED", message: "Answering prompts outside the side panel is off", hint: "Turn on “Answer prompts outside this panel” in the TabAgent side panel settings." } } };
    const prompt = this.prompts.get(promptId);
    if (!prompt) {
      if (this.prompts.expired(promptId)) return { ok: false, result: { ok: false, outcome: "expired", error: { code: "PROMPT_TIMEOUT", message: "The prompt timed out; the answer was not applied" } } };
      if (this.prompts.recentlyResolved(promptId)) return { ok: false, result: { ok: false, outcome: "already_answered", error: { code: "BAD_REQUEST", message: "The prompt was already answered or has ended" } } };
      return { ok: false, result: { ok: false, outcome: "not_found", error: { code: "NOT_FOUND", message: "No pending prompt with that id" } } };
    }
    if (!prompt.answers.includes(answer as PromptAnswer)) return { ok: false, result: { ok: false, outcome: "not_offered", error: { code: "BAD_REQUEST", message: `This prompt offers ${prompt.answers.join(", ")}` } } };
    return { ok: true, prompt, answer: answer as PromptAnswer };
  }

  async answerWithPresence(promptId: unknown, answer: unknown): Promise<ApproveResult> {
    const pre = this.precheck(promptId, answer);
    if (!pre.ok) return pre.result;
    const label = answerLabel(pre.answer, pre.prompt.alwaysLabel);
    const reason = clip(`answer a TabAgent prompt with “${label}”: ${pre.prompt.title}`, 180);
    const p = await this.withPresence("answer", binding(pre.prompt.promptId, pre.answer), reason);
    if (!p.ok) return p.result;
    return this.submit(pre.prompt.promptId, pre.answer, { kind: "local", challengeId: p.challengeId, mac: p.mac });
  }

  async phoneLinkWithPresence(ttlMin: unknown): Promise<{ ok: boolean; url?: string; expiresAt?: number; error?: ApproveResult["error"]; outcome?: ApproveOutcome }> {
    const cfg = this.config();
    if (!cfg.remote) return { ok: false, outcome: "bad_request", error: { code: "BAD_REQUEST", message: "The phone page needs remote handoff", hint: "Run `tabagent config handoff.remote on` (Tailscale must be up)." } };
    if (!this.prompts.enabled) return { ok: false, outcome: "disabled", error: { code: "PERMISSION_DENIED", message: "Answering prompts outside the side panel is off", hint: "Turn on “Answer prompts outside this panel” in the TabAgent side panel settings." } };
    const min = clampMin(ttlMin);
    const p = await this.withPresence("phone-link", `phone-link|${min}`, clip(`open a one-time phone page that can answer TabAgent prompts for ${min} minutes`, 180));
    if (!p.ok) return { ok: false, outcome: p.result.outcome, error: p.result.error };
    const v = this.gate.verify({ challengeId: p.challengeId, mac: p.mac }, "phone-link", `phone-link|${min}`);
    if (!v.ok) {
      this.audit("approval.presence", { purpose: "phone-link", outcome: `bad_proof:${v.reason}` });
      return presenceFailed("The presence proof was not valid");
    }
    return this.mintLink("cli-presence", min);
  }

  private async mintLink(source: "panel" | "cli-presence", min: number): Promise<{ ok: boolean; url?: string; expiresAt?: number; error?: ApproveResult["error"] }> {
    const cfg = this.config();
    if (!cfg.remote) return { ok: false, error: { code: "BAD_REQUEST", message: "The phone page needs remote handoff", hint: "Run `tabagent config handoff.remote on` (Tailscale must be up)." } };
    if (!this.prompts.enabled) return { ok: false, error: { code: "PERMISSION_DENIED", message: "Answering prompts outside the side panel is off" } };
    let l: { ip: string; port: number };
    try {
      l = await this.o.remote.ensure();
    } catch (e) {
      this.o.remote.release();
      return { ok: false, error: { code: "UNSUPPORTED", message: `The phone page is unavailable: ${(e as Error).message}` } };
    }
    const c = this.links.create({ commandId: `approvals:${randomUUID()}`, ws: null, origin: "", reason: "approvals", sessionLabel: "", ttlMs: min * 60_000 });
    this.auditLink("approval.phone.link", c.entry, { source, ttlMin: min });
    return { ok: true, url: `http://${l.ip}:${l.port}/approve/${c.entry.id}?t=${c.token}`, expiresAt: c.entry.expiresAt };
  }

  // -------------------------------------------------------------------------
  // The one path to the extension
  // -------------------------------------------------------------------------
  async submit(promptId: string, answer: PromptAnswer, proof: SubmitProof): Promise<ApproveResult> {
    const pre = this.precheck(promptId, answer);
    let channel: OutsideChannel;
    let via: Record<string, unknown> = {};
    let nonce: string | undefined;
    const pr = proof as Partial<SubmitProof> | null | undefined;
    if (pr?.kind === "local") {
      // Checked even when the precheck fails, so a proof is always used up by its first attempt.
      const v = this.gate.verify({ challengeId: (pr as { challengeId?: unknown }).challengeId, mac: (pr as { mac?: unknown }).mac }, "answer", binding(String(promptId), String(answer)));
      if (!v.ok) {
        this.audit("approval.presence", { purpose: "answer", outcome: `bad_proof:${v.reason}` });
        return presenceFailed("The presence proof was not valid");
      }
      channel = "cli-presence";
    } else if (pr?.kind === "phone") {
      const { linkId, cookie } = pr as { linkId?: unknown; cookie?: unknown };
      if (typeof linkId !== "string" || typeof cookie !== "string" || !this.links.checkCookie(linkId, cookie)) return presenceFailed("The phone link is not valid");
      channel = "phone";
    } else if (pr?.kind === "passkey") {
      // Used up and verified even when the precheck fails, so a nonce is always worth one attempt.
      const { credentialId, assertion } = pr as { credentialId?: unknown; assertion?: unknown };
      const v = this.paired.verify("answer", binding(String(promptId), String(answer)), credentialId, assertion);
      if (!v.ok) return this.passkeyFailed("answer", v, credentialId);
      channel = "passkey";
      nonce = v.nonce;
      via = { phone: v.phone.name, credentialId: v.phone.credentialId.slice(0, 8) };
    } else {
      return presenceFailed("No presence proof");
    }
    if (!pre.ok) return pre.result;
    const r = await this.toExtension(pre.prompt.promptId, pre.answer, channel);
    if (nonce && (r.ok || r.outcome === "already_answered")) this.paired.markAnswered(nonce);
    this.audit("approval.answer", { channel, promptId: pre.prompt.promptId, answer: pre.answer, outcome: r.outcome, ...(r.by ? { by: r.by } : {}), ...via });
    return { ...r, channel };
  }

  private toExtension(promptId: string, answer: PromptAnswer, channel: OutsideChannel): Promise<ApproveResult> {
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waits.delete(id);
        resolve({ ok: false, outcome: "no_extension", error: { code: "TIMEOUT", message: "The extension did not answer in time" } });
      }, this.o.answerTimeoutMs ?? 10_000);
      const source = this.prompts.sourceOf(promptId) ?? DEFAULT_SOURCE;
      this.waits.set(id, { resolve, timer, source });
      if (!this.o.sendToExt({ type: "prompt.answer", id, promptId, answer, channel }, source)) {
        clearTimeout(timer);
        this.waits.delete(id);
        resolve({ ok: false, outcome: "no_extension", error: { code: "NO_EXTENSION", message: "The TabAgent extension is not connected" } });
      }
    });
  }

  // -------------------------------------------------------------------------
  // Stage 0a: paired phones (CLI side: /v1/approvals/phones*, bridge secret only)
  // -------------------------------------------------------------------------
  /** Pair a phone: the pair-phone presence check, then a one-time https pairing URL (10 minutes). */
  async pairPhoneWithPresence(rawName: unknown): Promise<{ ok: boolean; url?: string; pairingId?: string; expiresAt?: number; outcome?: ApproveOutcome; error?: ApproveResult["error"] }> {
    let name: string;
    try {
      name = validatePhoneName(rawName);
    } catch (e) {
      return { ok: false, outcome: "bad_request", error: { code: "BAD_REQUEST", message: (e as Error).message } };
    }
    const cfg = this.paired.config();
    if (!cfg.publicName) return { ok: false, outcome: "bad_request", error: { code: "BAD_REQUEST", message: "The approvals page has no name yet (approvals.publicName)", hint: SERVE_HINT() } };
    if (cfg.phones.some((p) => p.name === name)) return { ok: false, outcome: "bad_request", error: { code: "BAD_REQUEST", message: `A phone named “${name}” is already paired`, hint: `Pick another name, or \`tabagent approve --revoke-phone "${name}"\` first.` } };
    const purpose: PresencePurpose = "pair-phone";
    const bind = `pair-phone|${name}`;
    const p = await this.withPresence(purpose, bind, clip(`pair a phone (“${name}”) that can approve TabAgent prompts on this machine with its passkey`, 180));
    if (!p.ok) {
      if (p.result.outcome === "presence_unavailable") return { ok: false, outcome: "presence_unavailable", error: { code: "UNSUPPORTED", message: NO_PAIR_PRESENCE } };
      return { ok: false, outcome: p.result.outcome, error: p.result.error };
    }
    const v = this.gate.verify({ challengeId: p.challengeId, mac: p.mac }, purpose, bind);
    if (!v.ok) {
      this.audit("approval.presence", { purpose, outcome: `bad_proof:${v.reason}` });
      return { ok: false, outcome: "presence_failed", error: presenceFailed("The presence proof was not valid").error };
    }
    const t = this.paired.newTicket(name);
    try {
      await this.o.syncPublic?.();
    } catch (e) {
      return { ok: false, outcome: "no_extension", error: { code: "UNSUPPORTED", message: `The approvals page could not start: ${(e as Error).message}` } };
    }
    this.audit("approval.phone.pair", { name, outcome: "url" });
    return { ok: true, url: `https://${cfg.publicName}/pair/${t.ticket}`, pairingId: t.pairingId, expiresAt: t.expiresAt };
  }

  /**
   * The pairing page's registration result. One finisher per ticket, one attempt. A verified passkey is held
   * until the owner confirms the code at the machine (confirmPairing); nothing is stored here.
   */
  finishPairing(ticket: string, body: unknown): { ok: true; code: string } | { ok: false; status: number; message: string } {
    const r = this.paired.finishPairing(ticket, body);
    if (!r.ok) {
      if (r.status !== 404) this.audit("approval.phone.pair", { outcome: `refused:${r.reason}` });
      const message =
        r.status === 404
          ? pairEndedText(undefined)
          : r.reason === "used"
            ? r.state === "finished"
              ? "Another device already finished pairing with this link. If that was not you, answer n at the machine."
              : pairEndedText(r.state)
            : r.reason === "already_paired"
              ? "This passkey is already paired with this machine."
              : "The passkey could not be paired (it did not pass the checks). Run tabagent approve --pair-phone again.";
      return { ok: false, status: r.status, message };
    }
    this.audit("approval.phone.pair", { name: r.phone.name, outcome: "finished", credentialId: r.phone.credentialId.slice(0, 8), backupEligible: r.phone.backupEligible });
    return { ok: true, code: r.code };
  }

  /** The CLI at the machine waits on this. */
  pairStatus(pairingId: unknown) {
    const s = this.paired.pairStatus(pairingId);
    return s ? { ok: true as const, ...s } : { ok: false as const, state: "unknown", error: { code: "NOT_FOUND" as ErrorCode, message: "No such pairing" } };
  }

  /** The owner's y (or anything else) at the machine. Only now is the phone stored. */
  async confirmPairing(pairingId: unknown, confirm: unknown): Promise<{ ok: boolean; state?: string; phone?: { name: string; backupEligible: boolean }; error?: ApproveResult["error"] }> {
    const r = this.paired.confirmPairing(pairingId, confirm === true);
    await this.o.syncPublic?.().catch(() => {});
    if (!r.ok) {
      this.audit("approval.phone.pair", { outcome: r.state === "refused" ? "refused_at_machine" : `not_confirmed:${r.state}` });
      return { ok: false, state: r.state, error: { code: "PERMISSION_DENIED", message: r.state === "refused" ? "Not paired: refused at the machine." : `Not paired (${r.state}).` } };
    }
    this.audit("approval.phone.paired", { name: r.phone.name, credentialId: r.phone.credentialId.slice(0, 8), backupEligible: r.phone.backupEligible, rpId: r.phone.rpId });
    return { ok: true, state: "paired", phone: { name: r.phone.name, backupEligible: r.phone.backupEligible } };
  }

  listPhones() {
    const cfg = this.paired.config();
    return {
      publicName: cfg.publicName,
      pairing: this.paired.pairingLive(),
      phones: cfg.phones.map((p: PairedPhone) => ({
        name: p.name,
        credentialId: p.credentialId.slice(0, 8),
        backupEligible: p.backupEligible,
        createdAt: p.createdAt,
        ...(p.lastUsedAt ? { lastUsedAt: p.lastUsedAt } : {}),
        // A changed tailnet name means this passkey no longer matches (pair again).
        current: p.rpId === cfg.publicName,
      })),
    };
  }

  /** Remove a phone: its nonces stop verifying (the phone is re-read on every check) and its sessions end. */
  async revokePhone(name: unknown): Promise<{ ok: boolean; removed?: string; error?: ApproveResult["error"] }> {
    const cfg = this.paired.config();
    const phone = typeof name === "string" ? cfg.phones.find((p) => p.name === name) : undefined;
    if (!phone) return { ok: false, error: { code: "NOT_FOUND", message: `No paired phone named ${JSON.stringify(name ?? "")}` } };
    this.paired.removePhone(phone.credentialId);
    this.audit("approval.phone.revoke", { name: phone.name, credentialId: phone.credentialId.slice(0, 8) });
    await this.o.syncPublic?.().catch(() => {});
    return { ok: true, removed: phone.name };
  }

  // -------------------------------------------------------------------------
  // Stage 0a: the approvals page backend (public.ts)
  // -------------------------------------------------------------------------
  login(body: unknown): { ok: true; cookie: string; maxAgeSec: number } | { ok: false; message: string } {
    const r = this.paired.login(body);
    if (!r.ok) {
      this.passkeyFailed("login", r, (body as { credentialId?: unknown } | null)?.credentialId);
      const why = r.outcome === "invalid" ? r.reason : r.outcome;
      const message =
        why === "no_phone"
          ? "This phone is no longer paired with this machine (it was revoked). Pair it again with tabagent approve --pair-phone."
          : why === "rp_changed"
            ? "The machine's approvals name changed, so this phone's passkey no longer matches. Pair it again."
            : why === "expired"
              ? "The sign-in took too long. Try again."
              : why === "unknown"
                ? "The machine does not know this sign-in request (TabAgent may have restarted). Try again."
                : "The passkey sign-in was not valid.";
      return { ok: false, message };
    }
    this.audit("approval.passkey", { purpose: "login", outcome: "ok", phone: r.phone.name });
    return { ok: true, cookie: r.cookie, maxAgeSec: Math.round(this.paired.sessionMs / 1000) };
  }

  /** A nonce bound to (promptId, answer), living min(60 s, time left on the prompt). Needs a page session. */
  passkeyChallenge(promptId: unknown, answer: unknown): { ok: true; publicKey: Record<string, unknown>; expiresAt: number } | ApproveResult {
    const pre = this.precheck(promptId, answer);
    if (!pre.ok) return pre.result;
    const left = pre.prompt.expires - this.now();
    if (left <= 0) return { ok: false, outcome: "expired", error: { code: "PROMPT_TIMEOUT", message: "The prompt timed out; the answer was not applied" } };
    const n = this.paired.issue("answer", binding(pre.prompt.promptId, pre.answer), Math.min(NONCE_MAX_MS, left));
    if (!n) return presenceFailed("No phone is paired");
    return { ok: true, publicKey: n.publicKey, expiresAt: n.expiresAt };
  }

  passkeyAnswer(promptId: unknown, answer: unknown, credentialId: unknown, assertion: unknown): Promise<ApproveResult> {
    return this.submit(String(promptId ?? ""), answer as PromptAnswer, { kind: "passkey", credentialId: credentialId as string, assertion });
  }

  /** The page's Stop TabAgent button: the kill switch, behind a passkey assertion over a stop nonce. */
  async passkeyStop(credentialId: unknown, assertion: unknown): Promise<{ ok: true; alreadyPaused?: boolean } | { ok: false; status: number; error: { code: string; message: string } }> {
    const v = this.paired.verify("stop", "stop", credentialId, assertion);
    if (!v.ok) {
      this.passkeyFailed("stop", v, credentialId);
      return { ok: false, status: v.outcome === "expired" ? 410 : 403, error: { code: "PERMISSION_DENIED", message: "The passkey check for Stop was not valid" } };
    }
    if (!this.o.kill) return { ok: false, status: 501, error: { code: "UNSUPPORTED", message: "The kill switch is not wired" } };
    const r = await this.o.kill();
    this.audit("approval.stop", { phone: v.phone.name, credentialId: v.phone.credentialId.slice(0, 8), outcome: r.ok ? "ok" : (r.error?.code ?? "failed") });
    this.links.revokeAll();
    return r.ok ? { ok: true, ...(r.alreadyPaused !== undefined ? { alreadyPaused: r.alreadyPaused } : {}) } : { ok: false, status: 503, error: r.error ?? { code: "NO_EXTENSION", message: "The kill switch did not answer" } };
  }

  private passkeyFailed(purpose: string, v: VerifyFail, credentialId: unknown): ApproveResult {
    this.audit("approval.passkey", { purpose, outcome: v.reason, ...(typeof credentialId === "string" ? { credentialId: credentialId.slice(0, 8) } : {}) });
    if (v.outcome === "expired") return { ok: false, outcome: "expired", error: { code: "PROMPT_TIMEOUT", message: "Too late: the approval expired; nothing was applied" } };
    if (v.outcome === "spent" && v.answered) return { ok: false, outcome: "already_answered", error: { code: "BAD_REQUEST", message: "Already answered" } };
    return presenceFailed("The passkey approval was not valid");
  }

  /** D10: one best-effort post per new prompt, while a phone is paired. No capability in it. */
  private notifyNew(ids: string[]) {
    const cfg = this.paired.config();
    if (!cfg.notify || !cfg.publicName || !cfg.phones.length) return;
    const now = this.now();
    for (const [id, at] of this.notified) if (now - at > NOTIFIED_KEEP_MS) this.notified.delete(id);
    for (const id of ids) {
      const p = this.prompts.get(id);
      if (!p || this.notified.has(id)) continue;
      this.notified.set(id, now);
      const body = notifyPayload(notifyText(p, { machineLabel: cfg.machineLabel, publicName: cfg.publicName, now }));
      (this.o.postNotify ?? realPostNotify)(cfg.notify, body).then(
        () => this.audit("approval.notify", { promptId: id, outcome: "ok" }),
        (e) => this.audit("approval.notify", { promptId: id, outcome: "failed", error: String((e as Error)?.message ?? e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 120) }),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Phone page backend (remote.ts)
  // -------------------------------------------------------------------------
  remoteList(): MirroredPrompt[] {
    return this.prompts.list();
  }

  remoteAnswer(e: HandoffEntry, cookie: string, promptId: unknown, answer: unknown): Promise<ApproveResult> {
    return this.submit(String(promptId ?? ""), answer as PromptAnswer, { kind: "phone", linkId: e.id, cookie });
  }

  status(r: { ok: boolean; outcome?: string }): number {
    return approveStatus(r as { ok: boolean; outcome?: ApproveOutcome });
  }

  remoteEnd(e: HandoffEntry) {
    this.auditLink("approval.phone.end", e);
    this.links.revoke(e.id);
  }

  auditLink(event: string, e: HandoffEntry, data: Record<string, unknown> = {}) {
    // Never the token, the cookie or the link.
    this.audit(event, { kind: "approval", link: e.id.slice(0, 8), ...data });
  }

  private audit(event: string, data: Record<string, unknown>) {
    this.o.audit.event(event, data);
  }
}

const binding = (promptId: string, answer: string) => `${promptId}|${answer}`;
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const presenceFailed = (message: string): ApproveResult => ({ ok: false, outcome: "presence_failed", error: { code: "PERMISSION_DENIED", message } });

function clampMin(v: unknown): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : PHONE_LINK_DEFAULT_MIN;
  return Math.min(HANDOFF_TIMEOUT_MIN_MAX, Math.max(1, n));
}

/** HTTP status for an approval result. */
export function approveStatus(r: { ok: boolean; outcome?: ApproveOutcome }): number {
  if (r.ok) return 200;
  switch (r.outcome) {
    case "already_answered":
      return 409;
    case "expired":
      return 410;
    case "not_found":
      return 404;
    case "not_offered":
    case "bad_request":
      return 400;
    case "disabled":
    case "presence_failed":
      return 403;
    case "presence_unavailable":
      return 501;
    case "busy":
      return 429;
    case "no_extension":
      return 503;
    default:
      return 500;
  }
}

/** What the phone page says about a pairing link that can no longer be used. */
export function pairEndedText(state: PairState | undefined, name?: string): string {
  const again = "Run tabagent approve --pair-phone at the machine for a new link.";
  switch (state) {
    case "paired":
      return `This pairing link was already used: it paired “${name ?? "a phone"}”. A link works once.`;
    case "finished":
      return "This pairing link was already used by a device and is waiting for confirmation at the machine.";
    case "refused":
      return `This pairing link was already used, and the pairing was refused at the machine. ${again}`;
    case "failed":
      return `This pairing link was already used, but the passkey did not pass the checks, so nothing was paired. ${again}`;
    case "expired":
      return `This pairing link expired (links last 10 minutes, and a finished pairing waits 2 minutes for confirmation at the machine). ${again}`;
    case "open":
      return "This pairing link is still open.";
    default:
      return `This pairing link is not known to TabAgent on this machine: TabAgent restarted since it was made, or it was never valid. ${again}`;
  }
}

/** What the approvals page says when it has no session. */
export function sessionEndedText(reason: string): string {
  switch (reason) {
    case "expired":
      return "Your 5-minute session ended. Sign in again.";
    case "revoked":
      return "This phone was unpaired at the machine (tabagent approve --revoke-phone), so its session ended. Pair it again to use it.";
    case "rp_changed":
      return "The machine's approvals name changed, so this phone's passkey no longer matches. Pair it again.";
    case "unknown":
      return "This session is not known to the machine: TabAgent restarted since you signed in. Sign in again.";
    default:
      return "Sign in with your passkey.";
  }
}
