import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, Harness } from "./fixture";

test("#68/#69 agent capture produces a reviewed recipe that replays safely", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-e2e" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "workflow.capture_start", { tabId, source: "agent", name: "fixture click and search" });
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/index.html` });
  await h.ok(c, "nav.wait", { tabId, for: "load" });
  const snap = await h.ok(c, "page.snapshot", { tabId });
  await h.ok(c, "act.click", { tabId, ref: Harness.ref(snap.text, /button "Click me"/) });
  await h.ok(c, "act.type", { tabId, ref: Harness.ref(snap.text, /searchbox "Search"/), text: "widgets" });
  const stopped = await h.ok(c, "workflow.capture_stop", { tabId });
  const recipe = stopped.json.recipe;
  expect(recipe.status).toBe("draft");
  expect(recipe.steps.map((s: any) => s.kind)).toEqual(["navigate", "wait", "click", "input"]);
  expect(JSON.stringify(recipe)).not.toContain("cookie");

  const panel = await h.openPanel();
  try {
    await expect(panel.locator("#workflows")).toContainText("click: Click me");
    await expect(panel.locator(`button[data-delete-workflow-step="${recipe.id}"]`)).toHaveCount(4);
    await panel.locator(`button[data-parameterize-workflow-step="${recipe.id}"]`).click();
    await expect(panel.locator("#workflows")).toContainText("{{SEARCH}}");
    await panel.locator(`input[data-dedupe-key="${recipe.id}"]`).fill("fixture-{{SEARCH}}");
    await panel.locator(`input[data-url-assertion="${recipe.id}"]`).fill("/index.html");
    await panel.locator(`button[data-review-workflow="${recipe.id}"]`).click();
    await expect(panel.locator("#workflows")).toContainText("reviewed");
  } finally {
    await panel.close();
  }
  const missingInput = await h.ok(c, "workflow.run", { id: recipe.id, tabId });
  expect(missingInput.json.run).toMatchObject({ state: "blocked", reasonCode: "ASSERTION_FAILED" });
  const replay = await h.ok(c, "workflow.run", { id: recipe.id, tabId, inputs: { "{{SEARCH}}": "widgets" } });
  expect(replay.json.run.state, JSON.stringify(replay.json.run)).toBe("succeeded");
  const history = await h.ok(c, "workflow.runs", { id: recipe.id });
  expect(history.json.runs.at(-1).state).toBe("succeeded");

  await h.ok(c, "workflow.schedule", { id: recipe.id, tabId, cron: "* * * * *", timeZone: "UTC", inputs: { "{{SEARCH}}": "widgets" } });
  const before = history.json.runs.length;
  // Alarm delivery and a foreground tick can overlap. The cron minute still has exactly one run.
  await Promise.all([
    h.sw.evaluate(() => (globalThis as any).__tabagent.runDueSchedules()),
    h.sw.evaluate(() => (globalThis as any).__tabagent.runDueSchedules()),
  ]);
  const scheduled = await h.ok(c, "workflow.runs", { id: recipe.id });
  expect(scheduled.json.runs).toHaveLength(before + 1);
  expect(scheduled.json.runs.at(-1).state).toBe("skipped");
  expect(scheduled.json.runs.at(-1).dedupeKey).toBe("fixture-widgets");

  await h.sw.evaluate(() => (globalThis as any).__tabagent.runDueSchedules(new Date(Date.now() + 60_000), false));
  const offline = await h.ok(c, "workflow.runs", { id: recipe.id });
  expect(offline.json.runs.at(-1)).toMatchObject({ state: "blocked", reasonCode: "NO_EXTENSION" });
});

test("#68 manual capture records trusted user events without raw secrets", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "manual-workflow-e2e" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/index.html` });
  const panel = await h.openPanel();
  await Harness.openSection(panel, "workflows");
  await panel.locator("#manualCaptureTab").selectOption(String(tabId));
  await panel.locator("#manualCaptureStart").click();
  await expect(panel.locator("#manualCaptureState")).toContainText(`Recording tab ${tabId}`);
  // The harness shares one browser context across the serial E2E suite; choose the tab this
  // test just opened, not an earlier fixture page left by another test.
  const page = h.ctx.pages().filter((p) => p.url().includes("/index.html")).at(-1);
  if (!page) throw new Error("fixture tab not found");
  await page.click("#counter");
  await page.locator('input[aria-label="Search"]').fill("manual widgets");
  await page.locator('input[aria-label="Search"]').press("Tab"); // change event commits the capture
  await page.waitForTimeout(200); // extension runtime messages are asynchronous
  await panel.locator("#manualCaptureStop").click();
  await expect(panel.locator("#workflows")).toContainText("Manual browser task");
  const recipes = await h.ok(c, "workflow.list", {});
  const recipe = recipes.json.workflows.at(-1);
  await panel.close();
  expect(recipe.source).toBe("manual");
  expect(recipe.steps.map((s: any) => s.kind)).toContain("click");
  expect(recipe.steps.map((s: any) => s.kind)).toContain("input");
  expect(JSON.stringify(recipe)).toContain("manual widgets");
  expect(JSON.stringify(recipe)).not.toMatch(/password|cookie|otp/i);
});

