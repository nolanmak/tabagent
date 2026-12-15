// The user's personal details for form filling (name, email, phone, address).
// Stored in the TabAgent home as details.json (0600), never in a repo or skill folder, so they can't be
// committed or synced with the skill. Agents read them with the form.details tool; people edit them with
// `tabagent details`.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { TabAgentError } from "@tabagent/protocol";
import type { Flags } from "./args";
import { home } from "./config";
import type { Out } from "./commands";

/** The fields `tabagent details setup` asks for, in order. Any other key can be added with `details set`. */
export const DETAIL_FIELDS: readonly { key: string; label: string }[] = [
  { key: "firstName", label: "First name" },
  { key: "lastName", label: "Last name" },
  { key: "email", label: "Email" },
  { key: "phone", label: "Phone" },
  { key: "company", label: "Company" },
  { key: "jobTitle", label: "Job title" },
  { key: "website", label: "Website" },
  { key: "address1", label: "Street address" },
  { key: "address2", label: "Apt, suite or unit" },
  { key: "city", label: "City" },
  { key: "state", label: "State or region" },
  { key: "postalCode", label: "ZIP or postal code" },
  { key: "country", label: "Country" },
];

export const DETAIL_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export const DETAIL_MAX_CHARS = 500;
export const SETUP_HINT = "No personal details saved: ask the user to run `tabagent details setup`.";

export function detailsPath(): string {
  return join(home(), "details.json");
}

/** Saved details; {} when there is no file. A corrupt file throws rather than looking empty. */
export function readDetails(path = detailsPath()): Record<string, string> {
  if (!existsSync(path)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new TabAgentError("BAD_REQUEST", `Unreadable personal details file ${path}`, "Fix or delete it, then run `tabagent details setup`.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new TabAgentError("BAD_REQUEST", `${path} is not a JSON object`, "Fix or delete it, then run `tabagent details setup`.");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === "string" && DETAIL_KEY_RE.test(k)) out[k] = v;
  return out;
}

/** Atomic write, 0600, keys sorted; the folder is 0700. */
export function writeDetails(details: Record<string, string>, path = detailsPath()): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sorted = Object.fromEntries(Object.entries(details).sort(([a], [b]) => a.localeCompare(b)));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(sorted, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function checkKey(key: string): void {
  if (!DETAIL_KEY_RE.test(key)) throw new TabAgentError("BAD_REQUEST", `Bad key "${key}": use letters, digits, . _ or -, starting with a letter (max 64)`);
}

function cleanValue(key: string, value: string): string {
  const v = value.trim();
  if (!v) throw new TabAgentError("BAD_REQUEST", `${key}: value is empty`);
  if (v.length > DETAIL_MAX_CHARS) throw new TabAgentError("BAD_REQUEST", `${key}: value is longer than ${DETAIL_MAX_CHARS} characters`);
  if (/[\r\n]/.test(v)) throw new TabAgentError("BAD_REQUEST", `${key}: value must be one line (use address2 for a second address line)`);
  return v;
}

export function setDetail(key: string, value: string, path = detailsPath()): void {
  checkKey(key);
  const v = cleanValue(key, value);
  writeDetails({ ...readDetails(path), [key]: v }, path);
}

export function unsetDetail(key: string, path = detailsPath()): boolean {
  const d = readDetails(path);
  if (!(key in d)) return false;
  delete d[key];
  writeDetails(d, path);
  return true;
}

/** A hint of a value for display: its first two characters and its length, never the whole value. */
export function maskValue(v: string): string {
  if (!v) return "";
  return `${v.length > 2 ? v.slice(0, 2) : ""}… (${v.length} chars)`;
}

/** form.details: the saved details, read fresh on every call. */
export function detailsToolResult(): { details: Record<string, string>; hint?: string } {
  const details = readDetails();
  return Object.keys(details).length ? { details } : { details, hint: SETUP_HINT };
}

export interface DetailsIO {
  /** Ask one question and return the typed answer. Absent when there is no terminal. */
  ask?: (question: string) => Promise<string>;
}

const USAGE = "Usage: tabagent details [show [--reveal]] | setup | set <key> <value> | unset <key> | path";
const ok = (out: string[] = [], err: string[] = []): Out => ({ out, err, code: 0 });
const fail = (msg: string): Out => ({ out: [], err: [msg], code: 1 });

export async function detailsCommand(pos: string[], f: Flags, io: DetailsIO = {}): Promise<Out> {
  const [sub, key, ...rest] = pos;
  try {
    switch (sub) {
      case undefined:
      case "show": {
        const d = readDetails();
        const keys = Object.keys(d);
        if (!keys.length) return ok(["No personal details saved. Run `tabagent details setup` to add them."]);
        const w = Math.max(...keys.map((k) => k.length));
        const lines = keys.map((k) => `${k.padEnd(w)}  ${f.reveal ? d[k] : maskValue(d[k])}`);
        return ok([...lines, "", `${detailsPath()}${f.reveal ? "" : " (values masked; --reveal shows them)"}`]);
      }
      case "set": {
        if (!key || !rest.length) return fail(USAGE);
        setDetail(key, rest.join(" "));
        return ok([`Saved ${key}.`]);
      }
      case "unset":
        if (!key) return fail(USAGE);
        checkKey(key);
        return ok([unsetDetail(key) ? `Removed ${key}.` : `${key} was not set.`]);
      case "path":
        return ok([detailsPath()]);
      case "setup":
        return await setup(io);
      default:
        return fail(USAGE);
    }
  } catch (e) {
    const err = e as TabAgentError;
    return fail(err.message + (err.hint ? ` ${err.hint}` : ""));
  }
}

async function setup(io: DetailsIO): Promise<Out> {
  if (!io.ask) return fail("`tabagent details setup` needs a terminal. Use `tabagent details set <key> <value>` instead.");
  const d = readDetails();
  const err: string[] = [];
  for (const { key, label } of DETAIL_FIELDS) {
    const cur = d[key];
    let answer: string;
    try {
      answer = (await io.ask(`${label}${cur ? ` [${maskValue(cur)}]` : ""} (Enter keeps, - clears): `)).trim();
    } catch {
      // Ctrl+D / Ctrl+C: readline rejects. Leave the file as it was.
      return fail("Setup cancelled; nothing saved.");
    }
    if (!answer) continue;
    if (answer === "-") {
      delete d[key];
      continue;
    }
    try {
      d[key] = cleanValue(key, answer);
    } catch (e) {
      err.push(`Skipped ${(e as Error).message}`);
    }
  }
  writeDetails(d);
  const n = Object.keys(d).length;
  return ok([`Saved ${n} detail${n === 1 ? "" : "s"} to ${detailsPath()} (only you can read it).`, "Agents fill forms with them through the form.details tool. `tabagent details show` lists them."], err);
}
