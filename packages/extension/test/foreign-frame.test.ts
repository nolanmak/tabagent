// A tab with another extension's frame in it cannot be debugged (Chrome refuses the attach).
// TabAgent says so with FOREIGN_EXTENSION_FRAME instead of the restricted-page hint.
import { afterEach, describe, expect, it, vi } from "vitest";
import { TabAgentError } from "@tabagent/protocol";

vi.mock("../src/background/capture", () => ({ onCdpEvent: () => {}, setDialogSender: () => {}, tabState: () => ({ dialogs: { current: () => null, onClosed: () => {} } }) }));
const ev = { addListener: () => {} };
const g = globalThis as any;
g.chrome ??= {};
g.chrome.debugger ??= { onEvent: ev, onDetach: ev };
g.chrome.runtime ??= { id: "selfext" };

const { isForeignExtensionFrameError, foreignExtensionIds, foreignFrameError } = await import("@nolmak/tabagent-core/foreignFrame");
const { CdpTab } = await import("../src/background/cdp");

/** Chrome's own text when attaching to a tab that holds another extension's frame. */
const CHROME_MSG = "Cannot access a chrome-extension:// URL of different extension";

function frames(urls: string[]) {
  g.chrome.webNavigation = { getAllFrames: async () => urls.map((url, i) => ({ frameId: i, parentFrameId: i ? 0 : -1, url })) };
}

afterEach(() => {
  delete g.chrome.webNavigation;
  delete g.chrome.management;
  g.chrome.runtime = { id: "selfext" };
});

describe("isForeignExtensionFrameError", () => {
  it("matches Chrome's attach error for another extension's frame", () => {
    expect(isForeignExtensionFrameError(CHROME_MSG)).toBe(true);
    expect(isForeignExtensionFrameError(`Error: ${CHROME_MSG}.`)).toBe(true);
  });
  it("does not match restricted pages or other attach failures", () => {
    expect(isForeignExtensionFrameError("Cannot access a chrome:// URL")).toBe(false);
    expect(isForeignExtensionFrameError("Cannot access contents of the page. Extension manifest must request permission to access the respective host.")).toBe(false);
    expect(isForeignExtensionFrameError("Cannot attach to this target.")).toBe(false);
    expect(isForeignExtensionFrameError("Another debugger is already attached to the tab with id: 4.")).toBe(false);
    expect(isForeignExtensionFrameError("")).toBe(false);
  });
});

describe("foreignExtensionIds", () => {
  it("lists other extensions' ids from frame urls, once each, never TabAgent's own", () => {
    expect(
      foreignExtensionIds(
        [
          { url: "https://www.safeway.com/" },
          { url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/inline/menu.html" },
          { url: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/other.html" },
          { url: "chrome-extension://selfext/overlay.html" },
          { url: "chrome-extension://qrstuvwxyzabcdefqrstuvwxyzabcdef/x" },
          { url: "about:blank" },
        ],
        "selfext",
      ),
    ).toEqual(["abcdefghijklmnopabcdefghijklmnop", "qrstuvwxyzabcdefqrstuvwxyzabcdef"]);
  });
  it("is empty when no frame belongs to another extension", () => {
    expect(foreignExtensionIds([{ url: "https://a.test/" }, { url: "chrome-extension://selfext/x" }], "selfext")).toEqual([]);
  });
});

describe("foreignFrameError", () => {
  it("names the extension id from the frame tree (webNavigation, no debugger needed) and says what to do", async () => {
    frames(["https://www.safeway.com/", "chrome-extension://pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw/inline.html"]);
    const e = await foreignFrameError(7, CHROME_MSG);
    expect(e).toBeInstanceOf(TabAgentError);
    expect(e.code).toBe("FOREIGN_EXTENSION_FRAME");
    expect(e.message).toContain("pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw");
    expect(e.message).toMatch(/another extension .* has a frame in this tab/i);
    expect(e.message).toMatch(/Chrome blocks debugging it/);
    expect(e.hint).toMatch(/new tab/i);
    expect(e.hint).toMatch(/disable that extension on this site/i);
    expect(e.hint).not.toMatch(/Restricted pages/);
  });

  it("adds the extension's name only when chrome.management.get is available (no new permission)", async () => {
    frames(["https://a.test/", "chrome-extension://pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw/inline.html"]);
    g.chrome.management = { get: vi.fn(async (id: string) => ({ id, name: "Password Keeper" })) };
    const e = await foreignFrameError(7, CHROME_MSG);
    expect(e.message).toContain("pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw, Password Keeper");
  });

  it("leaves the name out when chrome.management cannot look it up", async () => {
    frames(["https://a.test/", "chrome-extension://pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw/inline.html"]);
    g.chrome.management = { getSelf: async () => ({}) }; // what an extension without the permission sees
    const e = await foreignFrameError(7, CHROME_MSG);
    expect(e.message).toContain("(pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw)");
    g.chrome.management = { get: async () => Promise.reject(new Error("no permission")) };
    expect((await foreignFrameError(7, CHROME_MSG)).message).toContain("(pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw)");
  });

  it("still returns the distinct code when the frame tree cannot be read or shows no extension frame", async () => {
    g.chrome.webNavigation = { getAllFrames: async () => Promise.reject(new Error("No tab with id")) };
    const a = await foreignFrameError(7, CHROME_MSG);
    expect(a.code).toBe("FOREIGN_EXTENSION_FRAME");
    expect(a.message).toMatch(/another extension has a frame in this tab/i);
    frames(["https://a.test/"]); // the frame may be gone already (or inside a frame webNavigation cannot see)
    const b = await foreignFrameError(7, CHROME_MSG);
    expect(b.code).toBe("FOREIGN_EXTENSION_FRAME");
  });
});

describe("CdpTab attach", () => {
  function tabWhoseAttachFails(msg: string) {
    g.chrome.debugger.attach = vi.fn(async () => {
      throw new Error(msg);
    });
    g.chrome.debugger.detach = vi.fn(async () => {});
    return new CdpTab(7);
  }

  it("another extension's frame -> FOREIGN_EXTENSION_FRAME, not the restricted-page hint", async () => {
    frames(["https://www.safeway.com/", "chrome-extension://pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw/inline.html"]);
    const err = await tabWhoseAttachFails(CHROME_MSG).ensure().catch((e) => e);
    expect(err).toBeInstanceOf(TabAgentError);
    expect(err.code).toBe("FOREIGN_EXTENSION_FRAME");
    expect(err.message).toContain("pwmgrpwmgrpwmgrpwmgrpwmgrpwmgrpw");
    expect(err.hint ?? "").not.toMatch(/Restricted pages/);
  });

  it("a restricted page keeps PERMISSION_DENIED with the restricted-page hint", async () => {
    const err = await tabWhoseAttachFails("Cannot access a chrome:// URL").ensure().catch((e) => e);
    expect(err.code).toBe("PERMISSION_DENIED");
    expect(err.hint).toMatch(/Restricted pages/);
  });
});
