// Build the MV3 extension into dist/.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
const manifest = JSON.parse(readFileSync(join(here, "manifest.json"), "utf8"));
if (process.env.TABAGENT_STORE_BUILD) delete manifest.key; // Web Store assigns its own id
// Chrome exposes version_name to the worker without changing the release version.
const buildHash = createHash("sha256").update(JSON.stringify(manifest));
for (const file of readdirSync(out, { recursive: true }).sort()) {
  const path = join(out, file);
  if (!statSync(path).isFile()) continue;
  const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
  buildHash.update(JSON.stringify([file, digest]));
}
manifest.version_name ??= buildHash.digest("hex").slice(0, 12);
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log("extension built ->", out);
if (watch) console.log("(watch not implemented; re-run build)");
