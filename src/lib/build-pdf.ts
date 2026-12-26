/**
 * Builds the downloaded PDF from the pages on screen.
 *
 * Runs in the browser only: pictures and text edits need a canvas. pdf-lib is
 * loaded on the first call, or earlier by `preloadPdfLib`.
 */

import type { PDFDocument, PDFImage } from "@cantoo/pdf-lib";
import type { PDFPageProxy } from "pdfjs-dist";
import type { PageItem } from "@/components/SortablePage";
import {
  TEXT_BASELINE_RATIO,
  TEXT_LINE_HEIGHT,
  inkLineWidth,
  inkStrokes,
  inkSvgPath,
  renderAnnotationOverlayPng,
  uprightPointToDisplay,
  uprightRectToDisplay,
  type PageAnnotation,
  type TextAnnotation,
} from "./annotations";
import { canvasToJpeg, decodeImage, reencodeAsPng } from "./decode-image";
import { exportSize, type PageSizeId, type PdfSource, type Source } from "./document";
import {
  embedSourcePages,
  loadSourcePdf,
  preparePages,
  type EmbeddedSourcePage,
} from "./embed-pages";
import { updateFormAppearances } from "./flatten-pdf";
import { hasPageCount } from "./pdf-limits";
import { nextTask } from "./next-task";
import { markLayers, restoreLayers } from "./pdf-layers";
import { passwordProblem, savePdfWithPassword } from "./pdf-password";
import { drawableText, fontSupports } from "./pdf-text";
import { openPdf } from "./pdfjs";
import { copyBytesForPdfjs, renderPdfPage, type OpenPdf } from "./render-page";

/**
 * Metadata that callers can set on the exported PDF. All fields are
 * optional; empty strings are skipped so we don't clobber pdf-lib defaults.
 */
export type PdfMetadata = {
  title: string;
  author: string;
  subject: string;
};

export type BuildOptions = {
  pageSizeId: PageSizeId;
  metadata: PdfMetadata;
  /** Empty = no password. */
  password: string;
  /** Put its number at the bottom of every page. */
  addPageNumbers: boolean;
  /** Leave nothing in the file but what can be seen. Costs selectable text. */
  removeHidden: boolean;
};

type BuiltPdf = {
  bytes: Uint8Array;
  incompleteFiles: string[];
  filesAsPictures: string[];
  damagedPictures: string[];
};

/** How far a whiteout goes beyond its edges in the file, in points. */
const WHITEOUT_OVERLAP = 0.5;

/** Fetch the library ahead of time; a failure shows up in `buildPdf`. */
export function preloadPdfLib() {
  import("@cantoo/pdf-lib").catch(() => {});
}

/**
 * `#rrggbb` → 0..1 channels for pdf-lib's `rgb()`. Annotation colors are
 * always full six-digit hex (see the editor's palette); anything else
 * falls back to black.
 */
function hexToRgb01(hex: string): { r: number; g: number; b: number } {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return { r: 0, g: 0, b: 0 };
  const n = parseInt(m[1], 16);
  return {
    r: ((n >> 16) & 0xff) / 255,
    g: ((n >> 8) & 0xff) / 255,
    b: (n & 0xff) / 255,
  };
}

