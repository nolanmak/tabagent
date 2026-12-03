// #237: agents that load TabAgent as a plain MCP stdio server (no inbox link) are joined to their TabAgent
// session by process ancestry: the proxy reports its pid chain, and the agent whose pid is in that chain owns
// the session. A live inbox link still wins. Pure over an injected `ps` and plain lists.
import { describe, expect, it } from "vitest";
import { AgentSchema } from "@tabagent/protocol";
import { pidChain, type PsInfo } from "../src/agents/ancestry";
import { joinSessionsByPid, mergeAgents, parseClaudeAgents, parsePidChain, toAgent, type AgentBase } from "../src/agents/discovery";
import { claudeRecord } from "./agents-fakes";

const table = (rows: Record<number, [number, string]>) => async (pid: number): Promise<PsInfo | null> => (rows[pid] ? { ppid: rows[pid][0], comm: rows[pid][1] } : null);

const claude = (pid: number, startedAt = 1000): AgentBase => parseClaudeAgents(JSON.stringify([claudeRecord(pid, startedAt)]))[0];

describe("pidChain: the proxy's own ancestry", () => {
  it("starts at the proxy and walks up to init", async () => {
    // tabagent mcp (6957) -> node (6842) -> claude (5764) -> zsh (5753)
    const ps = table({ 6957: [6842, "node"], 6842: [5764, "claude"], 5764: [5753, "-/bin/zsh"], 5753: [1, "login"] });
    expect(await pidChain(6957, ps)).toEqual([6957, 6842, 5764, 5753]);
  });
  it("stops at the depth limit, a loop, or a ps failure", async () => {
    const rows: Record<number, [number, string]> = {};
    for (let p = 100; p < 130; p++) rows[p] = [p + 1, "node"];
    expect(await pidChain(100, table(rows))).toHaveLength(8);
    expect(await pidChain(5, table({ 5: [6, "a"], 6: [5, "b"] }))).toEqual([5, 6]);
    expect(await pidChain(5, async () => Promise.reject(new Error("no ps")))).toEqual([5]);
  });
});

describe("parsePidChain: the x-tabagent-pids header", () => {
  it("keeps positive integers, in order, at most 8", () => {
    expect(parsePidChain("6957,6842,5764")).toEqual([6957, 6842, 5764]);
    expect(parsePidChain("1,2,3,4,5,6,7,8,9,10")).toHaveLength(8);
  });
  it("drops a malformed header entirely", () => {
    expect(parsePidChain(undefined)).toEqual([]);
    expect(parsePidChain("")).toEqual([]);
    expect(parsePidChain("12,abc")).toEqual([]);
    expect(parsePidChain("0,-1")).toEqual([]);
    expect(parsePidChain("99999999999")).toEqual([]);
  });
});

describe("joinSessionsByPid", () => {
  const sessions = [
    { sessionId: "mcp:local:6957-aaa", pids: [6957, 6842, 5764, 5753], lastSeen: 10 },
    { sessionId: "mcp:local:16503-bbb", pids: [16503, 16419, 15779], lastSeen: 20 },
  ];
  it("an agent whose pid is an ancestor of the session's proxy owns that session", () => {
    const m = joinSessionsByPid([claude(6842), claude(16419), claude(777)], sessions);
    expect(m.get("claude:6842:1000")).toBe("mcp:local:6957-aaa");
    expect(m.get("claude:16419:1000")).toBe("mcp:local:16503-bbb");
    // No session runs under this agent: no join, so no badge.
    expect(m.has("claude:777:1000")).toBe(false);
  });
  it("the nearest ancestor wins: an outer agent does not take a nested agent's session", () => {
    const m = joinSessionsByPid([claude(5764), claude(6842)], sessions);
    expect(m.get("claude:6842:1000")).toBe("mcp:local:6957-aaa");
    expect(m.has("claude:5764:1000")).toBe(false);
  });
  it("two proxies under one agent: the most recently used session wins", () => {
    const two = [
      { sessionId: "old", pids: [1, 50], lastSeen: 5 },
      { sessionId: "new", pids: [2, 50], lastSeen: 9 },
    ];
    expect(joinSessionsByPid([claude(50)], two).get("claude:50:1000")).toBe("new");
  });
  it("a session older than the agent is never joined to it (a pid reused after a proxy died without ending)", () => {
    const stale = [{ sessionId: "stale", pids: [9, 6842], lastSeen: 50, createdAt: 500 }];
    expect(joinSessionsByPid([claude(6842, 1000)], stale).size).toBe(0);
    expect(joinSessionsByPid([claude(6842, 400)], stale).get("claude:6842:400")).toBe("stale");
  });
  it("an agent without a pid (a Codex thread) never joins", () => {
    const codex: AgentBase = { id: "codex:t1", vendor: "codex", name: null, cwd: "", startedAt: 0, status: "idle" };
    expect(joinSessionsByPid([codex], [{ sessionId: "s", pids: [1, 2, 3], lastSeen: 1 }]).size).toBe(0);
  });
});

describe("toAgent / mergeAgents with a joined session", () => {
  it("joined only: tabagentSessionId is set, but the agent is not linked (no inbox, routes unchanged)", () => {
    const a = toAgent(claude(6842), null, "mcp:local:6957-aaa");
    expect(a).toMatchObject({ linked: false, canDriveTab: false, delivery: "none", tabagentSessionId: "mcp:local:6957-aaa" });
    expect(AgentSchema.safeParse(a).success).toBe(true);
  });
  it("a channel/inbox link wins over the ancestry join", () => {
    const a = toAgent(claude(6842), { canDriveTab: true, channels: true, sessionId: "linked-sid" }, "joined-sid");
    expect(a.tabagentSessionId).toBe("linked-sid");
    expect(a.linked).toBe(true);
  });
  it("mergeAgents passes each agent's joined session through", () => {
    const all = mergeAgents([[claude(6842), claude(777, 2000)]], () => null, (a) => (a.pid === 6842 ? "sid" : undefined));
    expect(all.find((a) => a.pid === 6842)?.tabagentSessionId).toBe("sid");
    expect(all.find((a) => a.pid === 777)?.tabagentSessionId).toBeUndefined();
  });
  it("the Chrome profile the session is bound to travels with it (multi-profile)", () => {
    const browserOf = (sid: string) => (sid === "sid" ? "browser-abc" : undefined);
    expect(toAgent(claude(6842), null, "sid", browserOf).tabagentBrowserId).toBe("browser-abc");
    expect(toAgent(claude(6842), null, "other", browserOf).tabagentBrowserId).toBeUndefined();
    expect(toAgent(claude(6842), null, undefined, browserOf).tabagentBrowserId).toBeUndefined();
    expect(AgentSchema.safeParse(toAgent(claude(6842), null, "sid", browserOf)).success).toBe(true);
  });
});
