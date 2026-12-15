// Bridge config (D32): ~/.tabagent (or TABAGENT_HOME), dir 0700, config.json 0600.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PORT, TASK_LIMITS, type Cap } from "@tabagent/protocol";

export interface TokenRec {
  name: string;
  /** SHA-256 hex of the token; the plaintext is never stored. */
  hash: string;
  cap: Cap;
  sites: string[];
  created: string;
  /** #61: act.click / form.submit solve a blocking CAPTCHA on their own. Default off. */
  autoCaptcha?: boolean;
  /** #218 LV5: may watch every principal's sessions live (`tabagent token create <name> --viewer`). Default off. */
  viewer?: boolean;
}

export interface Config {
  port: number;
  secret: string;
  extensionIds: string[];
  tokens: TokenRec[];
  uploadDirs: string[];
  /** Max bytes downloads.read may return (D31: 5 MB). */
  maxReadBytes: number;
  /** #158: minutes of idle time that end an implicit task (default 5). */
  taskIdleMin?: number;
  /** #171 session recording (docs/specs/session-replay.md RD7, RD12). */
  replay?: ReplayConfig;
  /** #188 "Allow agents in Gmail": `tabagent config gmail.allow on|off` or the panel toggle. Unset = off for a fresh install. */
  gmail?: { allow?: boolean };
  /** #218 live view outside the browser (docs/specs/live-view.md LV4): `tabagent config live.*` or the panel toggle. */
  live?: { enabled?: boolean; fps?: number; allowGmail?: boolean; unmasked?: boolean };
  /** Multi-profile MP8: Chrome profiles seen, so offline ones can be listed and named (docs/specs/multi-profile.md). */
  browsers?: KnownBrowser[];
  /** Multi-profile MP5: the owner's default browserId for sessions that name no profile. */
  defaultBrowser?: string;
}

export interface KnownBrowser {
  id: string;
  name: string;
  /** ISO time of its last connection or rename. */
  lastSeen: string;
}

export interface ReplayConfig {
  /** RD12: "always" records every agent session (unattended machines); default off. */
  record?: "off" | "always";
  /** RD7: keep recordings this many days (default 14). */
  retentionDays?: number;
  /** RD7: keep at most this many GB of recordings (default 2). */
  maxGB?: number;
  /** #173: "on" records motion too (the panel's Steps + motion, for unattended machines); default off. */
  motion?: "off" | "on";
  /** #173: compressed motion per recording, in MB (default 50). */
  motionMaxMB?: number;
  /** #199 RD7: close a recording after this many minutes without a tool call (1-60, default 2). */
  idleCloseMinutes?: number;
  /** #199: test-only override of idleCloseMinutes, in seconds (1-3600). Config file only; no CLI sets it. */
  idleCloseSeconds?: number;
}

/** #158: the implicit-task idle gap in ms; a missing or bad value falls back to 5 min. */
export function taskIdleMs(cfg: Pick<Config, "taskIdleMin">): number {
  const m = Number(cfg.taskIdleMin);
  return Number.isFinite(m) && m >= 1 && m <= 24 * 60 ? m * 60_000 : TASK_LIMITS.idleMs;
}

export const MAX_READ_BYTES = 5 * 1024 * 1024;

export function home(): string {
  return process.env.TABAGENT_HOME ?? join(homedir(), ".tabagent");
}
export function configPath() {
  return join(home(), "config.json");
}
export function auditPath() {
  return join(home(), "audit.jsonl");
}
export function defaultUploadDir() {
  return join(home(), "uploads");
}

function ensureDir(dir: string) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* windows */
  }
}

function readRaw(): Partial<Config> | null {
  const p = configPath();
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new Error(`Could not parse ${p}: ${(e as Error).message}`);
  }
}

export function loadConfig(): Config {
  ensureDir(home());
  const raw = readRaw() ?? {};
  // Unknown top-level keys (e.g. `auth`, owned by the auth bridge) are kept as they are.
  const full: Config = {
    ...(raw as object),
    port: raw.port ?? DEFAULT_PORT,
    secret: raw.secret ?? randomBytes(24).toString("base64url"),
    extensionIds: raw.extensionIds ?? [],
    tokens: raw.tokens ?? [],
    uploadDirs: raw.uploadDirs ?? [defaultUploadDir()],
    maxReadBytes: Math.min(raw.maxReadBytes ?? MAX_READ_BYTES, MAX_READ_BYTES),
  };
  if (!raw.uploadDirs) ensureDir(defaultUploadDir());
  const missing = (["port", "secret", "extensionIds", "tokens", "uploadDirs", "maxReadBytes"] as const).some((k) => !(k in raw));
  if (missing) saveConfig(full);
  if (process.env.TABAGENT_PORT) full.port = Number(process.env.TABAGENT_PORT);
  return full;
}

/** Persist config atomically with mode 0600. The port is re-read from disk so an env override never sticks. */
export function saveConfig(cfg: Config) {
  ensureDir(home());
  const p = configPath();
  let port = cfg.port;
  const raw = existsSync(p) ? (() => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } })() : null;
  if (raw && typeof raw.port === "number") port = raw.port;
  else if (process.env.TABAGENT_PORT && Number(process.env.TABAGENT_PORT) === cfg.port) port = DEFAULT_PORT;
  const out: Record<string, unknown> = { ...(raw ?? {}), ...cfg, port };
  // Stage 0a: `approvals` (paired phones) is owned by approvals/phones.ts and always comes from disk, so a
  // long-lived Config snapshot (the daemon's) can never bring back a revoked phone or an old sign count.
  if (raw && raw.approvals !== undefined) out.approvals = raw.approvals;
  else delete out.approvals;
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
  renameSync(tmp, p);
  try {
    chmodSync(p, 0o600);
  } catch {
    /* windows */
  }
}

export function hashToken(t: string) {
  return createHash("sha256").update(t).digest("hex");
}

export function newToken(): string {
  return "tab_" + randomBytes(24).toString("base64url");
}

const PAIR_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newPairCode(): string {
  const b = randomBytes(6);
  const s = [...b].map((x) => PAIR_ALPHABET[x % PAIR_ALPHABET.length]).join("");
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}