test("#68/#69 agent capture replays a metadata-only download checkpoint", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-download-e2e" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "workflow.capture_start", { tabId, source: "agent", name: "download csv" });
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/downloads.html` });
  const snap = await h.ok(c, "page.snapshot", { tabId });
  await h.ok(c, "act.click", { tabId, ref: Harness.ref(snap.text, /link "Download CSV"/) });
  await h.ok(c, "downloads.wait", { timeout: 15000 });
  const stopped = await h.ok(c, "workflow.capture_stop", { tabId });
  const recipe = stopped.json.recipe;
  const checkpoint = recipe.steps.at(-1);
  // Chrome may provide a generated temporary filename, so MIME is the stable
  // reviewed expectation here; a usable extension is included when available.
  expect(checkpoint).toMatchObject({ kind: "download", download: { mime: "text/csv" } });
  expect(JSON.stringify(checkpoint)).not.toMatch(/data\.csv|https?:/i);

  const panel = await h.openPanel();
  try {
    await panel.locator(`button[data-review-workflow="${recipe.id}"]`).click();
  } finally {
    await panel.close();
  }
  const replay = await h.ok(c, "workflow.run", { id: recipe.id, tabId });
  expect(replay.json.run.state, JSON.stringify(replay.json.run)).toBe("succeeded");
});

test("#68 manual capture records a tab-attributed download without its filename or URL", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "manual-download-e2e" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/downloads.html` });
  const panel = await h.openPanel();
  try {
    await Harness.openSection(panel, "workflows");
    await panel.locator("#manualCaptureTab").selectOption(String(tabId));
    await panel.locator("#manualCaptureStart").click();
    const page = h.ctx.pages().filter((p) => p.url().includes("/downloads.html")).at(-1);
    if (!page) throw new Error("fixture tab not found");
    await Promise.all([page.waitForEvent("download"), page.click("#txt")]);
    await page.waitForTimeout(200);
    await panel.locator("#manualCaptureStop").click();
    await expect(panel.locator("#workflows")).toContainText("download: application/octet-stream");
  } finally {
    await panel.close();
  }
  const recipe = (await h.ok(c, "workflow.list", {})).json.workflows.at(-1);
  const downloads = recipe.steps.filter((step: any) => step.kind === "download");
  expect(downloads).toHaveLength(1);
  expect(downloads[0].download).toMatchObject({ mime: "application/octet-stream" });
  expect(JSON.stringify(downloads)).not.toMatch(/notes\.txt|https?:/i);
});

