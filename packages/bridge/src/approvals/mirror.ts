// #108: the bridge's copy of the extension's pending prompts, replaced on every `prompts.sync`. It is a
// view for `tabagent approve` and the phone page; the extension alone decides and applies answers.
//
// Multi-profile (docs/specs/multi-profile.md): every connected browser mirrors its own prompts. A sync
// replaces only that browser's list; the views merge them; an answer goes to the browser that owns the prompt.
import type { MirroredPrompt, PromptsSync } from "@tabagent/protocol";

const RECENT_MS = 10 * 60_000;
const RECENT_MAX = 200;
/** The source used by callers that do not name one (a single browser). */
export const DEFAULT_SOURCE = "default";

interface Source {
  enabled: boolean;
  prompts: Map<string, MirroredPrompt>;
}

export class PendingPrompts {
  private sources = new Map<string, Source>();
  private recent = new Map<string, number>();

  constructor(private now: () => number = Date.now) {}

  /** Some browser has "Answer prompts outside this panel" on. */
  get enabled(): boolean {
    for (const s of this.sources.values()) if (s.enabled) return true;
    return false;
  }

  get size() {
    return this.list().length;
  }

  sync(m: PromptsSync, source = DEFAULT_SOURCE): { added: string[]; removed: string[] } {
    const prev = this.sources.get(source)?.prompts ?? new Map<string, MirroredPrompt>();
    const next = new Map<string, MirroredPrompt>();
    if (m.enabled) for (const p of m.prompts) next.set(p.promptId, structuredClone(p));
    const added = [...next.keys()].filter((id) => !prev.has(id));
    const removed = [...prev.keys()].filter((id) => !next.has(id));
    const t = this.now();
    for (const id of removed) this.recent.set(id, t);
    this.sources.set(source, { enabled: m.enabled, prompts: next });
    this.prune();
    return { added, removed };
  }

  /**
   * A browser went away: its prompts are no longer answerable here. Its `enabled` is kept until it says
   * otherwise. Without a source, every browser's prompts are dropped.
   */
  clear(source?: string) {
    for (const [k, s] of this.sources) if (source === undefined || k === source) s.prompts = new Map();
  }

  list(): MirroredPrompt[] {
    const t = this.now();
    const out: MirroredPrompt[] = [];
    for (const s of this.sources.values()) for (const p of s.prompts.values()) if (t < p.expires) out.push(structuredClone(p));
    return out;
  }

  private find(id: string): { source: string; s: Source; p: MirroredPrompt } | undefined {
    for (const [source, s] of this.sources) {
      const p = s.prompts.get(id);
      if (p) return { source, s, p };
    }
    return undefined;
  }

  get(id: string): MirroredPrompt | undefined {
    const f = this.find(id);
    return f && this.now() < f.p.expires ? structuredClone(f.p) : undefined;
  }

  /** The browser that mirrored this prompt. */
  sourceOf(id: string): string | undefined {
    return this.find(id)?.source;
  }

  /** The browser that owns this prompt lets it be answered outside its panel. */
  enabledFor(id: string): boolean {
    return this.find(id)?.s.enabled === true;
  }

  /** Still listed but past its expiry. */
  expired(id: string): boolean {
    const f = this.find(id);
    return !!f && this.now() >= f.p.expires;
  }

  /** Was pending a moment ago (answered, timed out or dropped since). */
  recentlyResolved(id: string): boolean {
    this.prune();
    return this.recent.has(id);
  }

  private prune() {
    const t = this.now();
    for (const [id, at] of this.recent) if (t - at > RECENT_MS) this.recent.delete(id);
    while (this.recent.size > RECENT_MAX) this.recent.delete(this.recent.keys().next().value!);
  }
}
