import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getTool, ResultEnvelopeSchema, validateParams, type ToolDef } from "@tabagent/protocol";
import { createRouter, type CommandLike, type RouterDeps } from "../src/background/router";

const caller = { id: "session", label: "fixture", cap: "full" as const, sites: [] };
const request = (id: string, glob = "fixture.example"): CommandLike => ({
  type: "command",
  id,
  session: caller,
  tool: "policy.denylist_change",
  params: { changes: [{ op: "remove", glob }], reason: "Run fixture workflow" },
});

async function setup() {
  let saved = { denylist: ["fixture.example", "another.example"], yolo: true, devAllowSensitive: true };
  const save = vi.fn(async ({ settings }: { settings: typeof saved }) => { saved = structuredClone(settings); });
  vi.stubGlobal("chrome", {
    storage: {
      onChanged: { addListener: vi.fn() },
      local: { setAccessLevel: vi.fn(), get: async () => ({ settings: structuredClone(saved) }), set: save },
      session: { get: async () => ({}) },
    },
  });
  const { authorize, prompts } = await import("../src/background/permissions");
  const { policyHandlers, policyPrecheck } = await import("../src/background/handlers/policy");
  const { getSettings } = await import("../src/background/settings");
  const deps: RouterDeps<null> = {
    getTool,
    validate: (tool, input) => validateParams(tool as ToolDef, input),
    isPaused: async () => (await getSettings()).paused,
    getSession: async () => null,
    resolveTab: vi.fn(),
    tabUrl: vi.fn(),
    attachTarget: vi.fn(),
    downloadUrl: vi.fn(),
    authorize,
    policySnapshot: policyPrecheck,
    handler: () => policyHandlers["policy.denylist_change"],
  };
  return { router: createRouter(deps), prompts, save, getSettings };
}

describe("denylist approvals with extension settings", () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("expires a real pending prompt without writing settings and keeps the audit on the wire", async () => {
    vi.useFakeTimers();
    const { router, prompts, save } = await setup();
    const pending = router.handle(request("expired"));
    await vi.advanceTimersByTimeAsync(0);
    const [prompt] = prompts.list();
    const wait = prompt.expires - prompt.created;
    await vi.advanceTimersByTimeAsync(wait);
    const result = ResultEnvelopeSchema.parse(await pending);
    expect(result).toMatchObject({
      ok: false,
      error: { code: "PROMPT_TIMEOUT" },
      audit: { denylistChange: { requestId: "expired", promptId: prompt.promptId, decision: "expired", persistedApproval: false } },
    });
    expect(prompts.answer(prompt.promptId, "once")).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it("serializes competing approvals against one policy revision", async () => {
    const { router, prompts, save, getSettings } = await setup();
    const first = router.handle(request("first"));
    const second = router.handle(request("second", "another.example"));
    await vi.waitFor(() => expect(prompts.list()).toHaveLength(2));
    const one = prompts.list().find((prompt) => prompt.summary.includes("fixture.example"))!;
    const two = prompts.list().find((prompt) => prompt.summary.includes("another.example"))!;
    // Both answers arrive before either command has applied its settings patch.
    expect(prompts.answer(one.promptId, "once")).toBe(true);
    expect(prompts.answer(two.promptId, "once")).toBe(true);
    const results = await Promise.all([first, second]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({
      error: { code: "BAD_REQUEST" },
      audit: { denylistChange: { decision: "approve_once" } },
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect((await getSettings()).denylist).toHaveLength(1);
  });

  it("leaves the previous policy active when durable storage rejects the change", async () => {
    const { router, prompts, save, getSettings } = await setup();
    save.mockRejectedValueOnce(new Error("Storage failure"));
    const pending = router.handle(request("failed-write"));
    await vi.waitFor(() => expect(prompts.list()).toHaveLength(1));
    expect(prompts.answer(prompts.list()[0].promptId, "once")).toBe(true);
    expect(await pending).toMatchObject({
      ok: false,
      error: { code: "INTERNAL" },
      audit: { denylistChange: { decision: "approve_once" } },
    });
    expect((await getSettings()).denylist).toEqual(["fixture.example", "another.example"]);
  });
});
