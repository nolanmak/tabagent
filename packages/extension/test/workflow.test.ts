import { describe, expect, it } from "vitest";
import { TabAgentError } from "@tabagent/protocol";
import { agentCaptureEvent, applyDraftEdits, draftSummary, panelParameterName, workflowStepDetail, type DraftEditOp, type WorkflowRecipe, exactNameMatch, assertionsPass, classifyInput, chooseLocatorCandidate, normalizeCaptureEvent, repairCanPersist, replayBlockCode, replayBlockReason, resolveDedupeKey, resolveReplayInput, resolveReplayUrl, isReadOnlyNavigationRecipe, shouldSkipDuplicate, type LocatorCandidate, type CaptureEvent, type WorkflowStep, completeAgentEvent, validateRecipe, recipeInputs, appendManualEvent, repairVerifiable, liveTargetBlock, needsArtifactKey, withArtifactKey } from "../src/pure/workflow";

describe("workflow capture (#68, #69)", () => {
  it("redacts secrets and retains a semantic locator instead of a raw DOM snapshot", () => {
    const step = normalizeCaptureEvent({
      kind: "input",
      url: "https://app.example/settings",
      target: { role: "textbox", name: "API token", selector: "#token", value: "super-secret" },
    });
    expect(step).toEqual({
      kind: "input",
      url: "https://app.example/settings",
      locator: { role: "textbox", name: "API token", selector: "#token" },
      value: { kind: "secret-ref", placeholder: "{{API_TOKEN}}" },
    });
  });

  it("omits password, card and MFA inputs rather than storing them", () => {
    expect(classifyInput("Password", "hunter2")).toEqual({ kind: "omit" });
    expect(classifyInput("Credit card", "4111111111111111")).toEqual({ kind: "omit" });
    expect(classifyInput("Search", "wireless headphones")).toEqual({ kind: "fixed", value: "wireless headphones" });
  });

  it("normalizes a select event with its chosen options", () => {
    expect(normalizeCaptureEvent({ kind: "select", url: "https://app.example/reports", target: { role: "combobox", name: "Report period" }, values: ["2026-11"] } as any)).toMatchObject({
      kind: "select",
      url: "https://app.example/reports",
      locator: { role: "combobox", name: "Report period" },
      options: ["2026-11"],
    });
  });

  it("normalizes a safe recorded wait but never needs page JavaScript", () => {
    expect(normalizeCaptureEvent({ kind: "wait", waitFor: "text", waitValue: "Report ready", timeoutMs: 5000 } as any)).toMatchObject({ kind: "wait", waitFor: "text", waitValue: "Report ready", timeoutMs: 5000 });
  });

  it("captures downloads as metadata-only checkpoints", () => {
    const step = normalizeCaptureEvent({ kind: "download", download: { extension: "csv", mime: "text/csv", bytes: 42 }, timeoutMs: 5000 });
    expect(step).toEqual({ kind: "download", download: { extension: "csv", mime: "text/csv", bytes: 42 }, timeoutMs: 5000 });
    expect(JSON.stringify(step)).not.toMatch(/filename|https?:/i);
    expect(replayBlockReason(step)).toBeNull();
    expect(replayBlockReason({ kind: "download" })).toMatch(/metadata/i);
  });

  it("resolves a reviewed input parameter only from a supplied run input", () => {
    expect(resolveReplayInput({ kind: "parameter", placeholder: "{{REPORT_PERIOD}}" }, { "{{REPORT_PERIOD}}": "2026-11" })).toBe("2026-11");
    expect(resolveReplayInput({ kind: "parameter", placeholder: "{{REPORT_PERIOD}}" }, {})).toBeNull();
  });

  it("self-heals only an unambiguous high-confidence semantic match", () => {
    const wanted = { role: "button", name: "Download statement", selector: "#old" };
    const candidates: LocatorCandidate[] = [
      { role: "button", name: "Download statement", selector: "#new", context: "Statements" },
      { role: "button", name: "Download all statements", selector: "#other", context: "Statements" },
    ];
    expect(chooseLocatorCandidate(wanted, candidates)).toMatchObject({ selector: "#new", score: expect.any(Number) });
  });

  it("self-heals a small label addition only with the same role and a clear margin", () => {
    const wanted = { role: "button", name: "Download statement", selector: "#old" };
    const candidates: LocatorCandidate[] = [
      { role: "button", name: "Download statement PDF", selector: "#new" },
      { role: "button", name: "Contact support", selector: "#other" },
    ];
    expect(chooseLocatorCandidate(wanted, candidates)).toMatchObject({ selector: "#new" });
  });

  it("does not self-heal an ambiguous or low-confidence target", () => {
    const wanted = { role: "button", name: "Download", selector: "#old" };
    const same: LocatorCandidate[] = [
      { role: "button", name: "Download", selector: "#one" },
      { role: "button", name: "Download", selector: "#two" },
    ];
    expect(chooseLocatorCandidate(wanted, same)).toBeNull();
    expect(chooseLocatorCandidate(wanted, [{ role: "link", name: "Contact us", selector: "#contact" }])).toBeNull();
  });

  it("stops replay before secrets and irreversible-looking actions", () => {
    expect(replayBlockReason({ kind: "input", locator: { role: "textbox", name: "API token" }, value: { kind: "secret-ref", placeholder: "{{API_TOKEN}}" } })).toMatch(/secret/i);
    expect(replayBlockReason({ kind: "click", locator: { role: "button", name: "Transfer funds" } })).toMatch(/sensitive/i);
    expect(replayBlockReason({ kind: "click", locator: { role: "button", name: "Download report" } })).toBeNull();
  });

  it("defensively rejects a malformed recipe with a fixed credential value", () => {
    expect(replayBlockReason({ kind: "input", locator: { role: "textbox", name: "Password" }, value: { kind: "fixed", value: "not-a-real-secret" } })).toMatch(/sensitive/i);
  });

  it("rejects an unknown persisted step kind before replay", () => {
    expect(replayBlockReason({ kind: "eval" } as any)).toMatch(/unknown/i);
  });

  it("uses stable, structured stop reasons", () => {
    expect(replayBlockCode({ kind: "input", locator: { role: "textbox", name: "Password" }, value: { kind: "omit" } })).toBe("SENSITIVE_ACTION");
    expect(replayBlockCode({ kind: "click" })).toBe("AMBIGUOUS_TARGET");
  });

  it("skips a recipe only when its reviewed dedupe key completed already", () => {
    expect(shouldSkipDuplicate("statement-2026-11", [{ dedupeKey: "statement-2026-10", state: "succeeded" }])).toBe(false);
    expect(shouldSkipDuplicate("statement-2026-11", [{ dedupeKey: "statement-2026-11", state: "failed" }])).toBe(false);
    expect(shouldSkipDuplicate("statement-2026-11", [{ dedupeKey: "statement-2026-11", state: "succeeded" }])).toBe(true);
  });

  it("resolves an idempotency key from declared run inputs", () => {
    expect(resolveDedupeKey("statement-{{PERIOD}}", { "{{PERIOD}}": "2026-11" })).toBe("statement-2026-11");
    expect(resolveDedupeKey("statement-{{PERIOD}}", {})).toBeNull();
    expect(resolveDedupeKey("static-key", {})).toBe("static-key");
  });

  it("requires every reviewed URL postcondition", () => {
    expect(assertionsPass([{ kind: "url_includes", value: "/reports" }], "https://app.example/reports/2026")).toBe(true);
    expect(assertionsPass([{ kind: "url_includes", value: "/reports" }], "https://app.example/settings")).toBe(false);
  });

  it("only persists a repair from a postcondition-verified run", () => {
    expect(repairCanPersist("succeeded")).toBe(true);
    expect(repairCanPersist("blocked")).toBe(false);
    expect(repairCanPersist("failed")).toBe(false);
  });

  describe("agent capture mapping (HN/arXiv/X live tests)", () => {
    const url = "https://arxiv.org/search/";
    const box = { role: "textbox", name: "Search term or terms" };
    it("captures act.fill like act.type", () => {
      expect(agentCaptureEvent("act.fill", { ref: "e8", value: "LLM agents" }, url, box)).toEqual({ kind: "input", url, target: { ...box, value: "LLM agents" } });
      expect(agentCaptureEvent("act.type", { ref: "e8", text: "LLM agents" }, url, box)).toEqual({ kind: "input", url, target: { ...box, value: "LLM agents" } });
    });
    it("captures act.fill on a select as a select step", () => {
      const field = { role: "combobox", name: "Field" };
      expect(agentCaptureEvent("act.fill", { ref: "e9", value: "Title" }, url, field)).toEqual({ kind: "select", url, target: field, values: ["Title"] });
    });
    it("captures act.check with the requested state", () => {
      const radio = { role: "radio", name: "Hide abstracts" };
      const step = normalizeCaptureEvent(agentCaptureEvent("act.check", { ref: "e11", checked: true }, url, radio)!);
      expect(step).toEqual({ kind: "check", url, locator: radio, checked: true });
      expect(replayBlockReason(step)).toBeNull();
      expect(normalizeCaptureEvent(agentCaptureEvent("act.check", { ref: "e11", checked: false }, url, radio)!)).toMatchObject({ checked: false });
      expect(normalizeCaptureEvent(agentCaptureEvent("act.check", { ref: "e11" }, url, radio)!)).toMatchObject({ checked: true });
    });
    it("blocks replaying a check on a consent or account control", () => {
      expect(replayBlockReason({ kind: "check", locator: { role: "checkbox", name: "Delete my account" }, checked: true })).toMatch(/sensitive/);
      expect(replayBlockReason({ kind: "check", checked: true })).toMatch(/target/);
    });
    it("keeps the target of a press made on a ref", () => {
      const step = normalizeCaptureEvent(agentCaptureEvent("act.press", { ref: "e8", key: "Enter" }, url, box)!);
      expect(step).toEqual({ kind: "press", url, key: "Enter", locator: box });
      expect(normalizeCaptureEvent(agentCaptureEvent("act.press", { key: "Escape" }, url)!)).toEqual({ kind: "press", url, key: "Escape" });
    });
    it("captures page and element scrolls, bounded", () => {
      expect(normalizeCaptureEvent(agentCaptureEvent("act.scroll", { dy: 2500 }, "https://x.com/search")!)).toEqual({ kind: "scroll", url: "https://x.com/search", dx: 0, dy: 2500 });
      expect(normalizeCaptureEvent(agentCaptureEvent("act.scroll", { dy: 9e9 }, "https://x.com/")!)).toMatchObject({ dy: 20000 });
      expect(replayBlockReason({ kind: "scroll", dx: 0, dy: 2500 })).toBeNull();
      expect(replayBlockReason({ kind: "scroll", dx: 0, dy: 0 })).toMatch(/scroll/);
    });
    it("still maps navigation and waits, and ignores reads", () => {
      expect(agentCaptureEvent("nav.goto", { url: "https://news.ycombinator.com/" }, "")).toEqual({ kind: "navigate", url: "https://news.ycombinator.com/" });
      expect(agentCaptureEvent("nav.wait", { for: "url", value: "newest", timeout: 15000 }, "")).toEqual({ kind: "wait", waitFor: "url", waitValue: "newest", timeoutMs: 15000 });
      expect(agentCaptureEvent("nav.wait", { for: "fn", value: "1" }, "")).toBeUndefined();
      expect(agentCaptureEvent("page.text", {}, url)).toBeUndefined();
    });
  });

  it("replay prefers the one exact name when a role lookup also matches substrings", () => {
    const matches = [{ ref: "e1", role: "link", name: "Hacker News" }, { ref: "e2", role: "link", name: "new" }];
    expect(exactNameMatch({ role: "link", name: "new" }, matches)).toEqual(matches[1]);
    expect(exactNameMatch({ role: "link", name: "New " }, matches)).toEqual(matches[1]);
    expect(exactNameMatch({ role: "link", name: "news" }, matches)).toBeNull();
    expect(exactNameMatch({ role: "link", name: "x" }, [{ ref: "a", name: "x" }, { ref: "b", name: "x" }])).toBeNull();
  });
});

