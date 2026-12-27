// #158 Timed tasks end to end: task.start / task.end through a real MCP client, calls in between logged under
// the task with durations, and the side panel's Tasks section showing the task, its timeline and ✓/✗ labels.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, Harness } from "./fixture";

test.describe.configure({ mode: "serial" });

const audit = (h: Harness) =>
  readFileSync(join(h.home, "audit.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));

test("task.start / task.end time the calls between them; the panel lists the task with its calls", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "timer" });
  const started = await h.ok(c, "task.start", { goal: "Read the fixtures home page" });
  const taskId: string = started.json.taskId;
  expect(taskId).toMatch(/^t-/);
  const taskUrl = `${h.A}/index.html?timed-task`;
  await h.ok(c, "nav.goto", { url: taskUrl });
  await h.ok(c, "page.snapshot");
  const ended = await h.ok(c, "task.end", { outcome: "success", note: "read it" });
  expect(ended.json).toMatchObject({ taskId, callCount: 2, closedTabs: 1 });
  expect(await h.sw.evaluate(async (url) => (await chrome.tabs.query({})).some((tab) => tab.url === url), taskUrl)).toBe(false);

  const recs = audit(h).filter((l) => l.taskId === taskId);
  expect(recs.map((l) => l.tool)).toEqual(["nav.goto", "page.snapshot"]);
  for (const r of recs) expect(r.durationMs).toBeGreaterThanOrEqual(0);
  expect(audit(h).find((l) => l.event === "task.ended" && l.data?.taskId === taskId)?.data).toMatchObject({ outcome: "success", callCount: 2 });

  const again = await h.call(c, "task.end", { outcome: "failed" });
  expect(again.text).toContain("NOT_FOUND");

  const panel = await h.openPanel();
  const box = panel.locator("#tasksBox");
  await expect(box).toBeVisible();
  await box.locator("summary").click();
  const row = panel.locator(`#tasks li.task[data-task-id="${taskId}"]`);
  await expect(row).toContainText("Read the fixtures home page");
  await expect(row.locator(".task-badge")).toHaveText("✓ Done");
  await row.locator("[data-task-toggle]").click();
  await expect(row.locator(".task-timeline li")).toHaveCount(2);
  await expect(row.locator(".task-timeline")).toContainText("nav.goto");
  await expect(row).toContainText("read it");
  await c.close();
  await panel.close();
});

test("task.end closes only the current task's tabs and popups", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "task-cleanup" });
  const other = await h.mcp({ label: "other-task" });
  const userTab = await h.ctx.newPage();
  const userUrl = `${h.A}/article.html?user=task-cleanup`;
  await userTab.goto(userUrl);
  const userId = await h.sw.evaluate(async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)!.id!, userUrl);
  const old = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  const unrelated = (await h.ok(other, "tabs", { action: "new" })).json.tabId;

  await h.ok(c, "task.start", { goal: "Open a page and a child tab" });
  await h.answerPrompt("once", () => h.ok(c, "tabs", { action: "attach", tabId: userId }));
  const opened = (await h.ok(c, "tabs", { action: "new", url: `${h.A}/popup.html` })).json.tabId;
  const page = await h.ok(c, "page.snapshot");
  await h.ok(c, "act.click", { ref: Harness.ref(page.text, /link "Open child"/) });
  const taskTabs = async () => (await h.ok(c, "tabs", { action: "list" })).json.tabs as { tabId: number; url: string }[];
  await expect.poll(async () => (await taskTabs()).some((tab) => tab.url.includes("/p/child"))).toBe(true);
  const child = (await taskTabs()).find((tab) => tab.url.includes("/p/child"))!.tabId;
  const reclaimed = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.sw.evaluate((id) => chrome.tabs.ungroup(id), reclaimed);
  await expect.poll(async () => (await taskTabs()).some((tab) => tab.tabId === reclaimed)).toBe(false);

  const ended = await h.ok(c, "task.end", { outcome: "success" });
  expect(ended.json.closedTabs).toBe(2);
  const isOpen = (ids: number[]) => h.sw.evaluate(
    async (wanted) => Promise.all(wanted.map((id) => chrome.tabs.get(id).then(() => true, () => false))),
    ids,
  );
  expect(await isOpen([opened, child, old, userId, reclaimed, unrelated])).toEqual([false, false, true, true, true, true]);

  await h.ok(c, "task.start", { goal: "Leave the result open" });
  const kept = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  const keepResult = await h.ok(c, "task.end", { outcome: "success", keepTabs: true });
  expect(keepResult.json.closedTabs).toBe(0);
  await h.ok(c, "task.start", { goal: "Retry on a temporary tab" });
  const temporary = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  const failed = await h.ok(c, "task.end", { outcome: "failed" });
  expect(failed.json).toMatchObject({ closedTabs: 0, keptTabs: [temporary] });
  await h.ok(c, "task.start", { goal: "Clean up after a failure" });
  const discarded = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "task.end", { outcome: "failed", keepTabs: false });
  expect(await isOpen([kept, temporary, discarded])).toEqual([true, true, false]);

  await c.close();
  await other.close();
  await userTab.close();
});