test("agent capture replays check, fill, targeted press and scroll; exact names are not repairs", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-replay-kinds" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "workflow.capture_start", { tabId, source: "agent", name: "replay kinds" });
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/workflow-replay.html` });
  const snap = await h.ok(c, "page.snapshot", { tabId });
  await h.ok(c, "act.click", { tabId, ref: Harness.ref(snap.text, /link "new"/) });
  await h.ok(c, "act.fill", { tabId, ref: Harness.ref(snap.text, /textbox "Query"/), value: "widgets" });
  await h.ok(c, "act.check", { tabId, ref: Harness.ref(snap.text, /checkbox "Hide abstracts"/), checked: true });
  await h.ok(c, "act.press", { tabId, ref: Harness.ref(snap.text, /textbox "Query"/), key: "Enter" });
  await h.ok(c, "nav.wait", { tabId, for: "selector", value: ".result" });
  await h.ok(c, "act.scroll", { tabId, dy: 1200 });
  const recipe = (await h.ok(c, "workflow.capture_stop", { tabId })).json.recipe;
  expect(recipe.steps.map((s: any) => s.kind)).toEqual(["navigate", "click", "input", "check", "press", "wait", "scroll"]);
  expect(recipe.steps[4]).toMatchObject({ key: "Enter", locator: { name: "Query" } });

  const panel = await h.openPanel();
  try {
    await expect(panel.locator("#workflows")).toContainText("check: Hide abstracts → on");
    await expect(panel.locator("#workflows")).toContainText("wait: selector .result");
    await panel.locator(`input[data-url-assertion="${recipe.id}"]`).fill("hide=1");
    await panel.locator(`button[data-review-workflow="${recipe.id}"]`).click();
    await expect(panel.locator("#workflows")).toContainText("reviewed");
  } finally {
    await panel.close();
  }
  await h.ok(c, "nav.goto", { tabId, url: "about:blank" }).catch(() => {});
  const replay = await h.ok(c, "workflow.run", { id: recipe.id, tabId });
  expect(replay.json.run.state, JSON.stringify(replay.json.run)).toBe("succeeded");
  expect(replay.json.run.repairs).toEqual([]);
});

test("#107 workflow.edit_draft edits a captured draft that still needs side-panel review", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-edit-draft" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "workflow.capture_start", { tabId, source: "agent", name: "edit draft fixture" });
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/index.html` });
  await h.ok(c, "nav.wait", { tabId, for: "load" });
  const snap = await h.ok(c, "page.snapshot", { tabId });
  await h.ok(c, "act.click", { tabId, ref: Harness.ref(snap.text, /button "Click me"/) });
  await h.ok(c, "act.type", { tabId, ref: Harness.ref(snap.text, /searchbox "Search"/), text: "widgets" });
  const recipe = (await h.ok(c, "workflow.capture_stop", { tabId })).json.recipe;
  expect(recipe.steps.map((s: any) => s.kind)).toEqual(["navigate", "wait", "click", "input"]);

  // Atomic: op 2 would hit the input on the original list, but after op 1 index 3 is out of range.
  const bad = await h.call(c, "workflow.edit_draft", { id: recipe.id, ops: [{ op: "remove_step", index: 1 }, { op: "parameterize", index: 3, name: "QUERY" }] });
  expect(bad.isError).toBe(true);
  expect(bad.text).toContain("BAD_REQUEST");
  const unchanged = (await h.ok(c, "workflow.list", {})).json.workflows.find((w: any) => w.id === recipe.id);
  expect(unchanged.steps).toHaveLength(4);

  // Indices refer to the list left by the previous op: removing the wait moves the input to 2.
  const edited = await h.ok(c, "workflow.edit_draft", { id: recipe.id, ops: [{ op: "remove_step", index: 1 }, { op: "parameterize", index: 2, name: "QUERY" }] });
  expect(edited.json).toMatchObject({ id: recipe.id, status: "draft", needsReview: true });
  expect(edited.json.steps).toEqual([
    { index: 0, kind: "navigate", detail: `${h.A}/index.html` },
    { index: 1, kind: "click", detail: "Click me" },
    { index: 2, kind: "input", detail: "Search", parameter: "{{QUERY}}" },
  ]);
  expect(edited.json.applied).toEqual([
    { op: "remove_step", index: 1, kind: "wait" },
    { op: "parameterize", index: 2, kind: "input", placeholder: "{{QUERY}}" },
  ]);

  // A draft is not runnable until the user reviews it.
  const unreviewed = await h.ok(c, "workflow.run", { id: recipe.id, tabId, inputs: { "{{QUERY}}": "widgets" } });
  expect(unreviewed.json.run).toMatchObject({ state: "blocked", reason: expect.stringMatching(/not been reviewed/) });

  const panel = await h.openPanel();
  try {
    await expect(panel.locator("#workflows")).toContainText("{{QUERY}}");
    await expect(panel.locator(`button[data-delete-workflow-step="${recipe.id}"]`)).toHaveCount(3);
    await expect(panel.locator(`button[data-review-workflow="${recipe.id}"]`)).toBeVisible();
    await panel.locator(`button[data-review-workflow="${recipe.id}"]`).click();
    await expect(panel.locator(`button[data-review-workflow="${recipe.id}"]`)).toHaveCount(0);
  } finally {
    await panel.close();
  }

  // Reviewed recipes are immutable from the CLI.
  const approved = await h.call(c, "workflow.edit_draft", { id: recipe.id, ops: [{ op: "remove_step", index: 0 }] });
  expect(approved.isError).toBe(true);
  expect(approved.text).toContain("BAD_REQUEST");
  expect(approved.text).toMatch(/only draft/i);
  expect((await h.ok(c, "workflow.list", {})).json.workflows.find((w: any) => w.id === recipe.id).steps).toHaveLength(3);

  const missing = await h.call(c, "workflow.edit_draft", { id: "00000000-0000-4000-8000-000000000000", ops: [{ op: "remove_step", index: 0 }] });
  expect(missing.isError).toBe(true);
  expect(missing.text).toContain("NOT_FOUND");

  // The audit log has the command (with its ops) and one workflow.edit event per applied op.
  await expect.poll(() => readFileSync(join(h.home, "audit.jsonl"), "utf8")).toMatch(/"event":"workflow\.edit".*"op":"parameterize"/);
  const audit = readFileSync(join(h.home, "audit.jsonl"), "utf8");
  expect(audit).toMatch(/"tool":"workflow\.edit_draft".*"outcome":"ok"/);
  const events = audit.split("\n").filter((l) => l.includes('"event":"workflow.edit"') && l.includes(recipe.id)).map((l) => JSON.parse(l).data);
  expect(events).toEqual([
    expect.objectContaining({ recipeId: recipe.id, source: "agent", op: "remove_step", index: 1, kind: "wait" }),
    expect.objectContaining({ recipeId: recipe.id, source: "agent", op: "parameterize", index: 2, placeholder: "{{QUERY}}" }),
  ]);
});