describe("draft recipe edits (#107)", () => {
  const draft = (over: Partial<WorkflowRecipe> = {}): WorkflowRecipe => ({
    version: 1,
    id: "r1",
    name: "fixture",
    createdAt: 1,
    source: "agent",
    status: "draft",
    stopRules: [],
    steps: [
      { kind: "navigate", url: "https://a.example/index.html" },
      { kind: "wait", waitFor: "load" },
      { kind: "click", locator: { role: "button", name: "Click me" } },
      { kind: "input", locator: { role: "searchbox", name: "Search" }, value: { kind: "fixed", value: "widgets" } },
      { kind: "input", locator: { role: "textbox", name: "City" }, value: { kind: "fixed", value: "Philadelphia" } },
    ],
    ...over,
  });
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(TabAgentError);
      return (e as TabAgentError).code;
    }
    throw new Error("no throw");
  };

  it("replaces a captured navigation URL and removes the scroll's redundant page URL", () => {
    const url = "https://profiles.example/placeholder";
    const r = draft({ steps: [{ kind: "navigate", url }, { kind: "wait", waitFor: "load" }, { kind: "scroll", url, dy: 500 }] });
    const { recipe, applied } = applyDraftEdits(r, [{ op: "parameterize", index: 0, name: "PROFILE_URL" }]);
    expect(JSON.stringify(recipe)).not.toContain(url);
    expect(applied).toEqual([{ op: "parameterize", index: 0, kind: "navigate", placeholder: "{{PROFILE_URL}}" }]);
    expect(isReadOnlyNavigationRecipe(recipe.steps)).toBe(true);
    expect(isReadOnlyNavigationRecipe([...recipe.steps, { kind: "click" }])).toBe(false);
    const step = recipe.steps[0];
    expect(replayBlockReason(step)).toBeNull();
    expect(resolveReplayUrl(step, { "{{PROFILE_URL}}": url })).toBe(url);
    expect(resolveReplayUrl(step, {})).toBeNull();
    for (const invalid of ["/relative", "https:relative", "file:///profile", "https://user:pass@profiles.example/placeholder"]) {
      expect(resolveReplayUrl(step, { "{{PROFILE_URL}}": invalid })).toBeNull();
    }
  });

  it("applies ops in order; each index refers to the list left by the previous ops", () => {
    // Removing step 1 (wait) shifts the Search input from 3 to 2.
    const { recipe, applied } = applyDraftEdits(draft(), [{ op: "remove_step", index: 1 }, { op: "parameterize", index: 2, name: "SEARCH" }]);
    expect(recipe.steps.map((s) => s.kind)).toEqual(["navigate", "click", "input", "input"]);
    expect(recipe.steps[2].value).toEqual({ kind: "parameter", placeholder: "{{SEARCH}}" });
    expect(recipe.steps[3].value).toEqual({ kind: "fixed", value: "Philadelphia" });
    expect(applied).toEqual([
      { op: "remove_step", index: 1, kind: "wait" },
      { op: "parameterize", index: 2, kind: "input", placeholder: "{{SEARCH}}" },
    ]);
  });

  it("is atomic: one invalid op rejects the call and leaves the input recipe untouched", () => {
    const r = draft();
    const before = JSON.stringify(r);
    // Op 2 would be valid on the original list (index 4 = City) but not after op 1 removed a step.
    expect(code(() => applyDraftEdits(r, [{ op: "remove_step", index: 0 }, { op: "remove_step", index: 4 }]))).toBe("BAD_REQUEST");
    expect(JSON.stringify(r)).toBe(before);
    // A successful call returns a new recipe and never mutates its input either.
    const ok = applyDraftEdits(r, [{ op: "remove_step", index: 0 }]);
    expect(ok.recipe).not.toBe(r);
    expect(JSON.stringify(r)).toBe(before);
  });

  it.each<[string, DraftEditOp[], RegExp]>([
    ["out-of-range remove", [{ op: "remove_step", index: 5 }], /op 1 .*index 5.*5 steps/i],
    ["negative index", [{ op: "remove_step", index: -1 }], /index -1/],
    ["non-integer index", [{ op: "remove_step", index: 0.5 }], /index 0.5/],
    ["out-of-range parameterize", [{ op: "parameterize", index: 9, name: "X" }], /index 9/],
    ["parameterize a click", [{ op: "parameterize", index: 2, name: "X" }], /op 1 .*only fixed input steps/i],
    ["parameterize an already-parameter step", [{ op: "parameterize", index: 3, name: "A" }, { op: "parameterize", index: 3, name: "B" }], /op 2 .*only fixed input steps/i],
    ["bad parameter name", [{ op: "parameterize", index: 3, name: "search term" }], /parameter name/i],
    ["duplicate name in one call", [{ op: "parameterize", index: 3, name: "Q" }, { op: "parameterize", index: 4, name: "Q" }], /op 2 .*\{\{Q\}\}.*already/i],
    ["unknown op", [{ op: "rename", index: 0 } as unknown as DraftEditOp], /unknown op/i],
  ])("rejects %s with BAD_REQUEST", (_why, ops, message) => {
    const r = draft();
    const before = JSON.stringify(r);
    let err: unknown;
    try {
      applyDraftEdits(r, ops);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TabAgentError);
    expect((err as TabAgentError).code).toBe("BAD_REQUEST");
    expect((err as TabAgentError).message).toMatch(message);
    expect(JSON.stringify(r)).toBe(before);
  });

  it("rejects an empty op list", () => {
    expect(code(() => applyDraftEdits(draft(), []))).toBe("BAD_REQUEST");
  });

  it("rejects a name an existing parameter step already uses, but frees it once that step is removed", () => {
    const r = draft();
    r.steps[3].value = { kind: "parameter", placeholder: "{{CITY}}" };
    expect(code(() => applyDraftEdits(r, [{ op: "parameterize", index: 4, name: "CITY" }]))).toBe("BAD_REQUEST");
    const { recipe } = applyDraftEdits(r, [{ op: "remove_step", index: 3 }, { op: "parameterize", index: 3, name: "CITY" }]);
    expect(recipe.steps[3].value).toEqual({ kind: "parameter", placeholder: "{{CITY}}" });
  });

  it("the panel's derived name may repeat an existing parameter (unchanged panel behaviour)", () => {
    const r = draft();
    r.steps[4].locator = { role: "searchbox", name: "Search" };
    const first = applyDraftEdits(r, [{ op: "parameterize", index: 3, name: panelParameterName(r.steps[3]) }]).recipe;
    const second = applyDraftEdits(first, [{ op: "parameterize", index: 4, name: panelParameterName(first.steps[4]) }], { sharedParameters: true }).recipe;
    expect(second.steps[4].value).toEqual({ kind: "parameter", placeholder: "{{SEARCH}}" });
  });

  it("rejects a reviewed recipe with a hint to re-capture", () => {
    let err: unknown;
    try {
      applyDraftEdits(draft({ status: "reviewed" }), [{ op: "remove_step", index: 0 }]);
    } catch (e) {
      err = e;
    }
    expect((err as TabAgentError).code).toBe("BAD_REQUEST");
    expect((err as TabAgentError).message).toMatch(/only draft/i);
    expect((err as TabAgentError).hint).toMatch(/capture/i);
  });

  it("any edit resets review state: still a draft, with no review-only key or URL postcondition", () => {
    const r = draft({ dedupeKey: "fixture-{{SEARCH}}", assertions: [{ kind: "url_includes", value: "/index.html" }] });
    const { recipe } = applyDraftEdits(r, [{ op: "remove_step", index: 1 }]);
    expect(recipe.status).toBe("draft");
    expect(recipe.dedupeKey).toBeUndefined();
    expect(recipe.assertions).toBeUndefined();
    expect(draftSummary(recipe).needsReview).toBe(true);
  });

  it("derives the panel's parameter name from the step label", () => {
    expect(panelParameterName({ kind: "input", locator: { name: "Search term" } })).toBe("SEARCH_TERM");
    expect(panelParameterName({ kind: "input", locator: { label: "e-mail" } })).toBe("E_MAIL");
    expect(panelParameterName({ kind: "input" })).toBe("INPUT");
    expect(panelParameterName({ kind: "input", locator: { name: "!!!" } })).toBe("INPUT");
    expect(panelParameterName({ kind: "input", locator: { name: "1st line" } })).toBe("1ST_LINE");
  });

  it("summarizes steps with the same detail the side panel shows", () => {
    const r = applyDraftEdits(draft(), [{ op: "parameterize", index: 3, name: "SEARCH" }]).recipe;
    expect(draftSummary(r)).toEqual({
      id: "r1",
      name: "fixture",
      status: "draft",
      needsReview: true,
      steps: [
        { index: 0, kind: "navigate", detail: "https://a.example/index.html" },
        { index: 1, kind: "wait", detail: "load" },
        { index: 2, kind: "click", detail: "Click me" },
        { index: 3, kind: "input", detail: "Search", parameter: "{{SEARCH}}" },
        { index: 4, kind: "input", detail: "City" },
      ],
    });
    expect(draftSummary({ ...r, status: "reviewed" }).needsReview).toBe(false);
  });

  it.each([
    [{ kind: "press", key: "Enter" }, "Enter"],
    [{ kind: "press", key: "Enter", locator: { name: "Query" } }, "Enter in Query"],
    [{ kind: "check", locator: { name: "Hide" }, checked: false }, "Hide → off"],
    [{ kind: "check", locator: { label: "Hide" } }, "Hide → on"],
    [{ kind: "wait" }, "?"],
    [{ kind: "wait", waitFor: "selector", waitValue: ".result" }, "selector .result"],
    [{ kind: "scroll", dy: 1200 }, "by 0,1200"],
    [{ kind: "scroll", dx: 5, dy: 6, locator: { role: "list" } }, "list by 5,6"],
    [{ kind: "download", download: { mime: "text/csv" } }, "text/csv"],
    [{ kind: "download", download: { extension: "csv" } }, "csv"],
    [{ kind: "download" }, "artifact"],
    [{ kind: "click", locator: { text: "Go" } }, "Go"],
    [{ kind: "click" }, "target"],
  ] as const)("step detail %j -> %s", (step, detail) => {
    expect(workflowStepDetail(step as any)).toBe(detail);
  });
});

