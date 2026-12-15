// #69 replay engine and local scheduler, driven through a fake page and a fake clock.
// The fake driver resolves controls by role/name the way find() does, and records every action,
// so each test can prove that a blocked run acted on nothing.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installChrome } from "./fakes/chrome";
import type { WorkflowRecipe, WorkflowStep } from "../src/pure/workflow";

type Control = { ref: string; role: string; name: string; context?: string; text?: string; selector?: string; sensitive?: true; file?: true };
const page = { controls: [] as Control[], authWall: null as null | string, url: "https://bank.example/statements", actions: [] as string[] };
const drv = {
  find: vi.fn(async (spec: { by: string; value: string; name?: string }) => {
    const hits = page.controls.filter((c) => (spec.by === "role" ? c.role === spec.value && (!spec.name || c.name.toLowerCase().includes(spec.name.toLowerCase())) : c.name.toLowerCase().includes(spec.value.toLowerCase())));
    return { matches: hits.map((c) => ({ ref: c.ref, role: c.role, name: c.name })), truncated: false };
  }),
  call: vi.fn(async (fn: string, _args: unknown[], o: { ref?: string } = {}) => {
    if (fn === "authWall") return page.authWall;
    if (fn === "workflowTarget") {
      const c = page.controls.find((x) => x.ref === o.ref);
      if (!c) return null;
      const { ref: _ref, ...evidence } = c;
      return evidence;
    }
    if (fn === "selectOptions") return void page.actions.push(`select ${o.ref}`);
    return null;
  }),
  click: vi.fn(async (ref: string) => void page.actions.push(`click ${ref}`)),
  fill: vi.fn(async (ref: string, v: string) => void page.actions.push(`fill ${ref} ${v}`)),
  focus: vi.fn(async () => {}),
  press: vi.fn(async (k: string) => void page.actions.push(`press ${k}`)),
  scroll: vi.fn(async () => {}),
  navigate: vi.fn(async (url: string) => {
    page.actions.push(`navigate ${url}`);
    page.url = url;
    return { url };
  }),
  waitLoad: vi.fn(async () => true),
  networkIdle: vi.fn(async () => true),
  currentUrl: vi.fn(async () => page.url),
};
const download = { next: null as null | { id: number; filename: string; mime: string; bytes: number } };
const hashes = new Map<string, string>();
vi.mock("../src/background/driver", () => ({ driverFor: vi.fn(async () => drv) }));
vi.mock("../src/background/handlers/check", () => ({ setCheckState: vi.fn(async () => {}) }));
vi.mock("../src/background/downloads", () => ({ downloadAfter: vi.fn(async () => download.next ?? undefined), downloadsFromTabSince: vi.fn(() => []) }));
vi.mock("../src/background/permissions", () => ({ requireSite: vi.fn(async () => {}) }));
vi.mock("../src/background/sessions", () => ({ getSession: vi.fn(async () => ({})), resolveTab: vi.fn(async (_s: unknown, t: number) => t) }));
vi.mock("../src/background/workflowBridge", () => ({ hashWorkflowDownload: vi.fn(async (filename: string) => hashes.get(filename) ?? null) }));

let fake: ReturnType<typeof installChrome>;
let w: typeof import("../src/background/workflows");
const TAB = 5;
const META = { id: "sess-1", label: "test", cap: "act", sites: [] };

async function setup(recipe: Partial<WorkflowRecipe> & { steps: WorkflowStep[] }) {
  vi.resetModules();
  fake = installChrome();
  fake.tabs.set(TAB, { id: TAB, windowId: 1, url: page.url, title: "", active: true, groupId: -1 });
  fake.chrome.tabs.get = async () => ({ id: TAB, url: page.url });
  fake.chrome.alarms = { create: vi.fn(async () => {}) };
  fake.chrome.scripting = { executeScript: vi.fn(async () => [{ result: true }]) };
  fake.chrome.downloads = { removeFile: vi.fn(async () => {}), erase: vi.fn(async () => [1]) };
  const full: WorkflowRecipe = { version: 1, id: "11111111-1111-4111-8111-111111111111", name: "statement", createdAt: 1, source: "agent", status: "reviewed", stopRules: [], ...recipe };
  await fake.chrome.storage.local.set({ workflows: [full] });
  w = await import("../src/background/workflows");
  return full;
}
const statementLink: Control = { ref: "e1", role: "link", name: "Download statement", context: "Statements › Latest", selector: "#stmt" };
const nav: WorkflowStep = { kind: "navigate", url: "https://bank.example/statements" };
const clickStatement: WorkflowStep = { kind: "click", locator: { role: "link", name: "Download statement", context: "Statements › Latest", selector: "#stmt" } };
const csv: WorkflowStep = { kind: "download", download: { extension: "csv", mime: "text/csv" } };

