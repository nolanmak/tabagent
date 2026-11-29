import { build } from "esbuild";
import { chmodSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
rmSync(join(here, "dist"), { recursive: true, force: true });
mkdirSync(join(here, "dist"), { recursive: true });
await build({
  entryPoints: [join(here, "src/cli.ts")],
  outfile: join(here, "dist/cli.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  external: ["@modelcontextprotocol/sdk", "@modelcontextprotocol/sdk/*", "ws", "zod"],
  banner: { js: "#!/usr/bin/env node" },
  logLevel: "warning",
});
chmodSync(join(here, "dist/cli.js"), 0o755);
// #176 RD12: the standalone replay player for dashboards (one dependency-free browser file, plus its CSS).
const playerCss = readFileSync(join(here, "src/replay-player/replay-player.css"), "utf8");
mkdirSync(join(here, "dist/replay-player"), { recursive: true });
await build({
  entryPoints: [join(here, "src/replay-player/entry.ts")],
  outfile: join(here, "dist/replay-player/replay-player.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  globalName: "TabAgentReplay",
  target: ["es2020"],
  define: { __PLAYER_CSS__: JSON.stringify(playerCss) },
  banner: { js: "/* TabAgent replay player: https://github.com/nolanmak/tabagent/blob/main/docs/recording-format.md (MIT) */" },
  logLevel: "warning",
});
writeFileSync(join(here, "dist/replay-player/replay-player.css"), playerCss);
// ship the built extension inside the npm package for `tabagent extension path`
try {
  cpSync(join(here, "../extension/dist"), join(here, "dist/extension"), { recursive: true });
} catch {
  /* extension not built */
}
console.log("bridge built -> dist/cli.js");
