// #186: CdpTab.pagelib turns pagelib's NO_ELEMENT marker into REF_STALE, never a bare Error (INTERNAL).
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/background/capture", () => ({ onCdpEvent: () => {}, setDialogSender: () => {}, tabState: () => ({ dialogs: { current: () => null, onClosed: () => {} } }) }));
const ev = { addListener: () => {} };
(globalThis as any).chrome ??= {};
(globalThis as any).chrome.debugger ??= { onEvent: ev, onDetach: ev };
const { CdpTab } = await import("../src/background/cdp");

function tabThatThrows(description: string) {
  const tab = new CdpTab(1);
  tab.assertNoDialog = () => {};
  tab.isolatedContext = async () => 1;
  tab.send = (async (method: string) => {
    if (method === "DOM.resolveNode") return { object: { objectId: "o1" } };
    if (method === "Runtime.callFunctionOn") return { exceptionDetails: { exception: { description } } };
    return {};
  }) as typeof tab.send;
  return tab;
}

describe("CdpTab.pagelib errors (#186)", () => {
  it("NO_ELEMENT from the page -> REF_STALE with a hint", async () => {
    await expect(tabThatThrows("Error: TA_NO_ELEMENT: clickGateInfo needs an element\n    at invoke").pagelib("|main", "clickGateInfo", [], 5)).rejects.toMatchObject({
      code: "REF_STALE",
      hint: expect.stringContaining("page.snapshot"),
    });
  });
  it("other page exceptions keep their message", async () => {
    await expect(tabThatThrows("TypeError: boom\n    at x").pagelib("|main", "info", [], 5)).rejects.toThrow(/^TypeError: boom$/);
  });
});
