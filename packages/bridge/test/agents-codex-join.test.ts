// #242: Codex threads have no pid (one `codex` process hosts many threads), so they cannot be joined to their
// TabAgent session by process ancestry (#237). Instead the bridge joins them on timing: the proxy session's
// commands against the TabAgent tool calls in each thread's rollout tail. Synthetic rollouts only.
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentSchema, AgentsListedSchema } from "@tabagent/protocol";
import { CodexSessionJoin, codexToolCalls, joinCodexThreads, type SessionCommand, type ThreadToolCall } from "../src/agents/codex-join";
import { AgentDiscovery } from "../src/agents/discovery-service";
import type { Daemon } from "../src/daemon";
import { codexThread, cx, FakeCodex, writeRollout } from "./agents-fakes";
import { FakeExt, okEnvelope, pairedExt, rest, startDaemon } from "./helpers";

const T0 = 1_796_000_000_000;
const cmd = (sessionId: string, tool: string, at: number): SessionCommand => ({ sessionId, tool, at });
const call = (tool: string, at: number): ThreadToolCall => ({ tool, at });
const threads = (o: Record<string, ThreadToolCall[]>) => new Map(Object.entries(o));
const line = (rec: object) => JSON.stringify(rec);

describe("codexToolCalls: TabAgent calls in rollout lines", () => {
  it("reads McpToolCall items for a tabagent server, at the call's start time", () => {
    expect(codexToolCalls(line(cx.mcpCall("nav_goto", T0)))).toEqual([{ tool: "nav_goto", at: T0 }]);
    // A server the user named differently still counts when its name says TabAgent.
    expect(codexToolCalls(line(cx.mcpCall("tabs", T0, "TabAgent-work")))).toEqual([{ tool: "tabs", at: T0 }]);
  });
  it("reads direct function calls named mcp__tabagent__<tool> or namespaced mcp__tabagent", () => {
    const at = new Date(T0).toISOString();
    expect(codexToolCalls(line({ timestamp: at, type: "response_item", payload: { type: "function_call", name: "mcp__tabagent__page_snapshot", arguments: "{}", call_id: "c1" } }))).toEqual([{ tool: "page_snapshot", at: T0 }]);
    expect(codexToolCalls(line({ timestamp: at, type: "response_item", payload: { type: "function_call", namespace: "mcp__tabagent", name: "act_click", arguments: "{}", call_id: "c2" } }))).toEqual([{ tool: "act_click", at: T0 }]);
  });
  it("ignores other servers, other tools, and malformed lines", () => {
    expect(codexToolCalls(line(cx.mcpCall("nav_goto", T0, "playwright")))).toEqual([]);
    expect(codexToolCalls(line(cx.call("c1", "shell", { command: ["ls"] })))).toEqual([]);
    expect(codexToolCalls(line(cx.user("please use tabagent to open mcp__tabagent__nav_goto")))).toEqual([]);
    expect(codexToolCalls('{"type":"event_msg","payload":{"type":"item_completed","item":{"type":"McpToolCall","server":"tabagent"')).toEqual([]);
    expect(codexToolCalls("")).toEqual([]);
  });
});