// ---------------------------------------------------------------------------
// Fit-with-rotation helper
//
// Given a piece of content (image or embedded PDF page) at its natural
// upright dimensions, compute the draw parameters required to render it
// rotated by `totalCwDeg` (clockwise) and centred inside a `pageW × pageH`
// page while preserving aspect ratio.
//
// pdf-lib's `drawImage` / `drawPage` apply the transformation
// `translate(x, y) → rotate(rotateCcwDeg) → scale(width, height)` to a
// unit square, so the raw rect [(x, y), (x+width, y), …] is rotated CCW
// around the (x, y) anchor. We invert the user's CW rotation to CCW and
// solve for (x, y) so the rotated bounding box lands centred.
// ---------------------------------------------------------------------------
function computeFitDraw(
  contentW: number,
  contentH: number,
  pageW: number,
  pageH: number,
  totalCwDeg: 0 | 90 | 180 | 270
): {
  x: number;
  y: number;
  width: number;
  height: number;
  rotateCcwDeg: number;
} {
  const rotated90 = totalCwDeg % 180 !== 0;
  const effW = rotated90 ? contentH : contentW;
  const effH = rotated90 ? contentW : contentH;
  const scale = Math.min(pageW / effW, pageH / effH);
  const w = contentW * scale;
  const h = contentH * scale;
  const rotateCcwDeg = (360 - totalCwDeg) % 360;

  let x: number;
  let y: number;
  switch (totalCwDeg) {
    case 90:
      x = (pageW - h) / 2;
      y = (pageH + w) / 2;
      break;
    case 180:
      x = (pageW + w) / 2;
      y = (pageH + h) / 2;
      break;
    case 270:
      x = (pageW + h) / 2;
      y = (pageH - w) / 2;
      break;
    case 0:
    default:
      x = (pageW - w) / 2;
      y = (pageH - h) / 2;
      break;
  }
  return { x, y, width: w, height: h, rotateCcwDeg };
}

/**
 * Calls `onDamaged` if pdf.js can't read a picture while it draws `page`. It
 * leaves those out without an error. Returns a function to stop.
 */
function watchPictures(page: PDFPageProxy, onDamaged: () => void) {
  // Where its worker puts what it has read: for the page and for the document.
  const stores = [page.objs, page.commonObjs] as {
    resolve?: (id: string, data: unknown) => void;
  }[];
  for (const store of stores) {
    const { resolve } = store;
    store.resolve = (id, data) => {
      if (data === null && id.includes("img_")) onDamaged();
      resolve!.call(store, id, data);
    };
  }
  return () => stores.forEach((store) => delete store.resolve);
}

/** A page as a picture that is sharp enough to print. */
async function drawForPrint(
  doc: OpenPdf,
  pageIndex: number,
  onDamaged: () => void
): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(pageIndex + 1);
  const { width, height } = page.getViewport({ scale: 1 });
  // 200 dpi, but never more pixels than phones can handle.
  const scale = Math.min(
    200 / 72,
    Math.sqrt(16e6 / (width * height)),
    16_000 / Math.max(width, height)
  );
  const stopWatching = watchPictures(page, onDamaged);
  try {
    return await renderPdfPage(doc, pageIndex, width * scale);
  } finally {
    stopWatching();
  }
}

/** Lets the browser react now and then, and throws once `signal` is aborted. */
export function pauses(signal?: AbortSignal) {
  let last = Date.now();
  return async () => {
    if (Date.now() - last > 50) {
      await nextTask();
      last = Date.now();
    }
    signal?.throwIfAborted();
  };
}

/**
 * Source files, opened when they are needed and then kept, because that can
 * take most of the time. For a document that is exported in several parts,
 * `pages` are those of all parts. `pause` runs while pages are prepared.
 */
export function openSources(pages: PageItem[], pause: () => Promise<void>) {
  const forExport = new Map<string, Promise<PDFDocument>>();
  const forPictures = new Map<string, ReturnType<typeof openPdf>>();

  const open = async (src: PdfSource) => {
    const pdfLib = await import("@cantoo/pdf-lib");
    const doc = await loadSourcePdf(pdfLib, src.bytes);
    // Or a page of a damaged file would become another page's content.
    if (!hasPageCount(pdfLib, doc, src.pageCount)) {
      throw new Error("pdf-lib finds a different number of pages than pdf.js");
    }
    await updateFormAppearances(pdfLib, doc);
    markLayers(pdfLib, doc);
    const own = pages.filter((page) => page.sourceId === src.id);
    await preparePages(pdfLib, doc, own.map((page) => page.sourcePageIndex), pause);
    return doc;
  };

  return {
    /** For `embedSourcePages`. Rejects if pdf-lib can't read the file. */
    forExport: (src: PdfSource) => {
      const doc = forExport.get(src.id) ?? open(src);
      forExport.set(src.id, doc);
      return doc;
    },
    /** For drawing its pages. */
    forPictures: (src: PdfSource) => {
      const doc = forPictures.get(src.id) ?? openPdf(copyBytesForPdfjs(src.bytes));
      forPictures.set(src.id, doc);
      return doc;
    },
    close: () => {
      for (const doc of forPictures.values()) {
        doc.then((open) => open.loadingTask.destroy()).catch(() => {});
      }
    },
  };
}
type OpenSources = ReturnType<typeof openSources>;

