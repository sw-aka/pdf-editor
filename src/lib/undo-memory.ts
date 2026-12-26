/**
 * How much memory the undo steps may hold. A step has references to files and
 * previews, not copies, so what costs memory is what only old steps still have:
 * files of removed documents and previews of an earlier rotation or size.
 * Phones close a tab that needs too much, and the open work is lost with it.
 * Pure, no DOM.
 */

import type { PageItem } from "@/components/SortablePage";
import type { Source } from "./document";

type Step = { sources: Source[]; pages: PageItem[] };

export const MAX_STEPS = 100;
const MAX_BYTES = 200 * 1024 * 1024;
/** These many of the latest steps can be undone without drawing previews again. */
export const STEPS_WITH_PREVIEWS = 10;

function sizeOf(source: Source): number {
  if (source.kind === "pdf") {
    const { bytes, restricted } = source;
    return bytes.length + (restricted && restricted !== bytes ? restricted.length : 0);
  }
  return source.kind === "image" ? source.embedBytes.length : 0;
}

/**
 * The latest of `steps` (oldest first): at most `MAX_STEPS`, and only as many as
 * hold up to `maxBytes` of files that are not `inUse` anyway. The files that the
 * latest of these steps needs always stay, however large they are, so removing
 * all pages by mistake can be undone.
 */
export function stepsWithinLimit<T extends Step>(
  steps: T[],
  inUse: Step[],
  maxBytes = MAX_BYTES
): T[] {
  const held = new Set(inUse.flatMap(({ sources }) => sources.map((s) => s.id)));
  let bytes = 0;
  let first = Math.max(0, steps.length - MAX_STEPS);
  for (let i = steps.length - 1; i >= first; i--) {
    const more = steps[i].sources.filter((s) => !held.has(s.id));
    const added = more.reduce((sum, s) => sum + sizeOf(s), 0);
    if (bytes > 0 && added > 0 && bytes + added > maxBytes) first = i + 1;
    bytes += added;
    more.forEach((s) => held.add(s.id));
  }
  return first === 0 ? steps : steps.slice(first);
}

/** So that steps go on sharing the pages that did not change between them. */
const bare = new WeakMap<PageItem, PageItem>();

/** The pages without their previews, for steps that are rarely undone. */
export function withoutPreviews(pages: PageItem[]): PageItem[] {
  return pages.map((page) => {
    if (!page.baseThumbnail) return page;
    let copy = bare.get(page);
    if (!copy) {
      copy = {
        ...page,
        baseThumbnail: "",
        displayThumbnail: "",
        thumbnailWidth: 0,
        baked: undefined,
      };
      bare.set(page, copy);
      bare.set(copy, copy);
    }
    return copy;
  });
}

/**
 * Give pages without a preview the one on screen. `usePageThumbnails` then only
 * has to turn it or draw the edits, and nothing disappears meanwhile.
 */
export function withPreviewsOf(pages: PageItem[], shown: PageItem[]): PageItem[] {
  const shownById = new Map(shown.map((p) => [p.id, p]));
  return pages.map((page) => {
    const other = shownById.get(page.id);
    if (page.baseThumbnail || !other?.baseThumbnail) return page;
    const { baseThumbnail, displayThumbnail, thumbnailWidth, baked } = other;
    return { ...page, baseThumbnail, displayThumbnail, thumbnailWidth, baked };
  });
}
