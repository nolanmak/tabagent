// Chrome refuses chrome.debugger.attach on a tab that holds another extension's frame
// (a password manager's inline menu, a shopping extension's sidebar). That is Chrome's
// security rule, not a restricted page, so it gets its own error code and an honest hint.
import { TabAgentError } from "@tabagent/protocol";

/**
 * Chrome's attach error for a tab with another extension's frame in it. Chrome's text is the
 * only signal at attach time, so this is the one place that recognises it.
 */
export function isForeignExtensionFrameError(message: string): boolean {
  return /chrome-extension:\/\/ URL of different extension/i.test(message);
}

/** Ids of other extensions whose pages are framed in the tab, in frame order, once each. */
export function foreignExtensionIds(frames: { url?: string }[], selfId: string | undefined): string[] {
  const ids: string[] = [];
  for (const f of frames) {
    const m = /^chrome-extension:\/\/([^/?#]+)/i.exec(f.url ?? "");
    if (m && m[1] !== selfId && !ids.includes(m[1])) ids.push(m[1]);
  }
  return ids;
}

/** Frame urls without the debugger (webNavigation, already granted). Empty when unreadable. */
async function frameUrls(tabId: number): Promise<{ url?: string }[]> {
  try {
    return (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  } catch {
    return [];
  }
}

/** The extension's name, only if chrome.management.get is available to TabAgent (it asks for no permission). */
async function extensionName(id: string): Promise<string | undefined> {
  const get = (globalThis as { chrome?: { management?: { get?: (id: string) => Promise<{ name?: string }> } } }).chrome?.management?.get;
  if (typeof get !== "function") return undefined;
  try {
    return (await get(id))?.name || undefined;
  } catch {
    return undefined;
  }
}

export const FOREIGN_FRAME_HINT =
  "Retry in a new tab (tabs action=new, then nav.goto; nav.goto does this once by itself), or disable that extension on this site (chrome://extensions > the extension > Site access).";

/** FOREIGN_EXTENSION_FRAME naming the extension(s) found in the tab's frame tree. */
export async function foreignFrameError(tabId: number, chromeMessage: string): Promise<TabAgentError> {
  const ids = foreignExtensionIds(await frameUrls(tabId), chrome.runtime?.id);
  const named = await Promise.all(ids.map(async (id) => ((n) => (n ? `${id}, ${n}` : id))(await extensionName(id))));
  const who = named.length ? `another extension (${named.join("; ")})` : "another extension";
  return new TabAgentError(
    "FOREIGN_EXTENSION_FRAME",
    `Cannot debug this tab: ${who} has a frame in this tab, so Chrome blocks debugging it (${chromeMessage}).`,
    FOREIGN_FRAME_HINT,
  );
}
