// #201: Codex rollout normalisation, the rollout finder, and history pages read from a rollout.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_HISTORY_LIMITS, AgentEntrySchema } from "@tabagent/protocol";
import { defaultCodexHome, normalizeCodexLine, normalizeCodexRecord, readCodexHistoryPage, RolloutFinder } from "../src/agents/codex-transcript";
import { cx, writeRollout } from "./agents-fakes";

const H = "[TabAgent: message from the user via the side panel]";
const TID = "0a1b2c3d-0000-7000-8000-00000000abcd";

describe("normalizeCodexRecord", () => {
  it("user and assistant messages become bubbles; id and timestamp are kept", () => {
    const u = cx.user("Please run the tests");
    expect(normalizeCodexRecord(u, "o0")).toEqual([{ uuid: u.payload.id, ts: Date.parse(u.timestamp), role: "user", text: "Please run the tests" }]);
    const a = cx.assistant("Running them now.", "All green.");
    expect(normalizeCodexRecord(a, "o0")).toEqual([{ uuid: a.payload.id, ts: Date.parse(a.timestamp), role: "assistant", text: "Running them now.\n\nAll green." }]);
  });

  it("developer, system, reasoning, session_meta, events and turn context are never shown", () => {
    for (const r of [cx.developer("dev rules"), cx.system("sys rules"), cx.reasoning("secret reasoning"), cx.meta(TID), cx.event("token_count"), cx.event("task_started"), cx.turnContext()]) {
      expect(normalizeCodexRecord(r, "o0")).toEqual([]);
    }
  });

  it("the environment-context and instructions preambles are skipped; typed text in the same message is kept", () => {
    expect(normalizeCodexRecord(cx.user("<environment_context>\n  <cwd>/work/cx</cwd>\n</environment_context>"), "o0")).toEqual([]);
    expect(normalizeCodexRecord(cx.user("<user_instructions>\nbe brief\n</user_instructions>"), "o0")).toEqual([]);
    expect(normalizeCodexRecord(cx.user("# AGENTS.md instructions for /work/cx\n\n<INSTRUCTIONS>\nx\n</INSTRUCTIONS>"), "o0")).toEqual([]);
    expect(normalizeCodexRecord(cx.user("<some_future_wrapper>\nanything\n</some_future_wrapper>"), "o0")).toEqual([]);
    const mixed = normalizeCodexRecord(cx.user("<environment_context>x</environment_context>", "Fix the bug"), "o0");
    expect(mixed.map((e) => e.text)).toEqual(["Fix the bug"]);
    // Text the user typed that merely mentions a tag is kept.
    expect(normalizeCodexRecord(cx.user("what does <div> do?"), "o0")[0].text).toBe("what does <div> do?");
  });

  it("images become [image]; a TabAgent queued message is the user's, fromTabAgent, with only the prompt", () => {
    expect(normalizeCodexRecord(cx.userImage("look"), "o0")[0].text).toBe("look\n[image]");
    const q = normalizeCodexRecord(cx.user(`${H}\nSummarise the open tab`), "o0");
    expect(q).toEqual([expect.objectContaining({ role: "user", text: "Summarise the open tab", fromTabAgent: true })]);
  });

  it("function calls and their outputs become paired tool entries with a one-line summary", () => {
    const call = normalizeCodexRecord(cx.call("call_1", "shell", { command: ["bash", "-lc", "npm test"], workdir: "/w" }), "o0");
    expect(call).toEqual([expect.objectContaining({ role: "tool", tool: { name: "shell", summary: "bash -lc npm test", id: "call_1" } })]);
    const exec = normalizeCodexRecord(cx.call("call_2", "exec_command", { cmd: "ls -la" }), "o0");
    expect(exec[0].tool).toEqual({ name: "exec_command", summary: "ls -la", id: "call_2" });
    const mcp = normalizeCodexRecord(cx.call("call_3", "mcp__tabagent__page_snapshot", { tabId: 3 }), "o0");
    expect(mcp[0].tool).toEqual({ name: "page_snapshot", summary: '{"tabId":3}', id: "call_3" });
    // Older Codex wrapped output as a JSON string with an `output` field.
    const out = normalizeCodexRecord(cx.callOutput("call_1", JSON.stringify({ output: "3 passed", metadata: { exit_code: 0 } })), "o0");
    expect(out).toEqual([expect.objectContaining({ role: "tool", tool: { name: "result", summary: "3 passed", id: "call_1", result: true } })]);
    expect(normalizeCodexRecord(cx.callOutput("call_2", "plain output"), "o0")[0].tool).toMatchObject({ summary: "plain output", result: true });
    expect(normalizeCodexRecord(cx.callOutput("call_2", [{ type: "input_text", text: "a" }, { type: "input_image", image_url: "x" }]), "o0")[0].tool?.summary).toBe("a\n[image]");
    expect(normalizeCodexRecord(cx.callOutput("call_2", { content: "from object" }), "o0")[0].tool?.summary).toBe("from object");
  });

  it("custom tool calls (apply_patch) summarise the files touched; their outputs pair by call id", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: src/b.ts\n+z\n*** End Patch";
    expect(normalizeCodexRecord(cx.custom("c1", "apply_patch", patch), "o0")[0].tool).toEqual({ name: "apply_patch", summary: "src/a.ts, src/b.ts", id: "c1" });
    expect(normalizeCodexRecord(cx.custom("c2", "other", "first line\nsecond"), "o0")[0].tool?.summary).toBe("first line");
    expect(normalizeCodexRecord(cx.customOutput("c1", "Success. Updated the following files"), "o0")[0].tool).toEqual({ name: "result", summary: "Success. Updated the following files", id: "c1", result: true });
  });

  it("long args and output are truncated; every entry passes the protocol schema", () => {
    const big = "x".repeat(AGENT_HISTORY_LIMITS.toolSummary * 3);
    const c = normalizeCodexRecord(cx.call("call_9", "exec_command", { cmd: big }), "o0")[0];
    const o = normalizeCodexRecord(cx.callOutput("call_9", big), "o0")[0];
    const t = normalizeCodexRecord(cx.assistant("y".repeat(AGENT_HISTORY_LIMITS.text * 2)), "o0")[0];
    for (const e of [c, o, t]) expect(AgentEntrySchema.safeParse(e).success).toBe(true);
    expect(c.tool!.summary.length).toBeLessThan(big.length);
    expect(o.tool!.summary).toContain("(truncated)");
  });

  it("a record without an id uses the line key; malformed records give nothing", () => {
    const u = cx.user("hi") as { payload: Record<string, unknown> };
    delete u.payload.id;
    expect(normalizeCodexRecord(u, "o42")[0].uuid).toBe("o42");
    expect(normalizeCodexRecord(null, "o0")).toEqual([]);
    expect(normalizeCodexRecord([], "o0")).toEqual([]);
    expect(normalizeCodexRecord({ type: "response_item" }, "o0")).toEqual([]);
    expect(normalizeCodexLine("{not json", 0)).toEqual([]);
    expect(normalizeCodexLine(JSON.stringify(cx.user("ok")), 7)[0].text).toBe("ok");
  });
});

