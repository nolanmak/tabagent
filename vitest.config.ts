// Root Vitest config (#25).
//
// Two projects:
//   unit  - pure modules, no build needed. `npm test` / `npm run test:coverage`.
//   release - checks against built artifacts (packages/*/dist): bridge --version,
//           extension manifest, permission justifications, example MCP configs,
//           npm packaging. `npm run test:release`, run after `npm run build`.
//
// Coverage floors are the TDD rules in roadmap #28: protocol 90% lines,
// bridge 80%, extension *pure modules* 80%. Adapters (chrome.*, CDP, sockets)
// are covered by e2e and are not counted.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));
const alias = [
  { find: "@tabagent/protocol", replacement: `${root}packages/protocol/src/index.ts` },
  { find: /^@nolmak\/tabagent-core$/, replacement: `${root}packages/core/src/index.ts` },
  { find: /^@nolmak\/tabagent-core\/(.*)$/, replacement: `${root}packages/core/src/$1.ts` },
];

/**
 * Extension modules that take plain data in and return plain data. Files that
 * do not exist yet are simply absent from the report. Anything placed under a
 * `pure/` directory is counted automatically.
 */
export const EXTENSION_PURE = [
  "packages/extension/src/**/pure/**/*.ts",
  // DOM extractors unit-tested under happy-dom
  "packages/extension/src/pagelib/{recordMask,motion}.ts",
  "packages/extension/src/background/{router,authTaint,bridgeAgents,bridgeTasks,bridgeRecordings,bridgeSessionNames,diff,collapse,policy,redact,find,form,lite,screencast,recorder,motion,live,extensionReload}.ts",
];

/** The core package: all of it but the CDP adapters and the page helpers that need a real layout. */
export const CORE_PURE = ["packages/core/src/{autowait,dialogs,frames,held,keys,refs,screenshotPlan,sensitive,snapshot,wait,browser,tabs}.ts", "packages/core/src/page/{extract,forms,gate,captcha}.ts"];

export default defineConfig({
  resolve: { alias },
  test: {
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          environment: "node",
          include: ["packages/*/test/**/*.test.ts", "bench/test/**/*.test.ts", "scripts/test/**/*.test.ts", "test/unit/**/*.test.ts", "security/agent/test/**/*.test.ts"],
        },
      },
      {
        resolve: { alias },
        test: {
          name: "release",
          environment: "node",
          include: ["test/release/**/*.test.ts"],
          testTimeout: 120_000,
          hookTimeout: 120_000,
          // Spawns bridges on temp ports; keep it serial to make failures readable.
          fileParallelism: false,
        },
      },
    ],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "text", "json-summary"],
      include: ["packages/protocol/src/**/*.ts", "packages/bridge/src/**/*.ts", ...EXTENSION_PURE, ...CORE_PURE],
      // cli.ts is the process entry point; it is exercised by spawning the built
      // binary (test/release, e2e), which v8 coverage in this process cannot see.
      exclude: ["packages/bridge/src/cli.ts", "**/*.d.ts", "**/test/**"],
      thresholds: {
        "packages/protocol/src/**/*.ts": { lines: 90 },
        "packages/bridge/src/**/*.ts": { lines: 80 },
        ...Object.fromEntries([...EXTENSION_PURE, ...CORE_PURE].map((g) => [g, { lines: 80 }])),
      },
    },
  },
});
