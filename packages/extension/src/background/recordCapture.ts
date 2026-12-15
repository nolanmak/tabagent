// #171 RD3 adapter: capture a tab's viewport through CDP, paint opaque boxes over every sensitive field in
// the worker (OffscreenCanvas), and encode the result as JPEG. The unmasked picture exists only inside this
// function: it is never stored, logged or sent. Decisions (which fields, box geometry, sizes) are in
// pure/recording.ts and pagelib/recordMask.ts; e2e covers this file.
import { LIVE_LIMITS, RECORDING_LIMITS, type LiveFormat, type NotRecordedReason } from "@tabagent/protocol";
import { authMaskedNodes } from "./auth/mask";
import { CdpDriver, driverFor } from "./driver";
import { coverBoxes, MASK_COLOR, placeholderText, planFrame } from "../pure/recording";
import { livePlaceholderText } from "../pure/liveCapture";
import type { LiveCaptureResult, LiveImage } from "./live";
import type { CaptureResult } from "./recorder";

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function jpeg(canvas: OffscreenCanvas): Promise<string> {
  const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: RECORDING_LIMITS.jpegQuality / 100 });
  return toBase64(await blob.arrayBuffer());
}

/**
 * The masked picture of a tab's viewport on a canvas (masks already painted), or mask-failed. Shared by the
 * recorder (#171) and live view (#218): nothing outside this module ever sees the unmasked capture.
 */
async function maskedCanvas(tabId: number, url: string): Promise<{ canvas: OffscreenCanvas; masks: number; url: string } | { notRecorded: "mask-failed" }> {
  const drv = await driverFor(tabId, url);
  if (!(drv instanceof CdpDriver)) throw new Error("no debugger on this tab");
  const extra = authMaskedNodes(tabId);
  // Read the boxes before and after the capture: a field that moved in between is covered at both places.
  const epoch = drv.navEpoch();
  const before = await drv.recordingMasks(extra);
  if (before.failed) return { notRecorded: "mask-failed" };
  const png = await drv.captureViewport();
  const after = await drv.recordingMasks(extra);
  if (after.failed) return { notRecorded: "mask-failed" };
  // A navigation in between means the picture may show a document neither read covered: drop it.
  if (drv.navEpoch() !== epoch) throw new Error("the page navigated during the capture");
  // A resized viewport would put every box in the wrong place on the image.
  if (before.viewport.w !== after.viewport.w || before.viewport.h !== after.viewport.h) return { notRecorded: "mask-failed" };
  const shownUrl = await drv.currentUrl().catch(() => url);
  const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: "image/png" }));
  try {
    const plan = planFrame({ w: bmp.width, h: bmp.height }, before.viewport, coverBoxes(before.boxes, after.boxes));
    const canvas = new OffscreenCanvas(plan.width, plan.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(bmp, 0, 0, plan.width, plan.height);
    ctx.fillStyle = MASK_COLOR;
    for (const b of plan.boxes) ctx.fillRect(b.x, b.y, b.w, b.h);
    return { canvas, masks: plan.boxes.length, url: shownUrl };
  } finally {
    bmp.close();
  }
}

export async function captureMaskedFrame(tabId: number, url: string): Promise<CaptureResult> {
  const r = await maskedCanvas(tabId, url);
  if ("notRecorded" in r) return r;
  return { data: await jpeg(r.canvas), masks: r.masks, url: r.url };
}

/** live.unmasked: the viewport as it is, for the owner's own live view only (recordings always mask). */
async function plainCanvas(tabId: number, url: string): Promise<{ canvas: OffscreenCanvas; masks: number; url: string }> {
  const drv = await driverFor(tabId, url);
  if (!(drv instanceof CdpDriver)) throw new Error("no debugger on this tab");
  const epoch = drv.navEpoch();
  const png = await drv.captureViewport();
  if (drv.navEpoch() !== epoch) throw new Error("the page navigated during the capture");
  const shownUrl = await drv.currentUrl().catch(() => url);
  const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: "image/png" }));
  try {
    const canvas = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2d context");
    ctx.drawImage(bmp, 0, 0);
    return { canvas, masks: 0, url: shownUrl };
  } finally {
    bmp.close();
  }
}