test("task.end keeps a tab whose form was filled but not submitted", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "unsubmitted" });
  const isOpen = (id: number) => h.sw.evaluate((t) => chrome.tabs.get(t).then(() => true, () => false), id);
  const openForm = async (html: string) => {
    const tabId = (await h.ok(c, "tabs", { action: "new", url: `${h.A}/index.html` })).json.tabId as number;
    await h.sw.evaluate(
      ([id, body]) => chrome.scripting.executeScript({ target: { tabId: id as number }, func: (b) => void (document.body.innerHTML = b), args: [body as string] }),
      [tabId, html] as const,
    );
    return tabId;
  };
  // Submits without leaving the page, like most single-page forms.
  const spa = '<form onsubmit="return false"><label>City <input name="city" required></label><button>Send</button></form>';
  const fill = async (tabId: number) => {
    const snap = await h.ok(c, "page.snapshot", { tabId });
    await h.ok(c, "act.fill", { tabId, ref: Harness.ref(snap.text, /textbox "City"/), value: "Oslo" });
    return Harness.ref(snap.text, /button "Send"/);
  };

  await h.ok(c, "task.start", { goal: "Fill a form for review" });
  const review = await openForm(spa);
  await fill(review);
  expect((await h.ok(c, "task.end", { outcome: "success" })).json).toMatchObject({ closedTabs: 0, keptTabs: [review] });
  expect(await isOpen(review)).toBe(true);

  await h.ok(c, "task.start", { goal: "Fill and submit" });
  const sent = await openForm(spa);
  await h.ok(c, "act.click", { tabId: sent, ref: await fill(sent) });
  expect((await h.ok(c, "task.end", { outcome: "success" })).json).toMatchObject({ closedTabs: 1, keptTabs: [] });
  expect(await isOpen(sent)).toBe(false);

  await h.ok(c, "task.start", { goal: "A submit the page refuses" });
  const refused = await openForm(spa.replace("<button>", '<label>Zip <input name="zip" required></label><button>'));
  await h.ok(c, "act.click", { tabId: refused, ref: await fill(refused) });
  expect((await h.ok(c, "task.end", { outcome: "success" })).json).toMatchObject({ closedTabs: 0, keptTabs: [refused] });

  await h.ok(c, "task.start", { goal: "Fill, then leave the page" });
  const left = await openForm(spa);
  await fill(left);
  await h.ok(c, "nav.goto", { tabId: left, url: `${h.A}/article.html` });
  expect((await h.ok(c, "task.end", { outcome: "success" })).json).toMatchObject({ closedTabs: 1, keptTabs: [] });
  await c.close();
});

test("task.end stops the timer in a paused browser and leaves its tabs open", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "paused-task" });
  await h.ok(c, "task.start", { goal: "Leave a tab for inspection" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.setPolicies({}, { paused: true });
  try {
    const ended = await h.ok(c, "task.end", { outcome: "abandoned" });
    expect(ended.json.closedTabs).toBe(0);
    expect(await h.sw.evaluate(async (id) => (await chrome.tabs.get(id)).id, tabId)).toBe(tabId);
  } finally {
    await h.trustFixtures();
    await h.sw.evaluate((id) => chrome.tabs.remove(id).catch(() => {}), tabId);
    await c.close();
  }
});

test("calls without task.start form an implicit task the user can label from the panel", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "implicit" });
  await h.ok(c, "nav.goto", { url: `${h.A}/article.html` });
  const taskId: string = audit(h).filter((l) => l.tool === "nav.goto").at(-1).taskId;
  expect(taskId).toBeTruthy();
  // ending the session ends its implicit task
  await h.ok(c, "session.end");
  await expect.poll(() => audit(h).some((l) => l.event === "task.ended" && l.data?.taskId === taskId)).toBe(true);

  const panel = await h.openPanel();
  await panel.locator("#tasksBox summary").click();
  const row = panel.locator(`#tasks li.task[data-task-id="${taskId}"]`);
  await expect(row.locator(".task-badge")).toHaveText("Unlabeled");
  await row.locator('[data-task-label="success"]').click();
  await expect(row.locator(".task-badge")).toHaveText("✓ Done");
  expect(audit(h).find((l) => l.event === "task.labeled" && l.data?.taskId === taskId)?.data).toMatchObject({ outcome: "success" });
  await c.close();
  await panel.close();
});
