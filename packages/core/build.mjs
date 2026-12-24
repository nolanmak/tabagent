// Build the publishable package into dist/: one ES module with the page script inside it as a string, the
// page script on its own, and the public types. No dependencies, nothing loaded at run time.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const common = { bundle: true, target: "chrome125", logLevel: "warning", legalComments: "none", tsconfig: join(here, "../../tsconfig.json") };
await build({ ...common, entryPoints: [join(here, "src/page/entry.ts")], outfile: join(out, "page.js"), format: "iife", minify: true });
const pageScript = readFileSync(join(out, "page.js"), "utf8");
await build({ ...common, entryPoints: [join(here, "src/index.ts")], outfile: join(out, "index.js"), format: "esm", platform: "neutral", define: { PAGE_SCRIPT: JSON.stringify(pageScript) } });

// Types: only the public files. index.ts, api.ts and errors.ts import nothing else that their types name.
const types = mkdtempSync(join(tmpdir(), "tabagent-core-types-"));
try {
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  const flags = ["--declaration", "--emitDeclarationOnly", "--target", "ES2022", "--module", "ESNext", "--moduleResolution", "Bundler", "--strict", "--skipLibCheck", "--lib", "ES2023,DOM,DOM.Iterable", "--types", "chrome"];
  execFileSync(process.execPath, [tsc, join(here, "src/index.ts"), "--outDir", types, "--rootDir", join(here, "src"), ...flags], { cwd: here, stdio: "inherit" });
  for (const f of ["api", "errors"]) cpSync(join(types, `${f}.d.ts`), join(out, `${f}.d.ts`));
  // Relative imports need their extension for a resolver that is not a bundler (Node, Deno).
  writeFileSync(join(out, "index.d.ts"), readFileSync(join(types, "index.d.ts"), "utf8").replace(/from "\.\/(\w+)"/g, 'from "./$1.js"'));
} finally {
  rmSync(types, { recursive: true, force: true });
}
console.log(`core built -> ${out} (index.js ${(readFileSync(join(out, "index.js")).length / 1024).toFixed(0)} KB, page script ${(pageScript.length / 1024).toFixed(0)} KB)`);
