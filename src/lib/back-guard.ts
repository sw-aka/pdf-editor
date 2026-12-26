/**
 * Makes the browser's back button close what is open instead of leaving the
 * site with all pages. Not for the native apps, which have no such button or
 * ask `closeTopLayer` themselves.
 *
 * While there are pages, some entries with the same address lie on top of the
 * browser's history. Going back takes one away and closes the top layer. If
 * nothing is open, it goes on until the site is left.
 *
 * - Browsers skip entries that were made without a user action, so they are
 *   only made in a click.
 * - "Done" and other buttons don't touch the history. `history.back()` takes
 *   effect later and could close what was opened in the meantime. The entries
 *   stay and are used again.
 * - Next.js must not see these steps: it has nothing to do for the same address.
 */

import { closeTopLayer } from "./open-layers";

const KEY = "pdfEditorGuard";

/** A dialog over the page editor, the page editor, and the question. */
const GUARDS = 3;

const levelOf = (state: unknown) =>
  Number((state as Record<string, unknown> | null)?.[KEY] ?? 0) || 0;

/** Returns what ends it. */
export function startBackGuard(options: {
  hasPages: () => boolean;
  isUnsaved: () => boolean;
  /** Tells the user what they would lose. Only where the browser never asks. */
  ask?: () => void;
}): () => void {
  let level = levelOf(history.state);
  let hasAsked = false;

  const onClick = () => {
    hasAsked = false;
    if (!options.hasPages()) return;
    // The browser would scroll to where the page was when the entry was made.
    history.scrollRestoration = "manual";
    // Without an address, or Next.js would take part.
    while (level < GUARDS) history.pushState({ [KEY]: ++level }, "");
  };

  const onPopState = (e: PopStateEvent) => {
    const before = level;
    level = levelOf(e.state);
    if (level === before) return; // not one of ours
    e.stopImmediatePropagation();
    if (level > before) return; // forward
    if (closeTopLayer()) return;
    if (options.ask && !hasAsked && options.isUnsaved()) {
      hasAsked = true;
      options.ask();
      return;
    }
    history.back();
  };

  window.addEventListener("click", onClick, true);
  window.addEventListener("popstate", onPopState, true);
  return () => {
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("popstate", onPopState, true);
  };
}
