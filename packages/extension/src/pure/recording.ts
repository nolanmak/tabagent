// #171 Session recording, extension side (docs/specs/session-replay.md RD2, RD3, RD5): who records, which
// pages are never recorded, the per-tab frame rate cap, and how mask boxes map onto the captured image.
// Plain data in, plain data out; recorder.ts and recordCapture.ts do the effects.
import { RECORDING_LIMITS, type NotRecordedReason, type RecordMode } from "@tabagent/protocol";
import { isDenylisted, isHardDenied, isVaultDenied, type VaultOpts } from "../background/policy";

export type RecordSource = "session" | "setting" | "config";

/**
 * RD2/RD12: a session records when the user switched it on in its Sessions row, or (unless they switched
 * it off there) when "Record agent sessions" is on or the bridge config says replay.record always.
 */
export function recordingWanted(i: { override?: boolean; global: boolean; bridge: RecordMode }): { on: boolean; source?: RecordSource } {
  if (i.override === true) return { on: true, source: "session" };
  if (i.override === false) return { on: false };
  if (i.global) return { on: true, source: "setting" };
  if (i.bridge === "always") return { on: true, source: "config" };
  return { on: false };
}

/**
 * RD3: pages that are never recorded get a placeholder frame instead: the hard-denied pages (browser and
 * extension pages, the Web Store), the vault and mailbox hosts, and the user's denylist.
 */
export function notRecordedReason(url: string, denylist: string[], vault?: VaultOpts): NotRecordedReason | null {
  if (isHardDenied(url)) return "hard-denied";
  if (isVaultDenied(url, vault)) return "vault";
  if (isDenylisted(url, denylist)) return "denylisted";
  return null;
}

/** RD5: at most RECORDING_LIMITS.framesPerSecond captures per tab. */
export class FrameRate {
  private last = new Map<number, number>();
  constructor(private minGapMs = 1000 / RECORDING_LIMITS.framesPerSecond) {}

  /** True (and the slot is taken) when a frame may be captured for `tabId` at `now`. */
  take(tabId: number, now: number): boolean {
    const prev = this.last.get(tabId);
    if (prev !== undefined && now - prev < this.minGapMs) return false;
    this.last.set(tabId, now);
    return true;
  }

  forget(tabId: number) {
    this.last.delete(tabId);
  }
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Mask boxes read before and after the capture. A field that moved between the two reads may have been
 * anywhere in between, so each box is joined with its partner into one covering box; unmatched boxes are
 * kept as they are. Pairing is by index (both reads list the same elements in document order) and only
 * when the counts agree; otherwise both lists are kept whole.
 */
export function coverBoxes(before: Box[], after: Box[]): Box[] {
  if (before.length !== after.length) return [...before, ...after];
  return before.map((a, i) => {
    const b = after[i];
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
  });
}

export interface FramePlan {
  /** Output JPEG size in pixels (the longer side at most maxPx). */
  width: number;
  height: number;
  /** Mask rectangles in output pixels, padded and clipped to the image. */
  boxes: Box[];
}

/** Padding around each mask, in CSS px, so anti-aliased edges and focus rings never peek out. */
export const MASK_PAD = 3;

/**
 * Map mask boxes (top-level viewport CSS px) onto a captured image of `img` pixels showing a `css`-sized
 * viewport, scaled down so the longer side is at most `maxPx`. Boxes fully outside the image are dropped.
 */
export function planFrame(img: { w: number; h: number }, css: { w: number; h: number }, boxes: Box[], maxPx: number = RECORDING_LIMITS.maxFramePx): FramePlan {
  const down = Math.min(1, maxPx / Math.max(img.w, img.h, 1));
  const width = Math.max(1, Math.round(img.w * down));
  const height = Math.max(1, Math.round(img.h * down));
  const sx = (img.w / Math.max(css.w, 1)) * down;
  const sy = (img.h / Math.max(css.h, 1)) * down;
  const out: Box[] = [];
  for (const b of boxes) {
    if (!(b.w > 0 && b.h > 0)) continue;
    const x0 = Math.max(0, Math.floor((b.x - MASK_PAD) * sx));
    const y0 = Math.max(0, Math.floor((b.y - MASK_PAD) * sy));
    const x1 = Math.min(width, Math.ceil((b.x + b.w + MASK_PAD) * sx));
    const y1 = Math.min(height, Math.ceil((b.y + b.h + MASK_PAD) * sy));
    if (x1 <= x0 || y1 <= y0) continue;
    out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  return { width, height, boxes: out };
}

/** The opaque mask colour painted over sensitive fields (also asserted by the e2e pixel test). */
export const MASK_RGB = [17, 24, 39] as const;
export const MASK_COLOR = `rgb(${MASK_RGB.join(", ")})`;

/** Text on a "not recorded" placeholder frame. The page itself is never named. */
export function placeholderText(reason: NotRecordedReason): string {
  switch (reason) {
    case "hard-denied":
      return "Not recorded: browser or extension page";
    case "vault":
      return "Not recorded: passwords or mail";
    case "denylisted":
      return "Not recorded: site on your denylist";
    case "mask-failed":
      return "Not recorded: sensitive fields could not be masked";
  }
}

/**
 * #207: how long a recording capture may go unanswered before it is nudged and asked again. Under memory
 * pressure on Linux, Page.captureScreenshot of a tab that is not on screen now and then never answers,
 * while a second request after a nudge answers at once. Twice this stays under RECORD_CAPTURE_MS.
 */
export const CAPTURE_NUDGE_MS = 1_000;

/**
 * #207: run `capture`; when it has not settled after `nudgeMs`, run `nudge` (its failure is ignored) and
 * `capture` once more. The first request to answer wins; it rejects only when both requests fail (with the
 * first one's error). A capture that fails before the delay rejects at once. Chrome-free: the driver passes
 * the CDP calls, and the recorder's frame budget still bounds the whole thing.
 */
export async function captureWithNudge<T>(capture: () => Promise<T>, nudge: () => Promise<void>, wait: (ms: number) => Promise<void>, nudgeMs = CAPTURE_NUDGE_MS): Promise<T> {
  const LATE = Symbol("late");
  const first = capture();
  first.catch(() => {});
  const quick = await Promise.race([first, wait(nudgeMs).then(() => LATE)]);
  if (quick !== LATE) return quick as T;
  await nudge().catch(() => {});
  const second = capture();
  second.catch(() => {});
  try {
    return await Promise.any([first, second]);
  } catch (e) {
    throw (e as AggregateError).errors?.[0] ?? e;
  }
}
