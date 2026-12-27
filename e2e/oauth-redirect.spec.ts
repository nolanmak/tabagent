import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RecordingStore } from "../packages/bridge/src/recordings";
import { test, expect, Harness } from "./fixture";

test("OAuth redirect secrets stay out of tools, audit and recordings", async ({ h }) => {
  await h.trustFixtures();
  const label = "oauth-redirect";
  const c = await h.mcp({ label });
  const record = (on: boolean) => h.sw.evaluate((v) => (globalThis as any).__tabagent.updateSettings({ recordSessions: v }), on);
  const secrets = /invented(?:Code|Access|Refresh|Provider)/;
  await record(true);
  try {
    const call = async (tool: string, params = {}) => {
      const result = await h.ok(c, tool, params);
      expect(result.text).not.toMatch(secrets);
      return result.text;
    };
    await call("nav.goto", { url: `${h.A}/oauth-redirect.html` });
    const ref = Harness.ref(await call("page.snapshot"), /button \\?"Continue\\?"/);
    await call("act.click", { ref });
    await call("nav.wait", { for: "url", value: "#access_token=inventedAccess" });
    await call("page.snapshot");
    await call("page.markdown");
    expect(await call("tabs", { action: "list" })).toContain("provider_token=");
    await call("browsers");
    await call("session.end");
    const store = new RecordingStore(join(h.home, "recordings"));
    const recording = () => store.list().find((r) => r.sessionLabel === label);
    await expect.poll(() => recording()?.endedAt).toBeTruthy();
    const steps = store.get(recording()!.recordingId)!.steps;
    expect(steps.some((s) => s.url.includes("/article.html"))).toBe(true);
    expect(JSON.stringify(steps)).not.toMatch(secrets);
    const audit = readFileSync(join(h.home, "audit.jsonl"), "utf8");
    expect(audit).toContain("nav.wait");
    expect(audit).not.toMatch(secrets);
  } finally {
    await record(false);
    await c.close();
  }
});