/** Pages as pictures, for files pdf-lib can't read. */
function pagePictures(opened: OpenSources, onDamaged: (src: PdfSource) => void) {
  const pictures = new Map<string, PDFImage>();
  return {
    get: async (output: PDFDocument, src: PdfSource, pageIndex: number) => {
      const key = `${src.id} ${pageIndex}`;
      let picture = pictures.get(key);
      if (!picture) {
        const doc = await opened.forPictures(src);
        const canvas = await drawForPrint(doc, pageIndex, () => onDamaged(src)).catch((err) => {
          console.error(err); // often without any message
          throw new Error(
            `Page ${pageIndex + 1} of ${src.name} can't be drawn, probably because the file is damaged. Remove that page and try again.`
          );
        });
        picture = await output.embedJpg(await canvasToJpeg(canvas));
        canvas.width = 0; // Safari frees the memory of a canvas only late
        pictures.set(key, picture);
      }
      return picture;
    },
  };
}

/** The same document with a picture in place of every page. */
async function withPagesAsPictures(
  lib: typeof import("@cantoo/pdf-lib"),
  source: PDFDocument,
  onDamaged: (pageIndex: number) => void,
  onPage: () => Promise<void>
): Promise<PDFDocument> {
  const output = await lib.PDFDocument.create();
  const doc = await openPdf(await source.save());
  try {
    for (const [i, page] of source.getPages().entries()) {
      await onPage();
      const { width, height } = page.getSize();
      const canvas = await drawForPrint(doc, i, () => onDamaged(i));
      const picture = await output.embedJpg(await canvasToJpeg(canvas));
      canvas.width = 0; // Safari frees the memory of a canvas only late
      output.addPage([width, height]).drawImage(picture, { width, height });
    }
    return output;
  } finally {
    doc.loadingTask.destroy();
  }
}

/**
 * One output page per entry of `pages`, in that order. `incompleteFiles` names
 * the source files with form text or markings that could not be drawn, and
 * `filesAsPictures` the ones with pages pdf-lib can't read, which became
 * pictures without the user asking for it. `damagedPictures` names the ones with
 * pictures that viewers can't show. Aborting `signal` stops the work before the
 * next page. `onProgress` gets the finished share, from 0 to 1. Whoever passes
 * `shared` has to close it.
 */
export async function buildPdf(
  pages: PageItem[],
  sources: Source[],
  options: BuildOptions,
  signal?: AbortSignal,
  onProgress?: (share: number) => void,
  shared?: OpenSources
): Promise<BuiltPdf> {
  // Now, not after minutes of work.
  const problem = passwordProblem(options.password);
  if (problem) throw new Error(problem);
  // Pages are gone through twice to make pictures of them.
  const total = pages.length * (options.removeHidden ? 2 : 1);
  let begun = 0;
  const pause = pauses(signal);
  /** Before every page: lets the browser show progress and notice "Cancel". */
  const onPage = async () => {
    onProgress?.(begun++ / total);
    await pause();
  };
  const opened = shared ?? openSources(pages, pause);
  try {
    return await assemblePdf(pages, sources, options, opened, onPage, pause);
  } finally {
    if (!shared) opened.close();
  }
}

const restrictedMessage = (name: string) =>
  `${name} is protected against editing, so it can't be part of the download. Remove its pages, or enter the password of its owner.`;

