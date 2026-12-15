// Synchronous CLI commands as plain functions returning their output, so they are unit-tested in-process.
// cli.ts prints the Out and sets the exit code.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { answerLabel, parseRunTag, PROFILES, RECORDING_IDLE, TabAgentError, toolsForProfiles, type MirroredPrompt, type OutputResponse, type PromptAnswer, type SettingsSnapshot } from "@tabagent/protocol";
import type { Flags } from "./args";
import { auditPath, configPath, loadConfig, saveConfig } from "./config";
import { renderCli } from "./format";
import { gmailConfigCommand } from "./gmail";
import { liveConfigCommand } from "./liveConfig";
import { handoffTimeoutMs, validateWebhookUrl, writeHandoffConfig } from "./handoff/config";
import { readApprovalsConfig, tailscaleServeCommand, validateNotifyUrl, validatePublicName, writeApprovalsConfig } from "./approvals/phones";
import { s3ConfigCommand } from "./recordings/s3-cli";
import { installSkill, skillTargets, uninstallSkill } from "./skill";
import { createToken, parseSites, revokeToken, setAutoCaptcha } from "./tokens";
import { auditFiles, taskLogFromFiles } from "./tasks";
import { idleCloseMsOf, listEntry, motionMaxBytesOf, motionModeOf, recordModeOf, RecordingStore, recordingsDir, retentionOf, type RecordingInfo } from "./recordings";
import { claudeSessionIdOf } from "./agents/remote";
import { resolveSessionKey, SessionNameStore } from "./sessionNames";
import { BRIDGE_VERSION } from "./version";

export interface Out {
  out: string[];
  err: string[];
  code: number;
}
const ok = (out: string[] = [], err: string[] = []): Out => ({ out, err, code: 0 });
const fail = (msg: string, out: string[] = []): Out => ({ out, err: [msg], code: 1 });

export function toolsCommand(profile: string): Out {
  try {
    const list = toolsForProfiles(profile);
    return ok([...list.map((t) => `${t.name.padEnd(18)} ${t.sensitive ? "! " : "  "}${t.description}`), "", `${list.length} tools. Profiles: ${PROFILES.join(", ")} (core is always included).`]);
  } catch (e) {
    return fail((e as Error).message);
  }
}

export function tokenCommand(rest: string[], f: Flags): Out {
  const cfg = loadConfig();
  const sub = rest[0];
  try {
    if (sub === "create") {
      const name = String(f.name ?? rest[1] ?? "");
      const cap = String(f.caps ?? f.cap ?? "act");
      const sites = parseSites(typeof f.sites === "string" ? f.sites : undefined);
      const autoCaptcha = f["auto-captcha"] === true || f["auto-captcha"] === "on";
      const viewer = f.viewer === true || f.viewer === "on";
      const tok = createToken(cfg, name, cap, sites, new Date(), { autoCaptcha, viewer });
      saveConfig(cfg);
      return ok([tok], [
        `Created token "${name}" (caps=${cap}${sites.length ? `, sites=${sites.join(",")}` : ""}${autoCaptcha ? ", auto-captcha" : ""}${viewer ? ", viewer" : ""}). It is shown once.`,
        "Use it as: TABAGENT_TOKEN=<token> tabagent mcp   or   Authorization: Bearer <token>",
        ...(viewer ? ["Viewer: it can watch every client's sessions live (GET /v1/live) while `tabagent config live.enabled on`."] : []),
      ]);
    }
    if (sub === "list") {
      if (!cfg.tokens.length) return ok(["No tokens."]);
      return ok(cfg.tokens.map((t) => `${t.name.padEnd(20)} caps=${t.cap.padEnd(5)} sites=${t.sites.join(",") || "*"}  created ${t.created}${t.autoCaptcha ? "  auto-captcha" : ""}${t.viewer ? "  viewer" : ""}`));
    }
    if (sub === "auto-captcha") {
      const name = String(rest[1] ?? f.name ?? "");
      const v = rest[2];
      if (v !== "on" && v !== "off") return fail("Usage: tabagent token auto-captcha <name> on|off");
      if (!setAutoCaptcha(cfg, name, v === "on")) return fail(`No token named ${name}`);
      saveConfig(cfg);
      return ok([`auto-captcha ${v} for ${name}: act.click and form.submit ${v === "on" ? "solve a blocking CAPTCHA with the bridge's solver (see `tabagent captcha status`)" : "leave CAPTCHAs to captcha.solve"}. Applies on the next call.`]);
    }
    if (sub === "revoke") {
      const name = String(rest[1] ?? f.name ?? "");
      if (!revokeToken(cfg, name)) return fail(`No token named ${name}`);
      saveConfig(cfg);
      return ok([`Revoked ${name}. The running bridge picks this up on its next request.`]);
    }
  } catch (e) {
    return fail(e instanceof TabAgentError ? e.message : String(e));
  }
  return fail("Usage: tabagent token create --name <n> [--caps read|act|full] [--sites a.com,*.b.com] [--auto-captcha] [--viewer] | list | revoke <name> | auto-captcha <name> on|off");
}

export function formatAuditLine(l: string): string {
  try {
    const e = JSON.parse(l);
    if (e.event) return `${e.ts}  event ${e.event}${e.data ? " " + JSON.stringify(e.data).slice(0, 120) : ""}`;
    return `${e.ts}  ${String(e.caller).padEnd(14)} ${String(e.outcome).padEnd(6)} ${String(e.tool)}${e.action ? `(${e.action})` : ""}  ${e.origin ?? "-"}${e.errorCode ? `  ${e.errorCode}` : ""}${e.params !== undefined ? "  " + JSON.stringify(e.params).slice(0, 100) : ""}`;
  } catch {
    return l;
  }
}

export function auditTail(n: number): Out {
  const p = auditPath();
  if (!existsSync(p)) return ok(["No audit log yet."]);
  return ok(readFileSync(p, "utf8").trim().split("\n").filter(Boolean).slice(-n).map(formatAuditLine));
}

// ---------------------------------------------------------------------------
// #158: tabagent tasks
// ---------------------------------------------------------------------------
const SINCE_UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** "7d", "24h", "30m" -> ms; undefined when malformed. */
export function parseSince(s: string): number | undefined {
  const m = /^(\d+)([mhd])$/.exec(s.trim());
  return m ? Number(m[1]) * SINCE_UNITS[m[2]] : undefined;
}