test("reviewed profile replay uses a runtime URL and keeps it out of workflow history", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "profile-workflow-e2e" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  const captureUrl = `${h.A}/tall.html?profile=placeholder-capture`;
  const profileUrl = `${h.A}/tall.html?profile=placeholder-runtime`;
  await h.ok(c, "workflow.capture_start", { tabId, source: "agent", name: "fixture profile" });
  await h.ok(c, "nav.goto", { tabId, url: captureUrl });
  await h.ok(c, "nav.wait", { tabId, for: "load" });
  await h.ok(c, "act.scroll", { tabId, dy: 500 });
  const { id } = (await h.ok(c, "workflow.capture_stop", { tabId })).json.recipe;
  const panel = await h.openPanel();
  try {
    await panel.locator(`button[data-parameterize-workflow-step="${id}"]`).click();
    await expect(panel.locator("#workflows")).toContainText("{{PROFILE_URL}}");
    await panel.locator(`input[data-dedupe-key="${id}"]`).fill("{{PROFILE_URL}}-{{DATE}}");
    await panel.locator(`button[data-review-workflow="${id}"]`).click();
    await expect(panel.locator(`button[data-review-workflow="${id}"]`)).toHaveCount(0);
  } finally {
    await panel.close();
  }
  const { workflows } = (await h.ok(c, "workflow.list", {})).json;
  expect(JSON.stringify(workflows.find((recipe: { id: string }) => recipe.id === id))).not.toContain(captureUrl);

  const run = async (url: string, date = "2026-01-01") => (await h.ok(c, "workflow.run", {
    id, tabId, inputs: { "{{PROFILE_URL}}": url, "{{DATE}}": date },
  })).json.run;
  expect(await run("javascript:void(0)")).toMatchObject({ state: "blocked", reasonCode: "ASSERTION_FAILED" });
  expect(await run(profileUrl)).toMatchObject({ state: "succeeded" });
  expect(h.ctx.pages().some((page) => page.url() === profileUrl)).toBe(true);
  expect(await run(profileUrl)).toMatchObject({ state: "skipped" });
  expect(await run(profileUrl, "2026-01-02")).toMatchObject({ state: "succeeded" });
  const history = await h.ok(c, "workflow.runs", { id });
  expect(JSON.stringify(history.json)).not.toContain(profileUrl);
});

// ---------------- #68: one format for both sources, reviewed and redacted before it is saved ----------------
const locatorOf = (s: any) => ({ kind: s.kind, role: s.locator?.role, name: s.locator?.name, context: s.locator?.context, selector: s.locator?.selector });
const interactive = (steps: any[]) => steps.filter((s) => ["input", "select", "click"].includes(s.kind)).map(locatorOf);

