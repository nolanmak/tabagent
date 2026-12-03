import { open } from "node:fs/promises";
import type { RolloutFinder } from "./codex-transcript";

const MATCH_MS = 3_000;
const RECENT_MS = 30_000;
const TAIL_BYTES = 1024 * 1024;
const PREFIX = "mcp__tabagent__";

interface Call {
  tool: string;
  at: number;
  id?: string;
}

interface Thread {
  id: string;
  threadId: string;
  startedAt: number;
}

interface Tail {
  path: string;
  dev: number;
  ino: number;
  offset: number;
  calls: Call[];
}

type RecordObject = Record<string, unknown>;

function object(value: unknown): RecordObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordObject : undefined;
}

function parseCall(line: string): Call | undefined {
  if (!line.includes("tabagent")) return;
  let record: RecordObject | undefined;
  try {
    record = object(JSON.parse(line));
  } catch {
    return;
  }
  if (typeof record?.timestamp !== "string") return;
  const at = Date.parse(record.timestamp);
  if (!Number.isFinite(at)) return;
  const payload = object(record.payload);
  if (!payload) return;
  if (record.type === "response_item" && payload.type === "function_call" &&
      typeof payload.name === "string" && payload.name.startsWith(PREFIX)) {
    return { tool: payload.name.slice(PREFIX.length), at, id: typeof payload.call_id === "string" ? payload.call_id : undefined };
  }
  if (payload.type === "item_completed" || payload.type === "itemCompleted" || payload.type === "mcp_tool_call_end") return;
  const item = payload.type === "item_started" || payload.type === "itemStarted" ? object(payload.item) : payload;
  if (typeof item?.type !== "string" || !["McpToolCall", "mcpToolCall", "mcp_tool_call", "mcp_tool_call_begin"].includes(item.type)) return;
  const invocation = object(item.invocation) ?? item;
  if (invocation.server !== "tabagent" || typeof invocation.tool !== "string") return;
  if (item.status === "completed" || item.status === "failed" || item.status === "cancelled") return;
  const id = item.call_id ?? item.id;
  return { tool: invocation.tool, at, id: typeof id === "string" ? id : undefined };
}

async function readTail(path: string, previous: Tail | undefined, since: number): Promise<Tail | undefined> {
  const file = await open(path, "r");
  try {
    const { dev, ino, size } = await file.stat();
    const prior = previous?.path === path && previous.dev === dev && previous.ino === ino && previous.offset <= size ? previous : undefined;
    const offset = prior?.offset ?? 0;
    const start = Math.max(offset, size - TAIL_BYTES);
    const bytes = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
    const chunk = bytes.subarray(0, bytesRead);
    // A capped read can start inside a record. An incomplete final record is retried on the next scan.
    const first = start > offset ? chunk.indexOf(10) + 1 : 0;
    const last = chunk.lastIndexOf(10);
    const calls = prior?.calls.filter((call) => call.at >= since) ?? [];
    if (last >= first) {
      for (const line of chunk.toString("utf8", first, last).split("\n")) {
        const call = parseCall(line);
        if (call && call.at >= since) calls.push(call);
      }
    }
    return { path, dev, ino, offset: last < 0 ? offset : start + last + 1, calls };
  } finally {
    await file.close();
  }
}

/** Tool timing is display-only evidence for MCP proxies whose process serves several Codex threads. */
export class CodexSessionJoin {
  private commands = new Map<string, Call[]>();
  private tails = new Map<string, Tail>();
  private links = new Map<string, string>(); // session -> agent
  private conflicts = new Set<string>();
  private scanning: Promise<void> = Promise.resolve();

  constructor(private rollouts: RolloutFinder, private now: () => number, private log: (message: string) => void) {}

  record(session: string, tool: string, at: number): void {
    const calls = this.commands.get(session)?.filter((call) => call.at >= at - RECENT_MS) ?? [];
    calls.push({ tool, at });
    this.commands.set(session, calls);
  }

  end(session: string): void {
    this.commands.delete(session);
    this.links.delete(session);
    this.conflicts.delete(session);
  }