describe("RolloutFinder", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ta-codex-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("finds the rollout for a thread under sessions/YYYY/MM/DD, newest first, and caches it", async () => {
    writeRollout(home, "2026-10-01", "other-thread", [cx.meta("other-thread")]);
    const p = writeRollout(home, "2026-11-20", TID, [cx.meta(TID), cx.user("hi")]);
    const f = new RolloutFinder({ codexHome: home });
    expect(await f.find(TID)).toBe(p);
    expect(f.scans).toBe(1);
    expect(await f.find(TID)).toBe(p);
    expect(f.scans).toBe(1);
    // A moved/deleted file is looked up again.
    rmSync(p);
    const p2 = writeRollout(home, "2026-11-21", TID, [cx.meta(TID)]);
    expect(await f.find(TID)).toBe(p2);
  });

  it("a missing thread, a missing sessions dir and unsafe ids give null; a mismatched session_meta is skipped", async () => {
    const f = new RolloutFinder({ codexHome: home });
    expect(await f.find(TID)).toBeNull();
    writeRollout(home, "2026-11-20", TID, [cx.meta("someone-else")]);
    expect(await f.find(TID)).toBeNull();
    expect(await f.find("../../etc/passwd")).toBeNull();
    expect(await f.find("")).toBeNull();
    expect(await f.find("a/b")).toBeNull();
  });

  it("the scan is bounded to the newest maxDays day directories, but a date hint is checked first", async () => {
    const p = writeRollout(home, "2025-01-05", TID, [cx.meta(TID)]);
    for (let d = 1; d <= 5; d++) mkdirSync(join(home, "sessions", "2026", "11", String(d).padStart(2, "0")), { recursive: true });
    expect(await new RolloutFinder({ codexHome: home, maxDays: 3 }).find(TID)).toBeNull();
    expect(await new RolloutFinder({ codexHome: home, maxDays: 10 }).find(TID)).toBe(p);
    const hinted = new Date(2025, 0, 5, 12).getTime();
    expect(await new RolloutFinder({ codexHome: home, maxDays: 3 }).find(TID, hinted)).toBe(p);
  });

  it("ignores stray names in the date tree", async () => {
    mkdirSync(join(home, "sessions", "notayear"), { recursive: true });
    writeFileSync(join(home, "sessions", "2026"), "");
    expect(await new RolloutFinder({ codexHome: home }).find(TID)).toBeNull();
  });

  it("CODEX_HOME defaults to ~/.codex", () => {
    expect(defaultCodexHome({ CODEX_HOME: "/x" }, "/h")).toBe("/x");
    expect(defaultCodexHome({}, "/h")).toBe("/h/.codex");
  });
});

describe("readCodexHistoryPage", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ta-codex-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("pages backwards from the end with the same cursor semantics as Claude history", async () => {
    const p = writeRollout(home, "2026-11-20", TID, [
      cx.meta(TID),
      cx.developer("rules"),
      cx.user("<environment_context>x</environment_context>"),
      cx.user("first question"),
      cx.reasoning("hmm"),
      cx.call("call_1", "exec_command", { cmd: "ls" }),
      cx.event("token_count"),
      cx.callOutput("call_1", "a.txt"),
      cx.assistant("first answer"),
      cx.user("second question"),
      cx.assistant("second answer"),
    ]);
    const newest = await readCodexHistoryPage(p, { limit: 2 });
    expect(newest.entries.map((e) => e.text)).toEqual(["second question", "second answer"]);
    expect(newest.hasMore).toBe(true);
    const older = await readCodexHistoryPage(p, { limit: 50, before: newest.before });
    expect(older.hasMore).toBe(false);
    expect(older.entries.map((e) => e.text ?? e.tool!.name)).toEqual(["first question", "exec_command", "result", "first answer"]);
    expect(older.entries[1].tool!.id).toBe(older.entries[2].tool!.id);
  });
});
