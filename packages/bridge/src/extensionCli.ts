// #224 `tabagent extension reload | version`: with the CLI's own secret (cli.ts), never an agent token.
import { EXTENSION_RELOAD_MANUAL_HINT } from "@tabagent/protocol";
import type { Flags } from "./args";
import type { Out } from "./commands";
import type { Build, ReloadResult } from "./extensionReload";

export type ExtensionApi = (path: string, method?: string, body?: unknown) => Promise<any>;

const USAGE = "Usage: tabagent extension reload [--browser <name|id>] | version [--json]";

const build = (b: Build) => `${b.version}${b.buildId ? ` build ${b.buildId}` : ""}`;

function bridgeError(r: any): Out {
  const e = r?.error ?? { code: "INTERNAL", message: "Unexpected answer from the bridge" };
  const err = [`${e.code}: ${e.message}`];
  // A bridge from before #224 has no such route: the running daemon is older than this CLI.
  if (e.code === "NOT_FOUND" && /\/v1\/extension/.test(String(e.message))) err.push("The running bridge is older than this CLI; restart the bridge (stop `tabagent serve`; `tabagent mcp` starts a fresh one).");
  return { out: [], err, code: 1 };
}

export async function extensionCommand(pos: string[], f: Flags, api: ExtensionApi): Promise<Out> {
  const sub = pos[0];
  if (sub === "reload") {
    const body = typeof f.browser === "string" ? { browser: f.browser } : {};
    const r = await api("/v1/extension/reload", "POST", body);
    if (!Array.isArray(r?.results)) return bridgeError(r);
    const out: string[] = [];
    const err: string[] = [];
    for (const x of r.results as ReloadResult[]) {
      if (x.outcome === "reloaded" && x.to) {
        out.push(`Reloaded TabAgent in "${x.name}": ${build(x.to)} (was ${build(x.from)})`);
        if (x.to.buildId && x.to.buildId === x.from.buildId) err.push(`"${x.name}": same build as before; rebuild the extension (npm run build) and sync dist/ into the folder Chrome loads first if you expected a change.`);
        continue;
      }
      err.push(`"${x.name}": ${x.message ?? x.outcome}`);
      if (x.hint) err.push(`  ${x.hint}`);
    }
    return { out, err, code: r.ok ? 0 : 1 };
  }
  if (sub === "version") {
    const r = await api("/v1/extension", "GET");
    if (!Array.isArray(r?.browsers)) return bridgeError(r);
    if (f.json) return { out: [JSON.stringify(r.browsers, null, 2)], err: [], code: 0 };
    if (!r.browsers.length) return { out: [], err: ["No TabAgent extension is connected."], code: 1 };
    const out = (r.browsers as (Build & { name: string; reload: boolean })[]).map((b) =>
      b.reload ? `"${b.name}": ${build(b)}` : `"${b.name}": ${build(b)} (no build id; reload it by hand once: chrome://extensions → ↻)`,
    );
    return { out, err: [], code: 0 };
  }
  return { out: [], err: [USAGE, `Without reload support (older builds): ${EXTENSION_RELOAD_MANUAL_HINT}`], code: 1 };
}