  async join(threads: Thread[], claimed: ReadonlySet<string> = new Set()): Promise<Map<string, string>> {
    // Serialize updates to tail cursors across concurrent Agents requests.
    const scan = this.scanning.then(() => this.scan(threads, claimed));
    this.scanning = scan.catch(() => {});
    await scan;
    return this.linkedAgents(claimed);
  }

  private linkedAgents(claimed: ReadonlySet<string>): Map<string, string> {
    return new Map([...this.links].filter(([session]) => !claimed.has(session)).map(([session, agent]) => [agent, session]));
  }

  private async scan(threads: Thread[], claimed: ReadonlySet<string>): Promise<void> {
    const since = this.now() - RECENT_MS;
    const commands = [...this.commands].flatMap(([session, calls]) => {
      const recent = calls.filter((call) => call.at >= since);
      if (!recent.length) this.commands.delete(session);
      return recent.map((call) => ({ session, call }));
    });
    const listed = new Set(threads.map((thread) => thread.id));
    for (const id of this.tails.keys()) if (!listed.has(id)) this.tails.delete(id);
    if (!commands.some(({ session }) => !claimed.has(session) && !this.links.has(session) && !this.conflicts.has(session))) return;

    const rolloutCalls = (await Promise.all(threads.map(async (thread) => {
      const path = await this.rollouts.find(thread.threadId, thread.startedAt).catch(() => null);
      const tail = path ? await readTail(path, this.tails.get(thread.id), since - MATCH_MS).catch(() => undefined) : undefined;
      if (!tail) {
        this.tails.delete(thread.id);
        return [];
      }
      this.tails.set(thread.id, tail);
      const seen = new Set<string>();
      return tail.calls.flatMap((call) => {
        if (call.id && seen.has(call.id)) return [];
        if (call.id) seen.add(call.id);
        return [{ agent: thread.id, call }];
      });
    }))).flat();

    // Find the possible thread for each command and the possible session for each rollout call.
    // Repeated calls within one thread/session pair are allowed, but each call can count only once.
    const byTool = new Map<string, typeof rolloutCalls>();
    for (const entry of rolloutCalls.sort((a, b) => a.call.at - b.call.at)) {
      const calls = byTool.get(entry.call.tool) ?? [];
      calls.push(entry);
      byTool.set(entry.call.tool, calls);
    }
    type RolloutCall = (typeof rolloutCalls)[number];
    const sessionOf = new Map<RolloutCall, string | null>();
    const matchingCalls = (call: Call) => (byTool.get(call.tool) ?? [])
      .filter((entry) => Math.abs(entry.call.at - call.at) <= MATCH_MS);
    commands.sort((a, b) => a.call.at - b.call.at);
    const threadOf = commands.map(({ session, call }) => {
      let agent: string | null | undefined;
      for (const entry of matchingCalls(call)) {
        const owner = sessionOf.get(entry);
        sessionOf.set(entry, owner === undefined || owner === session ? session : null);
        agent = agent === undefined || agent === entry.agent ? entry.agent : null;
      }
      return agent;
    });

    const used = new Set<RolloutCall>();
    const evidence = new Map<string, Map<string, number>>();
    for (const [i, { session, call }] of commands.entries()) {
      const agent = threadOf[i];
      if (!agent || claimed.has(session) || !this.commands.get(session)?.includes(call)) continue;
      const match = matchingCalls(call).find((entry) => sessionOf.get(entry) === session && !used.has(entry));
      if (!match) continue;
      used.add(match);
      const counts = evidence.get(session) ?? new Map<string, number>();
      counts.set(agent, (counts.get(agent) ?? 0) + 1);
      evidence.set(session, counts);
    }
    for (const [session, counts] of evidence) {
      if (this.links.has(session) || this.conflicts.has(session)) continue;
      if (counts.size > 1) {
        this.conflicts.add(session);
        this.log(`Codex session join: ${session} matches multiple threads (${[...counts.keys()].join(", ")})`);
        continue;
      }
      for (const [agent, count] of counts) if (count >= 2) this.links.set(session, agent);
    }
  }
}
