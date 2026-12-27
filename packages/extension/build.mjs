// Build the MV3 extension into dist/. The core package is bundled from its source (tsconfig "paths").
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildIdFor, stampManifest } from "./buildId.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
const watch = process.argv.includes("--watch");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const common = { bundle: true, target: "chrome125", logLevel: "warning", sourcemap: false, legalComments: "none" };

// pagelib first: it is both a file (lite mode) and an inlined string (CDP isolated worlds)
await build({ ...common, entryPoints: [join(here, "src/pagelib/index.ts")], outfile: join(out, "pagelib.js"), format: "iife" });
const pagelibSrc = readFileSync(join(out, "pagelib.js"), "utf8");

await build({
  ...common,
  entryPoints: [join(here, "src/background/index.ts")],
  outfile: join(out, "background.js"),
  format: "esm",
  define: { PAGELIB_SRC: JSON.stringify(pagelibSrc) },
});
const uiEntries = { sidepanel: join(here, "src/ui/sidepanel.ts"), prompt: join(here, "src/ui/prompt.ts"), chat: join(here, "src/ui/chat.ts"), replay: join(here, "src/ui/replay.ts") };
if (existsSync(join(here, "src/ui/authpanel.ts"))) uiEntries.authpanel = join(here, "src/ui/authpanel.ts"); // M6 handoff UI (optional)
await build({ ...common, entryPoints: uiEntries, outdir: out, format: "iife" });

cpSync(join(here, "static"), out, { recursive: true });
// #224: version_name carries a build id so `tabagent extension version` shows which files are loaded.
const buildId = buildIdFor(out);
const manifest = stampManifest(JSON.parse(readFileSync(join(here, "manifest.json"), "utf8")), buildId);
if (process.env.TABAGENT_STORE_BUILD) delete manifest.key; // Web Store assigns its own id
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`extension built -> ${out} (build ${buildId})`);
if (watch) console.log("(watch not implemented; re-run build)");
