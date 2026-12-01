import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/background/driver", () => ({
  driverFor: async () => ({ call: async () => ({ role: "searchbox", name: "Search", selector: "#query" }) }),
}));
vi.mock("../src/background/downloads", () => ({
  downloadAfter: vi.fn(),
  downloadsFromTabSince: () => [],
  getDownload: (id: number) => id === 1 ? { tabId: 1, createdAt: Date.now() } : undefined,
}));
vi.mock("../src/background/handlers/check", () => ({ setCheckState: vi.fn() }));
vi.mock("../src/background/permissions", () => ({ requireSite: vi.fn() }));
vi.mock("../src/background/sessions", () => ({ getSession: vi.fn(), resolveTab: vi.fn() }));

let workflows: typeof import("../src/background/workflows");

const set = vi.fn();
const executeScript = vi.fn(async () => [{ documentId: "doc", result: true }]);
const url = "https://portal.example/reports";
const fill = { ref: "e1", value: "fixture search" };

beforeEach(async () => {
  vi.stubGlobal("chrome", { scripting: { executeScript }, storage: { local: { get: async () => ({}), set } } });
  vi.resetModules();
  workflows = await import("../src/background/workflows");
  vi.clearAllMocks();
});

describe("capture lifecycle", () => {
  it("binds commands and late results to their opted-in capture", async () => {
    expect(await workflows.captureAgentStep(1, "act.fill", fill, url, "agent")).toBeUndefined();
    const first = await workflows.startCapture(1, "agent", "Report", "agent");
    expect(workflows.captureTabFor(first, "another-agent")).toBeUndefined();
    expect(await workflows.captureAgentStep(1, "act.fill", fill, url, "another-agent")).toBeUndefined();
    const late = await workflows.captureAgentStep(1, "act.fill", fill, url, "agent");
    await workflows.discardCapture(1);
    const second = await workflows.startCapture(1, "agent", "Report", "agent");
    workflows.recordAgent(late);
    await expect(workflows.stopCapture(1, first, "agent")).rejects.toThrow();
    expect((await workflows.stopCapture(1, second, "agent")).steps).toEqual([]);
    await workflows.cancelWorkflowDraft(second);
    expect(await workflows.listWorkflows()).toEqual([]);
    expect(set).not.toHaveBeenCalled();
  });

  it("produces equivalent manual and agent steps, and saves only after review", async () => {
    const agent = await workflows.startCapture(1, "agent", "Report", "agent");
    workflows.recordAgent(await workflows.captureAgentStep(1, "nav.goto", { url }, url, "agent"), { url });
    workflows.recordAgent(await workflows.captureAgentStep(1, "act.fill", fill, url, "agent"));
    const agentDraft = await workflows.stopCapture(1, agent, "agent");

    const manual = await workflows.startCapture(2, "manual", "Report");
    workflows.recordManualNavigation(2, url, "after-reload");
    workflows.recordManual(2, manual, { kind: "input", url, target: { role: "searchbox", name: "Search", selector: "#query", value: fill.value } });
    const manualDraft = await workflows.stopCapture(2, manual);
    expect(manualDraft.steps).toEqual(agentDraft.steps);
    expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 2, documentIds: ["after-reload"] } }));
    expect(JSON.stringify(await workflows.listWorkflows())).not.toContain(fill.value);
    await expect(workflows.reviewWorkflow(manual)).rejects.toThrow(/classify/i);
    expect(set).not.toHaveBeenCalled();
    await workflows.parameterizeWorkflowStep(manual, 1);
    set.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(workflows.reviewWorkflow(manual)).rejects.toThrow("storage unavailable");
    expect((await workflows.listWorkflows()).find((recipe) => recipe.id === manual)?.status).toBe("draft");
    const reviewed = await workflows.reviewWorkflow(manual, undefined, "/reports\nportal.example");
    expect(reviewed).toMatchObject({ status: "reviewed", inputs: [{ kind: "parameter", placeholder: "{{SEARCH}}" }] });
    expect(reviewed.assertions?.map(({ value }) => value)).toEqual(["/reports", "portal.example"]);
    expect(set).toHaveBeenCalledWith({ workflows: [reviewed] });
    expect(JSON.stringify(set.mock.calls)).not.toContain(fill.value);
    await workflows.cancelWorkflowDraft(agent);
  });

  it("only records downloads attributed to the armed tab and discards captures on kill", async () => {
    const id = await workflows.startCapture(1, "agent", "Report", "agent");
    const waiting = await workflows.captureAgentStep(undefined, "downloads.wait", {}, "", "agent");
    workflows.recordAgent(waiting, { id: 2, filename: "other.csv", mime: "text/csv" });
    workflows.recordAgent(waiting, { id: 1, filename: "private.csv", mime: "text/csv" });
    expect((await workflows.stopCapture(1, id, "agent")).steps).toEqual([
      { kind: "download", download: { extension: "csv", mime: "text/csv" } },
    ]);
    const manual = await workflows.startCapture(2, "manual", "Report");
    workflows.recordManualNavigation(2, url, "doc");
    workflows.recordManualNavigation(2, url, "reload");
    expect((await workflows.stopCapture(2, manual)).steps).toHaveLength(2);
    await workflows.discardCapture(2);
    expect((await workflows.listWorkflows()).some((recipe) => recipe.id === manual)).toBe(false);
    await workflows.startCapture(3, "agent", "Armed", "agent");
    await workflows.discardAllCaptures();
    expect(workflows.listActiveCaptures()).toEqual([]);
    expect(await workflows.listWorkflows()).toEqual([]);
    expect(set).not.toHaveBeenCalled();
  });
});
