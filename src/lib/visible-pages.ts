/**
 * Which page cards are on screen, so that their previews are made first.
 */

const visibleIds = new Set<string>();
const idByElement = new WeakMap<Element, string>();
let observer: IntersectionObserver | null = null;

export function isPageVisible(id: string): boolean {
  return visibleIds.has(id);
}

/** Watch a card until the returned function is called. */
export function watchPageVisibility(element: Element, id: string): () => void {
  observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const pageId = idByElement.get(target);
      if (!pageId) continue;
      if (isIntersecting) visibleIds.add(pageId);
      else visibleIds.delete(pageId);
    }
  });
  idByElement.set(element, id);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    idByElement.delete(element);
    visibleIds.delete(id);
  };
}
