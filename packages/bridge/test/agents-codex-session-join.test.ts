import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodexSessionJoin } from "../src/agents/codex-session-join";
import { AgentDiscovery } from "../src/agents/discovery-service";
import { RolloutFinder } from "../src/agents/codex-transcript";

const start = Date.parse("2026-04-10T12:00:00Z");
const threads = ["one", "two"].map((threadId) => ({ id: `codex:${threadId}`, threadId, startedAt: start }));
const fn = (at: number, name = "tabs_list", id = String(at)) =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), type: "response_item", payload: { type: "function_call", name: `mcp__tabagent__${name}`, call_id: id } }) + "\n";
const item = (at: number, id: string) =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), type: "event_msg", payload: { type: "item_started", item: { type: "McpToolCall", server: "tabagent", tool: "tabs_list", id } } }) + "\n";

describe("Codex session timing join", () => {
  let home: string;
  let paths: string[];
  let finder: RolloutFinder;
  let timing: CodexSessionJoin;
  let now: number;
  let log: ReturnType<typeof vi.fn<(message: string) => void>>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tabagent-codex-join-"));
    const dir = join(home, "sessions", "2026", "04", "10");
    mkdirSync(dir, { recursive: true });
    paths = threads.map(({ threadId }) => {
      const path = join(dir, `rollout-test-${threadId}.jsonl`);
      writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: threadId } }) + "\n");
      return path;
    });
    finder = new RolloutFinder({ codexHome: home });
    now = start;
    log = vi.fn<(message: string) => void>();
    timing = new CodexSessionJoin(finder, () => now, log);
  });

  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("scans only with recent commands, counts both call formats and retains links until session end", async () => {
    const find = vi.spyOn(finder, "find");
    expect((await timing.join(threads)).size).toBe(0);
    expect(find).not.toHaveBeenCalled();
    appendFileSync(paths[0], fn(now) + item(now, String(now)));
    timing.record("session", "tabs_list", now + 3000);
    now += 3000;
    expect((await timing.join(threads)).size).toBe(0);

    now += 10_000;
    const line = item(now, "second");
    appendFileSync(paths[0], line.slice(0, 75));
    timing.record("session", "tabs_list", now);
    expect((await timing.join(threads)).size).toBe(0);
    appendFileSync(paths[0], line.slice(75));
    expect((await timing.join(threads)).get("codex:one")).toBe("session");

    find.mockClear();
    now += 60_000;
    expect((await timing.join(threads)).get("codex:one")).toBe("session");
    expect(find).not.toHaveBeenCalled();
    timing.end("session");
    expect((await timing.join(threads)).size).toBe(0);
  });

  it("joins repeated calls from the same thread and session even when their windows overlap", async () => {
    appendFileSync(paths[0], fn(now - 1500) + fn(now - 500));
    timing.record("session", "tabs_list", now - 1400);
    timing.record("session", "tabs_list", now - 400);
    expect((await timing.join(threads)).get("codex:one")).toBe("session");
  });

  it("bounds the initial read to the rollout tail", async () => {
    appendFileSync(paths[0], fn(now - 10_000) + " ".repeat(1024 * 1024) + "\n" + fn(now));
    timing.record("session", "tabs_list", now - 10_000);
    timing.record("session", "tabs_list", now);
    expect((await timing.join(threads)).size).toBe(0);
  });

  it("adds the session and browser profile to the Agents list without linking the thread for delivery", async () => {
    const discovery = new AgentDiscovery({ codexHome: home, now: () => now, browserOf: () => "profile" });
    vi.spyOn(discovery, "claudeAgents").mockResolvedValue([]);
    vi.spyOn(discovery, "codexAgents").mockResolvedValue(threads.map(({ id, startedAt }) =>
      ({ id, startedAt, vendor: "codex", status: "idle", name: null, cwd: "" })));
    for (const at of [now - 10_000, now]) {
      appendFileSync(paths[0], fn(at, "tabs"));
      discovery.codexSessions.record("session", "tabs", at);
    }
    const { agents } = await discovery.list();
    expect(agents.find(({ id }) => id === "codex:one")).toMatchObject({
      linked: false, canDriveTab: false, delivery: "queue", tabagentSessionId: "session", tabagentBrowserId: "profile",
    });
    expect(agents.find(({ id }) => id === "codex:two")?.tabagentSessionId).toBeUndefined();
  });

  it.each(["thread", "session"])("discards calls ambiguous across two %ss", async (kind) => {
    for (const at of [now - 10_000, now]) {
      appendFileSync(paths[0], fn(at));
      timing.record("session", "tabs_list", at);
    }
    if (kind === "thread") appendFileSync(paths[1], fn(now));
    else timing.record("other", "tabs_list", now);
    expect((await timing.join(threads)).size).toBe(0);
  });

  it("logs and refuses a session with unique evidence for different threads", async () => {
    appendFileSync(paths[0], fn(now - 20_000) + fn(now - 10_000));
    appendFileSync(paths[1], fn(now));
    for (const at of [now - 20_000, now - 10_000, now]) timing.record("session", "tabs_list", at);
    expect((await timing.join(threads)).size).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("session"));
  });

  it("does not count a different tool or a call more than three seconds away", async () => {
    appendFileSync(paths[0], fn(now - 20_000) + fn(now - 10_000, "tabs_close") + fn(now - 3001));
    for (const at of [now - 20_000, now - 10_000, now]) timing.record("session", "tabs_list", at);
    expect((await timing.join(threads)).size).toBe(0);
  });
});
