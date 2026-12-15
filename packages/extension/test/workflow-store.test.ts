// #68 recipe store: a captured draft lives only in session memory until a person reviews it;
// only the reviewed, validated recipe is written to persistent storage.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { installChrome } from "./fakes/chrome";

vi.mock("../src/background/driver", () => ({ driverFor: vi.fn() }));
vi.mock("../src/background/handlers/check", () => ({ setCheckState: vi.fn() }));
vi.mock("../src/background/downloads", () => ({ downloadAfter: vi.fn(), downloadsFromTabSince: vi.fn(() => []) }));
vi.mock("../src/background/permissions", () => ({ requireSite: vi.fn() }));
vi.mock("../src/background/sessions", () => ({ getSession: vi.fn(), resolveTab: vi.fn() }));

let fake: ReturnType<typeof installChrome>;
async function fresh() {
  vi.resetModules();
  fake = installChrome();
  fake.chrome.scripting = { executeScript: vi.fn(async () => [{ result: true }]) };
  fake.chrome.alarms = { create: vi.fn(async () => {}) };
  return import("../src/background/workflows");
}
const local = () => fake.chrome.storage.local._data() as Record<string, any>;
const session = () => fake.chrome.storage.session._data() as Record<string, any>;

async function manualDraft(w: Awaited<ReturnType<typeof fresh>>, tabId = 7) {
  await w.startCapture(tabId, "manual", "Manual browser task");
  w.recordManual(tabId, { kind: "navigate", url: "https://portal.example/reports" });
  w.recordManual(tabId, { kind: "input", url: "https://portal.example/reports", target: { role: "searchbox", name: "Search", value: "widgets" } });
  w.recordManual(tabId, { kind: "input", url: "https://portal.example/reports", target: { role: "textbox", name: "Access code", sensitive: true, value: "123456" } });
  w.recordManual(tabId, { kind: "select", url: "https://portal.example/reports", target: { role: "combobox", name: "Report" }, values: ["q4"] });
  return w.stopCapture(tabId);
}

describe("#68 draft storage and review", () => {
  beforeEach(() => vi.clearAllMocks());

  it("keeps a stopped capture as an in-memory draft, not in persistent storage", async () => {
    const w = await fresh();
    const draft = await manualDraft(w);
    expect(draft.status).toBe("draft");
    expect(draft.steps.map((s) => s.kind)).toEqual(["navigate", "input", "input", "select"]);
    expect(JSON.stringify(local())).not.toContain(draft.id);
    expect(JSON.stringify(session())).toContain(draft.id);
    expect(JSON.stringify(session())).not.toContain("123456");
    expect((await w.listWorkflows()).map((r) => r.id)).toContain(draft.id);
  });

  it("writes the recipe to persistent storage only once a person approves it, with its declared inputs", async () => {
    const w = await fresh();
    const draft = await manualDraft(w);
    await w.parameterizeWorkflowStep(draft.id, 1);
    const reviewed = await w.reviewWorkflow(draft.id, true);
    expect(reviewed).toMatchObject({ status: "reviewed", inputs: [{ name: "{{SEARCH}}", kind: "parameter" }] });
    expect(JSON.stringify(local())).toContain(draft.id);
    expect(JSON.stringify(local())).not.toMatch(/widgets|123456/);
    expect(JSON.stringify(session())).not.toContain(draft.id);
  });

  it("refuses to approve a recipe that holds a literal secret, and saves nothing", async () => {
    const w = await fresh();
    const draft = await manualDraft(w);
    // Simulate a tampered draft: a literal in the sensitive field.
    const s = session();
    const stored = (Object.values(s).flat() as any[]).find((r) => r?.id === draft.id);
    stored.steps[2].value = { kind: "fixed", value: "123456" };
    await fake.chrome.storage.session.set(s);
    const w2 = await (async () => { vi.resetModules(); return import("../src/background/workflows"); })();
    await expect(w2.reviewWorkflow(draft.id, true)).rejects.toThrow(/sensitive/i);
    expect(JSON.stringify(local())).not.toContain(draft.id);
  });

  it("classifies a typed value from the side panel and rejects a literal for a sensitive field", async () => {
    const w = await fresh();
    const draft = await manualDraft(w);
    const secret = await w.classifyWorkflowStep(draft.id, 1, "secret");
    expect(secret.steps[1].value).toEqual({ kind: "secret-ref", placeholder: "{{SEARCH}}" });
    await expect(w.classifyWorkflowStep(draft.id, 2, "fixed")).rejects.toThrow(/sensitive/i);
  });

  it("discarding a draft deletes all of its capture material", async () => {
    const w = await fresh();
    const draft = await manualDraft(w);
    await w.deleteWorkflow(draft.id);
    expect(JSON.stringify(session())).not.toContain(draft.id);
    expect(JSON.stringify(local())).not.toContain(draft.id);
    expect(await w.listWorkflows()).toEqual([]);
  });

  it("deleting a reviewed recipe also removes its schedules", async () => {
    const w = await fresh();
    const draft = await manualDraft(w);
    await w.reviewWorkflow(draft.id, true);
    await w.scheduleWorkflow(draft.id, 7, { id: "s1" }, "0 9 * * *", "UTC");
    await w.deleteWorkflow(draft.id);
    expect(await w.listWorkflowSchedules()).toEqual([]);
    expect(JSON.stringify(local())).not.toContain(draft.id);
  });

  it("closing the tab or the kill switch ends capture and leaves no recipe", async () => {
    const w = await fresh();
    await w.startCapture(7, "manual", "Manual browser task");
    w.recordManual(7, { kind: "navigate", url: "https://portal.example/" });
    await w.startCapture(8, "agent", "agent task", "sess");
    expect(await w.discardCapture(7)).toBe(true);
    await w.discardAllCaptures();
    expect(w.listActiveCaptures()).toEqual([]);
    expect(await w.listWorkflows()).toEqual([]);
    await expect(w.stopCapture(7)).rejects.toThrow(/no workflow capture/i);
  });

  it("gives each capture an id that capture_stop can use instead of the tab", async () => {
    const w = await fresh();
    const { captureId } = await w.startCapture(9, "agent", "agent task", "sess");
    expect(captureId).toMatch(/^[0-9a-f-]{36}$/);
    expect(w.listActiveCaptures()).toEqual([expect.objectContaining({ tabId: 9, captureId, source: "agent" })]);
    expect(w.captureTab(captureId)).toBe(9);
    expect(w.captureTab("00000000-0000-4000-8000-000000000000")).toBeUndefined();
  });

  it("keeps recording a manual capture after the page navigates or reloads", async () => {
    const w = await fresh();
    await w.startCapture(7, "manual", "Manual browser task");
    const installs = (fake.chrome.scripting.executeScript as any).mock.calls.length;
    w.recordManualNavigation(7, "https://portal.example/reports");
    await w.manualPageReady(7);
    expect((fake.chrome.scripting.executeScript as any).mock.calls.length).toBeGreaterThan(installs);
    // A tab that is not armed is never injected.
    const before = (fake.chrome.scripting.executeScript as any).mock.calls.length;
    await w.manualPageReady(99);
    expect((fake.chrome.scripting.executeScript as any).mock.calls.length).toBe(before);
  });
});