describe("joinCodexThreads: thread -> TabAgent session on timing", () => {
  it("links a thread after 2 matching calls (same tool, within the window); tool names compare as MCP names", () => {
    const r = joinCodexThreads([cmd("S1", "nav.goto", T0 + 30), cmd("S1", "page.snapshot", T0 + 9_000)], threads({ A: [call("nav_goto", T0), call("page_snapshot", T0 + 8_200)] }));
    expect(r.links.get("A")).toBe("S1");
    expect(r.conflicts).toEqual([]);
  });
  it("one matching call is not enough", () => {
    expect(joinCodexThreads([cmd("S1", "nav.goto", T0)], threads({ A: [call("nav_goto", T0)] })).links.size).toBe(0);
  });
  it("calls outside the window, or of another tool, do not match", () => {
    const r = joinCodexThreads([cmd("S1", "nav.goto", T0 + 3_500), cmd("S1", "tabs", T0 + 10_000)], threads({ A: [call("nav_goto", T0), call("page_snapshot", T0 + 10_000)] }));
    expect(r.links.size).toBe(0);
  });
  it("ambiguous: two threads called the same tool in the window, so those calls count for neither", () => {
    const cmds = [cmd("S1", "nav.goto", T0), cmd("S1", "nav.goto", T0 + 20_000)];
    const r = joinCodexThreads(cmds, threads({ A: [call("nav_goto", T0 - 100), call("nav_goto", T0 + 20_000)], B: [call("nav_goto", T0 + 200), call("nav_goto", T0 + 20_100)] }));
    expect(r.links.size).toBe(0);
  });
  it("ambiguous: one thread call that two sessions could explain counts for neither", () => {
    const cmds = [cmd("S1", "tabs", T0), cmd("S2", "tabs", T0 + 100), cmd("S1", "tabs", T0 + 30_000), cmd("S2", "tabs", T0 + 30_050)];
    expect(joinCodexThreads(cmds, threads({ A: [call("tabs", T0 + 50), call("tabs", T0 + 30_020)] })).links.size).toBe(0);
  });
  it("a thread matching two sessions is not linked", () => {
    const cmds = [cmd("S1", "tabs", T0), cmd("S1", "tabs", T0 + 10_000), cmd("S2", "nav.goto", T0 + 20_000), cmd("S2", "nav.goto", T0 + 30_000)];
    const r = joinCodexThreads(cmds, threads({ A: [call("tabs", T0), call("tabs", T0 + 10_000), call("nav_goto", T0 + 20_000), call("nav_goto", T0 + 30_000)] }));
    expect(r.links.size).toBe(0);
  });
  it("a session matching two threads (one Codex proxy shared by both) links neither and is reported", () => {
    const cmds = [cmd("S1", "tabs", T0), cmd("S1", "tabs", T0 + 10_000), cmd("S1", "nav.goto", T0 + 20_000), cmd("S1", "nav.goto", T0 + 30_000)];
    const r = joinCodexThreads(cmds, threads({ A: [call("tabs", T0), call("tabs", T0 + 10_000)], B: [call("nav_goto", T0 + 20_000), call("nav_goto", T0 + 30_000)] }));
    expect(r.links.size).toBe(0);
    expect(r.conflicts).toEqual([{ sessionId: "S1", threadIds: ["A", "B"] }]);
  });
  it("one duplicate record of the same call does not count twice", () => {
    // Codex can record a call both as a function_call item and as an McpToolCall event.
    expect(joinCodexThreads([cmd("S1", "tabs", T0)], threads({ A: [call("tabs", T0), call("tabs", T0 + 5)] })).links.size).toBe(0);
  });
});

