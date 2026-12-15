// #242: join a Codex thread to its TabAgent session on timing. A Codex thread has no pid, and one `codex`
// process hosts many threads through one `tabagent mcp` child, so the #237 process-ancestry join cannot see which
// thread a session serves. Instead the bridge records each command a proxy session sends (session, tool, time)
// and matches it against the TabAgent tool calls in each thread's rollout tail (tool name, start time within a
// small window). The join itself is pure (joinCodexThreads); CodexSessionJoin keeps the commands, reads the
// rollout tails incrementally and caches the links until their session ends.
import { open, stat } from "node:fs/promises";
import { toMcpName } from "@tabagent/protocol";

/** A call matches a command when both name the same tool and start within this many ms of each other. */
export const CODEX_JOIN_WINDOW_MS = 3_000;
/** Consistent matches needed before a thread is linked. */
export const CODEX_JOIN_MIN_MATCHES = 2;
/** At most this many bytes of a rollout are read per scan (the tail; later scans read only what was appended). */
export const CODEX_TAIL_MAX = 1024 * 1024;
/** Commands and rollout calls older than this are dropped; a link already made is kept until its session ends. */
export const CODEX_JOIN_MAX_AGE_MS = 10 * 60_000;
/** Recorded commands kept at most (oldest dropped first). */
export const CODEX_JOIN_MAX_COMMANDS = 2_000;

/** One tool command a proxy session sent the bridge. `tool` may be the canonical (`nav.goto`) or MCP name. */
export interface SessionCommand {
  sessionId: string;
  tool: string;
  at: number;
}
/** One TabAgent tool call in a Codex thread's rollout: the MCP tool name and when the call started (epoch ms). */
export interface ThreadToolCall {
  tool: string;
  at: number;
}
export interface CodexJoinResult {
  /** thread id -> TabAgent session id. */
  links: Map<string, string>;
  /** Sessions that 2 or more threads each matched often enough to link: none of them is linked. */
  conflicts: { sessionId: string; threadIds: string[] }[];
}

type Rec = Record<string, unknown>;
const obj = (v: unknown): Rec | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null);
const TOOL = /^[\w.-]{1,80}$/;
const isTabAgent = (server: unknown) => typeof server === "string" && /tabagent/i.test(server);

/**
 * The TabAgent tool calls in one rollout line. Codex records an MCP call as an `item_completed` event whose item is
 * an `McpToolCall` (`server`, `tool`, with the call's `started_at_ms`), and, when the model calls the tool directly,
 * as a `function_call` named `mcp__<server>__<tool>` or namespaced `mcp__<server>`. Only servers whose name
 * contains "tabagent" count. Pure.
 */
export function codexToolCalls(line: string): ThreadToolCall[] {
  if (!line || !/tabagent/i.test(line) || !/McpToolCall|"function_call"/.test(line)) return [];
  let rec: Rec | null;
  try {
    rec = obj(JSON.parse(line));
  } catch {
    return [];
  }
  const p = obj(rec?.payload);
  if (!rec || !p) return [];
  const ts = typeof rec.timestamp === "string" ? Date.parse(rec.timestamp) : NaN;
  const out = (tool: unknown, at: unknown): ThreadToolCall[] => {
    const when = typeof at === "number" && Number.isFinite(at) && at > 0 ? at : ts;
    return typeof tool === "string" && TOOL.test(tool) && Number.isFinite(when) && when > 0 ? [{ tool, at: when }] : [];
  };
  if (rec.type === "event_msg" && p.type === "item_completed") {
    const item = obj(p.item);
    if (item?.type !== "McpToolCall" || !isTabAgent(item.server)) return [];
    return out(item.tool, p.started_at_ms);
  }
  if (rec.type === "response_item" && p.type === "function_call" && typeof p.name === "string") {
    const ns = typeof p.namespace === "string" ? /^mcp__(.+?)_*$/.exec(p.namespace) : null;
    if (ns) return isTabAgent(ns[1]) ? out(p.name, undefined) : [];
    const m = /^mcp__(.+?)__(.+)$/.exec(p.name);
    return m && isTabAgent(m[1]) ? out(m[2], undefined) : [];
  }
  return [];
}

/**
 * thread id -> TabAgent session id, from the sessions' commands and the threads' rollout calls. A command and a
 * call match when they name the same tool (compared as MCP names) and start within `windowMs`. A match counts only
 * when it is unambiguous: the command matches calls of one thread only, and the call matches commands of one
 * session only. A thread is linked to a session when it has `minMatches` or more distinct matching commands, all
 * from that session, and no other thread matched that session. Pure.
 */
