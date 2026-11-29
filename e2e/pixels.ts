// Decode an image in a page (no Node image dependency) and read pixels from it, for pixel tests on
// screenshots and recorded frames.
import type { Page } from "@playwright/test";

/** [r, g, b, a] at (x, y) of the image at `src` (a data: URL). */
export async function pixelAt(page: Page, src: string, x: number, y: number): Promise<number[]> {
  return (await imageProbe(page, src, [[x, y]])).pixels[0];
}

/** The image's size and the pixels at `points`. */
export async function imageProbe(page: Page, src: string, points: [number, number][]): Promise<{ width: number; height: number; pixels: number[][] }> {
  return page.evaluate(
    async ([s, pts]) => {
      const img = new Image();
      img.src = s;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return { width: c.width, height: c.height, pixels: pts.map(([x, y]) => Array.from(ctx.getImageData(x, y, 1, 1).data)) };
    },
    [src, points] as const,
  );
}

/** True when every channel of `px` is within `tol` of `want`. */
export function near(px: number[], want: readonly [number, number, number], tol = 24): boolean {
  return Math.abs(px[0] - want[0]) <= tol && Math.abs(px[1] - want[1]) <= tol && Math.abs(px[2] - want[2]) <= tol;
}