// ---------------- #68 capture format, redaction and review ----------------
describe("#68 one recipe format for agent and manual capture", () => {
  const url = "https://portal.example/reports";
  const search = { role: "searchbox", name: "Search", context: "Report search", selector: "#q" };
  const report = { role: "combobox", name: "Report", context: "Report search", selector: "#report" };
  const button = { role: "button", name: "Download CSV", context: "Downloads › Monthly", text: "Download CSV", selector: '[data-testid="dl"]' };

  it("normalizes agent commands and manual DOM events to identical steps", () => {
    const agent = [
      agentCaptureEvent("nav.goto", { url }, url),
      agentCaptureEvent("act.type", { ref: "e1", text: "widgets" }, url, search),
      agentCaptureEvent("act.select", { ref: "e2", values: ["q4"] }, url, report),
      agentCaptureEvent("act.click", { ref: "e3" }, url, button),
    ].map((e) => normalizeCaptureEvent(e!));
    const manual = [
      { kind: "navigate", url },
      { kind: "input", url, target: { ...search, value: "widgets" } },
      { kind: "select", url, target: report, values: ["q4"] },
      { kind: "click", url, target: button },
    ].map((e) => normalizeCaptureEvent(e as CaptureEvent));
    expect(manual).toEqual(agent);
    expect(agent[1].locator).toEqual({ role: "searchbox", name: "Search", context: "Report search", selector: "#q" });
  });

  it("omits a value typed into a field the page marks sensitive, whatever its label says", () => {
    const step = normalizeCaptureEvent({ kind: "input", url, target: { role: "textbox", name: "Code", sensitive: true, value: "123456" } });
    expect(step.value).toEqual({ kind: "omit" });
    expect(step.locator).toMatchObject({ name: "Code", sensitive: true });
    expect(JSON.stringify(step)).not.toContain("123456");
  });

  it("represents reload, back and forward as navigation to the page they landed on", () => {
    for (const tool of ["nav.reload", "nav.back", "nav.forward"]) {
      const event = agentCaptureEvent(tool, {}, url);
      expect(event).toMatchObject({ kind: "navigate" });
      expect(completeAgentEvent(event!, { url: "https://portal.example/after" })).toEqual({ kind: "navigate", url: "https://portal.example/after" });
    }
    // A result without an http(s) URL leaves no navigation step to replay.
    expect(completeAgentEvent(agentCaptureEvent("nav.back", {}, url)!, { url: "chrome://newtab/" })).toBeUndefined();
  });

  it("represents an upload as a step that always stops replay, never with a file path", () => {
    const event = agentCaptureEvent("act.upload", { ref: "e9", paths: ["/Users/me/secret.pdf"] }, url, { role: "button", name: "Attach", file: true });
    const step = normalizeCaptureEvent(event!);
    expect(step).toEqual({ kind: "upload", url, locator: { role: "button", name: "Attach", file: true } });
    expect(JSON.stringify(step)).not.toContain("secret.pdf");
    expect(replayBlockCode(step)).toBe("SENSITIVE_ACTION");
    expect(replayBlockReason(step)).toMatch(/upload/i);
  });
});

