/** Where new pages go in the document, now and in its original order. Pure, no DOM. */

type WithId = { id: string };

/** Next to a page. It stays right when pages move while files load. */
export type Place = { id: string; side: "before" | "after" };

/**
 * `place`, then the places next to the other pages, nearest first: one of them
 * takes over when the page of `place` is deleted before the new pages arrive.
 */
export function placesAround(pages: WithId[], place: Place): Place[] {
  const page = pages.findIndex((p) => p.id === place.id);
  if (page === -1) return [];
  const gap = place.side === "after" ? page + 1 : page;
  const before = pages.slice(0, gap).reverse().map(({ id }): Place => ({ id, side: "after" }));
  const after = pages.slice(gap).map(({ id }): Place => ({ id, side: "before" }));
  return place.side === "after" ? [...before, ...after] : [place, ...before, ...after.slice(1)];
}

/** Index at the first of `places` whose page is there, otherwise the end. */
export function placeIndex(pages: WithId[], places: Place[]): number {
  for (const { id, side } of places) {
    const page = pages.findIndex((p) => p.id === id);
    if (page !== -1) return side === "after" ? page + 1 : page;
  }
  return pages.length;
}

export function insertPages<T extends WithId>(pages: T[], added: T[], places: Place[]): T[] {
  const at = placeIndex(pages, places);
  return [...pages.slice(0, at), ...added, ...pages.slice(at)];
}

/** `pages` in the order of `original`, which has every page that was ever added. */
export function originalOrder<T extends WithId>(pages: T[], original: WithId[]): T[] {
  const indexById = new Map(original.map(({ id }, i) => [id, i]));
  const index = ({ id }: T) => indexById.get(id) ?? original.length;
  return [...pages].sort((a, b) => index(a) - index(b));
}

type Box = { left: number; right: number; top: number; bottom: number };
export type Edge = "left" | "right" | "top" | "bottom";

/** The line beside an outer card is drawn a little outside the grid (`DROP_MARK_PLACE`). */
const OUTSIDE_REACH = 16;

export const isOnGrid = (grid: Box, x: number, y: number) =>
  Math.max(grid.left - x, x - grid.right, grid.top - y, y - grid.bottom) <= OUTSIDE_REACH;

/** How far into a card, in pixels, a point still counts as beside it. */
const MAX_REACH = 40;

/**
 * The gap of the grid that a point is in or close to, as an edge of the nearest
 * card. Null in the middle of a card: whoever drops a file just anywhere wants
 * it at the end, not inside another file. `boxes` are in page order.
 */
export function nearestEdge(boxes: Box[], x: number, y: number): { index: number; edge: Edge } | null {
  const distance = (from: number, to: number, at: number) => Math.max(from - at, at - to, 0);
  let nearest = { index: -1, dx: Infinity, dy: Infinity };
  boxes.forEach((box, index) => {
    const dx = distance(box.left, box.right, x);
    const dy = distance(box.top, box.bottom, y);
    // The row counts first. All cards of a row are equally high.
    if (dy < nearest.dy || (dy === nearest.dy && dx < nearest.dx)) nearest = { index, dx, dy };
  });
  const { index } = nearest;
  if (index === -1) return null;
  const { left, right, top, bottom } = boxes[index];
  const isOneColumn = boxes.length > 1 && boxes[1].top >= boxes[0].bottom;
  const [from, to, at] = isOneColumn ? [top, bottom, y] : [left, right, x];
  const reach = Math.min(MAX_REACH, (to - from) / 4);
  if (at < from + reach) return { index, edge: isOneColumn ? "top" : "left" };
  if (at > to - reach) return { index, edge: isOneColumn ? "bottom" : "right" };
  return null;
}
