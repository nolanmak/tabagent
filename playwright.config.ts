import { defineConfig } from "@playwright/test";
// Two projects, run one spec at a time (each spec starts its own browser and bridge):
//   e2e       e2e/*.spec.ts. e2e/manual/ hits real sites; opt-in only (npm run token-table).
//   security  security/*.spec.ts, the deterministic phishing and prompt-injection suite (#169).
//             security/agent/ is the live red-team, opt-in only (npm run security:agent).
export default defineConfig({
  testMatch: /.*\.spec\.ts/,
  timeout: 120_000,
  workers: 1,
  fullyParallel: false,
  reporter: [["list"]],
  retries: 0,
  projects: [
    { name: "e2e", testDir: "./e2e", testIgnore: process.env.TABAGENT_MANUAL ? [] : ["**/manual/**"] },
    { name: "security", testDir: "./security", testIgnore: ["**/agent/**"] },
  ],
});