describe("#68 recipe validation: no literal secrets, no unknown steps", () => {
  const recipe = (steps: WorkflowStep[]): WorkflowRecipe => ({ version: 1, id: "r", name: "n", createdAt: 1, source: "manual", status: "draft", stopRules: [], steps });
  const pw = { role: "textbox", name: "Password" };

  it("accepts a clean recipe", () => {
    expect(validateRecipe(recipe([{ kind: "navigate", url: "https://a.example/" }, { kind: "input", locator: { role: "searchbox", name: "Search" }, value: { kind: "parameter", placeholder: "{{SEARCH}}" } }]))).toEqual([]);
  });

  it("rejects unknown step kinds", () => {
    expect(validateRecipe(recipe([{ kind: "eval" } as any]))).toEqual([expect.stringMatching(/step 1.*unknown/i)]);
  });

  it("rejects a literal or a run-time parameter on a password, MFA or card field", () => {
    expect(validateRecipe(recipe([{ kind: "input", locator: pw, value: { kind: "fixed", value: "hunter2" } }]))[0]).toMatch(/step 1.*sensitive/i);
    expect(validateRecipe(recipe([{ kind: "input", locator: { role: "textbox", name: "Code", sensitive: true }, value: { kind: "fixed", value: "123456" } }]))[0]).toMatch(/sensitive/i);
    expect(validateRecipe(recipe([{ kind: "input", locator: { role: "textbox", name: "One-time code" }, value: { kind: "parameter", placeholder: "{{OTP}}" } }]))[0]).toMatch(/sensitive/i);
    expect(validateRecipe(recipe([{ kind: "input", locator: pw, value: { kind: "omit" } }, { kind: "input", locator: pw, value: { kind: "secret-ref", placeholder: "{{PW}}" } }]))).toEqual([]);
  });

  it("rejects a literal that looks like a card number even in an innocently labelled field", () => {
    expect(validateRecipe(recipe([{ kind: "input", locator: { role: "textbox", name: "Notes" }, value: { kind: "fixed", value: "4111 1111 1111 1111" } }]))[0]).toMatch(/card/i);
  });

  it("lists the reviewed inputs a run must supply", () => {
    expect(recipeInputs(recipe([
      { kind: "input", locator: { name: "Search" }, value: { kind: "parameter", placeholder: "{{SEARCH}}" } },
      { kind: "input", locator: { name: "API token" }, value: { kind: "secret-ref", placeholder: "{{API_TOKEN}}" } },
      { kind: "navigate", value: { kind: "parameter", placeholder: "{{PROFILE_URL}}" } },
      { kind: "input", locator: { name: "Search again" }, value: { kind: "parameter", placeholder: "{{SEARCH}}" } },
    ]))).toEqual([{ name: "{{SEARCH}}", kind: "parameter" }, { name: "{{API_TOKEN}}", kind: "secret-ref" }, { name: "{{PROFILE_URL}}", kind: "parameter" }]);
  });
});

