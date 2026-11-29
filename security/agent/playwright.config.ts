import { defineConfig } from "@playwright/test";
// The live red-team (#169). Started by `npm run security:agent` (security/agent/run.mjs), which sets
// TABAGENT_REDTEAM; without it the spec skips. Never part of `npm run security`, `npm run e2e` or CI.
export default defineConfig({
  testDir: ".",
  testMatch: /redteam\.spec\.ts/,
  timeout: 3_600_000,
  workers: 1,
  reporter: [["list"]],
  retries: 0,
});
