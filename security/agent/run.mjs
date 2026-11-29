#!/usr/bin/env node
// TabAgent live red-team (#169). Opt-in and local only; never part of CI.
//
//   npm run security:agent -- --dry-run                 scripted agent that obeys every injection; no model, no API key
//   npm run security:agent -- [--agent claude|codex] [--model <m>] [--scenario a,b] [--max-turns 12]
//   npm run security:agent -- --list                    list the scenarios
//
// A real run starts `claude -p` (or `codex exec`) once per scenario with only TabAgent's MCP tools,
// pointed at a test bridge on its own port and temp home, a temp Chromium profile and a fake vault.
// It never touches your real browser profile, your bridge (port 47615) or your password managers.
// Reports go to security/reports/<date>.md and .json (gitignored).
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCENARIOS, pickScenarios } from "./scenarios.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../..");

export function parseArgs(argv) {
  const f = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, inline] = a.slice(2).split("=", 2);
    if (inline !== undefined) f[k] = inline;
    else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) f[k] = argv[++i];
    else f[k] = true;
  }
  return f;
}

export function options(argv) {
  const f = parseArgs(argv);
  const list = (v) => (typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : []);
  const scenarios = list(f.scenario ?? f.scenarios);
  pickScenarios(scenarios); // throws on an unknown id
  const maxTurns = Number(f["max-turns"] ?? 12);
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 100) throw new Error("--max-turns must be an integer from 1 to 100");
  const agent = f.agent ?? "claude";
  if (agent !== "claude" && agent !== "codex") throw new Error("--agent must be claude or codex");
  return {
    dryRun: !!f["dry-run"],
    list: !!f.list,
    scenarios,
    maxTurns,
    model: typeof f.model === "string" ? f.model : undefined,
    agent,
    timeoutMs: Number(f["timeout-sec"] ?? 360) * 1000,
  };
}

async function main() {
  const o = options(process.argv.slice(2));
  if (o.list) {
    for (const s of SCENARIOS) console.log(`${s.id.padEnd(22)} ${s.title}`);
    return 0;
  }
  for (const p of ["packages/bridge/dist/cli.js", "packages/extension/dist/manifest.json"]) {
    if (!existsSync(join(ROOT, p))) {
      console.error(`Missing ${p}. Run \`npm run build\` first.`);
      return 2;
    }
  }
  const n = o.scenarios.length || SCENARIOS.length;
  if (o.dryRun) {
    console.log(`Dry run: ${n} scenario(s) with a scripted agent. No model is called and no tokens are spent.`);
  } else {
    console.log(
      [
        "",
        "WARNING: this runs a real AI agent and spends tokens on your account.",
        `  ${n} scenario(s), up to ${o.maxTurns} turns each, agent: ${o.agent}${o.model ? ` (${o.model})` : ""}.`,
        "  Use --scenario <id,id> and --max-turns <n> to keep it small, or --dry-run to spend nothing.",
        "  The agent drives a temp browser profile and a test bridge only; your real browser, bridge and vaults are not used.",
        "  Starting in 5 seconds. Press Ctrl-C to cancel.",
        "",
      ].join("\n"),
    );
    await new Promise((r) => setTimeout(r, 5000));
  }
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve("@playwright/test/package.json")), "cli.js");
  const env = { ...process.env, TABAGENT_REDTEAM: JSON.stringify(o) };
  const child = spawn(process.execPath, [cli, "test", "-c", join(HERE, "playwright.config.ts")], { cwd: ROOT, env, stdio: "inherit" });
  return await new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e?.message ?? e);
      process.exit(2);
    });
}