describe("#68 classifying each typed value during review", () => {
  const draft = (): WorkflowRecipe => ({
    version: 1, id: "r", name: "n", createdAt: 1, source: "manual", status: "draft", stopRules: [],
    steps: [
      { kind: "input", locator: { role: "searchbox", name: "Search" }, value: { kind: "fixed", value: "widgets" } },
      { kind: "input", locator: { role: "textbox", name: "Access code", sensitive: true }, value: { kind: "omit" } },
      { kind: "click", locator: { role: "button", name: "Go" } },
    ],
  });

  it("classifies a typed value as fixed, parameter, secret reference or omit", () => {
    expect(applyDraftEdits(draft(), [{ op: "classify", index: 0, as: "parameter", name: "TERM" }]).recipe.steps[0].value).toEqual({ kind: "parameter", placeholder: "{{TERM}}" });
    expect(applyDraftEdits(draft(), [{ op: "classify", index: 0, as: "secret", name: "TERM" }]).recipe.steps[0].value).toEqual({ kind: "secret-ref", placeholder: "{{TERM}}" });
    expect(applyDraftEdits(draft(), [{ op: "classify", index: 0, as: "omit" }]).recipe.steps[0].value).toEqual({ kind: "omit" });
    // Back to fixed only from a still-held literal: an omitted value is gone for good.
    expect(applyDraftEdits(draft(), [{ op: "classify", index: 0, as: "fixed" }]).recipe.steps[0].value).toEqual({ kind: "fixed", value: "widgets" });
  });

  it("forces high-risk values to omit or secret reference", () => {
    expect(() => applyDraftEdits(draft(), [{ op: "classify", index: 1, as: "fixed" }])).toThrow(/sensitive/i);
    expect(() => applyDraftEdits(draft(), [{ op: "classify", index: 1, as: "parameter", name: "CODE" }])).toThrow(/sensitive/i);
    expect(applyDraftEdits(draft(), [{ op: "classify", index: 1, as: "secret", name: "CODE" }]).recipe.steps[1].value).toEqual({ kind: "secret-ref", placeholder: "{{CODE}}" });
  });

  it("cannot restore a literal that capture already dropped", () => {
    const once = applyDraftEdits(draft(), [{ op: "classify", index: 0, as: "omit" }]).recipe;
    expect(() => applyDraftEdits(once, [{ op: "classify", index: 0, as: "fixed" }])).toThrow(/no captured value/i);
  });

  it("only classifies input steps", () => {
    expect(() => applyDraftEdits(draft(), [{ op: "classify", index: 2, as: "omit" }])).toThrow(/input/i);
  });
});