export function joinCodexThreads(commands: SessionCommand[], threads: Map<string, ThreadToolCall[]>, o: { windowMs?: number; minMatches?: number } = {}): CodexJoinResult {
  const windowMs = o.windowMs ?? CODEX_JOIN_WINDOW_MS;
  const minMatches = o.minMatches ?? CODEX_JOIN_MIN_MATCHES;
  type Edge = { ci: number; thread: string; call: string };
  const edges: Edge[] = [];
  const threadsOfCmd = new Map<number, Set<string>>();
  const sessionsOfCall = new Map<string, Set<string>>();
  const byTool = new Map<string, { thread: string; key: string; at: number }[]>();
  for (const [thread, calls] of threads)
    calls.forEach((c, k) => {
      const t = toMcpName(c.tool);
      if (!byTool.has(t)) byTool.set(t, []);
      byTool.get(t)!.push({ thread, key: `${thread}\u0000${k}`, at: c.at });
    });
  commands.forEach((c, ci) => {
    for (const call of byTool.get(toMcpName(c.tool)) ?? []) {
      if (Math.abs(call.at - c.at) > windowMs) continue;
      edges.push({ ci, thread: call.thread, call: call.key });
      if (!threadsOfCmd.has(ci)) threadsOfCmd.set(ci, new Set());
      threadsOfCmd.get(ci)!.add(call.thread);
      if (!sessionsOfCall.has(call.key)) sessionsOfCall.set(call.key, new Set());
      sessionsOfCall.get(call.key)!.add(c.sessionId);
    }
  });
  // thread -> session -> distinct commands that matched it unambiguously.
  const evidence = new Map<string, Map<string, Set<number>>>();
  for (const e of edges) {
    if (threadsOfCmd.get(e.ci)!.size !== 1 || sessionsOfCall.get(e.call)!.size !== 1) continue;
    const sid = commands[e.ci].sessionId;
    if (!evidence.has(e.thread)) evidence.set(e.thread, new Map());
    const per = evidence.get(e.thread)!;
    if (!per.has(sid)) per.set(sid, new Set());
    per.get(sid)!.add(e.ci);
  }
  const threadsOfSession = new Map<string, string[]>();
  for (const [thread, per] of evidence)
    for (const sid of per.keys()) {
      if (!threadsOfSession.has(sid)) threadsOfSession.set(sid, []);
      threadsOfSession.get(sid)!.push(thread);
    }
  const links = new Map<string, string>();
  for (const [thread, per] of evidence) {
    if (per.size !== 1) continue;
    const [[sid, cmds]] = [...per];
    if (cmds.size >= minMatches && threadsOfSession.get(sid)!.length === 1) links.set(thread, sid);
  }
  const conflicts: CodexJoinResult["conflicts"] = [];
  for (const [sid, ts] of threadsOfSession) {
    const strong = ts.filter((t) => evidence.get(t)!.get(sid)!.size >= minMatches).sort();
    if (strong.length > 1) conflicts.push({ sessionId: sid, threadIds: strong });
  }
  return { links, conflicts };
}

interface ThreadState {
  path: string;
  /** Bytes consumed so far (the next scan starts here), or -1 before the first scan. */
  offset: number;
  /** `offset` is in the middle of a line (the tail started mid-line and no newline followed yet). */
  midLine: boolean;
  calls: ThreadToolCall[];
}

export interface CodexSessionJoinOpts {
  now?: () => number;
  log?: (msg: string) => void;
  windowMs?: number;
  minMatches?: number;
  tailMax?: number;
  maxAgeMs?: number;
  maxCommands?: number;
}

/**
 * The stateful side of the timing join: recorded proxy commands, incremental rollout tails per thread, and the
 * cached links. A link lasts until its session ends (or its thread is no longer listed); a session that two threads
 * matched is logged once and never linked until it ends.
 */
export class CodexSessionJoin {
  private now: () => number;
  private log: (msg: string) => void;
  private windowMs: number;
  private minMatches: number;
  private tailMax: number;
  private maxAgeMs: number;
  private maxCommands: number;
  private commands: SessionCommand[] = [];
  private threads = new Map<string, ThreadState>();
  private links = new Map<string, string>();
  private blocked = new Set<string>();
  private running: Promise<void> = Promise.resolve();
  /** Rollout bytes read so far (tests: reads stay bounded). */
  bytesRead = 0;

  constructor(o: CodexSessionJoinOpts = {}) {
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    this.windowMs = o.windowMs ?? CODEX_JOIN_WINDOW_MS;
    this.minMatches = o.minMatches ?? CODEX_JOIN_MIN_MATCHES;
    this.tailMax = o.tailMax ?? CODEX_TAIL_MAX;
    this.maxAgeMs = o.maxAgeMs ?? CODEX_JOIN_MAX_AGE_MS;
    this.maxCommands = o.maxCommands ?? CODEX_JOIN_MAX_COMMANDS;
  }

  /** A proxy session sent a tool command. */
  note(sessionId: string, tool: string, at = this.now()) {
    this.commands.push({ sessionId, tool, at });
    if (this.commands.length > this.maxCommands) this.commands.splice(0, this.commands.length - this.maxCommands);
  }