test("#68 agent and manual capture of the portal task produce the same redacted recipe format", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-portal" });
  const portal = `${h.A}/workflow-portal.html`;

  // Agent capture: navigate, search, select a report, type an access code, reload, download.
  const agentTab = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  const started = await h.ok(c, "workflow.capture_start", { tabId: agentTab, source: "agent", name: "portal report" });
  expect(started.json.captureId).toMatch(/^[0-9a-f-]{36}$/);
  await h.ok(c, "nav.goto", { tabId: agentTab, url: portal });
  let snap = await h.ok(c, "page.snapshot", { tabId: agentTab });
  await h.ok(c, "act.type", { tabId: agentTab, ref: Harness.ref(snap.text, /searchbox "Search"/), text: "zebra-ledger" });
  await h.ok(c, "act.select", { tabId: agentTab, ref: Harness.ref(snap.text, /combobox "Report"/), values: ["q4"] });
  await h.ok(c, "act.type", { tabId: agentTab, ref: Harness.ref(snap.text, /textbox "Access code"/), text: "424242" });
  await h.ok(c, "nav.reload", { tabId: agentTab });
  snap = await h.ok(c, "page.snapshot", { tabId: agentTab });
  await h.ok(c, "act.click", { tabId: agentTab, ref: Harness.ref(snap.text, /link "Download CSV"/) });
  await h.ok(c, "downloads.wait", { timeout: 15000 });
  const agent = (await h.ok(c, "workflow.capture_stop", { captureId: started.json.captureId })).json.recipe;
  expect(agent.steps.map((s: any) => s.kind)).toEqual(["navigate", "input", "select", "input", "navigate", "click", "download"]);
  expect(agent.steps[2]).toMatchObject({ options: ["q4"], locator: { role: "combobox", name: "Report", context: "Report search" } });
  expect(agent.steps[3].value).toEqual({ kind: "omit" });
  expect(agent.steps[4].url).toBe(portal);
  expect(JSON.stringify(agent)).not.toContain("424242");

  // Manual capture of the same task in an armed tab.
  const manualTab = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "nav.goto", { tabId: manualTab, url: portal });
  const panel = await h.openPanel();
  let manual: any;
  try {
    await Harness.openSection(panel, "workflows");
    await panel.locator("#manualCaptureTab").selectOption(String(manualTab));
    await panel.locator("#manualCaptureStart").click();
    await expect(panel.locator("#manualCaptureState")).toContainText(`Recording tab ${manualTab}`);
    const page = h.ctx.pages().filter((p) => p.url().includes("/workflow-portal.html")).at(-1)!;
    await page.locator("#q").fill("zebra-ledger");
    await page.locator("#q").press("Tab");
    // A script-dispatched change (Playwright's selectOption) is not a user event and is not recorded;
    // the user's keyboard selection is. Typeahead steps through Q3 to Q4; only the last change is kept.
    await page.locator("#report").selectOption("q3");
    await page.locator("#report").selectOption("");
    await page.locator("#report").focus();
    await page.keyboard.type("Q4");
    await page.locator("#otp").fill("424242");
    await page.locator("#otp").press("Tab");
    await page.reload();
    await page.waitForTimeout(300); // the listener is re-armed when the reloaded document completes
    await Promise.all([page.waitForEvent("download"), page.click("#csv")]);
    await page.waitForTimeout(300);
    await panel.locator("#manualCaptureStop").click();
    await expect(panel.locator("#workflows")).toContainText("Manual browser task");
    manual = (await h.ok(c, "workflow.list", {})).json.workflows.at(-1);
    expect(manual.source).toBe("manual");
    // The select step survives manual capture (#212 dropped it), and events after the reload are still recorded.
    expect(manual.steps.filter((s: any) => s.kind !== "press").map((s: any) => s.kind)).toEqual(["input", "select", "input", "navigate", "click", "download"]);
    expect(interactive(manual.steps)).toEqual(interactive(agent.steps));
    expect(manual.steps.find((s: any) => s.kind === "input" && s.locator.name === "Access code").value).toEqual({ kind: "omit" });
    expect(JSON.stringify(manual)).not.toContain("424242");

    // Drafts are not written to persistent storage before review.
    const persisted = JSON.stringify(await h.sw.evaluate(() => chrome.storage.local.get(null)));
    expect(persisted).not.toContain(manual.id);
    expect(persisted).not.toContain("zebra-ledger");

    // Review: the search term becomes a run-time parameter; the access code may only be secret or omitted.
    const search = manual.steps.findIndex((s: any) => s.kind === "input" && s.locator.name === "Search");
    const code = manual.steps.findIndex((s: any) => s.kind === "input" && s.locator.name === "Access code");
    const codeChoice = panel.locator(`select[data-classify-workflow-step="${manual.id}"][data-step-index="${code}"] option`);
    await expect(codeChoice).toHaveText(["Secret reference", "Omit"]);
    await panel.locator(`select[data-classify-workflow-step="${manual.id}"][data-step-index="${search}"]`).selectOption("parameter");
    await expect(panel.locator("#workflows")).toContainText("{{SEARCH}}");
    await panel.locator(`button[data-review-workflow="${manual.id}"]`).click();
    await expect(panel.locator(`button[data-review-workflow="${manual.id}"]`)).toHaveCount(0);
  } finally {
    await panel.close();
  }
  const saved = (await h.ok(c, "workflow.list", {})).json.workflows.find((w: any) => w.id === manual.id);
  expect(saved).toMatchObject({ version: 1, status: "reviewed", inputs: [{ name: "{{SEARCH}}", kind: "parameter" }] });
  const persisted = JSON.stringify(await h.sw.evaluate(() => chrome.storage.local.get(null)));
  expect(persisted).toContain(manual.id);
  expect(persisted).not.toMatch(/zebra-ledger|424242/);
});