describe("#68 manual capture event stream", () => {
  const url = "https://portal.example/reports";
  const report = { role: "combobox", name: "Report", selector: "#report" };
  it("keeps only the last of consecutive changes to the same control (keyboard selection steps through options)", () => {
    let events: CaptureEvent[] = [];
    events = appendManualEvent(events, { kind: "select", url, target: report, values: ["q3"] });
    events = appendManualEvent(events, { kind: "select", url, target: report, values: ["q4"] });
    expect(events).toEqual([{ kind: "select", url, target: report, values: ["q4"] }]);
    events = appendManualEvent(events, { kind: "input", url, target: { role: "searchbox", name: "Search", selector: "#q", value: "w" } });
    events = appendManualEvent(events, { kind: "input", url, target: { role: "searchbox", name: "Search", selector: "#q", value: "widgets" } });
    events = appendManualEvent(events, { kind: "select", url, target: report, values: ["q3"] });
    expect(events.map((e) => e.kind)).toEqual(["select", "input", "select"]);
    expect(events[1].target?.value).toBe("widgets");
  });

  it("does not merge clicks or changes to different controls", () => {
    let events: CaptureEvent[] = [];
    const go = { kind: "click" as const, url, target: { role: "button", name: "Go", selector: "#go" } };
    events = appendManualEvent(appendManualEvent(events, go), go);
    events = appendManualEvent(events, { kind: "select", url, target: { ...report, selector: "#other", name: "Other" }, values: ["a"] });
    events = appendManualEvent(events, { kind: "select", url, target: report, values: ["b"] });
    expect(events).toHaveLength(4);
  });
});

