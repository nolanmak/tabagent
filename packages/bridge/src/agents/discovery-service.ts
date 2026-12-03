// Discovery I/O (spec §5): `claude agents --json` and the Codex app-server. Decisions live in discovery.ts.
import { execFile } from "node:child_process";
import type { Agent, AgentSources } from "@tabagent/protocol";
import { CodexSessionJoin } from "./codex-join";
import { RolloutFinder } from "./codex-transcript";
import { CodexRpc, defaultCodexSocket, loadedThreadIds, readThread } from "./codex";
import { codexThreadToAgent, joinSessionsByPid, mergeAgents, parseAgentId, parseClaudeAgents, toAgent, type AgentBase, type BrowserOf, type LinkOf, type SessionProcs } from "./discovery";
import { RemoteControlReader } from "./remote";
import { pickTitle, TitleReader, transcriptPath } from "./titles";

export interface DiscoveryOpts {
  /** `claude` executable; default $TABAGENT_CLAUDE_BIN, else `claude` on PATH. */
  claudeBin?: string;
  /** Codex control socket; default $TABAGENT_CODEX_SOCKET, else ~/.codex/app-server-control/app-server-control.sock. */
  codexSocket?: string;
  claudeTimeoutMs?: number;
  codexTimeoutMs?: number;
  /** Display cache (§5). */
  cacheMs?: number;
  now?: () => number;
  /** AD4: live inbox link for an agent, applied on every list and resolve (never cached). */
  linkOf?: LinkOf;
  /** #237: the live MCP stdio sessions with their proxies' pid chains, joined to agents on every read. */
  sessionProcs?: () => SessionProcs[];
  /** #237 multi-profile: the browser a session is bound to. */
  browserOf?: BrowserOf;
  /** #137: Claude transcripts, for session titles; default $TABAGENT_CLAUDE_PROJECTS_DIR, else ~/.claude/projects. */
  claudeProjectsDir?: string;
  /** #151: Claude session records, for Remote Control URLs; default $TABAGENT_CLAUDE_SESSIONS_DIR, else ~/.claude/sessions. */
  claudeSessionsDir?: string;
  /** #201: Codex home, for thread rollouts (chat history); default $CODEX_HOME, else ~/.codex. */
  codexHome?: string;
  /** #242: diagnostics (a TabAgent session that matched several Codex threads). */
  log?: (msg: string) => void;
}

/** #242: a thread whose rollout was not found is looked up again after this long. */
const ROLLOUT_MISS_RETRY_MS = 60_000;

export interface AgentList {
  agents: Agent[];
  sources: AgentSources;
}

interface SourceLists {
  lists: AgentBase[][];
  sources: AgentSources;
}

export const CLAUDE_MAX_BUFFER = 4 * 1024 * 1024;

export function defaultClaudeBin(): string {
  return process.env.TABAGENT_CLAUDE_BIN || "claude";
}

export class AgentDiscovery {
  readonly claudeBin: string;
  readonly codexSocket: string;
  private claudeTimeoutMs: number;
  readonly codexTimeoutMs: number;
  private cacheMs: number;
  private now: () => number;
  /** The vendor sources only; links are applied on read, so a link or unlink shows at once. */
  private cache: { at: number; value: SourceLists } | null = null;
  private inflight: Promise<SourceLists> | null = null;
  linkOf: LinkOf;
  private sessionProcs: () => SessionProcs[];
  private browserOf?: BrowserOf;
  private titles: TitleReader;
  private remote: RemoteControlReader;
  private rollouts: RolloutFinder;
  /** #242: Codex threads joined to their TabAgent session on timing (they have no pid to join by ancestry). */
  readonly codexJoin: CodexSessionJoin;
  private rolloutMisses = new Map<string, number>();

