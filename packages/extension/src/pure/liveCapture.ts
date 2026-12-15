// #218 live view outside the browser, extension side (docs/specs/live-view.md LV1, LV6): which pages are never
// shown live, which tab a session's live view shows, and the placeholder wording. Plain data in, plain data out;
// background/live.ts runs the loop and recordCapture.ts does the masked capture.
import type { NotRecordedReason } from "@tabagent/protocol";
import { isDenylisted, isHardDenied, isVaultDenied } from "../background/policy";

/**
 * LV6 (S4): why a page is shown as a placeholder instead of live: browser pages and the Web Store, password
 * managers and Google account pages, the user's denylist, and Gmail unless both "Allow agents in Gmail" and
 * `live.allowGmail` are on.
 */
export function liveHiddenReason(url: string, denylist: string[], o: { gmail: boolean }): NotRecordedReason | null {
  if (isHardDenied(url)) return "hard-denied";
  if (isVaultDenied(url, { allowGmail: o.gmail })) return "vault";
  if (isDenylisted(url, denylist)) return "denylisted";
  return null;
}

/** LV1: the tab a session's live view shows: the tab it last acted on while that is still its tab, else its active tab. */
export function liveTargetTab(s: { tabIds: number[]; active?: number } | undefined, lastActed?: number): number | undefined {
  if (!s || !s.tabIds.length) return undefined;
  if (lastActed != null && s.tabIds.includes(lastActed)) return lastActed;
  if (s.active != null && s.tabIds.includes(s.active)) return s.active;
  return s.tabIds[s.tabIds.length - 1];
}

/** Text on a live placeholder frame. The page itself is never named. */
export function livePlaceholderText(reason: NotRecordedReason): string {
  switch (reason) {
    case "hard-denied":
      return "Not shown live: browser or extension page";
    case "vault":
      return "Not shown live: passwords, account or mail";
    case "denylisted":
      return "Not shown live: site on your denylist";
    case "mask-failed":
      return "Not shown live: fields could not be masked";
  }
}

/** p50 / p95 / max of capture times in ms (LOT2), over the samples kept. */
export function captureStats(samples: number[]): { n: number; p50: number; p95: number; max: number } {
  if (!samples.length) return { n: 0, p50: 0, p95: 0, max: 0 };
  const s = [...samples].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)];
  return { n: s.length, p50: at(0.5), p95: at(0.95), max: s[s.length - 1] };
}
