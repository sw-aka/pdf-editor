import { useEffect, useRef } from "react";
import { isPageVisible } from "@/lib/visible-pages";
import type { PageItem } from "./SortablePage";

type Preview = Partial<PageItem>;

type Props = {
  pages: PageItem[];
  width: number;
  /** Render the upright, unedited page. */
  renderBase: (page: PageItem, width: number) => Promise<string>;
  /** Add edits and rotation to an upright preview. */
  bake: (
    base: string,
    annotations: PageItem["annotations"],
    rotation: PageItem["rotation"]
  ) => Promise<string>;
  update: (change: (pages: PageItem[]) => PageItem[]) => void;
  /** Called when no page of this source needs a preview any more. */
  onSourceDone: (sourceId: string) => void;
  /** Called when nothing is left to render. */
  onIdle: () => void;
};

const APPLY_EVERY_MS = 150;

function needsBase(page: PageItem, width: number) {
  return page.thumbnailWidth !== width;
}

function needsBake({ rotation, annotations, baked }: PageItem) {
  const same =
    baked?.annotations === annotations ||
    (annotations.length === 0 && !baked?.annotations.length);
  return !same || (baked?.rotation ?? 0) !== rotation;
}

async function renderPreview(
  page: PageItem,
  width: number,
  renderBase: Props["renderBase"],
  bake: Props["bake"]
): Promise<Preview> {
  const { rotation, annotations } = page;
  // An edit doesn't need the page itself to be rendered again.
  const isNewBase = !page.baseThumbnail || !needsBake(page);
  const base = isNewBase ? await renderBase(page, width) : page.baseThumbnail;
  return {
    baseThumbnail: base,
    displayThumbnail: await bake(base, annotations, rotation),
    thumbnailWidth: isNewBase ? width : page.thumbnailWidth,
    baked: { rotation, annotations },
  };
}

/**
 * Keeps every page's preview in step with the page: its rotation, its edits
 * and the thumbnail size.
 *
 * Actions (rotate, undo, draw, change the thumbnail size) only change the
 * page. This hook notices previews that no longer fit and renders them again,
 * one at a time. Results are merged into the current pages by id, and only if
 * the page still looks the way it did when rendering started. So however slow
 * rendering is, it can never bring back an older state of the document.
 */
export function usePageThumbnails(props: Props) {
  const latest = useRef(props);
  const isRunning = useRef(false);

  useEffect(() => {
    latest.current = props;
    if (isRunning.current) return;
    isRunning.current = true;
    void (async () => {
      const failed = new Set<string>();
      const ready = new Map<PageItem, Preview>();
      let lastSource = "";
      let lastApplied = 0; // so that a single change shows at once

      const apply = () => {
        if (ready.size === 0) return;
        const results = new Map([...ready].map(([p, r]) => [p.id, { p, r }]));
        ready.clear();
        lastApplied = performance.now();
        const change = (pages: PageItem[]) =>
          pages.map((page) => {
            const result = results.get(page.id);
            const isCurrent =
              result &&
              page.rotation === result.p.rotation &&
              page.annotations === result.p.annotations;
            return isCurrent ? { ...page, ...result.r } : page;
          });
        latest.current.update(change);
        // React shows the change later; don't pick the same pages again.
        latest.current = {
          ...latest.current,
          pages: change(latest.current.pages),
        };
      };

      while (true) {
        const { pages, width, renderBase, bake } = latest.current;
        const jobKey = (p: PageItem) => `${p.id} ${width} ${p.rotation}`;
        const isOpen = (p: PageItem) => !ready.has(p) && !failed.has(jobKey(p));
        // First what the user is looking at, and edits before anything else
        // because they are quick.
        const open = pages.filter(
          (p) =>
            isOpen(p) &&
            !p.hasPreviewError &&
            (needsBake(p) || needsBase(p, width))
        );
        if (lastSource && !open.some((p) => p.sourceId === lastSource)) {
          latest.current.onSourceDone(lastSource);
          lastSource = "";
        }
        const page =
          open.find((p) => p.baseThumbnail && needsBake(p)) ??
          open.find((p) => isPageVisible(p.id)) ??
          open[0];
        if (!page) {
          if (ready.size === 0) break;
          apply();
          continue;
        }
        lastSource = page.sourceId;
        try {
          ready.set(page, await renderPreview(page, width, renderBase, bake));
        } catch (err) {
          failed.add(jobKey(page));
          if (!page.baseThumbnail) ready.set(page, { hasPreviewError: true });
          console.error("Failed to render a thumbnail", err);
        }
        if (performance.now() - lastApplied > APPLY_EVERY_MS) apply();
      }
      isRunning.current = false;
      latest.current.onIdle();
    })();
  });
}