test("#68 capture is visible per tab, discarded on tab close or by the user, and audited", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-capture-lifecycle" });
  const before = (await h.ok(c, "workflow.list", {})).json.workflows.length;
  const closing = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "workflow.capture_start", { tabId: closing, source: "agent", name: "closed mid-capture" });
  await h.ok(c, "nav.goto", { tabId: closing, url: `${h.A}/workflow-portal.html` });
  const panel = await h.openPanel();
  try {
    await Harness.openSection(panel, "workflows");
    await expect(panel.locator("#manualCaptureState")).toContainText(`Recording tab ${closing} (agent)`);
    await h.ok(c, "tabs", { action: "close", tabId: closing });
    await expect(panel.locator("#manualCaptureState")).not.toContainText(`Recording tab ${closing}`);
    expect((await h.ok(c, "workflow.list", {})).json.workflows).toHaveLength(before);

    const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
    await h.ok(c, "workflow.capture_start", { tabId, source: "agent", name: "discard me" });
    await h.ok(c, "nav.goto", { tabId, url: `${h.A}/workflow-portal.html` });
    const draft = (await h.ok(c, "workflow.capture_stop", { tabId })).json.recipe;
    await panel.locator(`button[data-delete-workflow="${draft.id}"]`).click();
    await expect(panel.locator(`button[data-delete-workflow="${draft.id}"]`)).toHaveCount(0);
  } finally {
    await panel.close();
  }
  expect((await h.ok(c, "workflow.list", {})).json.workflows).toHaveLength(before);
  await expect.poll(() => readFileSync(join(h.home, "audit.jsonl"), "utf8")).toMatch(/"event":"workflow\.capture".*"action":"deleted"/);
  const audit = readFileSync(join(h.home, "audit.jsonl"), "utf8");
  expect(audit).toMatch(new RegExp(`"event":"workflow\\.capture".*"action":"discarded".*"tabId":${closing}`));
  expect(audit).not.toContain("424242");
});

// ---------------- #69: replay safety, bounded self-heal, schedule with idempotency ----------------
async function captureReviewed(h: Harness, c: any, tabId: number, url: string, linkOrButton: RegExp, opts: { download?: boolean; dedupeKey?: string } = {}) {
  await h.ok(c, "workflow.capture_start", { tabId, source: "agent", name: `fixture ${url}` });
  await h.ok(c, "nav.goto", { tabId, url });
  const snap = await h.ok(c, "page.snapshot", { tabId });
  await h.ok(c, "act.click", { tabId, ref: Harness.ref(snap.text, linkOrButton) });
  if (opts.download) await h.ok(c, "downloads.wait", { timeout: 15000 });
  const recipe = (await h.ok(c, "workflow.capture_stop", { tabId })).json.recipe;
  const panel = await h.openPanel();
  try {
    if (opts.dedupeKey) await panel.locator(`input[data-dedupe-key="${recipe.id}"]`).fill(opts.dedupeKey);
    await panel.locator(`button[data-review-workflow="${recipe.id}"]`).click();
    await expect(panel.locator(`button[data-review-workflow="${recipe.id}"]`)).toHaveCount(0);
  } finally {
    await panel.close();
  }
  return recipe;
}
const fixturePage = (h: Harness, path: string) => h.ctx.pages().filter((p) => p.url().includes(path)).at(-1)!;
const setStorage = (h: Harness, path: string, values: Record<string, string>) => fixturePage(h, path).evaluate((v) => { for (const [k, x] of Object.entries(v)) localStorage.setItem(k, x); }, values);

