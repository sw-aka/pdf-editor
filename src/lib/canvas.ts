/**
 * Canvas helpers that respect the limits of Safari on iPhone and iPad.
 *
 * A canvas with more pixels than the device allows stays empty: no error, just
 * nothing in it when it is read. All canvases together have a limit as well,
 * and Safari frees their memory late unless they are emptied. Without that, the
 * previews of a long document run into it.
 */

/** The limit of older iPhones and iPads: 16.8 million pixels. */
const MAX_AREA = 4096 * 4096;

/** Browsers also limit each side. The lowest limit in use is 16,384 pixels. */
const MAX_SIDE = 16_000;

/** What to multiply a size with so that every device can draw it, at most 1. */
export function scaleWithinLimit(width: number, height: number): number {
  return Math.min(
    1,
    Math.sqrt(MAX_AREA / (width * height)),
    MAX_SIDE / Math.max(width, height)
  );
}

/** The canvas as a PNG data URL, null if it is empty. */
export function readDataUrl(canvas: HTMLCanvasElement): string | null {
  const url = canvas.toDataURL("image/png");
  return url === "data:," ? null : url;
}

/** Read a finished canvas as a PNG data URL and free its memory. */
export function takeDataUrl(canvas: HTMLCanvasElement): string {
  const url = readDataUrl(canvas);
  canvas.width = canvas.height = 0;
  if (!url) throw new Error("the picture is too large for this device");
  return url;
}

/**
 * Draw something `width` x `height` pixels large and read the result. If the
 * device can't do that size, `read` finds nothing and it is done again, as
 * large as every device can.
 */
export async function drawAndRead<T>(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D) => void,
  read: (canvas: HTMLCanvasElement) => T | null | Promise<T | null>
): Promise<T> {
  for (const scale of new Set([1, scaleWithinLimit(width, height)])) {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(width * scale));
    canvas.height = Math.max(1, Math.floor(height * scale));
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not create 2D canvas context");
      ctx.scale(canvas.width / width, canvas.height / height);
      draw(ctx);
      const result = await read(canvas);
      if (result !== null) return result;
    } finally {
      canvas.width = canvas.height = 0;
    }
  }
  throw new Error("the picture is too large for this device");
}
