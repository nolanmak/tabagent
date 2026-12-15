// Per-tab command lock (D9). A call the bridge gave up on must not keep the tab locked, a queued call
// that was cancelled never runs, and calls queued behind one that waits on an approval prompt fail
// fast with an error that says an approval is pending instead of hanging until the bridge times out.
import { describe, expect, it } from "vitest";
import { TabAgentError } from "@tabagent/protocol";
import { PromptQueue, type PromptRequest } from "../src/background/prompts";
import { createTabLocks } from "../src/background/tabLocks";

function fakeTimers() {
  let now = 1_000;
  let id = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn: () => void, ms: number) => {
      const h = ++id;
      timers.set(h, { at: now + ms, fn });
      return h;
    },
    clearTimeout: (h: unknown) => void timers.delete(h as number),
    newId: () => `p${++id}`,
    advance(ms: number) {
      now += ms;
      for (const [h, t] of [...timers]) if (t.at <= now) {
        timers.delete(h);
        t.fn();
      }
    },
  };
}

const flush = async (n = 10) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};
const never = <T>() => new Promise<T>(() => {});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
const sensitive = (over: Partial<PromptRequest> = {}): PromptRequest => ({
  kind: "sensitive",
  sessionId: "s1",
  sessionLabel: "agent",
  origin: "https://shop.example",
  sensitive: { category: "b", description: "Click that looks like a purchase" },
  tool: "act.type",
  summary: "type into e1",
  reasons: [],
  tabId: 7,
  ...over,
});

function setup() {
  const t = fakeTimers();
  const prompts = new PromptQueue(t);
  const locks = createTabLocks({ now: t.now });
  locks.setApprovals(prompts);
  return { t, prompts, locks };
}

describe("tab lock: serialises per tab (D9)", () => {
  it("runs calls on one tab in arrival order; other tabs are independent", async () => {
    const { locks } = setup();
    const order: string[] = [];
    const gate = deferred();
    const a = locks.run(1, async () => {
      order.push("a:start");
      await gate.promise;
      order.push("a:end");
    });
    const b = locks.run(1, async () => void order.push("b"));
    const c = locks.run(2, async () => void order.push("c"));
    await c;
    await flush();
    expect(order).toEqual(["a:start", "c"]);
    gate.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(["a:start", "c", "a:end", "b"]);
  });
});

describe("tab lock: a cancelled call frees the tab", () => {
  it("the holder is cancelled while its work hangs: it fails at once and the next call runs", async () => {
    const { locks } = setup();
    const ac = new AbortController();
    const held = locks.run(1, () => never(), { signal: ac.signal, sessionId: "s1", tool: "act.type" });
    await flush();
    let ran = false;
    const next = locks.run(1, async () => {
      ran = true;
      return "snapshot";
    });
    await flush();
    expect(ran).toBe(false);
    ac.abort(new TabAgentError("TIMEOUT", "act.type did not finish in 140s"));
    await expect(held).rejects.toMatchObject({ code: "TIMEOUT" });
    await expect(next).resolves.toBe("snapshot");
    expect(ran).toBe(true);
  });

  it("a queued call that is cancelled never runs and does not block the calls behind it", async () => {
    const { locks } = setup();
    const gate = deferred();
    const holder = locks.run(1, () => gate.promise);
    const ac = new AbortController();
    let ghost = false;
    const queued = locks.run(1, async () => void (ghost = true), { signal: ac.signal });
    const after = locks.run(1, async () => "after");
    ac.abort(new TabAgentError("TIMEOUT", "page.snapshot did not finish in 140s"));
    await expect(queued).rejects.toMatchObject({ code: "TIMEOUT" });
    gate.resolve();
    await holder;
    await expect(after).resolves.toBe("after");
    expect(ghost).toBe(false);
  });

  it("an already-aborted signal never takes the lock", async () => {
    const { locks } = setup();
    const ac = new AbortController();
    ac.abort(new TabAgentError("KILLED", "stopped"));
    let ran = false;
    await expect(locks.run(1, async () => void (ran = true), { signal: ac.signal })).rejects.toMatchObject({ code: "KILLED" });
    expect(ran).toBe(false);
    await expect(locks.run(1, async () => "free")).resolves.toBe("free");
  });
});

describe("tab lock: calls queued behind an approval prompt fail fast", () => {
  it("a call queued while the holder waits on a prompt fails at once with TAB_BUSY naming the approval", async () => {
    const { locks, prompts, t } = setup();
    let outcome: Promise<unknown> | undefined;
    const holder = locks.run(
      7,
      async () => {
        outcome = prompts.request(sensitive()).outcome;
        return outcome;
      },
      { sessionId: "s1", tool: "act.type" },
    );
    await flush();
    expect(prompts.size).toBe(1);
    t.advance(1_000);
    const queued = locks.run(7, async () => "never", { sessionId: "s1", tool: "page.snapshot" });
    const err = await queued.catch((e) => e);
    expect(err).toBeInstanceOf(TabAgentError);
    expect(err.code).toBe("TAB_BUSY");
    expect(err.message).toContain("approval");
    expect(err.message).toContain("TabAgent side panel");
    expect(err.message).toContain("act.type on https://shop.example");
    expect(err.hint).toMatch(/119s|expires/);
    // The holder itself is unaffected: answering lets it finish.
    prompts.answer(prompts.list()[0].promptId, "once");
    await expect(holder).resolves.toBe("once");
  });

  it("a call already queued fails as soon as the holder starts waiting on a prompt", async () => {
    const { locks, prompts } = setup();
    const gate = deferred();
    const holder = locks.run(
      7,
      async () => {
        await gate.promise;
        return prompts.request(sensitive()).outcome;
      },
      { sessionId: "s1", tool: "act.type" },
    );
    await flush();
    const queued = locks.run(7, async () => "never", { sessionId: "s1", tool: "page.snapshot" });
    let settled = false;
    queued.catch(() => {}).finally(() => (settled = true));
    await flush();
    expect(settled).toBe(false);
    gate.resolve();
    await expect(queued).rejects.toMatchObject({ code: "TAB_BUSY" });
    prompts.dropAll("killed");
    await holder;
  });

  it("a holder busy without a prompt (a slow page) makes later calls wait, not fail", async () => {
    const { locks } = setup();
    const gate = deferred();
    const holder = locks.run(7, () => gate.promise, { sessionId: "s1", tool: "nav.wait" });
    const queued = locks.run(7, async () => "ran", { sessionId: "s1", tool: "page.snapshot" });
    await flush();
    gate.resolve();
    await holder;
    await expect(queued).resolves.toBe("ran");
  });

  it("a prompt from another session, or one created before the holder took the tab, does not count", async () => {
    const { locks, prompts, t } = setup();
    prompts.request(sensitive({ summary: "older, same session" }));
    t.advance(10);
    const gate = deferred();
    const holder = locks.run(7, () => gate.promise, { sessionId: "s1", tool: "nav.wait" });
    await flush();
    prompts.request(sensitive({ sessionId: "s2", summary: "other session" }));
    const queued = locks.run(7, async () => "ran", { sessionId: "s1", tool: "page.snapshot" });
    await flush();
    gate.resolve();
    await holder;
    await expect(queued).resolves.toBe("ran");
    prompts.dropAll();
  });

  it("without an approvals source (tests that mock permissions) it is a plain FIFO lock", async () => {
    const locks = createTabLocks();
    await expect(locks.run(1, async () => 1)).resolves.toBe(1);
  });
});