async function assemblePdf(
  pages: PageItem[],
  sources: Source[],
  { pageSizeId, metadata, password, addPageNumbers, removeHidden }: BuildOptions,
  opened: OpenSources,
  onPage: () => Promise<void>,
  pause: () => Promise<void>
): Promise<BuiltPdf> {
  // Use the encryption-capable pdf-lib fork (@cantoo/pdf-lib) as a
  // drop-in replacement. It supports both *loading* encrypted PDFs
  // (needed to merge password-protected inputs) and *producing*
  // encrypted output, so the whole export path is a single code path.
  const pdfLib = await import("@cantoo/pdf-lib");
  const {
    EncryptedPDFError,
    PDFDocument,
    degrees,
    rgb,
    StandardFonts,
    LineCapStyle,
    LineJoinStyle,
    clip,
    endPath,
    popGraphicsState,
    pushGraphicsState,
    rectangle,
    setLineJoin,
  } = pdfLib;
  let output = await PDFDocument.create();

  // Embedded lazily, once per export, only when a page has text edits.
  let helveticaFont: Awaited<
    ReturnType<typeof output.embedFont>
  > | null = null;
  const getHelvetica = async () =>
    (helveticaFont ??= await output.embedFont(StandardFonts.Helvetica));

  /** Per source file: its exported pages by page index. */
  const embeddedPdfPages = new Map<
    string,
    Map<number, EmbeddedSourcePage> | null
  >();
  const embeddedImageCache = new Map<
    string,
    Awaited<ReturnType<typeof output.embedPng>>
  >();

  // Files with form text or markings that can't be drawn into the export.
  const incompleteFiles = new Set<string>();

  const damagedPictures = new Set<string>();
  const pictures = pagePictures(opened, (src) => damagedPictures.add(src.name));

  /** Files with pages that pdf.js can show but pdf-lib can't read. */
  const filesAsPictures = new Set<string>();

  /** The exported pages of a file, or null if pdf-lib can't read it. */
  const embedPages = async (src: PdfSource) => {
    // We don't lift for the user what the owner of the file forbids.
    if (src.restricted) throw new Error(restrictedMessage(src.name));
    const known = embeddedPdfPages.get(src.id);
    if (known !== undefined) return known;
    let embedded: Map<number, EmbeddedSourcePage> | null = null;
    try {
      const result = await embedSourcePages(
        pdfLib,
        output,
        await opened.forExport(src),
        pages
          .filter((p) => p.sourceId === src.id)
          .map((p) => p.sourcePageIndex)
      );
      if (!result.complete) incompleteFiles.add(src.name);
      if (result.hasDamagedPictures) damagedPictures.add(src.name);
      embedded = result.pages;
    } catch (err) {
      await pause(); // throws if that was "Cancel"
      if (err instanceof EncryptedPDFError) throw new Error(restrictedMessage(src.name));
      console.error(`Could not read ${src.name}, using pictures`, err);
    }
    embeddedPdfPages.set(src.id, embedded);
    return embedded;
  };

  /** For each page of the result, the file it is from. */
  const outputNames: string[] = [];
  for (const pageItem of pages) {
    await onPage();
    const src = sources.find((s) => s.id === pageItem.sourceId);
    if (!src) continue;

    const { width: pageW, height: pageH } = exportSize(
      pageSizeId,
      pageItem
    );
    const page = output.addPage([pageW, pageH]);
    outputNames.push(src.name);

    // A uniform margin shrinks the usable draw area by `margin` on
    // all four sides. `computeFitDraw` positions the content inside
    // that inner box relative to its origin, so we add the margin
    // offsets back in to place it correctly within the full page.
    // Clamp so the inner box never collapses to <=0 if e.g. the
    // user previously set a large margin on a bigger paper size and
    // then switched to a smaller one.
    const margin = Math.max(
      0,
      Math.min(pageItem.margin, pageW / 2 - 1, pageH / 2 - 1)
    );
    const innerW = pageW - 2 * margin;
    const innerH = pageH - 2 * margin;

    /**
     * Geometry the annotation overlay must share with the content so
     * edits land exactly where the editor showed them: the content's
     * upright dimensions and the total CW rotation used to draw it.
     */
    let overlayGeom: {
      contentW: number;
      contentH: number;
      totalCw: 0 | 90 | 180 | 270;
    } | null = null;

    if (src.kind === "pdf") {
      // Embedding ignores the source page's /Rotate, so we have to
      // re-apply it ourselves on top of the user rotation. Both are
      // stored CW.
      const found = (await embedPages(src))?.get(pageItem.sourcePageIndex);
      if (!found) filesAsPictures.add(src.name);
      const embedded =
        found?.embedded ??
        (await pictures.get(output, src, pageItem.sourcePageIndex));
      const rotation = found?.rotation ?? 0; // the picture is already turned
      const totalCw = (((rotation + pageItem.rotation) % 360) + 360) %
        360 as 0 | 90 | 180 | 270;
      const fit = computeFitDraw(
        embedded.width,
        embedded.height,
        innerW,
        innerH,
        totalCw
      );
      const place = {
        x: fit.x + margin,
        y: fit.y + margin,
        width: fit.width,
        height: fit.height,
        rotate: degrees(fit.rotateCcwDeg),
      };
      if (embedded instanceof pdfLib.PDFImage) page.drawImage(embedded, place);
      else page.drawPage(embedded, place);
      // Edits are placed on the page as the editor shows it, which is
      // already turned by the page's own rotation.
      const isSideways = rotation % 180 !== 0;
      overlayGeom = {
        contentW: isSideways ? embedded.height : embedded.width,
        contentH: isSideways ? embedded.width : embedded.height,
        totalCw: pageItem.rotation,
      };
    } else if (src.kind === "image") {
      let embedded = embeddedImageCache.get(src.id);
      if (!embedded) {
        try {
          embedded =
            src.embedMime === "image/jpeg"
              ? await output.embedJpg(src.embedBytes)
              : await output.embedPng(src.embedBytes);
        } catch {
          // Browsers accept more than pdf-lib does: animated PNGs, or
          // pictures cut off at the end. Embed what the preview shows.
          const { embedBytes, embedMime, name } = src;
          const img = await decodeImage(embedBytes, embedMime, name);
          embedded = await output.embedPng(await reencodeAsPng(img));
        }
        embeddedImageCache.set(src.id, embedded);
      }
      const totalCw = (((pageItem.rotation % 360) + 360) % 360) as
        | 0
        | 90
        | 180
        | 270;
      const fit = computeFitDraw(
        src.width,
        src.height,
        innerW,
        innerH,
        totalCw
      );
      page.drawImage(embedded, {
        x: fit.x + margin,
        y: fit.y + margin,
        width: fit.width,
        height: fit.height,
        rotate: degrees(fit.rotateCcwDeg),
      });
      overlayGeom = {
        contentW: src.width,
        contentH: src.height,
        totalCw,
      };
    } else {
      // Blank source: nothing to draw, but edits still need the
      // content box the thumbnail previewed (the blank's own dims).
      overlayGeom = {
        contentW: src.width,
        contentH: src.height,
        totalCw: (((pageItem.rotation % 360) + 360) % 360) as
          | 0
          | 90
          | 180
          | 270,
      };
    }

    // Content edits. Whiteouts export as native vector rectangles:
    // inside the transparent PNG their edges pick up a gray fringe
    // when viewers bilinear-filter white pixels against transparent
    // (black) neighbours. Ink and text stay in the PNG overlay,
    // drawn with the exact same fit transform as the content, so
    // export matches editor + thumbnails. Draw order (whiteout under
    // ink/text) mirrors `drawAnnotationsUpright`.
    if (pageItem.annotations.length > 0 && overlayGeom) {
      const { contentW, contentH, totalCw } = overlayGeom;
      const fit = computeFitDraw(
        contentW,
        contentH,
        innerW,
        innerH,
        totalCw
      );
      // Axis-aligned bounding box of the drawn content on the page,
      // `computeFitDraw` centres the (possibly rotated) content in
      // the inner box, so the bbox is the rotated size, centred.
      const rotated90 = totalCw % 180 !== 0;
      const bboxW = rotated90 ? fit.height : fit.width;
      const bboxH = rotated90 ? fit.width : fit.height;
      const bboxX = margin + (innerW - bboxW) / 2;
      const bboxY = margin + (innerH - bboxH) / 2;

      // Edits may hang over the edge of the content. The editor and the
      // thumbnail cut them off there, not at the end of the margin.
      page.pushOperators(
        pushGraphicsState(),
        rectangle(bboxX, bboxY, bboxW, bboxH),
        clip(),
        endPath()
      );

      for (const a of pageItem.annotations) {
        if (a.kind !== "whiteout") continue;
        // 90°-multiple rotations keep rects axis-aligned; flip y for
        // PDF's bottom-left origin.
        const r = uprightRectToDisplay(a, totalCw);
        const fill = hexToRgb01(a.color ?? "#ffffff");
        // Slightly larger, or viewers blend the edge with what is underneath
        // and a faint line of it stays.
        page.drawRectangle({
          x: bboxX + r.x * bboxW - WHITEOUT_OVERLAP,
          y: bboxY + (1 - r.y - r.h) * bboxH - WHITEOUT_OVERLAP,
          width: r.w * bboxW + 2 * WHITEOUT_OVERLAP,
          height: r.h * bboxH + 2 * WHITEOUT_OVERLAP,
          color: rgb(fill.r, fill.g, fill.b),
        });
      }

      // Content units → page points via the fit scale.
      const contentScale = fit.width / contentW;

      // Ink exports as native vector paths, infinitely zoomable and
      // far smaller than a bitmap. Round joins keep dense freehand
      // polylines smooth at fat widths.
      page.pushOperators(setLineJoin(LineJoinStyle.Round));
      for (const a of pageItem.annotations) {
        if (a.kind !== "ink") continue;
        const strokeWidth =
          Math.max(0.1, inkLineWidth(a.width, contentW, contentH)) *
          contentScale;
        const color = hexToRgb01(a.color);
        for (const stroke of inkStrokes(a.points, a.starts)) {
          const pts = stroke.map((p) => uprightPointToDisplay(p, totalCw));
          if (pts.length === 1) {
            // A tap renders as a dot (matches the canvas/editor).
            page.drawCircle({
              x: bboxX + pts[0].x * bboxW,
              y: bboxY + (1 - pts[0].y) * bboxH,
              size: strokeWidth / 2,
              color: rgb(color.r, color.g, color.b),
            });
            continue;
          }
          // drawSvgPath uses SVG's y-down coordinates anchored at
          // (x, y), so anchor at the bbox's TOP edge and emit path
          // coordinates in display-space bbox pixels. `inkSvgPath`
          // smooths the samples the same way editor and thumbnails do.
          const path = inkSvgPath(pts, bboxW, bboxH);
          page.drawSvgPath(path, {
            x: bboxX,
            y: bboxY + bboxH,
            borderColor: rgb(color.r, color.g, color.b),
            borderWidth: strokeWidth,
            borderLineCap: LineCapStyle.Round,
          });
        }
      }

      // Text exports as native PDF text (crisp, selectable, tiny)
      // in Helvetica. WinAnsi encoding covers Latin-1 only, so
      // annotations with other characters fall back to the raster
      // overlay. Encoding is checked up front (nothing drawn yet) to
      // keep the draw order right: raster overlay below, text on top.
      const nativeTexts: TextAnnotation[] = [];
      const overlayAnnotations: PageAnnotation[] = [];
      for (const t of pageItem.annotations) {
        if (t.kind !== "text") continue;
        const text = drawableText(t.text);
        if (fontSupports(await getHelvetica(), text)) {
          nativeTexts.push({ ...t, text });
        } else {
          overlayAnnotations.push(t);
        }
      }

      if (overlayAnnotations.length > 0) {
        const overlayBytes = await renderAnnotationOverlayPng(
          overlayAnnotations,
          contentW,
          contentH
        );
        const overlayImage = await output.embedPng(overlayBytes);
        page.drawImage(overlayImage, {
          x: fit.x + margin,
          y: fit.y + margin,
          width: fit.width,
          height: fit.height,
          rotate: degrees(fit.rotateCcwDeg),
        });
      }

      for (const t of nativeTexts) {
        const font = await getHelvetica();
        // Size is a fraction of the content's min dimension (see
        // annotations.ts).
        const fontSize =
          t.size * Math.min(contentW, contentH) * contentScale;
        const displayAngle = (t.angle + totalCw) % 360;
        const theta = (displayAngle * Math.PI) / 180;
        const rotate = degrees((360 - displayAngle) % 360);
        const d = uprightPointToDisplay({ x: t.x, y: t.y }, totalCw);
        const anchorX = bboxX + d.x * bboxW;
        const anchorYTop = bboxY + (1 - d.y) * bboxH;
        const color = hexToRgb01(t.color);
        t.text.split("\n").forEach((line, i) => {
          // Offset from the block's top-left to line i's baseline
          // start, along the (rotated) reading direction. Screen
          // coords: (0, down) rotated CW by displayAngle; PDF's
          // y-axis points up, hence `anchorYTop - dy`.
          const down =
            (TEXT_BASELINE_RATIO + i * TEXT_LINE_HEIGHT) * fontSize;
          const dx = -down * Math.sin(theta);
          const dy = down * Math.cos(theta);
          page.drawText(line, {
            x: anchorX + dx,
            y: anchorYTop - dy,
            size: fontSize,
            font,
            color: rgb(color.r, color.g, color.b),
            rotate,
          });
        });
      }
      page.pushOperators(popGraphicsState());
    }
  }

  // Page numbers, stamped last so they sit above whiteouts/overlays.
  // Numbering follows the exported document (a selection-only export
  // is its own 1..n document).
  if (addPageNumbers) {
    const font = await getHelvetica();
    const size = 10;
    output.getPages().forEach((outPage, i) => {
      const label = String(i + 1);
      const w = font.widthOfTextAtSize(label, size);
      outPage.drawText(label, {
        x: (outPage.getWidth() - w) / 2,
        y: 18,
        size,
        font,
        color: rgb(0.3, 0.3, 0.3),
      });
    });
  }

  await restoreLayers(pdfLib, output);
  if (removeHidden) {
    const onDamaged = (i: number) => damagedPictures.add(outputNames[i]);
    output = await withPagesAsPictures(pdfLib, output, onDamaged, onPage);
  }

  if (metadata.title.trim()) output.setTitle(metadata.title.trim());
  if (metadata.author.trim()) output.setAuthor(metadata.author.trim());
  if (metadata.subject.trim()) output.setSubject(metadata.subject.trim());
  output.setProducer("PDF Page Editor (client-side)");
  output.setCreator("PDF Page Editor");

  const bytes = password
    ? await savePdfWithPassword(pdfLib, output, password)
    : await output.save();
  return {
    bytes,
    incompleteFiles: [...incompleteFiles],
    // With `removeHidden`, all pages are pictures because the user wants it.
    filesAsPictures: removeHidden ? [] : [...filesAsPictures],
    damagedPictures: [...damagedPictures],
  };
}

/** File name of the download. */
export function downloadFileName(
  customFileName: string,
  sources: Source[],
  isSubset: boolean
): string {
  const customName = customFileName.trim().replace(/\.pdf$/i, "");
  if (customName) return `${customName}${isSubset ? "-pages" : ""}.pdf`;
  if (isSubset) return "selected-pages.pdf";
  if (sources.length === 1 && sources[0].kind === "pdf") {
    const base = sources[0].name.replace(/\.pdf$/i, "");
    return `${base || "document"}-edited.pdf`;
  }
  return "merged.pdf";
}

/** What the names of the files of a split document start with. */
export function splitBaseName(customFileName: string, sources: Source[]): string {
  const name =
    customFileName.trim() ||
    (sources.length === 1 && sources[0].kind === "pdf" ? sources[0].name : "");
  return name.replace(/\.pdf$/i, "") || "document";
}
