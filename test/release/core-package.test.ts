// @nolmak/tabagent-core as another extension gets it: packed, installed outside this repository, bundled
// and type-checked there. And what must not be in it.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { readJson, requireBuilt, ROOT, tempHome } from "./helpers";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
let project = "";
let installed = "";
const CONSUMER = `import { createBrowser, TabAgentError, type Guard } from "@nolmak/tabagent-core";
const guard: Guard = ({ action, element }) => (action.kind === "click" && element?.role !== "link" ? { allow: false, reason: "links only" } : { allow: true });
export const browser = createBrowser({ guard, label: "x" });
export const isMine = (e: unknown) => e instanceof TabAgentError;
// @ts-expect-error a guard is required
createBrowser({ label: "x" });
`;

beforeAll(() => {
  requireBuilt(join(ROOT, "packages/core/dist/index.js"));
  const packDir = tempHome("core-pack-");
  execFileSync(npm, ["pack", "-w", "@nolmak/tabagent-core", "--pack-destination", packDir], { cwd: ROOT, stdio: "pipe" });
  project = tempHome("core-install-");
  installed = join(project, "node_modules/@nolmak/tabagent-core");
  mkdirSync(installed, { recursive: true });
  execFileSync("tar", ["-xzf", join(packDir, readdirSync(packDir).find((f) => f.endsWith(".tgz"))!), "-C", installed, "--strip-components=1"]);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  writeFileSync(join(project, "main.ts"), CONSUMER);
}, 120_000);

describe("core package", () => {
  it("ships the build, the types and nothing else, with no dependencies", () => {
    expect(readdirSync(join(installed, "dist")).sort()).toEqual(["api.d.ts", "errors.d.ts", "index.d.ts", "index.js", "page.js"]);
    expect(readdirSync(installed).sort()).toEqual(["README.md", "dist", "package.json"]);
    const pkg = readJson(join(installed, "package.json"));
    expect(pkg.dependencies ?? {}).toEqual({});
    expect(Object.keys(pkg.exports)).toEqual(["."]);
  });

  it("exports only the guarded API and its error", async () => {
    const m = await import(join(installed, "dist/index.js"));
    expect(Object.keys(m).sort()).toEqual(["TabAgentError", "createBrowser"]);
  });

  it("has none of what TabAgent keeps to itself", () => {
    const js = readFileSync(join(installed, "dist/index.js"), "utf8");
    // cookies, storage, downloads, uploads, CAPTCHA solving, sign-in fields, lite mode, workflows
    for (const word of ["chrome.cookies", "document.cookie", "localStorage", "chrome.downloads", "setFileInputFiles", "dispatchDragEvent", "captchaInject", "captchaChallenge", "authFields", "syntheticClick", "chrome.scripting", "workflowTarget", "motionStart", "PAGE_SCRIPT", "PAGELIB_SRC"]) expect(js.includes(word), word).toBe(false);
    expect(js).not.toMatch(/\bimport\(|^import\s|\beval\(|new Function/m);
  });

  it("bundles in a project of its own", async () => {
    const r = await build({ entryPoints: [join(project, "main.ts")], bundle: true, format: "esm", platform: "browser", write: false, logLevel: "silent" });
    expect(r.outputFiles[0].text).toContain("__tabagent_core__");
  });

  it("type-checks for a bundler and for Node's resolver", () => {
    const tsc = join(ROOT, "node_modules/typescript/bin/tsc");
    for (const [module, moduleResolution] of [["ESNext", "Bundler"], ["NodeNext", "NodeNext"]]) execFileSync(process.execPath, [tsc, "--noEmit", "--strict", "--target", "ES2022", "--lib", "ES2022", "--module", module, "--moduleResolution", moduleResolution, join(project, "main.ts")], { cwd: project, stdio: "pipe" });
  });
});
