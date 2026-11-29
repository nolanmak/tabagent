// #171 RD3 adapter: capture a tab's viewport through CDP, paint opaque boxes over every sensitive field in
// the worker (OffscreenCanvas), and encode the result as JPEG. The unmasked picture exists only inside this
// function: it is never stored, logged or sent. Decisions (which fields, box geometry, sizes) are in
// pure/recording.ts and pagelib/recordMask.ts; e2e covers this file.
import { RECORDING_LIMITS, type NotRecordedReason } from "@tabagent/protocol";
import { authMaskedNodes } from "./auth/mask";
import { CdpDriver, driverFor } from "./driver";
import { coverBoxes, MASK_COLOR, placeholderText, planFrame } from "../pure/recording";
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

export async function captureMaskedFrame(tabId: number, url: string): Promise<CaptureResult> {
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
    return { data: await jpeg(canvas), masks: plan.boxes.length, url: shownUrl };
  } finally {
    bmp.close();
  }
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