  /** The session ended: its link (if any) expires, its commands are dropped and a conflict on it is forgotten. */
  sessionEnded(sessionId: string) {
    this.commands = this.commands.filter((c) => c.sessionId !== sessionId);
    for (const [t, s] of this.links) if (s === sessionId) this.links.delete(t);
    this.blocked.delete(sessionId);
  }

  sessionFor(threadId: string): string | undefined {
    return this.links.get(threadId);
  }

  /** Recent commands that could still link a thread (not from `exclude`d or conflicted sessions). */
  pending(exclude: ReadonlySet<string> = new Set()): SessionCommand[] {
    const since = this.now() - this.maxAgeMs;
    this.commands = this.commands.filter((c) => c.at >= since);
    return this.commands.filter((c) => !exclude.has(c.sessionId) && !this.blocked.has(c.sessionId));
  }

  /**
   * Re-run the join over the listed threads (`path`: the thread's rollout, null when unknown). `exclude`: sessions
   * already joined to another agent (a live inbox link, process ancestry). No rollout is read while there are no
   * pending commands. Runs one at a time.
   */
  refresh(threads: { threadId: string; path: string | null }[], exclude: ReadonlySet<string> = new Set()): Promise<void> {
    const run = this.running.then(() => this.refreshNow(threads, exclude));
    this.running = run.catch(() => {});
    return run;
  }

  private async refreshNow(threads: { threadId: string; path: string | null }[], exclude: ReadonlySet<string>) {
    const listed = new Set(threads.map((t) => t.threadId));
    for (const t of [...this.links.keys()]) if (!listed.has(t)) this.links.delete(t);
    for (const t of [...this.threads.keys()]) if (!listed.has(t)) this.threads.delete(t);
    const cmds = this.pending(exclude);
    if (!cmds.length) return;
    const calls = new Map<string, ThreadToolCall[]>();
    for (const t of threads) {
      if (!t.path) continue;
      const st = await this.scan(t.threadId, t.path);
      if (st?.calls.length) calls.set(t.threadId, st.calls);
    }
    const r = joinCodexThreads(cmds, calls, { windowMs: this.windowMs, minMatches: this.minMatches });
    for (const c of r.conflicts) this.block(c.sessionId, c.threadIds);
    for (const [thread, sid] of r.links) {
      if (this.blocked.has(sid)) continue;
      const other = [...this.links].find(([t, s]) => s === sid && t !== thread);
      if (other) {
        this.block(sid, [other[0], thread].sort());
        continue;
      }
      this.links.set(thread, sid);
    }
  }

  private block(sessionId: string, threadIds: string[]) {
    for (const [t, s] of this.links) if (s === sessionId) this.links.delete(t);
    if (this.blocked.has(sessionId)) return;
    this.blocked.add(sessionId);
    this.log(`codex session join: TabAgent session ${sessionId} matched several Codex threads (${threadIds.join(", ")}); not linking it to any of them`);
  }

  /** Read what was appended to the rollout since the last scan (at most tailMax bytes, from the end). */
  private async scan(threadId: string, path: string): Promise<ThreadState | null> {
    let st = this.threads.get(threadId);
    if (!st || st.path !== path) {
      st = { path, offset: -1, midLine: false, calls: [] };
      this.threads.set(threadId, st);
    }
    const size = await stat(path).then(
      (s) => (s.isFile() ? s.size : -1),
      () => -1,
    );
    if (size < 0) return st;
    if (st.offset > size) Object.assign(st, { offset: -1, midLine: false, calls: [] });
    if (size > st.offset) {
      const from = st.offset < 0 ? 0 : st.offset;
      const start = Math.max(from, size - this.tailMax);
      // Starting anywhere but a line boundary: the first (partial) line is skipped.
      const skipFirst = start > 0 && (start !== st.offset || st.midLine);
      const buf = await this.read(path, start, size - start);
      if (buf) {
        const nl = buf.lastIndexOf(10);
        if (nl < 0) Object.assign(st, { offset: skipFirst ? size : start, midLine: skipFirst });
        else {
          const lines = buf.subarray(0, nl).toString("utf8").split("\n");
          if (skipFirst) lines.shift();
          for (const l of lines) st.calls.push(...codexToolCalls(l));
          Object.assign(st, { offset: start + nl + 1, midLine: false });
        }
      }
    }
    const since = this.now() - this.maxAgeMs - this.windowMs;
    st.calls = st.calls.filter((c) => c.at >= since).slice(-this.maxCommands);
    return st;
  }

  private async read(path: string, start: number, length: number): Promise<Buffer | null> {
    let fh;
    try {
      fh = await open(path, "r");
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, start);
      this.bytesRead += bytesRead;
      return buf.subarray(0, bytesRead);
    } catch {
      return null;
    } finally {
      await fh?.close();
    }
  }
}