function dur(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = Math.round(ms / 100) / 10;
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m ${Math.floor(s % 60)}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * List timed tasks from the audit log (and its rotations). Text by default; --json prints one task per line
 * with its calls. `show <taskId>` prints one task's call timeline.
 */
export function tasksCommand(rest: string[], f: Flags, now = Date.now(), path = auditPath()): Out {
  const sinceArg = String(f.since ?? "7d");
  const since = parseSince(sinceArg);
  if (since === undefined) return fail(`Bad --since "${sinceArg}"; use e.g. 30m, 24h or 7d`);
  const log = taskLogFromFiles(auditFiles(path));
  if (rest[0] === "show") {
    const t = rest[1] ? log.get(rest[1]) : undefined;
    if (!t) return fail(rest[1] ? `No task ${rest[1]} in the audit log` : "Usage: tabagent tasks show <taskId>");
    if (f.json) return ok([JSON.stringify(t)]);
    let prev = t.startedAt;
    const lines = t.calls.map((c) => {
      const gap = c.ts - prev;
      prev = Math.max(prev, c.ts + (c.durationMs ?? 0));
      return `  +${dur(c.ts - t.startedAt).padEnd(7)} ${(c.action ? `${c.tool}(${c.action})` : c.tool).padEnd(18)} ${c.outcome.padEnd(6)} ${dur(c.durationMs).padStart(7)}${gap >= 1000 ? `  (waited ${dur(gap)})` : ""}  ${c.origin ?? "-"}${c.errorCode ? `  ${c.errorCode}` : ""}`;
    });
    const total = t.durationMs ?? now - t.startedAt;
    return ok([
      `${t.goal ?? "(untitled task)"}  [${t.taskId}]`,
      `${new Date(t.startedAt).toISOString()}  ${t.outcome ?? "running"}  total ${dur(total)}  in browser ${dur(t.browserMs)}  ${t.callCount} calls  ${t.caller ?? ""}`,
      ...(t.note ? [`note: ${t.note}`] : []),
      ...lines,
      ...(t.callCount > t.calls.length ? [`  …and ${t.callCount - t.calls.length} more calls`] : []),
    ]);
  }
  if (rest[0] && rest[0] !== "list") return fail("Usage: tabagent tasks [list] [--since 7d] [-n 20] [--json] | show <taskId> [--json]");
  const n = Number(f.n ?? 20);
  const tasks = log.list().filter((t) => t.startedAt >= now - since).slice(0, Number.isInteger(n) && n > 0 ? n : 20);
  if (f.json) return ok(tasks.map((t) => JSON.stringify(t)));
  if (!tasks.length) return ok([`No tasks in the last ${sinceArg}.`]);
  return ok(
    tasks.map((t) => {
      const total = t.durationMs ?? now - t.startedAt;
      return `${new Date(t.startedAt).toISOString().replace("T", " ").slice(0, 19)}  ${dur(total).padStart(7)}  ${String(t.callCount).padStart(3)} calls  ${(t.outcome ?? "running").padEnd(9)} ${(t.caller ?? "").padEnd(14)} ${t.goal ?? "(untitled)"}  ${t.taskId}`;
    }),
  );
}

// ---------------------------------------------------------------------------
// #171: tabagent recordings
// ---------------------------------------------------------------------------
const RECORDINGS_USAGE = "Usage: tabagent recordings [list] [--session S] [--run R] [-n 20] [--json] | show <id> [--json] | delete <id> | prune [--dry-run] [--json] | upload <id> [--force] [--json] | share <id> [--expires 1h..7d] [--json]";

function size(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function recordingRow(r: RecordingInfo, now: number, names?: SessionNameStore): string {
  // #189: the name the user gave the session, else its label.
  const label = names?.forSession({ id: r.sessionId, label: r.sessionLabel }) ?? r.sessionLabel;
  const start = Date.parse(r.startedAt);
  const total = (r.endedAt ? Date.parse(r.endedAt) : now) - start;
  return `${r.startedAt.replace("T", " ").slice(0, 19)}  ${dur(total).padStart(7)}  ${String(r.stepCount).padStart(4)} steps ${String(r.frameCount).padStart(4)} frames  ${size(r.bytes).padStart(9)}  ${(r.endedAt ? "" : "recording").padEnd(9)} ${r.maskFailed ? "MASK-FAILED " : ""}${label}  ${r.recordingId}${r.upload ? (r.upload.state === "uploaded" ? `  ${r.upload.s3Uri}` : "  upload failed") : ""}`;
}

/**
 * Session recordings on this machine (RD7, RD12). Local-owner CLI only: agents get no tool that lists,
 * reads or deletes them (RD11).
 */
export function recordingsCommand(rest: string[], f: Flags, o: { root?: string; now?: number; names?: SessionNameStore } = {}): Out {
  const store = new RecordingStore(o.root ?? recordingsDir(), () => o.now ?? Date.now());
  const names = o.names ?? new SessionNameStore();
  const entry = (r: RecordingInfo) => {
    const sessionName = names.forSession({ id: r.sessionId, label: r.sessionLabel });
    return { ...listEntry(r), ...(sessionName ? { sessionName } : {}) };
  };
  const now = o.now ?? Date.now();
  const sub = rest[0] ?? "list";
  if (sub === "list") {
    let runId: string | undefined;
    if (f.run !== undefined) {
      const run = parseRunTag(typeof f.run === "string" ? f.run : "");
      if (!run.ok || !run.tag) return fail(run.ok ? "Usage: tabagent recordings list --run <runId>" : run.error);
      runId = run.tag.runId;
    }
    let list = store.list();
    if (typeof f.session === "string") list = list.filter((r) => r.sessionId === f.session);
    if (runId) list = list.filter((r) => r.runId === runId);
    // RD12: a dashboard asking for a run or a session (or for JSON) gets all of them unless it sets -n.
    const n = Number(f.n);
    const all = f.n === undefined && (f.json || f.run !== undefined || f.session !== undefined);
    if (!all) list = list.slice(0, Number.isInteger(n) && n > 0 ? n : 20);
    if (f.json) return ok([JSON.stringify(list.map(entry))]);
    if (!list.length) return ok(["No recordings. Turn recording on for a session in the TabAgent side panel (Sessions), or for all sessions in Settings."]);
    return ok(list.map((r) => recordingRow(r, now, names)));
  }
  if (sub === "show") {
    const r = rest[1] ? store.get(rest[1]) : null;
    if (!r) return fail(rest[1] ? `No recording ${rest[1]}` : "Usage: tabagent recordings show <id> [--json]");
    if (f.json) return ok([JSON.stringify({ ...r.info, manifest: r.manifest, steps: r.steps })]);
    return ok([
      recordingRow(r.info, now, names),
      `dir: ${r.info.dir}`,
      ...r.steps.map((s) => `  #${String(s.seq).padEnd(4)} +${dur(s.ts - Date.parse(r.manifest.startedAt)).padEnd(7)} ${(s.action ? `${s.tool}(${s.action})` : s.tool).padEnd(18)} ${s.outcome.padEnd(6)} ${s.frame ?? (s.notRecorded ? `not recorded: ${s.notRecorded}` : s.frameSkipped ? `no frame: ${s.frameSkipped}` : "")}  ${s.url}`),
    ]);
  }
  if (sub === "delete") {
    if (!rest[1]) return fail("Usage: tabagent recordings delete <id>");
    return store.delete(rest[1]) ? ok([`Deleted ${rest[1]}.`]) : fail(`No recording ${rest[1]}`);
  }
  if (sub === "prune") {
    const r = store.prune(retentionOf(loadConfig()), { dryRun: !!f["dry-run"] });
    if (f.json) return ok([JSON.stringify({ dryRun: !!f["dry-run"], deleted: r.deleted.map((x) => x.recordingId), freedBytes: r.freedBytes, totalBytes: r.totalBytes })]);
    const verb = f["dry-run"] ? "Would delete" : "Deleted";
    return ok([...r.deleted.map((x) => `${verb} ${x.recordingId}  ${x.startedAt}  ${size(x.bytes)}`), `${verb} ${r.deleted.length} recording${r.deleted.length === 1 ? "" : "s"} (${size(r.freedBytes)}); ${size(r.totalBytes)} kept.`]);
  }
  return fail(RECORDINGS_USAGE);
}

const REPLAY_USAGE = "Usage: tabagent config replay.record off|always | replay.motion off|on | replay.retentionDays <1-3650>|default | replay.maxGB <0.1-10000>|default | replay.motionMaxMB <1-10000>|default | replay.idleCloseMinutes <1-60>|default";

/** #171 RD7/RD12: `tabagent config replay.*`. The running bridge picks changes up within a few seconds. */
export function replayConfigCommand(key: string, value: string | undefined): Out {
  const cfg = loadConfig();
  const replay = { ...(cfg.replay ?? {}) };
  if (key === "replay.record") {
    if (value !== "off" && value !== "always") return fail(REPLAY_USAGE);
    replay.record = value;
  } else if (key === "replay.motion") {
    if (value !== "off" && value !== "on") return fail(REPLAY_USAGE);
    replay.motion = value;
  } else if (key === "replay.motionMaxMB") {
    if (value === "default") delete replay.motionMaxMB;
    else {
      const n = Number(value);
      if (!value || !Number.isFinite(n) || n < 1 || n > 10000) return fail(REPLAY_USAGE);
      replay.motionMaxMB = n;
    }
  } else if (key === "replay.retentionDays") {
    if (value === "default") delete replay.retentionDays;
    else {
      const n = Number(value);
      if (!value || !Number.isInteger(n) || n < 1 || n > 3650) return fail(REPLAY_USAGE);
      replay.retentionDays = n;
    }
  } else if (key === "replay.maxGB") {
    if (value === "default") delete replay.maxGB;
    else {
      const n = Number(value);
      if (!value || !Number.isFinite(n) || n < 0.1 || n > 10000) return fail(REPLAY_USAGE);
      replay.maxGB = n;
    }
  } else if (key === "replay.idleCloseMinutes") {
    if (value === "default") delete replay.idleCloseMinutes;
    else {
      const n = Number(value);
      if (!value || !Number.isInteger(n) || n < RECORDING_IDLE.minMinutes || n > RECORDING_IDLE.maxMinutes) return fail(REPLAY_USAGE);
      replay.idleCloseMinutes = n;
    }
  } else return fail(REPLAY_USAGE);
  cfg.replay = replay;
  saveConfig(cfg);
  const r = retentionOf(cfg);
  const idle = idleCloseMsOf(cfg);
  const idleText = idle % 60_000 === 0 ? `${idle / 60_000} minute${idle === 60_000 ? "" : "s"}` : `${idle / 1000} seconds`;
  return ok([
    recordModeOf(cfg) === "always"
      ? "Recording: always. Every agent session is recorded (masked steps, saved under ~/.tabagent/recordings); the side panel shows a red dot while it records."
      : "Recording: off unless turned on in the TabAgent side panel.",
    `Retention: ${r.maxAgeMs / 86_400_000} days or ${size(r.maxBytes)}, whichever comes first.`,
    motionModeOf(cfg)
      ? `Motion: on. Recordings also keep a masked DOM replay, at most ${size(motionMaxBytesOf(cfg))} each.`
      : `Motion: off unless "Steps + motion" is on in the side panel (at most ${size(motionMaxBytesOf(cfg))} per recording).`,
    `Idle close: a recording closes after ${idleText} without a tool call (the session stays open; its next call starts a new recording).`,
  ]);
}

export function skillCommand(rest: string[], f: Flags, src: string): Out {
  const sub = rest[0];
  if (sub === "print") return ok([readFileSync(src, "utf8")]);
  const targets = skillTargets({ claude: !!f.claude, codex: !!f.codex });
  const o = ok();
  if (sub === "install") {
    for (const r of installSkill(src, targets, !!f.force)) {
      if (r.action === "refused") {
        o.code = 1;
        o.err.push(`Refused: ${r.path} was edited locally. Re-run with --force to overwrite.`);
      } else o.out.push(`${r.action === "unchanged" ? "Up to date" : r.action === "updated" ? "Updated" : "Installed"} (${r.target.name}): ${r.path}`);
    }
    return o;
  }
  if (sub === "uninstall") {
    for (const r of uninstallSkill(targets, !!f.force)) {
      if (r.action === "refused") {
        o.code = 1;
        o.err.push(`Refused: ${r.target.dir}/SKILL.md was edited locally. Re-run with --force to remove it.`);
      } else o.out.push(`${r.action === "removed" ? "Removed" : "Not installed"} (${r.target.name}): ${r.target.dir}`);
    }
    return o;
  }
  return fail("Usage: tabagent skill install [--claude] [--codex] [--force] | uninstall [--claude] [--codex] [--force] | print");
}

const HANDOFF_USAGE = "Usage: tabagent config handoff.remote on|off | handoff.webhook <url>|off | handoff.timeoutMin <1-120>|default";

/** #61: `tabagent config handoff.*`. A running bridge reads these on the next handoff. */
export function handoffConfigCommand(key: string, value: string | undefined): Out {
  const port = loadConfig().port; // also creates config.json with its defaults when missing
  try {
    if (key === "handoff.remote") {
      if (value !== "on" && value !== "off") return fail(HANDOFF_USAGE);
      const h = writeHandoffConfig((c) => ({ ...c, remote: value === "on" }));
      return ok([
        `Remote handoff ${h.remote ? "on" : "off"}.`,
        ...(h.remote
          ? ["During auth.handoff the bridge serves a one-time phone page on this machine's Tailscale address only (port " + port + "), and closes it when the handoff ends.", `Handoff timeout: ${handoffTimeoutMs(h) / 60_000} min.`]
          : []),
      ]);
    }
    if (key === "handoff.webhook") {
      if (!value) return fail(HANDOFF_USAGE);
      const url = value === "off" ? null : validateWebhookUrl(value);
      writeHandoffConfig((c) => ({ ...c, webhook: url }));
      return ok([url ? "Handoff webhook set. It receives {event, origin, reason, url, expiresAt, session} when a handoff starts; the url is a live one-time link." : "Handoff webhook off."]);
    }
    if (key === "handoff.timeoutMin") {
      if (value === "default") {
        const h = writeHandoffConfig((c) => ({ ...c, timeoutMin: null }));
        return ok([`Handoff timeout: default (${handoffTimeoutMs(h) / 60_000} min).`]);
      }
      const n = Number(value);
      if (!value || !Number.isInteger(n) || n < 1 || n > 120) return fail(HANDOFF_USAGE);
      writeHandoffConfig((c) => ({ ...c, timeoutMin: n }));
      return ok([`Handoff timeout: ${n} min.`]);
    }
  } catch (e) {
    return fail((e as Error).message);
  }
  return fail(HANDOFF_USAGE);
}

const APPROVALS_USAGE = "Usage: tabagent config approvals.publicName <machine>.<tailnet>.ts.net|off | approvals.notify <https webhook>|off | approvals.machineLabel <label>|default";

/** Stage 0a: `tabagent config approvals.*`. Phones are not a config key: pair and revoke with `tabagent approve`. */
export function approvalsConfigCommand(key: string, value: string | undefined): Out {
  loadConfig(); // creates config.json with its defaults when missing
  try {
    if (key === "approvals.publicName") {
      if (!value) return fail(APPROVALS_USAGE);
      const name = value === "off" ? null : validatePublicName(value);
      const a = writeApprovalsConfig((c) => ({ ...c, publicName: name }));
      if (!name) return ok(["Approvals page name cleared: the paired-phone page is off."]);
      const stale = a.phones.filter((p) => p.rpId !== name).map((p) => p.name);
      return ok([
        `Approvals page: https://${name}/approve (passkey RP ID ${name}).`,
        `Publish it on your tailnet (once; it survives reboots): ${tailscaleServeCommand()}`,
        "The bridge listens on 127.0.0.1:47617 while a phone is paired or a pairing link is live. Pair one with `tabagent approve --pair-phone --name <phone>`.",
        ...(stale.length ? [`These phones were paired under another name and must pair again: ${stale.join(", ")}.`] : []),
      ]);
    }
    if (key === "approvals.notify") {
      if (!value) return fail(APPROVALS_USAGE);
      const url = value === "off" ? null : validateNotifyUrl(value);
      writeApprovalsConfig((c) => ({ ...c, notify: url }));
      return ok([url ? "Prompt notifications on: one post per new prompt (tool, site, time left and the approvals page address; never a link that approves anything)." : "Prompt notifications off."]);
    }
    if (key === "approvals.machineLabel") {
      if (!value) return fail(APPROVALS_USAGE);
      const label = value === "default" ? null : value.trim().slice(0, 60) || null;
      const a = writeApprovalsConfig((c) => ({ ...c, machineLabel: label }));
      return ok([`Notifications name this machine “${a.machineLabel}”.`]);
    }
  } catch (e) {
    return fail((e as Error).message);
  }
  return fail(APPROVALS_USAGE);
}

export function configCommand(rest: string[]): Out {
  if (rest[0]?.startsWith("approvals.")) return approvalsConfigCommand(rest[0], rest[1]);
  if (rest[0]?.startsWith("handoff.")) return handoffConfigCommand(rest[0], rest[1]);
  if (rest[0] === "replay.s3" || rest[0]?.startsWith("replay.s3.")) return s3ConfigCommand(rest[0], rest[1]);
  if (rest[0]?.startsWith("replay.")) return replayConfigCommand(rest[0], rest[1]);
  if (rest[0]?.startsWith("gmail.")) return gmailConfigCommand(rest[0], rest[1]);
  if (rest[0]?.startsWith("live.")) return liveConfigCommand(rest[0], rest[1]);
  const cfg = loadConfig();
  const [sub, a, b] = rest;
  if (sub === "show" || !sub) {
    const { secret, tokens, ...safe } = cfg;
    // Stage 0a: the webhook URL lets anyone post to the channel; phones show by name only.
    const ap = (safe as { approvals?: unknown }).approvals ? readApprovalsConfig() : null;
    const approvals = ap ? { publicName: ap.publicName, notify: ap.notify ? "(set)" : null, machineLabel: ap.machineLabel, phones: ap.phones.map((p) => p.name) } : undefined;
    return ok([JSON.stringify({ ...safe, ...(approvals ? { approvals } : {}), secret: secret ? "(set)" : null, tokens: tokens.map((t) => t.name), path: configPath() }, null, 2)]);
  }
  if (sub === "add-upload-dir" && a) {
    cfg.uploadDirs = [...new Set([...cfg.uploadDirs, resolve(a)])];
    saveConfig(cfg);
    return ok([`Upload dirs: ${cfg.uploadDirs.join(", ")}`]);
  }
  if (sub === "set" && a === "port" && b && Number.isInteger(Number(b))) {
    const raw = JSON.parse(readFileSync(configPath(), "utf8"));
    raw.port = Number(b);
    writeFileSync(configPath(), JSON.stringify(raw, null, 2), { mode: 0o600 });
    return ok([`Port set to ${b}. Also set it in the extension side panel when pairing.`]);
  }
  if (sub === "set" && a === "task-idle" && b && Number.isInteger(Number(b)) && Number(b) >= 1 && Number(b) <= 1440) {
    cfg.taskIdleMin = Number(b);
    saveConfig(cfg);
    return ok([`Implicit tasks now end after ${b} idle minute${b === "1" ? "" : "s"}. The running bridge picks this up on its next request.`]);
  }
  return fail("Usage: tabagent config [show] | add-upload-dir <dir> | set port <n> | set task-idle <minutes> | replay.s3[.<key> <value>]");
}

/** D30 CLI output for a tool response: screenshots are written to a file and the path printed. */
export function toolOutput(resp: OutputResponse, f: Flags, now = Date.now()): Out {
  if (!resp.ok) return fail(`${resp.error!.code}: ${resp.error!.message}${resp.error!.hint ? `\nHint: ${resp.error!.hint}` : ""}`);
  const r = resp.result as Record<string, any> | undefined;
  if (r && typeof r.dataBase64 === "string" && typeof r.mime === "string") {
    const sub = r.mime.split("/")[1] ?? "png";
    const ext = sub === "jpeg" ? "jpg" : sub;
    const out = typeof f.out === "string" ? resolve(f.out) : join(tmpdir(), `tabagent-${now}.${ext}`);
    writeFileSync(out, Buffer.from(r.dataBase64, "base64"));
    const { dataBase64: _drop, ...meta } = r;
    return ok([f.raw ? JSON.stringify({ ...resp, result: { ...meta, savedTo: out } }, null, 2) : out]);
  }
  return ok([f.raw ? JSON.stringify(resp, null, 2) : renderCli(resp)]);
}

/** Runs one tool through the bridge (cli.ts passes a REST call; tests pass a fake). */
export type ToolCall = (tool: string, params: Record<string, unknown>) => Promise<OutputResponse>;

const errorOut = (resp: OutputResponse): Out => fail(`${resp.error!.code}: ${resp.error!.message}${resp.error!.hint ? `\nHint: ${resp.error!.hint}` : ""}`);
const onOff = (b: boolean) => (b ? "on" : "off");
const list = (xs: string[]) => (xs.length ? xs.join(", ") : "(none)");

export function formatSettings(s: SettingsSnapshot): string[] {
  const origins = Object.keys(s.sites).sort();
  const width = Math.max(0, ...origins.map((o) => o.length));
  const sites = origins.map((o) => {
    const e = s.sites[o];
    const parts = [o.padEnd(width), e.policy.padEnd(4), `sign-in ${onOff(e.auth)}`, `lite ${onOff(e.lite)}`];
    if (e.preapproved?.length) parts.push(`pre-approved ${e.preapproved.join(",")}`);
    if (e.alwaysAccounts) parts.push(`${e.alwaysAccounts} account${e.alwaysAccounts === 1 ? "" : "s"} always`);
    if (e.authAuto) parts.push("signs in without asking");
    return `  ${parts.join("  ")}`;
  });
  return [
    `Denylist (${s.denylist.length}): ${list(s.denylist)}`,
    ...(sites.length ? ["Sites:", ...sites] : ["Sites: (none saved)"]),
    `YOLO: ${onOff(s.yolo)}`,
    `Developer mode (devAllowSensitive): ${onOff(s.devAllowSensitive)}`,
    `On session end: ${s.onSessionEnd}`,
    `beforeunload dialogs: ${s.beforeUnload}`,
    `On-page border: ${onOff(s.showOverlay)}`,
    `Lite mode everywhere: ${onOff(s.forceLite)}`,
    `Lite sites: ${list(s.liteSites)}`,
    `Never signs in: ${list(s.authDenyHosts)}`,
    `Never reachable: ${list(s.vaultDenyHosts)}`,
  ];
}

/** #105: `tabagent settings show [--json]`, through the settings.get tool. */
export async function settingsCommand(rest: string[], f: Flags, call: ToolCall): Promise<Out> {
  if (rest[0] !== undefined && rest[0] !== "show") return fail(`Usage: tabagent settings show [--json]   (change preferences with \`tabagent settings.change --json '{"changes":{...}}'\`)`);
  const resp = await call("settings.get", {});
  if (!resp.ok) return errorOut(resp);
  const snap = resp.result as SettingsSnapshot;
  return ok(f.json ? [JSON.stringify(snap, null, 2)] : formatSettings(snap));
}

/** #106: `tabagent kill`, through session.kill_all. Works without a session; resuming is panel-only. */
export async function killCommand(call: ToolCall): Promise<Out> {
  const resp = await call("session.kill_all", {});
  if (!resp.ok) return errorOut(resp);
  const already = (resp.result as { alreadyPaused?: boolean } | undefined)?.alreadyPaused;
  return ok([already ? "Agents were already stopped." : "Stopped all agents.", "Only the user can resume: press Resume in the TabAgent side panel."]);
}

// ---------------------------------------------------------------------------
// #189: tabagent sessions
// ---------------------------------------------------------------------------
const SESSIONS_USAGE = 'Usage: tabagent sessions [list] [--json] | rename <id> <name> (an empty name "" resets it)';

/**
 * The user's session names (~/.tabagent/session-names.json). A rename here reaches an open side panel within a
 * few seconds. Local-owner CLI only: no tool renames a session.
 */
export function sessionsCommand(rest: string[], f: Flags, o: { names?: SessionNameStore; recordingsRoot?: string; claudeSessionId?: (pid: number, startedAt: number) => string | undefined } = {}): Out {
  const names = o.names ?? new SessionNameStore();
  const sub = rest[0] ?? "list";
  const recorded = () => new RecordingStore(o.recordingsRoot ?? recordingsDir()).list();
  if (sub === "list") {
    const all = names.all();
    if (f.json) return ok([JSON.stringify(Object.entries(all).map(([key, name]) => ({ key, name })))]);
    // Recorded sessions too, with the key a rename would use, so there is something to copy.
    const keys = new Map(Object.entries(all).map(([k, n]) => [k, n] as [string, string | undefined]));
    for (const r of recorded()) {
      const key = resolveSessionKey(r.sessionId, { recordings: [r] });
      if ("key" in key && !keys.has(key.key)) keys.set(key.key, undefined);
    }
    if (!keys.size) return ok(["No sessions renamed yet. Rename one in the side panel (the pencil) or: tabagent sessions rename <id> <name>"]);
    return ok([...keys].map(([key, name]) => `${key}${name ? `  ${name}` : "  (not renamed)"}`));
  }
  if (sub === "rename") {
    const id = rest[1];
    if (!id || rest.length < 3) return fail(SESSIONS_USAGE);
    const r = resolveSessionKey(id, { recordings: recorded(), claudeSessionId: o.claudeSessionId ?? ((pid, at) => claudeSessionIdOf(pid, at)) });
    if ("error" in r) return fail(r.error);
    const name = names.set(r.key, rest.slice(2).join(" "));
    return ok([name ? `Renamed ${r.key} to "${name}".` : `Reset the name of ${r.key}.`]);
  }
  return fail(SESSIONS_USAGE);
}

export function helpText(): string {
  return `tabagent v${BRIDGE_VERSION} — let AI agents drive your real Chrome

Usage:
  tabagent serve [--port N]            Run the bridge (prints a pairing code)
  tabagent mcp [--profile core,dev] [--browser <name>]
                                       MCP stdio server; proxies to the bridge, starting one in the background if needed.
                                       --browser (or TABAGENT_BROWSER) picks the Chrome profile for the whole session
  tabagent pair                        Mint a new pairing code on the running bridge (one per Chrome profile)
  tabagent status                      Bridge status, every connected Chrome profile (and the pairing code when unpaired)
  tabagent profiles [list] | default <name|id> | default --clear
                                       Chrome profiles paired with this bridge, and the default for new sessions
  tabagent tools [--profile P]         List tools (profiles: ${PROFILES.join(", ")})
  tabagent token create --name N [--caps read|act|full] [--sites a.com,*.b.com] [--auto-captcha] [--viewer]
  tabagent token list | revoke <name> | auto-captcha <name> on|off
  tabagent captcha enable [capsolver|2captcha|vision] [--fallback vision] [--base-url URL --model M]
  tabagent captcha disable [provider] | status [--check]   CAPTCHA solving (key read from stdin or env)
  tabagent audit tail [-n 50] [--follow]
  tabagent tasks [--since 7d] [-n 20] [--json]   Timed tasks from the audit log (--json: one task per line)
  tabagent tasks show <taskId> [--json]          One task's calls with durations and waits
  tabagent sessions [list] [--json] | rename <id> <name>   The names you gave sessions ("" resets one)
  tabagent recordings [list] [--session S] [--run R] [--json] | show <id> [--json] | delete <id> | prune [--dry-run]
                                       Session recordings (masked steps; turned on in the side panel).
                                       list --json prints one JSON array (docs/recording-format.md)
  tabagent watch [--session <id> | --run <id>] [--format kitty|iterm|text] [--fps n] [--once]
                                       Watch an agent's tab live in this terminal (default: the active session).
                                       Kitty graphics in Ghostty, kitty and WezTerm; inline images in iTerm2; else text.
                                       Keys: q quit, p pause, s save the frame. Needs \`tabagent config live.enabled on\`
  tabagent watch --list [--json]       Sessions you can watch
  tabagent extension reload [--browser <name>]   Reload the TabAgent extension from disk (every connected profile)
                                       and wait for it to reconnect; prints its version and build id
  tabagent extension version [--json]  The connected extension's version and build id, per Chrome profile
  tabagent settings show [--json]      Denylist, site policies, YOLO and preferences (never secrets)
  tabagent kill                        Stop every agent now (resume only from the side panel)
  tabagent approve [<n> once|always|deny]   List or answer pending prompts with Touch ID (macOS)
  tabagent approve --phone [--ttl 60]  One-time phone page for prompts (Touch ID first; needs handoff.remote)
  tabagent approve --pair-phone --name <phone>   Pair a phone: it approves prompts with its passkey (Face ID)
                                       from https://<approvals.publicName>/approve (Touch ID first; macOS).
                                       Waits for the phone, then you confirm its code here with y
  tabagent approve --list-phones | --revoke-phone <name>   Paired phones
  tabagent setup claude [--scope user|project|local] [--profile P] [--channels] [--dry-run] [--local]
                                       Point Claude Code's tabagent MCP server at the latest TabAgent
  tabagent setup codex [--profile P] [--dry-run] [--local]   The same for Codex
  tabagent skill install [--claude] [--codex] [--force] | uninstall | print
  tabagent details [show [--reveal]] | setup | set <key> <value> | unset <key> | path
                                       Your personal details for form filling (name, phone, address), kept in
                                       ~/.tabagent/details.json (0600), outside any repo; agents read them with form.details
  tabagent config [show] | add-upload-dir <dir> | set port <n> | set task-idle <minutes>
  tabagent config auth.sms on|off      SMS/iMessage one-time codes for auth.code (macOS)
  tabagent config handoff.remote on|off        Phone page for auth.handoff on the Tailscale address
  tabagent config handoff.webhook <url>|off    POST a notice with the link when a handoff starts
  tabagent config handoff.timeoutMin <n>|default   Handoff wait (default 5 min; 30 with remote on)
  tabagent config approvals.publicName <name>|off  This machine's Tailscale HTTPS name for the paired-phone page;
                                       then: tailscale serve --bg --https=443 http://127.0.0.1:47617
  tabagent config approvals.notify <https url>|off   Discord webhook: one post per new prompt (no approve link)
  tabagent config approvals.machineLabel <label>|default   The machine's name in those posts (default: hostname)
  tabagent config gmail.allow on|off   Let agents use Gmail: read, write, reply (default off; every send still asks)
  tabagent config live.enabled on|off  Live view of agent tabs outside the browser, GET /v1/live (default off)
  tabagent config live.fps <1-5>|default   Live frames per second (default 2); live.allowGmail on|off (default off)
  tabagent config live.unmasked on|off  Show sensitive fields in the live view, unmasked (default off; recordings stay masked)
  tabagent config replay.record off|always     Record every agent session (default off; the panel toggles per session)
  tabagent config replay.motion off|on         Recordings also keep motion, a masked DOM replay (default off)
  tabagent config replay.motionMaxMB <n>       Motion kept per recording (default 50 MB)
  tabagent config replay.idleCloseMinutes <n>  Close a recording after n minutes without a tool call (1-60, default 2)
  tabagent config replay.retentionDays <n> | replay.maxGB <n>   Recording retention (default 14 days / 2 GB)
  tabagent config replay.s3.<key> <value>|off  S3 upload of recordings: bucket, prefix, profile, region, sse, kmsKeyId, auto
  tabagent recordings upload <id> [--force]     Upload a recording to S3 with your AWS CLI (--force: past a masking refusal)
  tabagent recordings share <id> [--expires 1h..7d]   Presigned links to an uploaded recording's replay.zip and manifest
  tabagent doctor                      Check sign-in prerequisites (Full Disk Access, op, bw)
  tabagent bitwarden enable|disable|login|unlock|lock|status
  tabagent <tool> --json '{...}' [--param value ...] [--session S] [--raw] [--out file.png]

Run ids (RD12): set TABAGENT_RUN_ID (and optionally TABAGENT_RUN_LABEL) for \`tabagent mcp\` or a tool call, or send
  the x-tabagent-run header on REST, to tag recordings; then \`tabagent recordings list --run <id> --json\`.

Examples:
  tabagent setup claude --profile core,auth
  claude mcp add tabagent -- npx -y @nolmak/tabagent mcp
  codex mcp add tabagent -- npx -y @nolmak/tabagent mcp
  tabagent nav.goto --json '{"url":"https://example.com"}'
  tabagent page.snapshot
  tabagent act.click --ref e7
  tabagent page.screenshot --out shot.png`;
}

// ---------------------------------------------------------------------------
// #108: tabagent approve
// ---------------------------------------------------------------------------
export interface ApproveDeps {
  platform: NodeJS.Platform;
  /** Authenticated call to the running bridge (local owner). */
  api: (path: string, method?: string, body?: unknown) => Promise<any>;
  now?: () => number;
  /** Stage 0a --pair-phone: print a line now (the URL, before waiting for the phone). */
  say?: (line: string) => void;
  /** Stage 0a --pair-phone: ask the owner at this terminal; absent when stdin is not a terminal. */
  ask?: (question: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

const CLI_ORDER: PromptAnswer[] = ["once", "always", "deny"];
const answersOf = (p: MirroredPrompt) => CLI_ORDER.filter((a) => p.answers.includes(a));
const NOT_MAC =
  "tabagent approve needs macOS: it confirms it is you with Touch ID or your login password (LocalAuthentication). On this system, answer in the TabAgent side panel, or open a one-time phone approval link from the side panel (Settings → Phone link for approvals; needs `tabagent config handoff.remote on`).";
const NO_PAIR =
  "tabagent approve --pair-phone needs a presence check at this machine (Touch ID or the login password, macOS only). This system has none. Pairing from a “Pair a phone” button in the side panel (stage 0b) is not built yet; until then, answer in the TabAgent side panel or open a phone approval link from it.";
const BY_TEXT: Record<string, string> = { panel: "in the side panel", phone: "on the phone page", passkey: "on the paired phone", "cli-presence": "with tabagent approve" };

/** Stage 0a: --pair-phone, --list-phones, --revoke-phone. Listing and revoking work on any platform. */
async function phonesCommand(f: Flags, d: ApproveDeps): Promise<Out> {
  if (f["list-phones"]) {
    const r = await d.api("/v1/approvals/phones");
    if (!r?.ok) return fail(`Could not list phones: ${r?.error?.message ?? "the bridge did not answer"}`);
    const phones = (r.phones ?? []) as { name: string; backupEligible: boolean; createdAt: string; lastUsedAt?: string; credentialId: string; current?: boolean }[];
    if (!phones.length) return ok(["No paired phones. Pair one with `tabagent approve --pair-phone --name <phone>` (needs `tabagent config approvals.publicName`)."]);
    return ok([
      ...(r.publicName ? [`Approvals page: https://${r.publicName}/approve`] : ["Approvals page: no approvals.publicName set"]),
      ...phones.map(
        (p) =>
          `  ${p.name}  ${p.backupEligible ? "synced passkey" : "device-bound passkey"}  paired ${p.createdAt.slice(0, 10)}${p.lastUsedAt ? `, last used ${p.lastUsedAt.slice(0, 16).replace("T", " ")}` : ""}${p.current === false ? "  (paired under another name: pair again)" : ""}`,
      ),
    ]);
  }
  if (f["revoke-phone"] !== undefined) {
    const name = typeof f["revoke-phone"] === "string" ? f["revoke-phone"] : "";
    if (!name) return fail("Usage: tabagent approve --revoke-phone <name>");
    const r = await d.api("/v1/approvals/phones/revoke", "POST", { name });
    if (!r?.ok) return fail(r?.error?.message ?? "The bridge refused");
    return ok([`Revoked “${r.removed}”. Its passkey can no longer approve anything here, and its page session ended.`]);
  }
  // --pair-phone
  if (d.platform !== "darwin") return fail(NO_PAIR);
  const name = typeof f.name === "string" ? f.name : "";
  if (!name) return fail("Usage: tabagent approve --pair-phone --name <phone>");
  // The owner confirms at the machine, so this needs a terminal to answer in (not a pipe).
  if (!d.ask) return fail("tabagent approve --pair-phone needs an interactive terminal at the machine: you confirm the pairing there.");
  const say = d.say ?? (() => {});
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const r = await d.api("/v1/approvals/phones/pair", "POST", { name });
  if (!r?.ok) return fail(`Not paired: ${r?.error?.message ?? "the bridge refused"}${r?.error?.hint ? `\n${r.error.hint}` : ""}`);
  say(r.url);
  say(`Open it on the phone within 10 minutes (until ${new Date(r.expiresAt).toLocaleTimeString()}) and create the passkey. One-time: the first device to finish gets it.`);
  say("Waiting for the phone…");
  let st: any;
  for (;;) {
    st = await d.api("/v1/approvals/phones/pair/status", "POST", { pairingId: r.pairingId });
    if (!st?.ok || st.state !== "open") break;
    await sleep(1000);
  }
  if (st?.state !== "finished") return fail(PAIR_END_TEXT[st?.state] ?? "Not paired: the pairing ended.");
  const kind = st.backupEligible ? "synced passkey (iCloud Keychain or similar: any of your devices holding it can approve)" : "device-bound passkey";
  const answer = await d.ask(`A device finished pairing as “${st.name}” with a ${kind}.\nCode: ${st.code}\nDoes the phone show the same code? Type y to pair it, anything else to refuse: `);
  const yes = answer === "y";
  const c = await d.api("/v1/approvals/phones/pair/confirm", "POST", { pairingId: r.pairingId, confirm: yes });
  if (!yes) return fail("Not paired: refused here. Nothing was stored.");
  if (!c?.ok) return fail(`Not paired: ${c?.error?.message ?? PAIR_END_TEXT[c?.state] ?? "the bridge refused"}`);
  return ok([
    `Paired “${c.phone.name}” (${c.phone.backupEligible ? "synced passkey" : "device-bound passkey"}). It approves prompts at https://${String(r.url).split("/")[2]}/approve.`,
  ]);
}

const PAIR_END_TEXT: Record<string, string> = {
  expired: "Not paired: no phone finished within 10 minutes (or the confirmation timed out). Nothing was stored.",
  failed: "Not paired: the bridge refused the passkey (it failed the checks). Nothing was stored.",
  refused: "Not paired: refused. Nothing was stored.",
  unknown: "Not paired: the bridge no longer knows this pairing (did it restart?). Nothing was stored.",
};

const OUTCOME_TEXT: Record<string, string> = {
  expired: "The prompt expired before the answer arrived; nothing was applied.",
  not_found: "That prompt is no longer pending.",
  not_offered: "That answer is not offered for this prompt.",
  disabled: "Answering outside the side panel is off. Turn on “Answer prompts outside this panel” in the TabAgent side panel settings.",
  busy: "Another approval is in progress.",
  no_extension: "The TabAgent extension is not connected.",
};

function promptLines(p: MirroredPrompt, n: number, now: number): string[] {
  const left = Math.max(0, Math.round((p.expires - now) / 1000));
  return [
    `${n}. ${p.title}`,
    `   ${p.detail}`,
    ...(p.summary ? [`   ${p.summary}`] : []),
    ...p.reasons.map((r) => `   - ${r}`),
    `   Tool: ${p.tool} · ${left}s left · answers: ${answersOf(p).join(" | ")}${p.alwaysLabel && p.answers.includes("always") ? ` (always = “${p.alwaysLabel}”)` : ""}`,
  ];
}

/**
 * List pending prompts, or answer one. The bridge runs the presence check (Touch ID / password) itself
 * before it relays the answer; this command sends only {promptId, answer}, so no flag can skip it.
 */
export async function approveCommand(pos: string[], f: Flags, d: ApproveDeps): Promise<Out> {
  if (f["pair-phone"] || f["list-phones"] || f["revoke-phone"] !== undefined) return phonesCommand(f, d);
  if (d.platform !== "darwin") return fail(NOT_MAC);
  const now = (d.now ?? Date.now)();
  if (f.phone) {
    const ttl = typeof f.ttl === "string" && Number.isFinite(Number(f.ttl)) ? Number(f.ttl) : undefined;
    const r = await d.api("/v1/approvals/phone", "POST", ttl === undefined ? {} : { ttlMin: ttl });
    if (!r?.ok) return fail(`No phone link: ${r?.error?.message ?? "the bridge refused"}${r?.error?.hint ? `\n${r.error.hint}` : ""}`);
    return ok([
      r.url,
      `One-time link: the first device to open it gets it. Valid until ${new Date(r.expiresAt).toLocaleTimeString()}, while outside approvals stay on.`,
      "Open it on your phone (on your tailnet). Anyone with this link can answer your prompts: do not paste it anywhere an agent can read.",
    ]);
  }
  const list = await d.api("/v1/approvals");
  if (!list?.ok) return fail(`Could not list prompts: ${list?.error?.message ?? "the bridge did not answer"}`);
  if (!list.enabled) return fail(OUTCOME_TEXT.disabled);
  const prompts = (list.prompts ?? []) as MirroredPrompt[];
  if (!pos.length) {
    if (!prompts.length) return ok(["No pending TabAgent prompts."]);
    const out = ["Pending TabAgent prompts:", ""];
    prompts.forEach((p, i) => out.push(...promptLines(p, i + 1, now), ""));
    out.push("Answer one (asks for Touch ID or your login password):", "  tabagent approve <number> once|always|deny");
    return ok(out);
  }
  const [which, answer] = pos;
  const p = /^\d+$/.test(which) ? prompts[Number(which) - 1] : prompts.find((x) => x.promptId === which);
  if (!p) return fail(`No pending prompt ${JSON.stringify(which)}. Run \`tabagent approve\` to list them.`);
  if (!(CLI_ORDER as string[]).includes(answer ?? "")) return fail("Usage: tabagent approve <number> once|always|deny");
  if (!p.answers.includes(answer as PromptAnswer)) return fail(`This prompt offers ${answersOf(p).join(" | ")}.`);
  const r = await d.api("/v1/approvals/answer", "POST", { promptId: p.promptId, answer });
  if (r?.ok) return ok([`${answerLabel(answer as PromptAnswer, p.alwaysLabel)}: ${p.title}`, "Confirmed with Touch ID or your password."]);
  if (r?.outcome === "already_answered") return fail(`Already answered${r.by ? ` (${BY_TEXT[r.by] ?? "elsewhere"})` : ""}; nothing changed.`);
  return fail(r?.error?.message ?? OUTCOME_TEXT[r?.outcome] ?? "The answer was not applied.");
}

// ---------------------------------------------------------------------------
// Several Chrome profiles (docs/specs/multi-profile.md): `tabagent status` and `tabagent profiles`
// ---------------------------------------------------------------------------
interface BrowserRow {
  id: string;
  name: string;
  connected: boolean;
  isDefault: boolean;
  tabCount: number | null;
}

/** One line per Chrome profile: name, short id, state, tabs, default. */
function browserLines(browsers: BrowserRow[]): string[] {
  const w = Math.max(...browsers.map((b) => b.name.length), 4);
  return browsers.map((b) => {
    const state = b.connected ? `connected${b.tabCount != null ? `, ${b.tabCount} tab${b.tabCount === 1 ? "" : "s"}` : ""}` : "not connected";
    return `  ${b.isDefault ? "*" : " "} ${b.name.padEnd(w)}  ${b.id.slice(0, 8).padEnd(8)}  ${state}${b.isDefault ? ", default" : ""}`;
  });
}

/** `tabagent status` body from GET /v1/status. With at most one browser it reads exactly as before (D5). */
export function statusLines(s: Record<string, any>, port: number): string[] {
  const out = [`Bridge: running v${s.bridgeVersion} (protocol ${s.protocolVersion}) on 127.0.0.1:${port}`];
  const browsers: BrowserRow[] = Array.isArray(s.browsers) ? s.browsers : [];
  if (browsers.length > 1) {
    out.push(`Chrome profiles: ${browsers.filter((b) => b.connected).length} connected${s.paired ? "" : " — not paired yet"}`);
    out.push(...browserLines(browsers));
  } else out.push(`Extension: ${s.extension ? `connected (v${s.extensionVersion})` : "NOT connected"}${s.paired ? "" : " — not paired yet"}`);
  if (!s.extension) out.push(s.pairCode ? `Pairing code: ${s.pairCode}  (enter it in the TabAgent side panel)` : "No valid pairing code; run `tabagent pair`.");
  out.push(`Sessions: ${s.mcpSessions} MCP-HTTP, ${s.restSessions} REST/stdio`);
  return out;
}

export type Api = (path: string, method?: string, body?: unknown) => Promise<any>;

/** `tabagent profiles [list] | default <name|id> | default --clear`. */
export async function profilesCommand(rest: string[], f: Flags, api: Api): Promise<Out> {
  const sub = rest[0] ?? "list";
  if (sub === "list") {
    const r = await api("/v1/browsers");
    if (!r?.ok) return fail(`${r?.error?.code ?? "INTERNAL"}: ${r?.error?.message ?? "Could not list Chrome profiles"}`);
    if (!r.browsers.length) return ok(["No Chrome profile has connected yet. Pair one: open the TabAgent side panel and enter the code from `tabagent pair`."]);
    return ok([...browserLines(r.browsers), "", "* = default for sessions that name no profile (`tabagent profiles default <name>`)."]);
  }
  if (sub === "default") {
    const want = f.clear ? null : rest[1];
    if (want === undefined) return fail("Usage: tabagent profiles default <name|id> | default --clear");
    const r = await api("/v1/browsers/default", "POST", { browser: want });
    if (!r?.ok) return fail(`${r?.error?.code ?? "INTERNAL"}: ${r?.error?.message ?? "Could not set the default"}`);
    if (!r.defaultBrowser) return ok(["No default Chrome profile: new sessions use the first connected one."]);
    const b = (r.browsers as BrowserRow[]).find((x) => x.id === r.defaultBrowser);
    return ok([`Default Chrome profile: ${b?.name ?? r.defaultBrowser} (${String(r.defaultBrowser).slice(0, 8)}). Sessions already bound keep their profile.`]);
  }
  return fail("Usage: tabagent profiles [list] | default <name|id> | default --clear");
}
