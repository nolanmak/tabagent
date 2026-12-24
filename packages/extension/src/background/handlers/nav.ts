// nav.goto / back / forward / reload / wait (#26, D15, D24, D35).
import { originOf, type TabAgentError } from "@tabagent/protocol";
import { authTaint } from "../authTaint";
import { driverFor } from "../driver";
import { noteAction } from "../downloads";
import { isCode, taErr } from "@nolmak/tabagent-core/taErr";
import { requireSite } from "../permissions";
import { baselines } from "../refstore";
import { newTab, removeTab, resolveTab, type Session } from "../sessions";
import { assertLiteSupport, assertNoDialog, levelOf, lockOpts, onTab, titleOf, withTabLock, type Ctx } from "../tabctx";
import { describeWait, normalizeWait, pollUntil, urlMatcher } from "@nolmak/tabagent-core/wait";

type Handler = (c: Ctx) => Promise<unknown>;

const clock = { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };

async function navResult(tabId: number, r: { url: string; warning?: string }, kind: string) {
  const title = await titleOf(tabId);
  return { ...r, title, __side: { navigation: { url: r.url, title, kind } } };
}

/**
 * Another extension's frame poisoned the tab for the debugger (Chrome blocks the attach). Opening
 * a URL only navigates, so it is safe to do once more in a fresh tab of the same session; the
 * poisoned tab then leaves the session (closed if TabAgent opened it, left open if it is the
 * user's tab adopted with tabs attach). One try: a second failure returns the honest error.
 */
async function gotoInFreshTab<T extends object>(s: Session, poisoned: number, go: (tabId: number) => Promise<T>, taskId?: string) {
  // #259: the replacement belongs to the running task, so task.end closes it.
  const fresh = (await newTab(s, "about:blank", taskId)).id!;
  let r: T;
  try {
    r = await go(fresh);
  } catch (e) {
    await removeTab(fresh);
    await chrome.tabs.remove(fresh).catch(() => {});
    throw e;
  }
  const userTab = s.attached.includes(poisoned);
  await removeTab(poisoned);
  if (!userTab) await chrome.tabs.remove(poisoned).catch(() => {});
  return { ...r, tabId: fresh, recovered: "fresh-tab" as const, replacedTabId: poisoned };
}

export const navHandlers: Record<string, Handler> = {
  async "nav.goto"(c) {
    const { url, waitUntil = "load", timeout = 30000 } = c.p;
    let target = String(url);
    if (!/^[a-z][a-z0-9+.-]*:/i.test(target)) target = "https://" + target;
    noteAction(c.meta.id);
    // D16: the target origin is checked before navigating.
    await requireSite(c.meta, target, levelOf(c, "act"), c.tool.name, `open ${target}`, { signal: c.signal });
    const tabId = await resolveTab(c.s, c.p.tabId, true, c.taskId);
    const go = (id: number) =>
      withTabLock(id, async () => {
        assertNoDialog(id, c.tool.name);
        const drv = await driverFor(id, target);
        assertLiteSupport(drv, c.tool);
        baselines.clearTab(id);
        const r = await drv.navigate(target, waitUntil, timeout);
        return navResult(id, r, "navigate");
      }, lockOpts(c));
    try {
      return await go(tabId);
    } catch (e) {
      if (!isCode(e, "FOREIGN_EXTENSION_FRAME")) throw e;
      return gotoInFreshTab(c.s, tabId, go, c.taskId);
    }
  },

  async "nav.back"(c) {
    return onTab(c, levelOf(c, "act"), async (t) => {
      await t.drv.history("back", c.p.timeout ?? 30000);
      return navResult(t.tabId, { url: await t.drv.currentUrl() }, "back");
    });
  },
  async "nav.forward"(c) {
    return onTab(c, levelOf(c, "act"), async (t) => {
      await t.drv.history("forward", c.p.timeout ?? 30000);
      return navResult(t.tabId, { url: await t.drv.currentUrl() }, "forward");
    });
  },
  async "nav.reload"(c) {
    return onTab(c, levelOf(c, "act"), async (t) => {
      await t.drv.history("reload", c.p.timeout ?? 30000);
      return navResult(t.tabId, { url: await t.drv.currentUrl() }, "reload");
    });
  },

  async "nav.wait"(c) {
    const w = normalizeWait(c.p);
    return onTab(
      c,
      levelOf(c, "read"), // for=fn: full, like js.eval (review H2)
      async (t) => {
        const started = Date.now();
        let ok = false;
        switch (w.kind) {
          case "load":
            ok = await t.drv.waitLoad(w.timeout);
            break;
          case "networkidle":
            ok = await t.drv.networkIdle(500, w.timeout);
            break;
          case "selector":
            ok = await pollUntil(async () => !!(await t.drv.call("waitSelector", [w.value])), w.timeout, clock, 100);
            break;
          case "text":
            ok = await pollUntil(async () => !!(await t.drv.call("waitText", [w.value])), w.timeout, clock, 100);
            break;
          case "url": {
            const m = urlMatcher(w.value!);
            ok = await pollUntil(async () => m(await t.drv.currentUrl()), w.timeout, clock, 100);
            break;
          }
          case "fn": {
            // D18(c): the router's sensitive gate ran before we got here (registry sensitiveWhen for=fn).
            if (t.drv.kind !== "cdp") throw taErr("UNSUPPORTED", "nav.wait for=fn needs full (debugger) mode");
            // Review H2: the predicate only ever runs on the origin it was authorized for, never after
            // TabAgent types a credential into the tab, and in a world of its own (not pagelib's).
            const origin = originOf(t.url);
            const evaluate = t.drv.evaluator();
            let stop: TabAgentError | null = null;
            ok = await pollUntil(
              async () => {
                const now = await t.drv.currentUrl();
                if (originOf(now) !== origin) {
                  stop = taErr("PERMISSION_DENIED", `nav.wait for=fn stopped: the tab left ${origin}`, "Wait for url instead, or call nav.wait again on the new page.");
                  return true;
                }
                if (authTaint.tainted(t.tabId)) {
                  stop = taErr("PERMISSION_DENIED", "nav.wait for=fn stopped: TabAgent typed a credential into this tab (DA1)", "Wait for url, text or selector instead.");
                  return true;
                }
                authTaint.ranScript(t.tabId); // before it runs: auth won't type into this document now
                return !!(await evaluate(`!!(${w.value})`));
              },
              w.timeout,
              clock,
              100,
            );
            if (stop) throw stop;
            break;
          }
        }
        if (!ok) throw taErr("TIMEOUT", `Timed out after ${w.timeout}ms waiting for ${describeWait(w)}`, "Take a page.snapshot to see the current state.");
        return { ok: true, waitedMs: Date.now() - started, url: await t.drv.currentUrl() };
      },
      { lock: false },
    );
  },
};
