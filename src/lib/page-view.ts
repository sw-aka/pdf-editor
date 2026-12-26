/**
 * Which part of the page the zoomed page editor shows. Pure, no DOM.
 *
 * The page is centred in its container, scaled by `zoom` around its middle
 * and then shifted by the pan (px). `page` is its size at 100%.
 */

import type { NormPoint, NormRect } from "./annotations";

export type PageView = { zoom: number; panX: number; panY: number };
type Size = { w: number; h: number };

/** Pan is clamped so the page can never be flung fully out of view. */
export function clampPan(pan: number, side: number, zoom: number): number {
  const limit = ((zoom - 1) * side) / 2;
  return Math.min(limit, Math.max(-limit, pan));
}

/** The part of the page that is on the screen, in display space. */
export function visiblePart(
  view: PageView,
  page: Size,
  container: Size
): NormRect {
  const range = (pan: number, side: number, room: number) => {
    const at = (px: number) =>
      Math.min(1, Math.max(0, 0.5 + (px - pan) / (side * view.zoom)));
    return [at(-room / 2), at(room / 2)];
  };
  const [x0, x1] = range(view.panX, page.w, container.w);
  const [y0, y1] = range(view.panY, page.h, container.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** The view, moved only as far as needed to have `p` in the middle part. */
export function viewShowing(
  p: NormPoint,
  view: PageView,
  page: Size,
  container: Size
): PageView {
  const part = visiblePart(view, page, container);
  const shift = (at: number, start: number, length: number) => {
    const edge = length * 0.1;
    if (at < start + edge) return at - (start + edge);
    if (at > start + length - edge) return at - (start + length - edge);
    return 0;
  };
  const dx = shift(p.x, part.x, part.w);
  const dy = shift(p.y, part.y, part.h);
  const { zoom } = view;
  const panX = clampPan(view.panX - dx * page.w * zoom, page.w, zoom);
  const panY = clampPan(view.panY - dy * page.h * zoom, page.h, zoom);
  // The same object when nothing changes, so that nothing is drawn again.
  return panX === view.panX && panY === view.panY ? view : { zoom, panX, panY };
}
