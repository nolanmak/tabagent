// #172 Chat tool rows -> Replay (RD8): which step of which recording a TabAgent tool call in an agent's
// transcript became, so its chip can open the Replay page at that step. Only when a recording of the agent's
// linked TabAgent session covers the call. Plain data in, plain data out.
import { fromMcpName, TOOL_MAP, type RecordingStepLine } from "@tabagent/protocol";

/** A transcript tool call as the chat shows it ("page_snapshot", or "mcp__tabagent__page_snapshot"). */
export interface ToolCallRef {
  key: string;
  name: string;
  /** When the transcript recorded the call (ms). */
  ts: number;
}

export interface RecordingSteps {
  recordingId: string;
  steps: readonly Pick<RecordingStepLine, "seq" | "ts" | "ms" | "tool">[];
}

export interface StepLink {
  recordingId: string;
  seq: number;
}

/** A step may start this long before the transcript line's time (clock and write order)… */
export const MATCH_BEFORE_MS = 2_000;
/** …or this long after it (the call waited for an approval prompt, a slow bridge). */
export const MATCH_AFTER_MS = 120_000;

/** The TabAgent registry name for a transcript tool name, or null when it isn't a TabAgent tool. */
export function tabagentTool(name: string): string | null {
  const short = name.startsWith("mcp__") ? name.split("__").slice(2).join("__") : name;
  const t = fromMcpName(short);
  return TOOL_MAP.has(t) ? t : null;
}

/**
 * Each TabAgent call, in transcript order, takes the earliest unused step of the same tool that started
 * (ts - ms) within [call - MATCH_BEFORE_MS, call + MATCH_AFTER_MS]. A call with no such step gets no link.
 */
export function matchToolSteps(calls: readonly ToolCallRef[], recordings: readonly RecordingSteps[]): Map<string, StepLink> {
  const pool = recordings
    .flatMap((r) => r.steps.map((s) => ({ recordingId: r.recordingId, seq: s.seq, tool: s.tool, start: s.ts - (s.ms || 0) })))
    .sort((a, b) => a.start - b.start);
  const used = new Set<number>();
  const out = new Map<string, StepLink>();
  for (const c of [...calls].sort((a, b) => a.ts - b.ts)) {
    const tool = tabagentTool(c.name);
    if (!tool || !c.ts) continue;
    const i = pool.findIndex((p, j) => !used.has(j) && p.tool === tool && p.start >= c.ts - MATCH_BEFORE_MS && p.start <= c.ts + MATCH_AFTER_MS);
    if (i < 0) continue;
    used.add(i);
    out.set(c.key, { recordingId: pool[i].recordingId, seq: pool[i].seq });
  }
  return out;
}