test("#69 replay stops before acting on sign-in, MFA, upload and transfer pages, even in YOLO mode", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-guard" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/workflow-guard.html` });
  await setStorage(h, "/workflow-guard.html", { "wf-clicks": "0", "wf-guard": "normal" });
  const recipe = await captureReviewed(h, c, tabId, `${h.A}/workflow-guard.html`, /button "Continue"/);
  await setStorage(h, "/workflow-guard.html", { "wf-clicks": "0", "wf-guard": "normal" });
  expect((await h.ok(c, "workflow.run", { id: recipe.id, tabId })).json.run.state).toBe("succeeded");
  const clicks = () => fixturePage(h, "/workflow-guard.html").evaluate(() => Number(localStorage.getItem("wf-clicks")));
  expect(await clicks()).toBe(1);
  const cases: [string, string][] = [["login", "AUTH_REQUIRED"], ["mfa", "AUTH_REQUIRED"], ["upload", "SENSITIVE_ACTION"], ["transfer", "SENSITIVE_ACTION"]];
  try {
    for (const yolo of [false, true]) {
      await h.sw.evaluate((on) => (globalThis as any).__tabagent.updateSettings({ yolo: on }), yolo);
      for (const [mode, code] of cases) {
        await setStorage(h, "/workflow-guard.html", { "wf-guard": mode });
        const run = (await h.ok(c, "workflow.run", { id: recipe.id, tabId })).json.run;
        expect(run, `${mode} yolo=${yolo}`).toMatchObject({ state: "blocked", reasonCode: code });
        expect(await clicks(), `${mode} yolo=${yolo}`).toBe(1);
      }
    }
  } finally {
    await h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ yolo: false }));
  }
  const history = (await h.ok(c, "workflow.runs", { id: recipe.id })).json.runs;
  expect(history.map((r: any) => r.reasonCode ?? r.state)).toEqual(["succeeded", "AUTH_REQUIRED", "AUTH_REQUIRED", "SENSITIVE_ACTION", "SENSITIVE_ACTION", "AUTH_REQUIRED", "AUTH_REQUIRED", "SENSITIVE_ACTION", "SENSITIVE_ACTION"]);
  await expect.poll(() => readFileSync(join(h.home, "audit.jsonl"), "utf8")).toMatch(/"event":"workflow\.run".*"reasonCode":"SENSITIVE_ACTION"/);
});

test("#69 self-heal: a restyle needs no repair, a relabel is verified and proposed, twins pause", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-heal" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/workflow-statement.html` });
  await setStorage(h, "/workflow-statement.html", { "wf-mode": "normal", "wf-period": "2026-10" });
  const recipe = await captureReviewed(h, c, tabId, `${h.A}/workflow-statement.html`, /link "Download statement"/, { download: true });
  expect(recipe.steps.map((s: any) => s.kind)).toEqual(["navigate", "click", "download"]);
  const run = async (mode: string) => {
    await setStorage(h, "/workflow-statement.html", { "wf-mode": mode, "wf-period": "2026-10" });
    return (await h.ok(c, "workflow.run", { id: recipe.id, tabId })).json.run;
  };
  // An irrelevant CSS class change is not even a repair: the semantic locator still matches exactly.
  expect(await run("restyled")).toMatchObject({ state: "succeeded", repairs: [] });
  // Two equally similar renamed controls: pause rather than guess.
  expect(await run("twins")).toMatchObject({ state: "blocked", reasonCode: "AMBIGUOUS_TARGET", repairs: [] });
  // A relabelled control: repaired, verified by the download, and only proposed.
  const healed = await run("relabeled");
  expect(healed).toMatchObject({ state: "succeeded", repairs: [expect.objectContaining({ step: 1, to: expect.objectContaining({ name: "Download statement now" }) })] });
  const trusted = (await h.ok(c, "workflow.list", {})).json.workflows.find((w: any) => w.id === recipe.id);
  expect(trusted.steps[1].locator.name).toBe("Download statement");
  // Accepting needs the person's approval in the side panel.
  await h.answerPrompt("once", () => h.ok(c, "workflow.review_repair", { recipeId: recipe.id, repairId: healed.repairs[0].id, decision: "accept" }));
  const accepted = (await h.ok(c, "workflow.list", {})).json.workflows.find((w: any) => w.id === recipe.id);
  expect(accepted.steps[1].locator.name).toBe("Download statement now");
  expect(await run("relabeled")).toMatchObject({ state: "succeeded", repairs: [] });
});

