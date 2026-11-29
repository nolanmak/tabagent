// #174: `tabagent recordings upload|share` and `tabagent config replay.s3.*`. Plain functions returning Out so
// they are unit-tested in-process; cli.ts prints. --force exists only here (RD10): no tool or socket op takes it.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { TabAgentError } from "@tabagent/protocol";
import type { Flags } from "../args";
import type { Out } from "../commands";
import { home } from "../config";
import { execRunner, type Runner } from "../setup";
import { parseExpires, shareRecording, uploadRecording, type AuditSink } from "./s3";
import { readS3Config, S3_KEYS, setS3Key } from "./s3-config";

const ok = (out: string[] = [], err: string[] = []): Out => ({ out, err, code: 0 });
const fail = (msg: string): Out => ({ out: [], err: [msg], code: 1 });

export const S3_CONFIG_USAGE = `Usage: tabagent config replay.s3 | replay.s3.<key> <value|off>   keys: ${S3_KEYS.join(", ")}`;
export const RECORDINGS_S3_USAGE = "Usage: tabagent recordings upload <id> [--force] [--json] | share <id> [--expires 1h..7d] [--json]";

export function recordingsRoot(): string {
  return join(home(), "recordings");
}

/** RD1 layout: <root>/<sessionId>/<recordingId>/. */
export function findRecordingDir(id: string, root = recordingsRoot()): string | null {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(id) || id === "." || id === "..") return null;
  if (!existsSync(root)) return null;
  for (const s of readdirSync(root, { withFileTypes: true })) {
    if (!s.isDirectory()) continue;
    const d = join(root, s.name, id);
    if (existsSync(join(d, "manifest.json"))) return d;
  }
  return null;
}

export function s3ConfigCommand(key: string, value: string | undefined, path?: string): Out {
  try {
    if (key === "replay.s3" && value === undefined) return ok([JSON.stringify(readS3Config(path), null, 2)]);
    const sub = key.startsWith("replay.s3.") ? key.slice("replay.s3.".length) : "";
    if (!sub) return fail(S3_CONFIG_USAGE);
    const c = setS3Key(sub, value, path);
    const shown = (c as unknown as Record<string, unknown>)[sub];
    return ok([`replay.s3.${sub} = ${shown === null ? "(unset)" : typeof shown === "boolean" ? (shown ? "on" : "off") : JSON.stringify(shown)}`]);
  } catch (e) {
    return fail(`${(e as Error).message}\n${S3_CONFIG_USAGE}`);
  }
}

export interface RecordingsS3Deps {
  run?: Runner;
  audit?: AuditSink;
  root?: string;
  configPath?: string;
  checkedPath?: string;
  now?: () => Date;
  locate?: (id: string) => string | null;
}

export async function recordingsS3Command(rest: string[], f: Flags, deps: RecordingsS3Deps = {}): Promise<Out> {
  const [sub] = rest;
  let id = rest[1];
  let force = f.force === true;
  // `upload --force <id>`: parseFlags reads the id as --force's value.
  if (typeof f.force === "string") {
    force = true;
    if (!id) id = f.force;
  }
  if ((sub !== "upload" && sub !== "share") || !id) return fail(RECORDINGS_S3_USAGE);
  const dir = (deps.locate ?? ((x: string) => findRecordingDir(x, deps.root)))(id);
  if (!dir) return fail(`NOT_FOUND: No recording ${id}`);
  const cfg = readS3Config(deps.configPath);
  const s3 = { run: deps.run ?? execRunner, audit: deps.audit, checkedPath: deps.checkedPath ?? join(home(), "replay-s3-checked.json"), now: deps.now };
  try {
    if (sub === "upload") {
      const r = await uploadRecording(dir, { cfg, force, caller: "cli" }, s3);
      if (f.json) return ok([JSON.stringify(r)], r.warnings);
      return ok([`Uploaded ${r.id} to ${r.s3Uri} (${r.bytes} bytes, replay.zip ${r.zipBytes} bytes)`], r.warnings.map((w) => `warning: ${w}`));
    }
    const expiresSec = parseExpires(typeof f.expires === "string" ? f.expires : undefined);
    const r = await shareRecording(dir, { cfg, expiresSec, caller: "cli" }, s3);
    if (f.json) return ok([JSON.stringify(r)]);
    return ok([`replay.zip:    ${r.zipUrl}`, `manifest.json: ${r.manifestUrl}`, `Expires ${r.expiresAt}. Anyone with a link can download it until then; open replay.zip with Import on the Replay page.`]);
  } catch (e) {
    const err = e instanceof TabAgentError ? e : new TabAgentError("INTERNAL", (e as Error).message);
    return fail(`${err.code}: ${err.message}${err.hint ? `\nHint: ${err.hint}` : ""}`);
  }
}
