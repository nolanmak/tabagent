// nav.goto recovers once from FOREIGN_EXTENSION_FRAME by opening the url in a fresh tab of the
// same session. Actions that change page state never retry.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TabAgentError } from "@tabagent/protocol";

const st = vi.hoisted(() => ({
  poisoned: new Set<number>(),
  broken: new Set<number>(),
  nextTab: 50,
  newTabs: [] as number[],
  tabTasks: {} as Record<number, string | undefined>,
  removed: [] as number[],
  closed: [] as number[],
  navigated: [] as { tabId: number; url: string }[],
  clicks: 0,
}));

function foreign() {
  return new TabAgentError("FOREIGN_EXTENSION_FRAME", "Cannot debug this tab: another extension (abc) has a frame in this tab, so Chrome blocks debugging it.", "Retry in a new tab.");
}

vi.mock("../src/background/sessions", () => ({
  resolveTab: async (s: any, id?: number) => id ?? s.active,
  newTab: async (s: any, _url?: string, taskId?: string) => {
    const id = st.nextTab++;
    st.newTabs.push(id);
    st.tabTasks[id] = taskId;
    s.tabIds.push(id);
    s.active = id;
    return { id };
  },
  removeTab: async (id: number) => {
    st.removed.push(id);
  },
}));
vi.mock("../src/background/permissions", () => ({ requireSite: async () => {}, requireSensitive: async () => {}, effectivePolicy: async () => ({ policy: "full" }) }));
vi.mock("../src/background/downloads", () => ({ noteAction: () => {}, downloadsSince: () => [] }));
vi.mock("../src/background/cdp", () => ({ peekCdpTab: () => undefined, getCdpTab: () => null, sleep: async () => {} }));
vi.mock("../src/background/refstore", async () => {
  const { Baselines } = await import("../src/background/diff");
  return { baselines: new Baselines(), refTable: null, forgetTab: () => {} };
});
vi.mock("../src/background/driver", () => ({
  driverFor: async (tabId: number) => ({
    kind: "cdp",
    tabId,
    navigate: async (url: string) => {
      if (st.poisoned.has(tabId)) throw foreign();
      if (st.broken.has(tabId)) throw new TabAgentError("PERMISSION_DENIED", "Cannot debug this tab: Cannot access a chrome:// URL", "Restricted pages (chrome://, Web Store) are off-limits.");
      st.navigated.push({ tabId, url });
      return { url };
    },
    click: async () => {
      st.clicks++;
      if (st.poisoned.has(tabId)) throw foreign();
      return {};
    },
    // The first debugger use on a poisoned tab is where the attach fails.
    navEpoch: () => {
      if (st.poisoned.has(tabId)) throw foreign();
      return 0;
    },
    call: async () => ({ role: "button", name: "Go" }),
    currentUrl: async () => "https://shop.test/",
    quiet: async () => {},
  }),
}));
(globalThis as any).chrome = {
  tabs: {
    get: async (id: number) => ({ id, url: "https://shop.test/", title: `T${id}` }),
    remove: async (id: number) => void st.closed.push(id),
  },
};

const { navHandlers } = await import("../src/background/handlers/nav");
const { actHandlers } = await import("../src/background/handlers/act");
const { TOOLS } = await import("@tabagent/protocol");

function ctx(tool: string, p: any, s: any, taskId?: string) {
  return { s, meta: { id: "s1", label: "agent", cap: "full", sites: [] }, p, tool: TOOLS.find((t: any) => t.name === tool)!, taskId } as any;
}
function session(over: any = {}) {
  return { meta: { id: "s1" }, tabIds: [1], attached: [], active: 1, ...over };
}

beforeEach(() => {
  st.poisoned.clear();
  st.broken.clear();
  st.nextTab = 50;
  st.newTabs = [];
  st.tabTasks = {};
  st.removed = [];
  st.closed = [];
  st.navigated = [];
  st.clicks = 0;
});

describe("nav.goto on a tab with another extension's frame", () => {
  it("opens the url once in a fresh session tab, closes the poisoned tab and says so", async () => {
    st.poisoned.add(1);
    const s = session();
    const r: any = await navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/cart" }, s));
    expect(st.newTabs).toEqual([50]);
    expect(st.navigated).toEqual([{ tabId: 50, url: "https://shop.test/cart" }]);
    expect(r).toMatchObject({ recovered: "fresh-tab", tabId: 50, replacedTabId: 1, url: "https://shop.test/cart" });
    expect(r.__side.navigation).toMatchObject({ url: "https://shop.test/cart", kind: "navigate" });
    expect(st.removed).toEqual([1]);
    expect(st.closed).toEqual([1]);
    expect(s.active).toBe(50);
  });

  it("the fresh tab belongs to the running task, so task.end closes it (#259)", async () => {
    st.poisoned.add(1);
    const r: any = await navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/" }, session(), "task-7"));
    expect(r).toMatchObject({ recovered: "fresh-tab", tabId: 50 });
    expect(st.tabTasks[50]).toBe("task-7");
  });

  it("outside a task the fresh tab has no task", async () => {
    st.poisoned.add(1);
    await navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/" }, session()));
    expect(st.tabTasks[50]).toBeUndefined();
  });

  it("recovers for an explicit tabId too", async () => {
    st.poisoned.add(1);
    const r: any = await navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/", tabId: 1 }, session()));
    expect(r).toMatchObject({ recovered: "fresh-tab", tabId: 50, replacedTabId: 1 });
  });

  it("never closes a user's tab adopted with tabs attach; it leaves the session but stays open", async () => {
    st.poisoned.add(1);
    const r: any = await navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/" }, session({ attached: [1] })));
    expect(r).toMatchObject({ recovered: "fresh-tab", tabId: 50, replacedTabId: 1 });
    expect(st.closed).toEqual([]);
  });

  it("tries only once: if the fresh tab fails the same way, it is closed and the honest error is returned", async () => {
    st.poisoned.add(1);
    st.poisoned.add(50);
    const s = session();
    await expect(navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/" }, s))).rejects.toMatchObject({ code: "FOREIGN_EXTENSION_FRAME" });
    expect(st.newTabs).toEqual([50]);
    expect(st.closed).toEqual([50]);
    expect(st.removed).toEqual([50]);
  });

  it("does not recover from other errors (a restricted page stays PERMISSION_DENIED)", async () => {
    st.broken.add(1);
    await expect(navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/" }, session()))).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(st.newTabs).toEqual([]);
    expect(st.closed).toEqual([]);
  });

  it("a healthy tab navigates in place with no recovery fields", async () => {
    const r: any = await navHandlers["nav.goto"](ctx("nav.goto", { url: "https://shop.test/" }, session()));
    expect(r.recovered).toBeUndefined();
    expect(st.newTabs).toEqual([]);
    expect(st.navigated).toEqual([{ tabId: 1, url: "https://shop.test/" }]);
  });
});

describe("actions that change page state never auto-retry", () => {
  it("act.click returns FOREIGN_EXTENSION_FRAME and opens no tab", async () => {
    st.poisoned.add(1);
    await expect(actHandlers["act.click"](ctx("act.click", { ref: "e1" }, session()))).rejects.toMatchObject({ code: "FOREIGN_EXTENSION_FRAME" });
    expect(st.clicks).toBe(0);
    expect(st.newTabs).toEqual([]);
    expect(st.closed).toEqual([]);
  });
});