  constructor(o: DiscoveryOpts = {}) {
    this.claudeBin = o.claudeBin ?? defaultClaudeBin();
    this.codexSocket = o.codexSocket ?? defaultCodexSocket();
    this.claudeTimeoutMs = o.claudeTimeoutMs ?? 5_000;
    this.codexTimeoutMs = o.codexTimeoutMs ?? 5_000;
    this.cacheMs = o.cacheMs ?? 5_000;
    this.now = o.now ?? Date.now;
    this.linkOf = o.linkOf ?? (() => null);
    this.sessionProcs = o.sessionProcs ?? (() => []);
    this.browserOf = o.browserOf;
    this.titles = new TitleReader({ projectsDir: o.claudeProjectsDir });
    this.remote = new RemoteControlReader({ sessionsDir: o.claudeSessionsDir });
    this.rollouts = new RolloutFinder({ codexHome: o.codexHome });
    this.codexJoin = new CodexSessionJoin({ now: this.now, log: o.log });
  }

  /** #242: a plain MCP stdio proxy session sent a tool command (evidence for the Codex timing join). */
  noteCommand(sessionId: string, tool: string, at = this.now()) {
    this.codexJoin.note(sessionId, tool, at);
  }

  /** #242: a TabAgent session ended; a Codex thread joined to it loses the link. */
  sessionEnded(sessionId: string) {
    this.codexJoin.sessionEnded(sessionId);
  }

  /**
   * #151: the transcript of a session in the current (cached) list: a Claude session's JSONL, or (#201) a Codex
   * thread's rollout. Only listed sessions are ever read, so a page can never name an arbitrary path. `path` is
   * null when the agent is not listed or has no transcript yet.
   */
  async transcriptOf(id: string): Promise<{ listed: boolean; path: string | null; vendor?: "claude" | "codex" }> {
    const l = await this.sources();
    const hit = l.lists.flat().find((a) => a.id === id);
    if (!hit) return { listed: false, path: null };
    if (hit.vendor === "codex") {
      const p = parseAgentId(hit.id);
      const path = p?.vendor === "codex" ? await this.rollouts.find(p.threadId, hit.startedAt || undefined) : null;
      return { listed: true, path, vendor: "codex" };
    }
    if (!hit.sessionId) return { listed: true, path: null, vendor: "claude" };
    return { listed: true, path: transcriptPath(this.titles.projectsDir, hit.cwd, hit.sessionId), vendor: "claude" };
  }

  /** Cached for display only; concurrent callers share one run. A send never uses this (AD3). */
  async list(): Promise<AgentList> {
    return this.linked(await this.sources());
  }

  private sources(): Promise<SourceLists> {
    if (this.cache && this.now() - this.cache.at < this.cacheMs) return Promise.resolve(this.cache.value);
    if (this.inflight) return this.inflight;
    const p: Promise<SourceLists> = this.sourcesFresh()
      .then((value) => {
        this.cache = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        if (this.inflight === p) this.inflight = null;
      });
    this.inflight = p;
    return p;
  }

  clearCache() {
    this.cache = null;
  }

  async listFresh(): Promise<AgentList> {
    return this.linked(await this.sourcesFresh());
  }

  private async linked(l: SourceLists): Promise<AgentList> {
    const all = l.lists.flat();
    const join = joinSessionsByPid(all, this.sessionProcs());
    // With Codex unreachable the thread list is empty, not gone: keep the cached links.
    if (l.sources.codex === "ok") await this.joinCodex(all, join).catch(() => {});
    return { agents: mergeAgents(l.lists, this.linkOf, (a) => join.get(a.id) ?? this.codexJoin.sessionFor(a.id), this.browserOf), sources: l.sources };
  }

  /**
   * #242: re-run the Codex timing join over the listed threads. Sessions already joined to another agent (a live
   * link, process ancestry) are left out. Rollouts are only looked up while there are recent proxy commands.
   */
  private async joinCodex(all: AgentBase[], pidJoin: Map<string, string>) {
    const taken = new Set<string>(pidJoin.values());
    for (const a of all) {
      const sid = this.linkOf(a)?.sessionId;
      if (sid) taken.add(sid);
    }
    const codex = all.filter((a) => a.vendor === "codex");
    const want = this.codexJoin.pending(taken).length > 0;
    const threads = await Promise.all(codex.map(async (a) => ({ threadId: a.id, path: want ? await this.rolloutOf(a) : null })));
    await this.codexJoin.refresh(threads, taken);
  }

