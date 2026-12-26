/**
 * The text of all pages, for "Extract text".
 *
 * PDFs hold text that nobody sees: under a whiteout, outside a cropped page or
 * on a hidden layer. "Remove hidden content" promises to take it out of the
 * download, so with that option it must not come up here either.
 */

import type { PageItem } from "@/components/SortablePage";
import type { NormRect } from "./annotations";
import type { Source } from "./document";
import { loadPdfjs, openPdf } from "./pdfjs";
import { copyBytesForPdfjs, type OpenPdf } from "./render-page";

type PdfPage = Awaited<ReturnType<OpenPdf["getPage"]>>;
type TextContent = Awaited<ReturnType<PdfPage["getTextContent"]>>;
type TextItem = Extract<TextContent["items"][number], { str: string }>;

/** How much of the height or width of its letters has to be covered. */
const COVERED = 0.25;
/** What lies outside the visible page, as if it was covered. pdf.js only leaves out lines that start there. */
const OUTSIDE: NormRect[] = [
  { x: -1e4, y: -1e4, w: 1e4, h: 2e4 },
  { x: 1, y: -1e4, w: 1e4, h: 2e4 },
  { x: -1e4, y: -1e4, w: 2e4, h: 1e4 },
  { x: -1e4, y: 1, w: 2e4, h: 1e4 },
];

/**
 * Whether anything of `item` is under one of `covers`. pdf.js only tells where
 * a piece of text starts and ends, which can be a whole line, so there is no
 * telling which of its letters are covered.
 */
function isHidden(
  item: TextItem,
  isVertical: boolean,
  viewport: ReturnType<PdfPage["getViewport"]>,
  covers: NormRect[]
): boolean {
  const [a, b, c, d, x, y] = item.transform as number[];
  const along = Math.hypot(a, b) || 1;
  const up = Math.hypot(c, d) || 1;
  // From the start of the text along its line and up. Vertical text runs down
  // from the middle of its first letter.
  const [x1, x2, y1, y2] = isVertical
    ? [-item.width / 2, item.width / 2, -item.height, 0]
    : [0, item.width, -0.2 * up, 0.8 * up];
  const corners = [[x1, y1], [x2, y1], [x1, y2], [x2, y2]].map(([right, high]) => {
    const [px, py] = viewport.convertToViewportPoint(
      x + (a / along) * right + (c / up) * high,
      y + (b / along) * right + (d / up) * high
    );
    return [px / viewport.width, py / viewport.height];
  });
  const range = (axis: 0 | 1) => {
    const all = corners.map((corner) => corner[axis]);
    return [Math.min(...all), Math.max(...all)];
  };
  const [left, right] = range(0);
  const [top, bottom] = range(1);
  const letterHeight = isVertical ? item.width : up;
  const minWidth = Math.min(right - left, letterHeight / viewport.width) * COVERED;
  const minHeight = Math.min(bottom - top, letterHeight / viewport.height) * COVERED;
  // Several thin whiteouts can cover a line together.
  let width = 0;
  let height = 0;
  for (const cover of covers) {
    const w = Math.min(right, cover.x + cover.w) - Math.max(left, cover.x);
    const h = Math.min(bottom, cover.y + cover.h) - Math.max(top, cover.y);
    if (w <= 0 || h <= 0) continue;
    width += w;
    height += h;
  }
  return width > minWidth && height > minHeight;
}

/** Whether something on the page is on a layer that is switched off. */
async function hasHiddenLayers(doc: OpenPdf, page: PdfPage): Promise<boolean> {
  const layers = await doc.getOptionalContentConfig({ intent: "display" });
  if ([...layers].length === 0) return false;
  const { OPS } = await loadPdfjs();
  const { fnArray, argsArray } = await page.getOperatorList();
  return fnArray.some((fn, i) => {
    if (fn !== OPS.beginMarkedContentProps) return false;
    const [tag, layer] = argsArray[i] as [string, unknown];
    return tag === "OC" && !!layer && !layers.isVisible(layer);
  });
}

/** What to write for a page of a PDF. */
async function textOfPage(doc: OpenPdf, item: PageItem, leaveOutHidden: boolean) {
  const page = await doc.getPage(item.sourcePageIndex + 1);
  try {
    if (leaveOutHidden && (await hasHiddenLayers(doc, page))) {
      return "[This page has hidden layers. To get its text with theirs, turn off \"Remove hidden content\".]";
    }
    const { items, styles } = await page.getTextContent();
    const viewport = page.getViewport({ scale: 1 });
    const covers = [...OUTSIDE, ...item.annotations.filter((edit) => edit.kind === "whiteout")];
    let isPartHidden = false;
    let text = "";
    for (const part of items) {
      if (!("str" in part)) continue;
      const isVertical = !!styles[part.fontName]?.vertical;
      if (leaveOutHidden && part.str.trim() && isHidden(part, isVertical, viewport, covers)) {
        isPartHidden = true;
      } else text += part.str;
      if (part.hasEOL) text += "\n";
    }
    text = text.replace(/\u00a0/g, " ").trim();
    if (isPartHidden) return `${text}\n[Hidden text left out]`.trim();
    return text || "[No text layer on this page]";
  } finally {
    page.cleanup();
  }
}

/**
 * Plain text of every page in display order. Image and blank pages produce
 * short placeholders so the output still aligns with the grid.
 * `leaveOutHidden` follows "Remove hidden content". A piece of text that is
 * only partly hidden is left out as a whole.
 */
export async function extractText(
  sources: Source[],
  pages: PageItem[],
  leaveOutHidden: boolean
): Promise<string> {
  const byId = new Map(sources.map((s) => [s.id, s]));
  const docs = new Map<string, OpenPdf>();
  try {
    const parts: string[] = [];
    for (const [i, page] of pages.entries()) {
      const src = byId.get(page.sourceId);
      let text = "[Unknown source]";
      if (src?.kind === "pdf") {
        // Not all files up front: some may have no pages left here.
        const doc = docs.get(src.id) ?? (await openPdf(copyBytesForPdfjs(src.bytes)));
        docs.set(src.id, doc);
        text = await textOfPage(doc, page, leaveOutHidden);
      } else if (src) {
        text = src.kind === "image" ? "[No text on this page: image]" : "[Blank page]";
      }
      parts.push(`--- Page ${i + 1} ---\n${text}`);
    }
    return parts.join("\n\n");
  } finally {
    for (const doc of docs.values()) doc.loadingTask.destroy();
  }
}