describe("CodexSessionJoin: recorded commands, bounded rollout tails, cached links", () => {
  let dir: string;
  let now: number;
  let logs: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ta-cxjoin-"));
    now = T0 + 60_000;
    logs = [];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const rollout = (name: string, recs: object[]) => {
    const p = join(dir, `${name}.jsonl`);
    writeFileSync(p, recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return p;
  };
  const make = (o: { tailMax?: number } = {}) => new CodexSessionJoin({ now: () => now, log: (m) => logs.push(m), ...o });

  it("links a thread from its rollout tail, and the link expires when the session ends", async () => {
    const j = make();
    const a = rollout("A", [cx.meta("A"), cx.mcpCall("nav_goto", T0), cx.mcpCall("page_snapshot", T0 + 5_000)]);
    j.note("mcp:local:9-aaa", "nav.goto", T0 + 20);
    j.note("mcp:local:9-aaa", "page.snapshot", T0 + 5_030);
    await j.refresh([{ threadId: "A", path: a }]);
    expect(j.sessionFor("A")).toBe("mcp:local:9-aaa");
    j.sessionEnded("mcp:local:9-aaa");
    expect(j.sessionFor("A")).toBeUndefined();
    await j.refresh([{ threadId: "A", path: a }]);
    expect(j.sessionFor("A")).toBeUndefined();
  });

  it("keeps a link after its evidence ages out, until the session ends; a thread that is gone loses it", async () => {
    const j = make();
    const a = rollout("A", [cx.mcpCall("tabs", T0), cx.mcpCall("tabs", T0 + 5_000)]);
    j.note("S1", "tabs", T0);
    j.note("S1", "tabs", T0 + 5_000);
    await j.refresh([{ threadId: "A", path: a }]);
    now += 60 * 60_000;
    await j.refresh([{ threadId: "A", path: a }]);
    expect(j.sessionFor("A")).toBe("S1");
    await j.refresh([]);
    expect(j.sessionFor("A")).toBeUndefined();
  });

  it("reads new lines incrementally, so calls made after the first scan still count", async () => {
    const j = make();
    const a = rollout("A", [cx.meta("A"), cx.mcpCall("tabs", T0)]);
    j.note("S1", "tabs", T0);
    await j.refresh([{ threadId: "A", path: a }]);
    expect(j.sessionFor("A")).toBeUndefined();
    appendFileSync(a, JSON.stringify(cx.mcpCall("nav_goto", T0 + 4_000)) + "\n");
    j.note("S1", "nav.goto", T0 + 4_010);
    await j.refresh([{ threadId: "A", path: a }]);
    expect(j.sessionFor("A")).toBe("S1");
  });

  it("reads only the tail: calls before the last tailMax bytes are never seen", async () => {
    const j = make({ tailMax: 4_096 });
    const filler = Array.from({ length: 40 }, () => cx.assistant("x".repeat(200)));
    const a = rollout("A", [cx.mcpCall("tabs", T0), cx.mcpCall("tabs", T0 + 1_000), ...filler]);
    j.note("S1", "tabs", T0);
    j.note("S1", "tabs", T0 + 1_000);
    await j.refresh([{ threadId: "A", path: a }]);
    expect(j.sessionFor("A")).toBeUndefined();
    expect(j.bytesRead).toBeLessThanOrEqual(4_096);
  });

  it("does not read any rollout while no proxy command was recorded recently", async () => {
    const j = make();
    const a = rollout("A", [cx.mcpCall("tabs", T0)]);
    await j.refresh([{ threadId: "A", path: a }]);
    expect(j.bytesRead).toBe(0);
  });

  it("a session shared by two threads is logged once and stays unlinked until it ends", async () => {
    const j = make();
    const a = rollout("A", [cx.mcpCall("tabs", T0), cx.mcpCall("tabs", T0 + 5_000)]);
    const b = rollout("B", [cx.mcpCall("nav_goto", T0 + 10_000), cx.mcpCall("nav_goto", T0 + 15_000)]);
    for (const [t, at] of [["tabs", T0], ["tabs", T0 + 5_000], ["nav.goto", T0 + 10_000], ["nav.goto", T0 + 15_000]] as const) j.note("S1", t, at);
    await j.refresh([{ threadId: "A", path: a }, { threadId: "B", path: b }]);
    await j.refresh([{ threadId: "A", path: a }, { threadId: "B", path: b }]);
    expect(j.sessionFor("A")).toBeUndefined();
    expect(j.sessionFor("B")).toBeUndefined();
    expect(logs.filter((l) => /S1/.test(l) && /A/.test(l) && /B/.test(l))).toHaveLength(1);
  });

  it("sessions already joined another way (a Claude agent's) are left out", async () => {
    const j = make();
    const a = rollout("A", [cx.mcpCall("tabs", T0), cx.mcpCall("tabs", T0 + 5_000)]);
    j.note("S1", "tabs", T0);
    j.note("S1", "tabs", T0 + 5_000);
    await j.refresh([{ threadId: "A", path: a }], new Set(["S1"]));
    expect(j.sessionFor("A")).toBeUndefined();
  });
});

describe("AgentDiscovery: a Codex row gets its TabAgent session", () => {
  let codex: FakeCodex;
  let home: string;
  beforeEach(async () => {
    codex = await new FakeCodex().listen();
    home = mkdtempSync(join(tmpdir(), "ta-cxhome-"));
  });
  afterEach(async () => {
    await codex.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("after 2 matching calls the thread's row carries tabagentSessionId (and the bound profile)", async () => {
    codex.threads([codexThread("t-1"), codexThread("t-2")]);
    writeRollout(home, "2026-11-20", "t-1", [cx.meta("t-1"), cx.mcpCall("nav_goto", T0), cx.mcpCall("page_snapshot", T0 + 4_000)]);
    writeRollout(home, "2026-11-20", "t-2", [cx.meta("t-2"), cx.user("hello")]);
    const disc = new AgentDiscovery({ claudeBin: join(home, "no-claude"), codexSocket: codex.socket, codexHome: home, now: () => T0 + 10_000, browserOf: (s) => (s === "mcp:local:7-cx" ? "browser-1" : undefined) });
    disc.noteCommand("mcp:local:7-cx", "nav.goto", T0 + 15);
    disc.noteCommand("mcp:local:7-cx", "page.snapshot", T0 + 4_020);
    const { agents } = await disc.list();
    const t1 = agents.find((a) => a.id === "codex:t-1")!;
    expect(t1).toMatchObject({ linked: false, tabagentSessionId: "mcp:local:7-cx", tabagentBrowserId: "browser-1" });
    expect(AgentSchema.safeParse(t1).success).toBe(true);
    expect(agents.find((a) => a.id === "codex:t-2")?.tabagentSessionId).toBeUndefined();
    // AD3 resolve (used by a send) sees the same cached link.
    expect((await disc.resolve("codex:t-1"))?.tabagentSessionId).toBe("mcp:local:7-cx");
    disc.sessionEnded("mcp:local:7-cx");
    expect((await disc.list()).agents.find((a) => a.id === "codex:t-1")?.tabagentSessionId).toBeUndefined();
  });
});

describe("daemon: proxy commands feed the Codex join", () => {
  let codex: FakeCodex;
  let home: string;
  let d: Daemon;
  let ext: FakeExt;
  let clock = T0;
  beforeEach(async () => {
    codex = await new FakeCodex().listen();
    home = mkdtempSync(join(tmpdir(), "ta-cxhome-"));
  });
  afterEach(async () => {
    ext?.close();
    await d?.stop();
    await codex.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("two tool calls from a Codex MCP session give the thread's row its session (browser badge)", async () => {
    codex.threads([codexThread("t-9")]);
    writeRollout(home, "2026-11-20", "t-9", [cx.meta("t-9"), cx.mcpCall("tabs", T0), cx.mcpCall("tabs", T0 + 6_000)]);
    clock = T0 + 10;
    let base: string;
    ({ d, base } = await startDaemon({ now: () => clock, agents: { claudeBin: join(home, "no-claude"), codexSocket: codex.socket, codexHome: home, cacheMs: 0 } }));
    ext = await pairedExt(d, undefined, ["agents"]);
    ext.onCommand = (c) => okEnvelope({ tabs: [] }, c.tool);
    const headers = { "x-tabagent-mcp": "1", "x-tabagent-session": "31-codex", "x-tabagent-client": "codex-mcp-client" };
    expect((await rest(base, "/v1/tabs", d.cfg.secret, { action: "list" }, headers)).status).toBe(200);
    clock = T0 + 6_020;
    expect((await rest(base, "/v1/tabs", d.cfg.secret, { action: "list" }, headers)).status).toBe(200);
    ext.send({ type: "agents.list", id: "l1" });
    const listed = await ext.next("agents.listed", (m) => m.id === "l1", 8000);
    const { __seen: _s, ...wire } = listed;
    expect(AgentsListedSchema.safeParse(wire).success).toBe(true);
    expect(wire.agents.find((a: { id: string }) => a.id === "codex:t-9")).toMatchObject({ vendor: "codex", tabagentSessionId: "mcp:local:31-codex" });
    // The proxy ending its session drops the link.
    await rest(base, "/v1/session/end", d.cfg.secret, {}, headers);
    ext.send({ type: "agents.list", id: "l2" });
    const after = await ext.next("agents.listed", (m) => m.id === "l2", 8000);
    expect(after.agents.find((a: { id: string }) => a.id === "codex:t-9")?.tabagentSessionId).toBeUndefined();
  });
});
