// Per-tab command lock (D9): commands on one tab run one at a time, in arrival order.
//
// Two ways a tab used to stay locked for good:
//  - The bridge gives up on a command (TIMEOUT) but the extension kept running it. Whatever it was stuck
//    on (an approval prompt, a page that never answers) kept the lock, and every later call on that tab
//    queued behind it and timed out too. Now a command's AbortSignal (the bridge's command.cancel, the
//    kill switch) releases the lock at once, and a call still queued when cancelled never runs.
//  - A call queued behind one that waits on an approval prompt hung with no hint why. Now it fails fast
//    with TAB_BUSY naming the pending approval, so the agent can tell the user.
// Pure: no chrome.* here; permissions.ts registers the prompt queue as the approvals source.
import { TabAgentError } from "@tabagent/protocol";

/** What the lock needs to know about a pending approval prompt. */
export interface PendingApproval {
  sessionId: string;
  tabId?: number;
  tool: string;
  origin: string;
  created: number;
  expires: number;
}

export interface ApprovalSource {
  list(): PendingApproval[];
  /** Called on every prompt added or removed; returns an unsubscribe. */
  on(fn: () => void): () => unknown;
}

export interface LockOpts {
  /** The command's: aborting it ends the wait or the hold and frees the tab. */
  signal?: AbortSignal;
  /** The holder's session, to tell whether a pending prompt is the holder's. */
  sessionId?: string;
  tool?: string;
}

interface Holder {
  sessionId?: string;
  tool?: string;
  since: number;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason instanceof Error ? signal.reason : new TabAgentError("TIMEOUT", "The command was cancelled before it finished");
}

export function createTabLocks(deps: { now?: () => number } = {}) {
  const now = deps.now ?? Date.now;
  const tails = new Map<number, Promise<void>>();
  const holders = new Map<number, Holder>();
  let approvals: ApprovalSource | null = null;

  /** The prompt the tab's current holder is waiting on, if any. */
  function blockingApproval(tabId: number): PendingApproval | undefined {
    const h = holders.get(tabId);
    if (!h?.sessionId || !approvals) return undefined;
    // A prompt asked by the holder's session for this tab (or for no particular tab) since it took the
    // lock. Prompts asked before that belong to calls that are not holding this tab.
    return approvals.list().find((p) => p.sessionId === h.sessionId && (p.tabId == null || p.tabId === tabId) && p.created >= h.since);
  }

  function busyError(p: PendingApproval): TabAgentError {
    const secs = Math.max(0, Math.round((p.expires - now()) / 1000));
    return new TabAgentError(
      "TAB_BUSY",
      `approval needed in the TabAgent side panel (${p.tool} on ${p.origin}): an earlier call on this tab is waiting for it, so this call did not run`,
      `Tell the user an approval is waiting in the TabAgent side panel; the prompt expires in ${secs}s. Retry after it is answered. Do not retry in a loop.`,
    );
  }

  /** Wait for `prev` (the calls ahead of this one), unless cancelled or the holder waits on a prompt. */
  function waitTurn(tabId: number, prev: Promise<void>, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let done = false;
      let unsubscribe: () => unknown = () => {};
      const finish = (e?: { error: unknown }) => {
        if (done) return;
        done = true;
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
        if (e) reject(e.error);
        else resolve();
      };
      const onAbort = () => finish({ error: abortReason(signal!) });
      const check = () => {
        const p = blockingApproval(tabId);
        if (p) finish({ error: busyError(p) });
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      if (approvals) unsubscribe = approvals.on(check);
      check();
      prev.then(() => finish(), () => finish());
    });
  }

  /** Run `fn` holding `tabId`'s lock; an aborted signal frees the tab even if `fn` never settles. */
  async function run<T>(tabId: number, fn: () => Promise<T>, opts: LockOpts = {}): Promise<T> {
    const prev = tails.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    const tail = prev.then(() => mine);
    tails.set(tabId, tail);
    const me: Holder = { sessionId: opts.sessionId, tool: opts.tool, since: 0 };
    let freed = false;
    const free = () => {
      if (freed) return;
      freed = true;
      if (holders.get(tabId) === me) holders.delete(tabId);
      release();
      if (tails.get(tabId) === tail) tails.delete(tabId);
    };
    try {
      await waitTurn(tabId, prev, opts.signal);
    } catch (e) {
      // Leaving the queue: the calls behind this one still wait for the ones ahead of it.
      free();
      throw e;
    }
    me.since = now();
    holders.set(tabId, me);
    const signal = opts.signal;
    try {
      if (!signal) return await fn();
      return await new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(abortReason(signal));
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        fn().then(
          (v) => {
            signal.removeEventListener("abort", onAbort);
            resolve(v);
          },
          (e) => {
            signal.removeEventListener("abort", onAbort);
            reject(e);
          },
        );
      });
    } finally {
      free();
    }
  }

  return {
    run,
    /** permissions.ts registers its prompt queue here. */
    setApprovals(src: ApprovalSource | null) {
      approvals = src;
    },
  };
}

/** The extension's one set of tab locks. */
export const tabLocks = createTabLocks();