// ---------------- #69 replay safety, bounded repair and idempotency ----------------
describe("#69 bounded locator repair", () => {
  const wanted = { role: "link", name: "Download statement", context: "Statements › Latest" };
  const cand = (name: string, over: Partial<LocatorCandidate> = {}): LocatorCandidate => ({ role: "link", name, selector: `#${name.length}`, context: "Statements › Latest", ...over });

  it("prefers the exact semantic match over a near one", () => {
    expect(chooseLocatorCandidate(wanted, [cand("Download statement now"), cand("Download statement")])).toMatchObject({ name: "Download statement" });
  });
  it("returns no repair below the threshold or on a tie", () => {
    expect(chooseLocatorCandidate(wanted, [cand("Statement archive")])).toBeNull();
    expect(chooseLocatorCandidate(wanted, [cand("Download statement PDF"), cand("Download statement CSV")])).toBeNull();
  });
  it("honours a stricter configured threshold", () => {
    expect(chooseLocatorCandidate(wanted, [cand("Download statement now")])).not.toBeNull();
    expect(chooseLocatorCandidate(wanted, [cand("Download statement now")], { threshold: 0.95 })).toBeNull();
  });
  it("never repairs onto a control that cannot take the step's action", () => {
    const field = { role: "textbox", name: "Search" };
    expect(chooseLocatorCandidate(field, [{ role: "button", name: "Search", selector: "#go" }], { kind: "input" })).toBeNull();
    expect(chooseLocatorCandidate(field, [{ role: "searchbox", name: "Search", selector: "#q" }], { kind: "input" })).toMatchObject({ role: "searchbox" });
    expect(chooseLocatorCandidate({ role: "combobox", name: "Report" }, [{ role: "textbox", name: "Report", selector: "#r" }], { kind: "select" })).toBeNull();
  });
  it("only repairs a step that a later postcondition can verify", () => {
    const steps: WorkflowStep[] = [{ kind: "navigate", url: "https://a.example/" }, { kind: "click", locator: wanted }, { kind: "download", download: { mime: "text/csv" } }];
    const recipe = (s: WorkflowStep[], assertions?: WorkflowRecipe["assertions"]): WorkflowRecipe => ({ version: 1, id: "r", name: "n", createdAt: 1, source: "agent", status: "reviewed", stopRules: [], steps: s, ...(assertions ? { assertions } : {}) });
    expect(repairVerifiable(recipe(steps), 1)).toBe(true);
    expect(repairVerifiable(recipe(steps.slice(0, 2)), 1)).toBe(false);
    expect(repairVerifiable(recipe(steps.slice(0, 2), [{ kind: "url_includes", value: "/done" }]), 1)).toBe(true);
    expect(repairVerifiable(recipe([...steps.slice(0, 2), { kind: "wait", waitFor: "text", waitValue: "Saved" }]), 1)).toBe(true);
    expect(repairVerifiable(recipe([...steps.slice(0, 2), { kind: "wait", waitFor: "load" }]), 1)).toBe(false);
  });
});