/** #218 LV2: encode at most LIVE_LIMITS.maxFrameBytes, lowering JPEG quality, then the width; null if it never fits. */
async function encodeCapped(src: OffscreenCanvas, format: LiveFormat): Promise<LiveImage | null> {
  let canvas = src;
  let quality = RECORDING_LIMITS.jpegQuality / 100;
  for (let i = 0; i < 6; i++) {
    const blob = await canvas.convertToBlob(format === "png" ? { type: "image/png" } : { type: "image/jpeg", quality });
    if (blob.size <= LIVE_LIMITS.maxFrameBytes) return { data: toBase64(await blob.arrayBuffer()), w: canvas.width, h: canvas.height };
    if (format === "jpeg" && quality > 0.5) {
      quality = 0.5;
      continue;
    }
    const smaller = new OffscreenCanvas(Math.max(1, Math.round(canvas.width * 0.75)), Math.max(1, Math.round(canvas.height * 0.75)));
    smaller.getContext("2d")!.drawImage(canvas, 0, 0, smaller.width, smaller.height);
    canvas = smaller;
  }
  return null;
}

/** #218 LV1/LV2: a masked live frame in each requested format (JPEG quality 70, at most 1280 px, at most 1.5 MB). */
export async function captureLiveFrame(tabId: number, url: string, formats: LiveFormat[], opts: { unmasked?: boolean } = {}): Promise<LiveCaptureResult> {
  const r = opts.unmasked ? await plainCanvas(tabId, url) : await maskedCanvas(tabId, url);
  if ("notRecorded" in r) return r;
  const frames: Partial<Record<LiveFormat, LiveImage>> = {};
  for (const f of formats) {
    const img = await encodeCapped(r.canvas, f);
    if (img) frames[f] = img;
  }
  return { frames, masks: r.masks, url: r.url };
}

const livePlaceholders = new Map<string, Promise<LiveImage>>();

/** #218 LV6: a grey frame that says the page is not shown live and why (never the page's address). */
export function livePlaceholderFrame(reason: NotRecordedReason, format: LiveFormat): Promise<LiveImage> {
  const key = `${reason}:${format}`;
  let p = livePlaceholders.get(key);
  if (!p) {
    p = (async () => {
      const canvas = new OffscreenCanvas(640, 400);
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#e5e7eb";
      ctx.fillRect(0, 0, 640, 400);
      ctx.fillStyle = "#374151";
      ctx.font = "600 22px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(livePlaceholderText(reason), 320, 200);
      const blob = await canvas.convertToBlob(format === "png" ? { type: "image/png" } : { type: "image/jpeg", quality: RECORDING_LIMITS.jpegQuality / 100 });
      return { data: toBase64(await blob.arrayBuffer()), w: 640, h: 400 };
    })();
    p.catch(() => livePlaceholders.delete(key));
    livePlaceholders.set(key, p);
  }
  return p;
}

const placeholders = new Map<NotRecordedReason, Promise<string>>();

/** A grey frame that says the page was not recorded and why (never the page's address). */
export function placeholderFrame(reason: NotRecordedReason): Promise<string> {
  let p = placeholders.get(reason);
  if (!p) {
    p = (async () => {
      const canvas = new OffscreenCanvas(640, 400);
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#e5e7eb";
      ctx.fillRect(0, 0, 640, 400);
      ctx.fillStyle = "#374151";
      ctx.font = "600 22px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(placeholderText(reason), 320, 200);
      return jpeg(canvas);
    })();
    p.catch(() => placeholders.delete(reason));
    placeholders.set(reason, p);
  }
  return p;
}