  private async rolloutOf(a: AgentBase): Promise<string | null> {
    const p = parseAgentId(a.id);
    if (p?.vendor !== "codex") return null;
    const missed = this.rolloutMisses.get(a.id);
    if (missed != null && this.now() - missed < ROLLOUT_MISS_RETRY_MS) return null;
    const path = await this.rollouts.find(p.threadId, a.startedAt || undefined).catch(() => null);
    if (path) this.rolloutMisses.delete(a.id);
    else this.rolloutMisses.set(a.id, this.now());
    return path;
  }

  private async sourcesFresh(): Promise<SourceLists> {
    const [cl, cx] = await Promise.all([this.claudeAgents().then(ok, unavailable), this.codexAgents().then(ok, unavailable)]);
    return { lists: [cl.agents, cx.agents], sources: { claude: cl.state, codex: cx.state } };
  }

  /** AD3: re-resolve one id with no cache. null when it is gone (or its source is down). */
  async resolve(id: string): Promise<Agent | null> {
    const p = parseAgentId(id);
    if (!p) return null;
    if (p.vendor === "claude") {
      const all = await this.claudeAgents().catch(() => [] as AgentBase[]);
      const hit = all.find((a) => a.id === id);
      return hit ? toAgent(hit, this.linkOf(hit), joinSessionsByPid(all, this.sessionProcs()).get(hit.id), this.browserOf) : null;
    }
    const rpc = await CodexRpc.connect(this.codexSocket, this.codexTimeoutMs).catch(() => null);
    if (!rpc) return null;
    try {
      const a = codexThreadToAgent(await readThread(rpc, p.threadId));
      // #237: a Codex thread has no pid, so it never joins by ancestry; #242: it may be joined on timing.
      return a ? toAgent(a, this.linkOf(a), this.codexJoin.sessionFor(a.id), this.browserOf) : null;
    } catch {
      return null;
    } finally {
      rpc.close();
    }
  }

  /** `claude agents --json`: 5 s timeout, 4 MB buffer, never `--all` (§5). */
  claudeAgents(): Promise<AgentBase[]> {
    return new Promise((resolve, reject) => {
      execFile(this.claudeBin, ["agents", "--json"], { timeout: this.claudeTimeoutMs, maxBuffer: CLAUDE_MAX_BUFFER, windowsHide: true }, (err, stdout) => {
        if (err) return reject(err);
        try {
          resolve(parseClaudeAgents(String(stdout)).map((a) => this.withRemote(this.withTitle(a))));
        } catch (e) {
          reject(e);
        }
      });
    });
  }

  /** #137: the transcript title (custom, else ai), else the vendor name. A read failure only drops the title. */
  private withTitle(a: AgentBase): AgentBase {
    const title = pickTitle(this.titles.titles(a.cwd, a.sessionId), a.name);
    // #189: the transcript's last write is the session's latest activity (prompt, reply or tool call).
    const activeAt = this.titles.lastWrite(a.cwd, a.sessionId);
    return { ...a, ...(title ? { title } : {}), ...(activeAt ? { activeAt } : {}) };
  }

  /** #151: the Remote Control URL from the session record, when the session runs with --remote-control. */
  private withRemote(a: AgentBase): AgentBase {
    const url = this.remote.urlFor(a.pid, a.startedAt);
    return url ? { ...a, remoteControlUrl: url } : a;
  }

  /** thread/loaded/list, then thread/read per thread. A failing read drops only that thread. */
  async codexAgents(): Promise<AgentBase[]> {
    const rpc = await CodexRpc.connect(this.codexSocket, this.codexTimeoutMs);
    try {
      const ids = await loadedThreadIds(rpc);
      const threads = await Promise.all(ids.map((id) => readThread(rpc, id).catch(() => null)));
      return threads.map(codexThreadToAgent).filter((a): a is AgentBase => !!a);
    } finally {
      rpc.close();
    }
  }
}

const ok = (agents: AgentBase[]) => ({ agents, state: "ok" as const });
const unavailable = () => ({ agents: [] as AgentBase[], state: "unavailable" as const });