beforeEach(() => {
  vi.clearAllMocks();
  page.controls = [statementLink];
  page.authWall = null;
  page.url = "https://bank.example/statements";
  page.actions = [];
  download.next = { id: 41, filename: "/Users/me/Downloads/statement.csv", mime: "text/csv", bytes: 20 };
  hashes.clear();
  hashes.set("/Users/me/Downloads/statement.csv", "a".repeat(64));
});

describe("#69 replay", () => {
  it("replays a reviewed recipe end to end and records the artifact hash in the run manifest", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    const states: string[] = [];
    w.onWorkflowRun((e) => states.push(e.state));
    const run = await w.runWorkflow(r.id, TAB, META);
    expect(run).toMatchObject({ state: "succeeded", repairs: [], artifacts: [{ step: 2, sha256: "a".repeat(64), mime: "text/csv", extension: "csv", bytes: 20 }] });
    expect(JSON.stringify(run)).not.toContain("statement.csv");
    expect(page.actions).toEqual(["navigate https://bank.example/statements", "click e1"]);
    expect(states).toEqual(["running", "succeeded"]);
  });

  it("self-heals a relabelled control, verifies it with the download postcondition, and only proposes the repair", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    page.controls = [{ ...statementLink, name: "Download statement now", selector: "#stmt-v2" }];
    const run = await w.runWorkflow(r.id, TAB, META);
    expect(run.state).toBe("succeeded");
    expect(run.repairs).toEqual([expect.objectContaining({ step: 1, from: clickStatement.locator, to: expect.objectContaining({ name: "Download statement now" }) })]);
    // The trusted recipe is unchanged until a person accepts the proposal.
    expect((await w.listWorkflows())[0].steps[1].locator).toEqual(clickStatement.locator);
    const rejected = await w.reviewRepair(r.id, run.repairs[0].id, "reject");
    expect(rejected.recipe.steps[1].locator).toEqual(clickStatement.locator);
    const accepted = await w.reviewRepair(r.id, run.repairs[0].id, "accept");
    expect(accepted.recipe.steps[1].locator).toMatchObject({ name: "Download statement now" });
    // With the accepted locator the next run needs no repair.
    expect((await w.runWorkflow(r.id, TAB, META)).repairs).toEqual([]);
  });

  it("rolls back a tentative repair when the postcondition fails, and fails the step", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    page.controls = [{ ...statementLink, name: "Download statement now" }];
    download.next = null; // the repaired click did not produce the statement
    const run = await w.runWorkflow(r.id, TAB, META);
    expect(run).toMatchObject({ state: "blocked", reasonCode: "ASSERTION_FAILED", repairs: [] });
    expect(run.reason).toMatch(/step 3/);
    expect((await w.listWorkflowRuns(r.id)).at(-1)!.repairs).toEqual([]);
  });

  it("will not repair a target that no later postcondition can verify", async () => {
    const r = await setup({ steps: [nav, clickStatement] });
    page.controls = [{ ...statementLink, name: "Download statement now" }];
    const run = await w.runWorkflow(r.id, TAB, META);
    expect(run).toMatchObject({ state: "blocked", reasonCode: "AMBIGUOUS_TARGET" });
    expect(page.actions.filter((a) => a.startsWith("click"))).toEqual([]);
  });

  it("pauses instead of guessing between two equally similar renamed controls", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    page.controls = [{ ...statementLink, ref: "e1", name: "Download statement PDF" }, { ...statementLink, ref: "e2", name: "Download statement CSV" }];
    const run = await w.runWorkflow(r.id, TAB, META);
    expect(run).toMatchObject({ state: "blocked", reasonCode: "AMBIGUOUS_TARGET" });
    expect(page.actions.filter((a) => a.startsWith("click"))).toEqual([]);
  });

  it("stops with AUTH_REQUIRED on a login, MFA or passkey page and never acts there", async () => {
    for (const wall of ["login", "mfa", "passkey"]) {
      const r = await setup({ steps: [nav, clickStatement, csv] });
      page.actions = [];
      page.authWall = wall;
      const run = await w.runWorkflow(r.id, TAB, META);
      expect(run, wall).toMatchObject({ state: "blocked", reasonCode: "AUTH_REQUIRED" });
      expect(page.actions).toEqual(["navigate https://bank.example/statements"]);
    }
  });

  it("stops before a control that has become sensitive on the live page", async () => {
    const cases: [string, Control][] = [
      ["file input", { ...statementLink, role: "button", name: "Download statement", file: true }],
      ["transfer confirmation", { ...statementLink, context: "Confirm transfer" }],
      ["renamed to a send action", { ...statementLink, name: "Download statement", text: "Send statement to payee" }],
    ];
    for (const [label, control] of cases) {
      const r = await setup({ steps: [nav, { ...clickStatement, locator: { ...clickStatement.locator!, role: control.role } }, csv] });
      page.actions = [];
      page.controls = [control];
      const run = await w.runWorkflow(r.id, TAB, META);
      expect(run, label).toMatchObject({ state: "blocked", reasonCode: "SENSITIVE_ACTION" });
      expect(page.actions.filter((a) => a.startsWith("click")), label).toEqual([]);
    }
  });

  it("is cancelled, without acting further, when the kill switch is pressed mid-run", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    drv.navigate.mockImplementationOnce(async (url: string) => {
      page.actions.push(`navigate ${url}`);
      await (await import("../src/background/settings")).updateSettings({ paused: true });
      return { url };
    });
    const run = await w.runWorkflow(r.id, TAB, META);
    expect(run).toMatchObject({ state: "cancelled" });
    expect(page.actions).toEqual(["navigate https://bank.example/statements"]);
  });

  it("blocks every prohibited step before executing anything", async () => {
    const prohibited: WorkflowStep[] = [
      { kind: "upload", locator: { role: "button", name: "Attach", file: true } },
      { kind: "input", locator: { role: "textbox", name: "Password" }, value: { kind: "omit" } },
      { kind: "input", locator: { role: "textbox", name: "Code", sensitive: true }, value: { kind: "secret-ref", placeholder: "{{CODE}}" } },
      { kind: "click", locator: { role: "button", name: "Delete account" } },
      { kind: "click", locator: { role: "button", name: "Transfer funds" } },
      { kind: "click", locator: { role: "button", name: "Send payment" } },
      { kind: "eval" } as unknown as WorkflowStep,
    ];
    for (const step of prohibited) {
      const r = await setup({ steps: [step, nav] });
      page.actions = [];
      const run = await w.runWorkflow(r.id, TAB, META);
      expect(run.state, JSON.stringify(step)).toBe("blocked");
      expect(run.reasonCode, JSON.stringify(step)).toBe("SENSITIVE_ACTION");
      expect(page.actions, JSON.stringify(step)).toEqual([]);
    }
  });

  it("skips a run whose downloaded artifact hash matches a completed run, and removes the duplicate file", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv], dedupeKey: "statement-{{ARTIFACT_SHA256}}" });
    const first = await w.runWorkflow(r.id, TAB, META);
    expect(first).toMatchObject({ state: "succeeded", dedupeKey: `statement-${"a".repeat(64)}` });
    download.next = { id: 42, filename: "/Users/me/Downloads/statement (1).csv", mime: "text/csv", bytes: 20 };
    hashes.set("/Users/me/Downloads/statement (1).csv", "a".repeat(64));
    const second = await w.runWorkflow(r.id, TAB, META);
    expect(second).toMatchObject({ state: "skipped", dedupeKey: `statement-${"a".repeat(64)}` });
    expect(fake.chrome.downloads.removeFile).toHaveBeenCalledWith(42);
    download.next = { id: 43, filename: "/Users/me/Downloads/statement (2).csv", mime: "text/csv", bytes: 21 };
    hashes.set("/Users/me/Downloads/statement (2).csv", "b".repeat(64));
    expect(await w.runWorkflow(r.id, TAB, META)).toMatchObject({ state: "succeeded", dedupeKey: `statement-${"b".repeat(64)}` });
  });

  it("blocks an artifact-keyed run when the bridge cannot hash the download", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv], dedupeKey: "{{ARTIFACT_SHA256}}" });
    hashes.clear();
    expect(await w.runWorkflow(r.id, TAB, META)).toMatchObject({ state: "blocked", reasonCode: "ASSERTION_FAILED" });
  });
});

