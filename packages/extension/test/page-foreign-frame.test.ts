// #175: a page that frames a chrome-extension:// URL makes Chrome refuse every debugger command on the
// tab. page.snapshot then reads the page through the content script; nothing else falls back.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TabAgentError } from "@tabagent/protocol";

const CHROME = "Cannot access a chrome-extension:// URL of different extension";
const st = vi.hoisted(() => ({ error: null as Error | null, cdp: 0, lite: [] as { tabId: number; opts: any }[], sets: [] as string[][] }));

const result = (text: string) => ({ text, lines: [{ text }], refs: ["e1"], shown: [], truncated: false });
vi.mock("../src/background/sessions", () => ({ resolveTab: async (s: any, id?: number) => id ?? s.active }));
vi.mock("../src/background/permissions", () => ({ requireSite: async () => {}, requireSensitive: async () => {} }));
vi.mock("../src/background/downloads", () => ({ noteAction: () => {}, downloadsSince: () => [] }));
vi.mock("../src/background/cdp", () => ({ peekCdpTab: () => undefined, getCdpTab: () => null, sleep: async () => {} }));
vi.mock("../src/background/refstore", () => ({ baselines: { set: (_s: string, _t: number, l: any[]) => st.sets.push(l.map((x) => x.text)), get: () => undefined }, refTable: null }));
vi.mock("../src/background/driver", () => ({
  CdpDriver: class {},
  driverFor: async (tabId: number) => ({
    kind: "cdp",
    tabId,
    snapshot: async () => {
      st.cdp++;
      if (st.error) throw st.error;
      return result("cdp");
    },
    find: async () => {
      throw st.error;
    },
    currentUrl: async () => "https://shop.test/",
  }),
  liteSnapshot: async (tabId: number, opts: any) => {
    st.lite.push({ tabId, opts });
    return result("lite");
  },
}));
(globalThis as any).chrome = { tabs: { get: async (id: number) => ({ id, url: "https://shop.test/", title: "Shop" }) } };

const { pageHandlers } = await import("../src/background/handlers/page");
const { clearAuthMasks, markAuthMaskedNode } = await import("../src/background/auth/mask");
const { TOOLS } = await import("@tabagent/protocol");
const call = (tool: string, p: any = {}): Promise<any> =>
  pageHandlers[tool]({ s: { active: 1 }, meta: { id: "s1", label: "a", cap: "full", sites: [] }, p, tool: TOOLS.find((t: any) => t.name === tool)! } as any) as Promise<any>;

describe("page.snapshot on a tab Chrome will not let us debug (#175)", () => {
  beforeEach(() => {
    st.error = null;
    st.cdp = 0;
    st.lite = [];
    st.sets = [];
    clearAuthMasks(1);
  });

  it("uses the debugger when it works, with no warning", async () => {
    const r = await call("page.snapshot");
    expect(r).toMatchObject({ snapshot: "cdp" });
    expect(r.warning).toBeUndefined();
    expect(st.lite).toEqual([]);
  });

  for (const [when, error] of [
    ["a command is refused", new Error(`Page.getFrameTree: ${CHROME}`)],
    ["the attach is refused", new TabAgentError("FOREIGN_EXTENSION_FRAME", `Cannot debug this tab: another extension has a frame in this tab (${CHROME}).`)],
  ] as const)
    it(`reads the page without the debugger when ${when}, and says what is missing`, async () => {
      st.error = error;
      const r = await call("page.snapshot", { mode: "full", maxTokens: 500 });
      expect(r).toMatchObject({ url: "https://shop.test/", title: "Shop", snapshot: "lite", refs: 1 });
      expect(r.warning).toContain("lite mode");
      expect(st.lite).toEqual([{ tabId: 1, opts: { mode: "full", root: undefined, maxTokens: 500, hideValues: false } }]);
    });

  it("hides every field value once TabAgent has filled a masked field in the tab", async () => {
    st.error = new Error(`Page.getFrameTree: ${CHROME}`);
    markAuthMaskedNode(1, 42);
    await call("page.snapshot");
    expect(st.lite[0].opts.hideValues).toBe(true);
  });

  it("moves the diff baseline to what the agent was shown", async () => {
    st.error = new Error(`Page.getFrameTree: ${CHROME}`);
    await call("page.snapshot");
    expect(st.sets).toEqual([["lite"]]);
  });

  it("other failures are not retried", async () => {
    st.error = new TabAgentError("DEBUGGER_DETACHED", "gone");
    await expect(call("page.snapshot")).rejects.toMatchObject({ code: "DEBUGGER_DETACHED" });
    expect(st.lite).toEqual([]);
  });

  // Limitation: only page.snapshot falls back. Lite mode is still the user's choice for everything else (D26).
  it("page.find still fails on such a tab", async () => {
    st.error = new Error(`Page.getFrameTree: ${CHROME}`);
    await expect(call("page.find", { by: "text", value: "x" })).rejects.toThrow(CHROME);
    expect(st.lite).toEqual([]);
  });
});
