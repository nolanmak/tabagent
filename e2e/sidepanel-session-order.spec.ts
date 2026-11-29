// #189: the side panel's Sessions list follows activity (newest first) and holds still under the pointer; a
// filter narrows it; a rename (pencil or double-click; Enter saves, Esc cancels) is stored on the bridge, survives
// a bridge restart and shows on the Replay page and in `tabagent recordings list`. No horizontal overflow at 320px.
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { recordingsCommand } from "../packages/bridge/src/commands";
import { RecordingStore } from "../packages/bridge/src/recordings";
import { SessionNameStore } from "../packages/bridge/src/sessionNames";
import { DEV_EXTENSION_ID } from "../packages/protocol/src/index";
import { test, expect, Harness } from "./fixture";

test.describe.configure({ mode: "serial" });

const REPLAY = `chrome-extension://${DEV_EXTENSION_ID}/replay.html`;
const labels = (panel: Page) => panel.locator("#sessions li.session .session-label");

async function noHorizontalScroll(p: Page) {
  const { scrollWidth, clientWidth } = await p.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

test("a session that gets activity moves to the top, rows hold still under the pointer, and the filter narrows the list", async ({ h }) => {
  await h.trustFixtures();
  const a = await h.mcp({ label: "order-alpha" });
  await h.ok(a, "nav.goto", { url: `${h.A}/index.html` });
  const b = await h.mcp({ label: "order-beta" });
  await h.ok(b, "nav.goto", { url: `${h.A}/article.html` });
  const panel = await h.openPanel();
  await panel.setViewportSize({ width: 320, height: 900 });
  await Harness.openSection(panel, "sessions");
  await panel.mouse.move(0, 0);
  await expect(labels(panel).first()).toHaveText("order-beta", { timeout: 10_000 });
  await expect(panel.locator("#sessions li.session").first()).toContainText("active just now");

  // alpha does something: it moves to the top.
  await h.ok(a, "page.text");
  await expect(labels(panel).first()).toHaveText("order-alpha", { timeout: 10_000 });

  // While the pointer is over the list, beta's activity does not move rows; leaving re-sorts.
  await panel.locator("#sessions").hover();
  await h.ok(b, "page.text");
  await panel.waitForTimeout(2_500);
  await expect(labels(panel).first()).toHaveText("order-alpha");
  await panel.mouse.move(0, 0);
  await expect(labels(panel).first()).toHaveText("order-beta", { timeout: 10_000 });

  // The filter (like the Sites search) narrows by name; Esc clears it.
  const filter = panel.getByLabel("Filter sessions");
  await filter.fill("alpha");
  await expect(labels(panel)).toHaveText(["order-alpha"]);
  await expect(panel.locator("#sessionFilterCount")).toHaveText(/^1 of \d+ sessions$/);
  await expect(panel.getByRole("button", { name: "Clear session filter" })).toBeVisible();
  await noHorizontalScroll(panel);
  await filter.fill("no-such-session");
  await expect(panel.locator("#sessions")).toContainText("No sessions match.");
  await filter.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(labels(panel).filter({ hasText: /^order-/ })).toHaveCount(2);
  await h.ok(a, "session.end");
  await h.ok(b, "session.end");
  await a.close();
  await b.close();
  await panel.close();
});

test("rename from the panel survives a bridge restart and shows on the Replay page and in tabagent recordings list", async ({ h }) => {
  await h.trustFixtures();
  await h.sw.evaluate(async () => (globalThis as any).__tabagent.updateSettings({ recordSessions: true }));
  try {
    const c = await h.mcp({ label: "rename-me" });
    await h.ok(c, "nav.goto", { url: `${h.A}/index.html` });
    await h.ok(c, "page.text");
    const sessionId: string = await h.sw.evaluate(() => (globalThis as any).__tabagent.listSessions().find((s: any) => s.label === "rename-me").id);
    const panel = await h.openPanel();
    await panel.setViewportSize({ width: 320, height: 900 });
    await Harness.openSection(panel, "sessions");
    const row = panel.locator("#sessions li.session", { hasText: "rename-me" });

    // Pencil -> type -> Enter saves.
    await row.hover();
    await row.getByRole("button", { name: "Rename rename-me" }).click();
    const input = panel.locator("#sessions input[data-rename-input]");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("rename-me");
    await input.fill(`Taxes 2026 ${"with a very long name ".repeat(3)}`.trim());
    await noHorizontalScroll(panel);
    await input.fill("Taxes 2026");
    await input.press("Enter");
    const renamed = panel.locator("#sessions li.session", { hasText: "Taxes 2026" });
    await expect(renamed.locator(".session-label")).toHaveText("Taxes 2026", { timeout: 10_000 });
    // The client label stays visible in the meta line.
    await expect(renamed).toContainText("rename-me");
    await noHorizontalScroll(panel);

    // Double-click -> Esc cancels.
    await renamed.locator(".session-label").dblclick();
    await expect(input).toBeFocused();
    await input.fill("Not this");
    await input.press("Escape");
    await expect(renamed.locator(".session-label")).toHaveText("Taxes 2026");

    // Stored on the bridge under the client label (MCP sessions get a new id per process).
    const names = () => new SessionNameStore(join(h.home, "session-names.json")).all();
    await expect.poll(names).toEqual(expect.objectContaining({ "client:rename-me": "Taxes 2026" }));

    // The worker forgets its copy, so only the bridge can bring the name back: the row shows the label again...
    await h.sw.evaluate(() => (globalThis as any).__tabagent.forgetSessionNames());
    await expect(panel.locator("#sessions .session-label", { hasText: "Taxes 2026" })).toHaveCount(0, { timeout: 10_000 });
    // ...then the bridge restarts; the extension reconnects, the new bridge reads the file and sends the name.
    await h.restartBridge();
    await expect.poll(() => h.sw.evaluate(() => (globalThis as any).__tabagent.sessionNames()["client:rename-me"]), { timeout: 15_000 }).toBe("Taxes 2026");
    await panel.reload();
    await Harness.openSection(panel, "sessions");
    await h.ok(c, "page.text");
    await expect(panel.locator("#sessions .session-label", { hasText: "Taxes 2026" })).toBeVisible({ timeout: 15_000 });

    // End the session so its recording is finished, then: the Replay page and the CLI list show the name.
    await h.ok(c, "session.end");
    await c.close();
    const store = new RecordingStore(join(h.home, "recordings"));
    await expect.poll(() => store.list().find((r) => r.sessionId === sessionId && r.endedAt) ? "done" : "", { timeout: 15_000 }).toBe("done");
    const replay = await h.ctx.newPage();
    await replay.goto(`${REPLAY}?session=${encodeURIComponent(sessionId)}`);
    await expect(replay.locator("#title")).toHaveText("Taxes 2026", { timeout: 15_000 });
    await replay.close();
    const prev = process.env.TABAGENT_HOME;
    process.env.TABAGENT_HOME = h.home;
    try {
      const out = recordingsCommand(["list"], {}, { root: join(h.home, "recordings") });
      expect(out.out.find((l) => l.includes("Taxes 2026"))).toBeTruthy();
    } finally {
      if (prev === undefined) delete process.env.TABAGENT_HOME;
      else process.env.TABAGENT_HOME = prev;
    }

    // The panel's Recordings list groups it under the name too.
    await panel.reload();
    await Harness.openSection(panel, "recordings");
    await expect(panel.locator("#recordings .rec-session", { hasText: "Taxes 2026" })).toBeVisible({ timeout: 15_000 });
    await noHorizontalScroll(panel);
    await panel.close();
  } finally {
    await h.sw.evaluate(async () => (globalThis as any).__tabagent.updateSettings({ recordSessions: false }));
  }
});
