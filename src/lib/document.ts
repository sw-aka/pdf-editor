/**
 * The open document: its source files, and the sizes its pages can have.
 */

import type { Orientation, PageItem } from "@/components/SortablePage";

// ---------------------------------------------------------------------------
// Output paper sizes
//
// In PDF points (1/72 inch). Each page is turned to its own
// `PageItem.orientation`, and its content is fitted inside without distortion.
// Whole-page rotations flip the orientation; content rotations don't.
// ---------------------------------------------------------------------------

export const PAGE_SIZES = {
  A3: { width: 842, height: 1191 },
  A4: { width: 595, height: 842 },
  A5: { width: 420, height: 595 },
  Letter: { width: 612, height: 792 },
} as const;

// Per-page margin. Stored in PDF points internally so it composes directly
// with the paper-size math; the user-facing unit is millimeters.
export const PT_PER_MM = 72 / 25.4;
/**
 * Maximum margin a user can set. 40 mm ≈ 113 pt leaves a comfortable
 * content area even on A5 (the smallest supported paper size, ~148 mm
 * wide) without collapsing content to nothing.
 */
export const MAX_MARGIN_MM = 40;
export const DEFAULT_MARGIN = 0;

type PaperId = keyof typeof PAGE_SIZES;
export type PageSizeId = "Original" | PaperId;
export const PAGE_SIZE_IDS: readonly PageSizeId[] = ["Original", "A3", "A4", "A5", "Letter"];
export const DEFAULT_PAGE_SIZE: PageSizeId = "Original";

/**
 * Size of a page in the export, turned to the page's orientation. Pictures
 * and converted documents have no paper size of their own and become A4
 * unless another size is chosen.
 */
export function exportSize(
  id: PageSizeId,
  page: PageItem
): { width: number; height: number } {
  const paper = id === "Original" ? (page.paper ?? PAGE_SIZES.A4) : PAGE_SIZES[id];
  const short = Math.min(paper.width, paper.height);
  const long = Math.max(paper.width, paper.height);
  return page.orientation === "landscape"
    ? { width: long, height: short }
    : { width: short, height: long };
}

/** Portrait if content is taller than wide, landscape otherwise. */
export function defaultOrientation(width: number, height: number): Orientation {
  return width > height ? "landscape" : "portrait";
}

// ---------------------------------------------------------------------------
// Source + page types
// ---------------------------------------------------------------------------

/** The file that a source was made from, enough to recognise it later. */
export type FileOrigin = {
  name: string;
  size: number;
  kind: "pdf" | "image" | "docx" | "text";
  /** See `fingerprint` in `change-list.ts`. */
  print: string;
  pageCount: number;
};

/** `part` is the page of a file whose pages are sources of their own. */
type Origin = { file: FileOrigin; part: number };

/**
 * A PDF source holds the pristine uploaded bytes so pdf-lib can re-open the
 * original document at export time. We never mutate these bytes.
 */
export type PdfSource = {
  id: string;
  kind: "pdf";
  name: string;
  /** Pristine PDF bytes used by pdf-lib during export. Never mutated. */
  bytes: Uint8Array;
  /** Number of pages in the original document (for display + sanity checks). */
  pageCount: number;
  origin?: Origin;
  /** The file has a password, and `bytes` is a copy without it. */
  wasProtected?: boolean;
  /**
   * The file as it was, as long as its owner forbids something. It can be
   * viewed then, but not downloaded.
   */
  restricted?: Uint8Array;
};

/**
 * An image source already holds bytes in a format pdf-lib can embed directly
 * (`embedPng` / `embedJpg`). Non-PNG/JPEG uploads are re-encoded to PNG at
 * load time so this is always true at export time.
 */
export type ImageSource = {
  id: string;
  kind: "image";
  name: string;
  /** Raw bytes ready for pdf-lib embedJpg/embedPng (already normalized). */
  embedBytes: Uint8Array;
  /** Must be image/jpeg or image/png, pdf-lib only embeds those two. */
  embedMime: "image/jpeg" | "image/png";
  origin?: Origin;
  /** Intrinsic pixel dimensions; used as PDF page size (1px == 1pt). */
  width: number;
  height: number;
};

/**
 * A blank page source. No image bytes, at export time we just call
 * `addPage([width, height])` with nothing drawn on it. Width/height are
 * PDF points; the thumbnail is a simple white-rectangle canvas.
 */
export type BlankSource = {
  id: string;
  kind: "blank";
  name: string;
  width: number;
  height: number;
};

/**
 * More pages than this freeze or crash the browser, and a damaged or hostile
 * file of a few KB can claim to have billions.
 */
const MAX_PAGES = 20_000;

/** Throws if a PDF has too many pages, in words for the user. */
export function checkPageCount(count: number) {
  if (count > MAX_PAGES) {
    throw new Error("it has more than 20,000 pages, which is more than this app can handle");
  }
}

export type Source = PdfSource | ImageSource | BlankSource;
