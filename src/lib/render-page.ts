import type { PDFPageProxy } from "pdfjs-dist";
import { scaleWithinLimit } from "./canvas";
import { nextTask } from "./next-task";
import type { openPdf } from "./pdfjs";

export type OpenPdf = Awaited<ReturnType<typeof openPdf>>;

/** pdf.js takes over the memory it is given, so it must get a copy. */
export function copyBytesForPdfjs(data: Uint8Array): Uint8Array {
  return data.slice();
}

/** Longer than a frame takes on a busy page. */
const FRAME_TIMEOUT_MS = 250;

/** Like `requestAnimationFrame`, but `draw` also runs if no frame comes. */
function frameOrTask(
  requestFrame: typeof requestAnimationFrame,
  draw: FrameRequestCallback
): number {
  let isDone = false;
  const run = () => {
    if (isDone) return;
    isDone = true;
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", drawIfHidden);
    draw(performance.now());
  };
  const drawIfHidden = () => {
    if (document.hidden) void nextTask().then(run);
  };
  const frame = requestFrame.call(window, run);
  const timer = setTimeout(run, FRAME_TIMEOUT_MS);
  document.addEventListener("visibilitychange", drawIfHidden);
  drawIfHidden();
  return frame;
}

/**
 * Draw a page, also in a hidden tab. pdf.js draws in short steps and waits for
 * an animation frame before each one, which keeps the app usable meanwhile. But
 * hidden tabs get no frames, so loading and downloads would stand still until
 * the user comes back. The intent "print" doesn't wait, but it shows other
 * layers and draws a page in one go.
 *
 * pdf.js has no setting for this. It asks for the frame while `next` runs, so
 * the replacement is only there for that moment.
 */
export function drawPdfPage(
  page: PDFPageProxy,
  params: Parameters<PDFPageProxy["render"]>[0]
): Promise<void> {
  const task = page.render(params);
  task.onContinue = (next: () => void) => {
    const original = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = (draw) => frameOrTask(original, draw);
    try {
      next();
    } finally {
      globalThis.requestAnimationFrame = original;
    }
  };
  return task.promise;
}

/**
 * Draw a page the way the file shows it, `width` pixels wide. Long pages get
 * narrower: phones show nothing at all when a canvas is too large.
 */
export async function renderPdfPage(
  doc: OpenPdf,
  pageIndex: number,
  width: number
): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(pageIndex + 1);
  const size = page.getViewport({ scale: 1 });
  const height = (width / size.width) * size.height;
  const scale = (width / size.width) * scaleWithinLimit(width, height);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  await drawPdfPage(page, { canvas, canvasContext: ctx, viewport });
  page.cleanup();
  return canvas;
}