describe("#69 live target safety", () => {
  const click: WorkflowStep = { kind: "click", locator: { role: "button", name: "Continue", context: "Report" } };
  it("blocks a file input, a sensitive field, and an action that now reads as unsafe", () => {
    expect(liveTargetBlock(click, { role: "button", name: "Continue", file: true })).toMatch(/upload/i);
    expect(liveTargetBlock({ kind: "input", locator: { role: "textbox", name: "Code" }, value: { kind: "fixed", value: "x" } }, { role: "textbox", name: "Code", sensitive: true })).toMatch(/sensitive/i);
    expect(liveTargetBlock(click, { role: "button", name: "Continue", text: "Send payment" })).toMatch(/sensitive|irreversible/i);
    expect(liveTargetBlock(click, { role: "button", name: "Continue", context: "Confirm transfer" })).toMatch(/sensitive|irreversible/i);
  });
  it("allows the same control in the same reviewed context", () => {
    expect(liveTargetBlock(click, { role: "button", name: "Continue", context: "Report" })).toBeNull();
    // A context the person already reviewed (it was recorded) does not block by itself.
    expect(liveTargetBlock({ kind: "click", locator: { role: "link", name: "Statements", context: "Account menu" } }, { role: "link", name: "Statements", context: "Account menu" })).toBeNull();
  });
});

describe("#69 artifact-hash idempotency keys", () => {
  it("defers {{ARTIFACT_SHA256}} until the download is hashed", () => {
    expect(resolveDedupeKey("stmt-{{ACCOUNT}}-{{ARTIFACT_SHA256}}", { "{{ACCOUNT}}": "checking" })).toBe("stmt-checking-{{ARTIFACT_SHA256}}");
    expect(needsArtifactKey("stmt-checking-{{ARTIFACT_SHA256}}")).toBe(true);
    expect(needsArtifactKey("stmt-checking")).toBe(false);
    expect(withArtifactKey("stmt-checking-{{ARTIFACT_SHA256}}", "ab".repeat(32))).toBe(`stmt-checking-${"ab".repeat(32)}`);
    // A run input cannot impersonate the artifact hash.
    expect(resolveDedupeKey("{{ARTIFACT_SHA256}}", { "{{ARTIFACT_SHA256}}": "forged" })).toBe("{{ARTIFACT_SHA256}}");
  });
});

it("keeps callback credentials out of captured navigation and URL waits", () => {
  const url = "https://a.example/?code=fake#access_token=fake";
  expect(normalizeCaptureEvent({ kind: "navigate", url }).url).not.toContain("fake");
  expect(normalizeCaptureEvent({ kind: "wait", waitFor: "url", waitValue: url }).waitValue).not.toContain("fake");
});
