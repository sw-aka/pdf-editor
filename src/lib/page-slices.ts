/** Where to cut a long column of content into pages. Pure, no DOM. */

/** A vertical stretch, in CSS pixels. */
export type Span = { top: number; bottom: number };

/** Neighbouring lines may touch or overlap by this much. */
const TOLERANCE_PX = 1;

/**
 * Split content into page-sized slices that don't cut through any of
 * `boxes` (lines, pictures, table rows). A box taller than a page is cut
 * where the page ends, but the smaller boxes inside it still stay whole.
 *
 * `breaks` are positions where a new page must start. Two in a row give an
 * empty page, returned as a slice without height.
 */
export function pageSlices(
  boxes: Span[],
  breaks: number[],
  contentTop: number,
  pageHeight: number
): Span[] {
  const whole = boxes.filter((b) => b.bottom - b.top <= pageHeight);
  const starts = [contentTop, ...breaks].sort((a, b) => a - b);
  return starts.flatMap((from, i) => {
    const to = starts[i + 1] ?? Infinity;
    const end = boxes.reduce(
      (max, b) => (b.top >= from && b.top < to ? Math.max(max, b.bottom) : max),
      from
    );
    const slices: Span[] = [];
    let top = from;
    do {
      const bottom =
        end <= top + pageHeight ? end : findCut(whole, top, top + pageHeight);
      slices.push({ top, bottom });
      top = bottom;
    } while (top < end);
    return slices;
  });
}

/** The lowest position in (top, limit] that no box lies across. */
function findCut(boxes: Span[], top: number, limit: number): number {
  let cut = limit;
  for (;;) {
    const crossed = boxes.filter(
      (b) => b.top < cut - TOLERANCE_PX && b.bottom > cut + TOLERANCE_PX
    );
    if (crossed.length === 0) break;
    cut = crossed.reduce((min, b) => Math.min(min, b.top), cut);
    if (cut <= top) return limit;
  }
  if (cut === limit) return limit;
  // Cut in the middle of the gap, so that accents and tails stay whole.
  const above = boxes.reduce(
    (max, b) => (b.top < cut ? Math.max(max, b.bottom) : max),
    top
  );
  return above < cut ? (above + cut) / 2 : cut;
}
