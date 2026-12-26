/** Changing the order of pages, and saying so. Pure, no DOM. */

type WithId = { id: string };

/**
 * Move the pages in `ids` together, in their current order, to where the page
 * `overId` is. Like dragging a single page: moving down puts them behind it,
 * moving up puts them in front of it.
 */
export function movePagesOver<T extends WithId>(
  pages: T[],
  ids: ReadonlySet<string>,
  activeId: string,
  overId: string
): T[] {
  const from = pages.findIndex((p) => p.id === activeId);
  const over = pages.findIndex((p) => p.id === overId);
  if (from === -1 || over === -1 || from === over) return pages;
  const isInFront = (i: number) => (from < over ? i <= over : i < over);
  const moving = pages.filter((p) => ids.has(p.id));
  const before = pages.filter((p, i) => !ids.has(p.id) && isInFront(i));
  const after = pages.filter((p, i) => !ids.has(p.id) && !isInFront(i));
  return [...before, ...moving, ...after];
}

/** Move the pages in `ids` so that the first of them becomes page `position`. */
export function movePagesTo<T extends WithId>(
  pages: T[],
  ids: ReadonlySet<string>,
  position: number
): T[] {
  const moving = pages.filter((p) => ids.has(p.id));
  const others = pages.filter((p) => !ids.has(p.id));
  const at = Math.max(0, Math.min(others.length, position - 1));
  return [...others.slice(0, at), ...moving, ...others.slice(at)];
}

/** Reverse the pages in `ids`. They share out the places they already have. */
export function reversePages<T extends WithId>(
  pages: T[],
  ids: ReadonlySet<string>
): T[] {
  const chosen = pages.filter((p) => ids.has(p.id));
  return pages.map((p) => (ids.has(p.id) ? chosen.pop()! : p));
}

/** The ids from one page to another, whichever comes first. */
export function pageRange<T extends WithId>(
  pages: T[],
  from: string,
  to: string
): string[] | null {
  const a = pages.findIndex((p) => p.id === from);
  const b = pages.findIndex((p) => p.id === to);
  if (a === -1 || b === -1) return null;
  return pages.slice(Math.min(a, b), Math.max(a, b) + 1).map((p) => p.id);
}

export const pagesText = (count: number) =>
  count === 1 ? "1 page" : `${count} pages`;

/** Where the pages in `ids`, which are next to each other, are now. */
export function movedMessage<T extends WithId>(
  pages: T[],
  ids: ReadonlySet<string>
): string {
  const first = pages.findIndex((p) => ids.has(p.id)) + 1;
  if (ids.size === 1) return `Moved to page ${first}.`;
  return `Moved ${pagesText(ids.size)} to pages ${first} to ${first + ids.size - 1}.`;
}

export function rotatedMessage(
  count: number,
  delta: 90 | -90,
  mode: "page" | "content"
): string {
  const what = mode === "page" ? "Rotated" : "Rotated the content of";
  return `${what} ${pagesText(count)} ${delta > 0 ? "right" : "left"}.`;
}