test("#69 a scheduled statement workflow downloads only a newer statement and skips the duplicate", async ({ h }) => {
  await h.trustFixtures();
  const c = await h.mcp({ label: "workflow-schedule" });
  const tabId = (await h.ok(c, "tabs", { action: "new" })).json.tabId;
  // The fixture's variant lives in localStorage, shared with earlier tests on this origin: reset it first.
  await h.ok(c, "nav.goto", { tabId, url: `${h.A}/workflow-statement.html` });
  await setStorage(h, "/workflow-statement.html", { "wf-mode": "normal", "wf-period": "2026-10" });
  const recipe = await captureReviewed(h, c, tabId, `${h.A}/workflow-statement.html`, /link "Download statement"/, { download: true, dedupeKey: "statement-{{ARTIFACT_SHA256}}" });
  await h.ok(c, "workflow.schedule", { id: recipe.id, tabId, cron: "* * * * *", timeZone: "UTC" });
  const sha = (period: string) => createHash("sha256").update(`period,balance\n${period},100\n`).digest("hex");
  const base = Date.UTC(2030, 0, 1, 9, 0);
  const tick = (minute: number) => h.sw.evaluate((t) => (globalThis as any).__tabagent.workflowAlarm(new Date(t)), base + minute * 60_000);
  const runs = async () => (await h.ok(c, "workflow.runs", { id: recipe.id })).json.runs;

  await tick(0);
  let history = await runs();
  expect(history.at(-1)).toMatchObject({ state: "succeeded", dedupeKey: `statement-${sha("2026-10")}`, artifacts: [expect.objectContaining({ sha256: sha("2026-10"), mime: "text/csv" })] });
  // The same statement again: downloaded, recognised by its hash, removed, and the run skipped.
  await tick(1);
  history = await runs();
  expect(history.at(-1)).toMatchObject({ state: "skipped", dedupeKey: `statement-${sha("2026-10")}` });
  const duplicate = history.at(-1).artifacts[0].downloadId;
  const [item] = await h.sw.evaluate((id) => chrome.downloads.search({ id }), duplicate);
  expect(item === undefined || item.exists === false).toBe(true);
  // A newer statement is downloaded once.
  await setStorage(h, "/workflow-statement.html", { "wf-period": "2026-11" });
  await tick(2);
  expect((await runs()).at(-1)).toMatchObject({ state: "succeeded", dedupeKey: `statement-${sha("2026-11")}` });
  expect(JSON.stringify(await runs())).not.toMatch(/statement-2026|Downloads/);

  // The bridge is offline at the next due minute: one blocked run, no retry storm, audited on reconnect.
  await h.sw.evaluate(() => (globalThis as any).__tabagent.dropBridge());
  await h.sw.evaluate((t) => Promise.all([(globalThis as any).__tabagent.workflowAlarm(new Date(t)), (globalThis as any).__tabagent.workflowAlarm(new Date(t + 20_000))]), base + 3 * 60_000);
  const offline = await h.sw.evaluate((id) => (globalThis as any).__tabagent.workflowRuns(id), recipe.id);
  expect(offline.map((r: any) => r.reasonCode ?? r.state)).toEqual(["succeeded", "skipped", "succeeded", "NO_EXTENSION"]);
  await h.sw.evaluate(() => (globalThis as any).__tabagent.connect());
  await expect.poll(() => readFileSync(join(h.home, "audit.jsonl"), "utf8"), { timeout: 20_000 }).toMatch(/"event":"workflow\.run".*"reasonCode":"NO_EXTENSION"/);
});