describe("#69 local schedule with a fake clock", () => {
  const at = (iso: string) => new Date(iso);

  it("runs once per due minute, records NO_EXTENSION while the bridge is offline, and never backfills", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    const events: string[] = [];
    w.onWorkflowRun((e) => events.push(`${e.state}${e.reasonCode ? `:${e.reasonCode}` : ""}`));
    await w.scheduleWorkflow(r.id, TAB, META, "* * * * *", "UTC");
    // Two ticks in the same minute (alarm + foreground) give one run.
    await Promise.all([w.runDueSchedules(at("2026-12-14T10:00:05Z"), true), w.runDueSchedules(at("2026-12-14T10:00:20Z"), true)]);
    await w.runDueSchedules(at("2026-12-14T10:00:40Z"), true);
    expect((await w.listWorkflowRuns(r.id)).map((x) => x.state)).toEqual(["succeeded"]);
    // Offline at the next due minute: one blocked record, no retry within the minute.
    await w.runDueSchedules(at("2026-12-14T10:01:00Z"), false);
    await w.runDueSchedules(at("2026-12-14T10:01:30Z"), false);
    // The bridge was gone for minutes 10:02-10:09 and no tick ran; nothing is replayed for them.
    await w.runDueSchedules(at("2026-12-14T10:10:00Z"), true);
    const runs = await w.listWorkflowRuns(r.id);
    expect(runs.map((x) => `${x.state}${x.reasonCode ? `:${x.reasonCode}` : ""}`)).toEqual(["succeeded", "blocked:NO_EXTENSION", "succeeded"]);
    expect(runs.every((x) => x.scheduleId)).toBe(true);
    expect(page.actions.filter((a) => a.startsWith("click"))).toHaveLength(2);
    expect(events.filter((e) => e !== "running")).toEqual(["succeeded", "blocked:NO_EXTENSION", "succeeded"]);
  });

  it("evaluates cron in the schedule's IANA timezone, and runs a repeated DST hour once", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    await w.scheduleWorkflow(r.id, TAB, META, "30 1 * * *", "America/New_York");
    await w.runDueSchedules(at("2026-11-01T05:30:00Z"), true); // 01:30 EDT
    await w.runDueSchedules(at("2026-11-01T06:30:00Z"), true); // 01:30 EST, the same local minute again
    await w.runDueSchedules(at("2026-11-02T06:30:00Z"), true); // next day 01:30 EST
    expect(await w.listWorkflowRuns(r.id)).toHaveLength(2);
  });

  it("rejects an unreviewed recipe, a bad cron, and an unknown timezone", async () => {
    const r = await setup({ status: "draft", steps: [nav] });
    await expect(w.scheduleWorkflow(r.id, TAB, META, "* * * * *", "UTC")).rejects.toThrow(/reviewed/i);
    const ok = await setup({ steps: [nav] });
    await expect(w.scheduleWorkflow(ok.id, TAB, META, "every minute", "UTC")).rejects.toThrow(/five fields/i);
    await expect(w.scheduleWorkflow(ok.id, TAB, META, "* * * * *", "Mars/Olympus")).rejects.toThrow();
  });

  it("unschedule stops future runs", async () => {
    const r = await setup({ steps: [nav, clickStatement, csv] });
    const s = await w.scheduleWorkflow(r.id, TAB, META, "* * * * *", "UTC");
    await w.unscheduleWorkflow(s.id);
    await w.runDueSchedules(at("2026-12-14T10:00:00Z"), true);
    expect(await w.listWorkflowRuns(r.id)).toEqual([]);
  });
});
