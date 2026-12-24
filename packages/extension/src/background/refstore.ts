// Adapter: the shared ref table (D22, in the core package) and diff baselines (D24)
// for this service worker. Neither survives a worker restart (D11), so old refs
// come back REF_STALE.
import { Baselines } from "./diff";
import { refTable } from "@nolmak/tabagent-core/refTable";

export { refTable };

export const baselines = new Baselines();

/** Forget everything about a tab (closed, left the session). */
export function forgetTab(tabId: number) {
  refTable.dropTab(tabId);
  baselines.clearTab(tabId);
}

try {
  chrome.tabs.onRemoved.addListener((tabId) => forgetTab(tabId));
} catch {
  /* not in an extension context (unit tests) */
}
