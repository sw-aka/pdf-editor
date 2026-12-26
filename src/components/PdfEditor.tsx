"use client";

/**
 * PdfEditor — the whole editor lives here.
 *
 * High-level shape:
 *
 *   sources: Source[]   ← one per uploaded file (PDF or image). Owns the raw
 *                         bytes that pdf-lib needs at export time.
 *   pages:   PageItem[] ← displayed order. Each references a source by id.
 *                         Users reorder / rotate / delete these freely.
 *
 * The module is intentionally client-only: both pdf.js and pdf-lib depend on
 * DOM APIs (canvas, Worker, Image, Blob, URL) and are dynamically imported
 * from inside this component or its helpers.
 *
 * Key invariants enforced throughout this file:
 *   1. `baseThumbnail` is upright; both thumbnails re-bake when content
 *      rotation or preview zoom changes. Reset restores rotation and picks
 *      up the current zoom resolution.
 *   2. `sources` grows via `addFiles` and `insertBlankPage`. It is emptied by
 *      `clearAll` and when files are added to an empty grid. Removing single
 *      pages does NOT prune the source, which keeps the export simple.
 *   3. Content rotation is always one of 0/90/180/270 and is combined with
 *      the source page's existing /Rotate value during export (for PDFs).
 *   4. Each page has its own `orientation` (portrait / landscape). The
 *      exported page's MediaBox uses the oriented paper size so the
 *      preview in the grid (framed at that aspect ratio) is WYSIWYG.
 *   5. Content edits (`PageItem.annotations`, see `src/lib/annotations.ts`)
 *      are stored in upright content space and composited in three places
 *      with one shared draw routine: the grid thumbnail, the fullscreen
 *      editor, and the export (as a transparent PNG overlay drawn with the
 *      same fit transform as the content).
 */

import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragCancelEvent,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import dynamic from "next/dynamic";

import { focusNext } from "./focus-next";
import { useDialogFocus } from "./use-dialog-focus";
import { usePageThumbnails } from "./usePageThumbnails";
import {
  buildPdf,
  downloadFileName,
  preloadPdfLib,
  splitBaseName,
  type PdfMetadata,
} from "@/lib/build-pdf";
import { buildSplit } from "@/lib/build-split";
import { drawAndRead, readDataUrl, takeDataUrl } from "@/lib/canvas";
import {
  decodeImage,
  pictureThumbnail,
  reencodeAsJpeg,
  reencodeAsPng,
} from "@/lib/decode-image";
import {
  DEFAULT_MARGIN,
  DEFAULT_PAGE_SIZE,
  MAX_MARGIN_MM,
  PAGE_SIZES,
  PAGE_SIZE_IDS,
  PT_PER_MM,
  checkPageCount,
  defaultOrientation,
  exportSize,
  type BlankSource,
  type FileOrigin,
  type ImageSource,
  type PageSizeId,
  type PdfSource,
  type Source,
} from "@/lib/document";
import { userMessage } from "@/lib/app-files";
import { canShareFile, isInAppBrowser, shareFile } from "@/lib/in-app-browser";
import { embeddableImageType } from "@/lib/image-type";
import {
  passwordProblem,
  tryPasswordForms,
  unlockPdf,
} from "@/lib/pdf-password";
import {
  insertPages,
  isOnGrid,
  nearestEdge,
  originalOrder,
  placeIndex,
  placesAround,
  type Edge,
  type Place,
} from "@/lib/insert-place";
import {
  movePagesOver,
  movePagesTo,
  movedMessage,
  pageRange,
  pagesText,
  reversePages,
  rotatedMessage,
} from "@/lib/page-order";
import { isIos, stopZoomIntoFields } from "@/lib/ios-zoom";
import { readJpegExifOrientation, stripJpegMetadata } from "@/lib/jpeg";
import { extractText } from "@/lib/extract-text";
import { startBackGuard } from "@/lib/back-guard";
import {
  buildChangeList,
  fingerprint,
  forgetChanges,
  isTooOld,
  isSameContent,
  matchFiles,
  pageInFile,
  storeChanges,
  storedChanges,
  type ChangeList,
} from "@/lib/change-list";
import { closeTopLayer, useBackToClose } from "@/lib/open-layers";
import { nextTask } from "@/lib/next-task";
import { createPdfPool, orGiveUp, type PdfPool } from "@/lib/pdf-pool";
import { openPdf } from "@/lib/pdfjs";
import {
  copyBytesForPdfjs,
  drawPdfPage,
  renderPdfPage,
  type OpenPdf,
} from "@/lib/render-page";
import { isNativePlatform, removeOldExports, saveBlob } from "@/lib/save";
import { nextSpoken } from "@/lib/spoken";
import {
  STEPS_WITH_PREVIEWS,
  stepsWithinLimit,
  withPreviewsOf,
  withoutPreviews,
} from "@/lib/undo-memory";
import type { PageRange } from "@/lib/split";
import {
  makeBlankThumbnail,
  renderDocxToPages,
  renderTextToPages,
  type RenderedPage,
} from "@/lib/convert";
import {
  compositeAnnotationsOnDataUrl,
  type NormRect,
  type PageAnnotation,
} from "@/lib/annotations";
import {
  PageAnnotationEditor,
  type EditorPageImage,
  type PageAnnotationHistory,
} from "./PageAnnotationEditor";
import { SourceNotice } from "./SourceNotice";
import { ContinueCard, notTheseFiles } from "./ContinueCard";
import { SplitDialog } from "./SplitDialog";
import {
  SortablePage,
  type PageItem,
  type Rotation,
} from "./SortablePage";

// Offline mode is a web-only feature (the Capacitor apps are natively
// offline). On the native build the ternary picks the no-op and the bundler
// dead-code-eliminates the import.
const OfflineMode =
  process.env.NEXT_PUBLIC_BUILD_TARGET === "capacitor"
    ? () => null
    : dynamic(() => import("./OfflineMode"));

// ---------------------------------------------------------------------------
// File-type classification
//
// `file.type` is sometimes empty (dragged-in files, renamed files), so every
// classifier also sniffs the extension as a fallback.
// ---------------------------------------------------------------------------

const PDF_TYPES = new Set(["application/pdf"]);

/** .docx MIME + extension fallback — .doc (legacy) is NOT supported. */
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function isPdfFile(file: File): boolean {
  return (
    PDF_TYPES.has(file.type) || file.name.toLowerCase().endsWith(".pdf")
  );
}

/**
 * SVG is rejected before it is ever decoded: it is an XML document that can
 * hold scripts and remote references, not a picture format pdf-lib can embed.
 */
function isSvgFile(file: File): boolean {
  return (
    file.type.startsWith("image/svg") || /\.svgz?$/i.test(file.name)
  );
}

function isImageFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  const lower = file.name.toLowerCase();
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".avif"].some(
    (ext) => lower.endsWith(ext)
  );
}

/**
 * Word documents. We handle modern `.docx` only — `.doc` (Word 97–2003) uses
 * a binary format that mammoth cannot read, so we reject it up front with a
 * clear error rather than produce a confusing rendering failure later.
 */
function isDocxFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return file.type === DOCX_MIME || lower.endsWith(".docx");
}

function isLegacyDocFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  return (
    file.type === "application/msword" ||
    (lower.endsWith(".doc") && !lower.endsWith(".docx"))
  );
}

/** Plain-text and markdown — rendered as pre-formatted text at load. */
function isTextFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  if (file.type.startsWith("text/")) return true;
  return (
    lower.endsWith(".txt") ||
    lower.endsWith(".md") ||
    lower.endsWith(".markdown")
  );
}

/**
 * Generate a reasonably unique id for sources and pages. Randomness is
 * sufficient here — these ids never leave the browser session and dnd-kit
 * only needs them to be stable for the item's lifetime.
 */
function genId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
}

// ---------------------------------------------------------------------------
// Thumbnail rotation
// ---------------------------------------------------------------------------

/**
 * Re-bake the upright base thumbnail onto a new canvas rotated by `rotation`
 * degrees (multiple of 90). Returns a fresh PNG data URL sized to the
 * rotated bounding box.
 *
 * We do the rotation on a pixel canvas rather than with CSS `transform` so
 * the rendered `<img>` element has correct natural dimensions — CSS rotation
 * doesn't affect layout sizing, which makes `object-fit: contain` compute
 * the wrong bounds for rotated pages.
 */
async function renderRotatedThumbnail(
  baseDataUrl: string,
  rotation: Rotation
): Promise<string> {
  if (rotation === 0) return baseDataUrl;
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Failed to load thumbnail for rotation"));
    el.src = baseDataUrl;
  });

  const rotated = rotation === 90 || rotation === 270;
  const width = rotated ? img.height : img.width;
  const height = rotated ? img.width : img.height;
  return drawAndRead(
    width,
    height,
    (ctx) => {
      ctx.translate(width / 2, height / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.drawImage(img, -img.width / 2, -img.height / 2);
    },
    readDataUrl
  );
}

/**
 * Build a page's `displayThumbnail` from its upright base: composite the
 * content-edit annotations first, then bake the rotation. Annotations live
 * in upright content space, so they must be drawn *before* the rotation —
 * they then travel with the content exactly like ink on the page.
 */
async function bakeDisplayThumbnail(
  baseDataUrl: string,
  annotations: PageAnnotation[],
  rotation: Rotation
): Promise<string> {
  const withEdits = await compositeAnnotationsOnDataUrl(
    baseDataUrl,
    annotations
  );
  return renderRotatedThumbnail(withEdits, rotation);
}

async function bakeImageThumbnailFromSource(
  src: ImageSource,
  targetWidth: number
): Promise<string> {
  const blob = new Blob([src.embedBytes as BlobPart], { type: src.embedMime });
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode image for thumbnail"));
      el.src = url;
    });
    return pictureThumbnail(img, targetWidth);
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ---------------------------------------------------------------------------
// File loaders
// ---------------------------------------------------------------------------

/**
 * Thrown by `loadPdfFile` when pdf.js reports the document is encrypted and
 * either needs a password or the provided one was wrong. Callers are expected
 * to prompt the user and retry.
 */
class PdfPasswordRequiredError extends Error {
  constructor(public incorrect: boolean) {
    super(incorrect ? "Incorrect PDF password" : "PDF password required");
    this.name = "PdfPasswordRequiredError";
  }
}

function isPdfjsPasswordException(err: unknown): { incorrect: boolean } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { name?: string; code?: number };
  if (e.name === "PasswordException") {
    // pdf.js PasswordResponses: NEED_PASSWORD = 1, INCORRECT_PASSWORD = 2
    return { incorrect: e.code === 2 };
  }
  return null;
}

/** The open document, or an error that a password is missing or wrong. */
async function openWithPassword(bytes: Uint8Array, password: string): Promise<OpenPdf> {
  try {
    return await tryPasswordForms(
      password,
      (form) => openPdf(copyBytesForPdfjs(bytes), form),
      (err) => isPdfjsPasswordException(err) !== null
    );
  } catch (err) {
    const pw = isPdfjsPasswordException(err);
    if (pw) throw new PdfPasswordRequiredError(pw.incorrect);
    throw err;
  }
}

/** A copy of a restricted file for its owner. Throws like `openWithPassword`. */
async function unlockForOwner(file: Uint8Array, password: string): Promise<Uint8Array> {
  const doc = await openWithPassword(file, password);
  doc.loadingTask.destroy();
  const { bytes, isRestricted } = await unlockPdf(await import("@cantoo/pdf-lib"), file, password);
  if (isRestricted) throw new PdfPasswordRequiredError(true); // it was the user's
  return bytes;
}

/**
 * Open a PDF and return its source record, its pages and the open document.
 * The pages have no previews yet; `usePageThumbnails` makes them.
 *
 * pdf-lib can't read protected files at export time, so for a file with a
 * password we keep an unprotected copy. It is still a real PDF, with its text
 * and drawings intact.
 */
async function loadPdfFile(
  file: File,
  password?: string
): Promise<{
  source: PdfSource;
  pages: PageItem[];
  /** Page numbers that can't be read. */
  damaged: number[];
  doc: OpenPdf;
}> {
  const pristine = new Uint8Array(await file.arrayBuffer());

  const doc = await openWithPassword(pristine, password ?? "");
  try {
    checkPageCount(doc.numPages);
    let bytes: Uint8Array = pristine;
    let restricted: Uint8Array | undefined;
    // Files that open without a password can be protected as well.
    if (password || (await doc.getPermissions())) {
      try {
        const pdfLib = await import("@cantoo/pdf-lib");
        const unlocked = await unlockPdf(pdfLib, pristine, password ?? "");
        bytes = unlocked.bytes;
        // Whoever knows the password is trusted, as with bank and payroll PDFs.
        if (unlocked.isRestricted && !password) restricted = pristine;
      } catch (err) {
        if (password) throw err;
        restricted = pristine; // it can still be viewed
      }
    }
    const source: PdfSource = {
      id: genId("src-pdf"),
      kind: "pdf",
      name: file.name,
      bytes,
      pageCount: doc.numPages,
      wasProtected: !!password,
      restricted,
    };
    const loaded = await Promise.allSettled(
      Array.from({ length: doc.numPages }, (_, i) => doc.getPage(i + 1))
    );
    const pages: PageItem[] = [];
    const damaged: number[] = [];
    loaded.forEach((result, i) => {
      if (result.status === "rejected") {
        damaged.push(i + 1);
        return;
      }
      // Includes the page's own /Rotate, so this is how the page looks.
      const { width, height } = result.value.getViewport({ scale: 1 });
      pages.push({
        id: genId("page"),
        sourceId: source.id,
        sourcePageIndex: i,
        sourceLabel: `${file.name} · p.${i + 1}`,
        rotation: 0,
        orientation: defaultOrientation(width, height),
        baseThumbnail: "",
        displayThumbnail: "",
        thumbnailWidth: 0,
        width,
        height,
        paper: { width, height },
        margin: DEFAULT_MARGIN,
        annotations: [],
      });
    });
    if (pages.length === 0) {
      throw new Error("the file is damaged and none of its pages can be read");
    }
    return { source, pages, damaged, doc };
  } catch (err) {
    doc.loadingTask.destroy();
    throw err;
  }
}

/**
 * Read an image file and return a source + single-page `PageItem`.
 *
 * Behavior:
 *  - PNG / JPEG → the original pixels are kept for lossless embedding (JPEG
 *    metadata is removed; pdf-lib never copies PNG metadata).
 *  - Anything else the browser can show (WEBP, GIF, BMP, AVIF) → decoded
 *    via `<img>` + canvas and re-encoded to PNG, because pdf-lib only accepts
 *    PNG and JPEG.
 *  - The format is read from the content; file names are often wrong.
 *  - Thumbnail is always generated from the decoded image, not from the
 *    original bytes, so formats the browser can display but pdf-lib can't
 *    are still previewed correctly.
 */
async function loadImageFile(
  file: File,
  targetWidth: number
): Promise<{ source: ImageSource; page: PageItem }> {
  const originalBytes = new Uint8Array(await file.arrayBuffer());
  const img = await decodeImage(originalBytes, file.type, file.name);

  const naturalW = img.naturalWidth || img.width;
  const naturalH = img.naturalHeight || img.height;
  if (naturalW === 0 || naturalH === 0) {
    throw new Error(`Image ${file.name} has zero dimensions`);
  }

  const thumbnail = pictureThumbnail(img, targetWidth);

  let embedBytes: Uint8Array;
  let embedMime: "image/jpeg" | "image/png";

  const nativeType = embeddableImageType(originalBytes);
  if (nativeType === "image/jpeg") {
    // Fast path: pdf-lib.embedJpg accepts the original pixels directly,
    // minus the metadata: photos carry GPS position, camera serial and
    // sometimes a whole second image, which would otherwise travel inside
    // the exported PDF without the user knowing.
    //
    // Not possible when there's an EXIF orientation to honour. Phone
    // photos frequently store landscape sensor data with an "Orientation"
    // tag that asks the viewer to rotate on display, and `naturalWidth` /
    // `naturalHeight` above already reflect that rotation. pdf-lib
    // ignores EXIF entirely and sizes the image from the raw SOF marker,
    // so handing it the original pixels while we compute the draw box
    // from the rotated dimensions would stretch the image (see
    // `readJpegExifOrientation`). For anything other than the no-op
    // orientation 1, or a file we can't parse, we re-encode through a
    // canvas, which bakes in the rotation and drops all metadata.
    const stripped =
      readJpegExifOrientation(originalBytes) === 1
        ? stripJpegMetadata(originalBytes)
        : null;
    if (stripped) {
      embedBytes = stripped;
    } else {
      embedBytes = await reencodeAsJpeg(img);
    }
    embedMime = "image/jpeg";
  } else if (nativeType === "image/png") {
    embedBytes = originalBytes;
    embedMime = "image/png";
  } else {
    embedBytes = await reencodeAsPng(img);
    embedMime = "image/png";
  }

  const sourceId = genId("src-img");
  const source: ImageSource = {
    id: sourceId,
    kind: "image",
    name: file.name,
    embedBytes,
    embedMime,
    width: naturalW,
    height: naturalH,
  };
  const page: PageItem = {
    id: genId("page"),
    sourceId,
    sourcePageIndex: 0,
    sourceLabel: file.name,
    rotation: 0,
    orientation: defaultOrientation(naturalW, naturalH),
    baseThumbnail: thumbnail,
    displayThumbnail: thumbnail,
    thumbnailWidth: targetWidth,
    width: naturalW,
    height: naturalH,
    margin: DEFAULT_MARGIN,
    annotations: [],
  };
  return { source, page };
}

/**
 * Turn a list of `RenderedPage` bitmaps (from the `.docx` / `.txt`
 * converters) into one image source + page item per bitmap. The converted
 * file therefore becomes a sequence of independent pages that the user can
 * reorder, rotate, and delete exactly like pages from a real PDF.
 *
 * Each rendered bitmap gets its own `ImageSource` because the rest of the
 * architecture treats an image source as "one page worth of bytes". That
 * keeps duplicate / delete / reset semantics uniform across source kinds.
 */
async function buildPagesFromRenderedPages(
  fileName: string,
  rendered: RenderedPage[]
): Promise<{ sources: ImageSource[]; pages: PageItem[] }> {
  if (rendered.length === 0) {
    throw new Error(`No pages were produced from ${fileName}`);
  }
  const sources: ImageSource[] = [];
  const pages: PageItem[] = [];

  for (let i = 0; i < rendered.length; i++) {
    const { bytes, width, height } = rendered[i];
    const sourceId = genId("src-img");
    sources.push({
      id: sourceId,
      kind: "image",
      name: `${fileName} · p.${i + 1}`,
      embedBytes: bytes,
      embedMime: "image/png",
      width,
      height,
    });

    const thumbnail = await bytesToDataUrl(bytes, "image/png");

    pages.push({
      id: genId("page"),
      sourceId,
      sourcePageIndex: 0,
      sourceLabel: `${fileName} · p.${i + 1}`,
      rotation: 0,
      orientation: defaultOrientation(width, height),
      baseThumbnail: thumbnail,
      displayThumbnail: thumbnail,
      thumbnailWidth: width,
      width,
      height,
      margin: DEFAULT_MARGIN,
      annotations: [],
    });
  }
  return { sources, pages };
}

/**
 * Convert a `Uint8Array` of image bytes to a data URL usable as an `<img>`
 * src. We go via `Blob` + `FileReader` to avoid string-based base64 encoding
 * blowing the call stack for very large bitmaps.
 */
function bytesToDataUrl(
  bytes: Uint8Array,
  mime: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([bytes as BlobPart], { type: mime });
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () =>
      reject(new Error("Failed to read converted page bytes"));
    reader.readAsDataURL(blob);
  });
}

async function loadDocxFile(
  file: File,
  onProgress: (message: string) => void
): Promise<{ sources: ImageSource[]; pages: PageItem[] }> {
  onProgress(`Converting ${file.name} to PDF…`);
  const rendered = await renderDocxToPages(file);
  return buildPagesFromRenderedPages(file.name, rendered);
}

async function loadTextFile(
  file: File,
  onProgress: (message: string) => void
): Promise<{ sources: ImageSource[]; pages: PageItem[] }> {
  onProgress(`Typesetting ${file.name}…`);
  const rendered = await renderTextToPages(file);
  return buildPagesFromRenderedPages(file.name, rendered);
}

type LoadedFile = {
  sources: Source[];
  pages: PageItem[];
  /** A PDF, still open. */
  doc?: OpenPdf;
  /** What the user should know about the file. */
  warning?: string;
};

function discardFile(file: LoadedFile) {
  file.doc?.loadingTask.destroy();
}

/**
 * Read any supported file. Throws an error whose message tells the user why
 * the file could not be added.
 */
async function loadFile(
  file: File,
  thumbnailWidth: number,
  onProgress: (message: string) => void,
  /** Resolves to null when the user skips the file. */
  askPassword: (name: string, incorrect: boolean) => Promise<string | null>,
  /** Those of other files, tried before asking. The right one is added. */
  knownPasswords: Set<string>
): Promise<LoadedFile> {
  onProgress(`Loading ${file.name}…`);
  if (isPdfFile(file)) {
    let password: string | undefined;
    let wasTyped = false;
    const untried = [...knownPasswords];
    while (true) {
      try {
        const { source, pages, damaged, doc } = await loadPdfFile(
          file,
          password
        );
        const warning =
          damaged.length > 0
            ? `damaged pages were left out (${damaged.join(", ")})`
            : undefined;
        if (password) knownPasswords.add(password);
        return { sources: [source], pages, doc, warning };
      } catch (err) {
        if (!(err instanceof PdfPasswordRequiredError)) throw err;
        password = untried.shift();
        if (password) continue;
        onProgress(`Waiting for password for ${file.name}…`);
        const answer = await askPassword(file.name, wasTyped && err.incorrect);
        if (answer === null) throw new Error("password required, skipped");
        password = answer;
        wasTyped = true;
        onProgress(`Loading ${file.name}…`);
      }
    }
  }
  if (isSvgFile(file)) {
    throw new Error(
      "SVG files aren't supported. Export it as PNG or PDF first"
    );
  }
  if (isImageFile(file)) {
    const { source, page } = await loadImageFile(file, thumbnailWidth);
    return { sources: [source], pages: [page] };
  }
  if (isDocxFile(file)) return loadDocxFile(file, onProgress);
  if (isLegacyDocFile(file)) {
    throw new Error("legacy .doc files aren't supported, save as .docx first");
  }
  if (isTextFile(file)) return loadTextFile(file, onProgress);
  throw new Error("unsupported file type");
}

type OriginFile = LoadedFile & { origin: FileOrigin };

/** Notes in the sources which file they are from, to recognise it later. */
async function withOrigin(file: File, loaded: LoadedFile): Promise<OriginFile> {
  const [first] = loaded.sources;
  let kind: FileOrigin["kind"] = "image";
  if (first.kind === "pdf") kind = "pdf";
  else if (isDocxFile(file)) kind = "docx";
  else if (isTextFile(file)) kind = "text";
  const origin: FileOrigin = {
    name: file.name,
    size: file.size,
    kind,
    print: await fingerprint(file),
    pageCount: first.kind === "pdf" ? first.pageCount : loaded.sources.length,
  };
  const sources = loaded.sources.map((s, part) =>
    s.kind === "blank" ? s : { ...s, origin: { file: origin, part } }
  );
  return { ...loaded, sources, origin };
}

/** `loaded` with the number of each page in its file. */
function numberedPages({ sources, pages }: LoadedFile) {
  const byId = new Map(sources.map((s) => [s.id, s]));
  return pages.map((page) => ({ page, n: pageInFile(page, byId.get(page.sourceId)!) }));
}

/**
 * The document of `list`, made from files that were chosen again. `matches` has
 * the index in `files` for each file of the list, or -1 if it is missing. Files
 * that are not in the list go to the end.
 */
function restoredPages(
  list: ChangeList,
  files: OriginFile[],
  matches: number[],
  thumbnailWidth: number
): { sources: Source[]; pages: PageItem[] } {
  const sources: Source[] = files.flatMap((file) => file.sources);
  const numbered = files.map(numberedPages);
  const pages: PageItem[] = [];
  for (const { file, n, w, h, rotation, orientation, margin, edits } of list.pages) {
    let base: PageItem | undefined;
    if (file === undefined) {
      const blank = makeBlankPage({ width: w, height: h }, thumbnailWidth);
      sources.push(blank.source);
      base = blank.page;
    } else {
      base = numbered[matches[file]]?.find((p) => p.n === n)?.page;
    }
    if (!base) continue;
    pages.push({
      ...base,
      id: genId("page"), // the same page may be there twice
      rotation,
      orientation,
      margin,
      annotations: edits.map((edit) => ({ ...edit, id: genId("edit") })),
    });
  }
  const others = files.filter((_, i) => !matches.includes(i));
  return { sources, pages: [...pages, ...others.flatMap((file) => file.pages)] };
}

/**
 * Build a blank page. Caller splices the result into state.
 */
function makeBlankPage(
  paper: { width: number; height: number },
  targetWidth: number
): {
  source: BlankSource;
  page: PageItem;
} {
  const { width, height } = paper;
  const thumbnail = makeBlankThumbnail(width, height, targetWidth);
  const sourceId = genId("src-blank");
  const source: BlankSource = {
    id: sourceId,
    kind: "blank",
    name: "Blank page",
    width,
    height,
  };
  const page: PageItem = {
    id: genId("page"),
    sourceId,
    sourcePageIndex: 0,
    sourceLabel: "Blank page",
    rotation: 0,
    orientation: defaultOrientation(width, height),
    baseThumbnail: thumbnail,
    displayThumbnail: thumbnail,
    thumbnailWidth: targetWidth,
    width,
    height,
    paper,
    margin: DEFAULT_MARGIN,
    annotations: [],
  };
  return { source, page };
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

/**
 * Thumbnail zoom levels map to Tailwind `minmax()` grid-template values.
 * Smaller min = more columns per row. We use CSS grid `auto-fill` so the
 * column count reflows automatically with the viewport.
 *
 * Mobile uses S/M/L only: S is tighter than desktop XS; M and L match
 * desktop S and M column widths. Desktop keeps XS–XL.
 */
const DESKTOP_ZOOM_LEVELS = [
  { id: "xs", label: "XS", minWidth: 110 },
  { id: "sm", label: "S", minWidth: 150 },
  { id: "md", label: "M", minWidth: 200 },
  { id: "lg", label: "L", minWidth: 260 },
  { id: "xl", label: "XL", minWidth: 340 },
] as const;

/** `xxs` is mobile-only (labeled "S"); ids `sm` / `md` share desktop min widths. */
const MOBILE_ZOOM_LEVELS = [
  { id: "xxs", label: "S", minWidth: 92 },
  { id: "sm", label: "M", minWidth: 150 },
  { id: "md", label: "L", minWidth: 200 },
] as const;

type ZoomLevelId =
  | (typeof DESKTOP_ZOOM_LEVELS)[number]["id"]
  | (typeof MOBILE_ZOOM_LEVELS)[number]["id"];

const ZOOM_MIN_WIDTH: Record<ZoomLevelId, number> = {
  xxs: MOBILE_ZOOM_LEVELS[0].minWidth,
  xs: DESKTOP_ZOOM_LEVELS[0].minWidth,
  sm: DESKTOP_ZOOM_LEVELS[1].minWidth,
  md: DESKTOP_ZOOM_LEVELS[2].minWidth,
  lg: DESKTOP_ZOOM_LEVELS[3].minWidth,
  xl: DESKTOP_ZOOM_LEVELS[4].minWidth,
};

/** Aligns with Tailwind `md` (768px). */
const MOBILE_ZOOM_MQ = "(max-width: 767px)";

function subscribeIsMobile(onStoreChange: () => void) {
  const mq = window.matchMedia(MOBILE_ZOOM_MQ);
  mq.addEventListener("change", onStoreChange);
  return () => mq.removeEventListener("change", onStoreChange);
}

function getIsMobileSnapshot() {
  return window.matchMedia(MOBILE_ZOOM_MQ).matches;
}

function getIsMobileServerSnapshot() {
  return false;
}

function useIsMobileViewport() {
  return useSyncExternalStore(
    subscribeIsMobile,
    getIsMobileSnapshot,
    getIsMobileServerSnapshot
  );
}

function normalizeZoomId(id: ZoomLevelId, isMobile: boolean): ZoomLevelId {
  if (isMobile) {
    if (id === "lg" || id === "xl") return "md";
    if (id === "xs") return "xxs";
    return id;
  }
  if (id === "xxs") return "xs";
  return id;
}

/**
 * Bitmap width for page previews: scales with the grid column minimum for the
 * active zoom tier (see `gridTemplateColumns`), device pixel ratio (up to 3×),
 * and a small quality factor so cards stay sharp when `minmax(..., 1fr)` makes
 * them wider than `minCol`. Capped to limit memory on very large documents.
 */
function thumbnailTargetWidthForZoom(
  zoomId: ZoomLevelId,
  isMobile: boolean
): number {
  const id = normalizeZoomId(zoomId, isMobile);
  const minCol = ZOOM_MIN_WIDTH[id];
  const dpr =
    typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const effectiveDpr = Math.min(3, Math.max(1, dpr));
  /** Cards often span wider than `minCol` on large viewports; boosts perceived sharpness. */
  const quality = 1.5;
  const w = Math.round(minCol * effectiveDpr * quality);
  return Math.min(2400, Math.max(220, w));
}

/**
 * Bitmap width (px) for the fullscreen page editor's backdrop render.
 * Sized for pinch-zoom: the stage can magnify up to 5×, so the bitmap
 * needs real headroom over the on-screen size or zoomed text turns to
 * mush. Retina displays get the larger tier; the cap keeps the transient
 * canvas (w × h × 4 bytes) affordable since only one page renders at a
 * time.
 */
function editorRenderWidth(): number {
  const dpr =
    typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  return dpr >= 1.5 ? 3200 : 2400;
}

/**
 * Render the upright, unedited page. `pool` keeps files open between pages;
 * the caller closes them.
 */
async function renderBaseThumbnail(
  src: Source,
  pageIndex: number,
  targetWidth: number,
  pool: PdfPool
): Promise<string> {
  if (src.kind === "image") return bakeImageThumbnailFromSource(src, targetWidth);
  if (src.kind === "blank") {
    return makeBlankThumbnail(src.width, src.height, targetWidth);
  }
  const doc = await pool.get(src.id, () => openPdf(copyBytesForPdfjs(src.bytes)));
  return takeDataUrl(await renderPdfPage(doc, pageIndex, targetWidth));
}

/**
 * Render a high-resolution upright bitmap of a page for the fullscreen
 * editor (grid thumbnails are too small to edit against). Same rendering
 * paths as the thumbnail pipeline, at `editorRenderWidth()`.
 */
async function renderEditorImage(
  src: Source,
  page: PageItem
): Promise<EditorPageImage> {
  let dataUrl: string;
  let uprightWidth: number;
  let uprightHeight: number;

  if (src.kind === "pdf") {
    const doc = await openPdf(copyBytesForPdfjs(src.bytes));
    try {
      const canvas = await renderPdfPage(
        doc,
        page.sourcePageIndex,
        editorRenderWidth()
      );
      uprightWidth = canvas.width;
      uprightHeight = canvas.height;
      dataUrl = takeDataUrl(canvas); // last, it empties the canvas
    } finally {
      doc.loadingTask.destroy();
    }
  } else if (src.kind === "image") {
    dataUrl = await bytesToDataUrl(src.embedBytes, src.embedMime);
    uprightWidth = src.width;
    uprightHeight = src.height;
  } else {
    dataUrl = makeBlankThumbnail(
      src.width,
      src.height,
      editorRenderWidth()
    );
    uprightWidth = src.width;
    uprightHeight = src.height;
  }

  // The editor shows the page at its current display rotation; the
  // upright dims still describe the annotation coordinate space.
  const displayUrl = await renderRotatedThumbnail(dataUrl, page.rotation);
  return { displayUrl, uprightWidth, uprightHeight };
}

/** Render the part `crop` of the page as the editor shows it. */
async function renderRegion(
  doc: OpenPdf,
  page: PageItem,
  crop: NormRect,
  pixelWidth: number
): Promise<string> {
  const pdfPage = await doc.getPage(page.sourcePageIndex + 1);
  // `rotation` is absolute in pdf.js, so add the page's own rotation.
  const rotation = (pdfPage.rotate + page.rotation) % 360;
  const base = pdfPage.getViewport({ scale: 1, rotation });
  const fullWidth = Math.min(12000, pixelWidth / Math.max(0.01, crop.w));
  const viewport = pdfPage.getViewport({
    scale: fullWidth / base.width,
    rotation,
  });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width * crop.w));
  canvas.height = Math.max(1, Math.round(viewport.height * crop.h));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  // pdf.js always paints the full page; shifting the transform makes
  // the canvas act as a window onto the crop.
  ctx.translate(
    -Math.round(viewport.width * crop.x),
    -Math.round(viewport.height * crop.y)
  );
  await drawPdfPage(pdfPage, { canvas, canvasContext: ctx, viewport });
  pdfPage.cleanup();
  return takeDataUrl(canvas);
}

const EMPTY_METADATA: PdfMetadata = { title: "", author: "", subject: "" };

type ExtractTextDialogState =
  | { status: "loading" }
  | { status: "ready"; text: string }
  | { status: "error"; message: string };

/** Default starting rotation for the empty-state field. */
const DEFAULT_ROTATION: Rotation = 0;

// ---------------------------------------------------------------------------
// Undo / redo
//
// A history entry captures the full user-visible document state: the source
// list (so re-uploads restore cleanly), the displayed page list (order,
// rotations, baked thumbnails), and the selection. Snapshots store
// references, not deep clones — every mutating code path already produces
// fresh arrays/objects, so aliasing earlier entries is safe.
// ---------------------------------------------------------------------------

type HistorySnapshot = {
  sources: Source[];
  pages: PageItem[];
  selectedIds: Set<string>;
  selectionAnchor: string | null;
  /**
   * Options that belong to one document and start afresh with the next. Only
   * entries of steps that reset them have them, and the one that undo or redo
   * makes in exchange.
   */
  settings?: ExportSettings;
  /** Set on the entry from before this load added its first page. */
  load?: FileLoad;
  /** Files were still being added, and that was stopped. */
  isIncomplete?: boolean;
};

type ExportSettings = {
  pageSizeId: PageSizeId;
  metadata: PdfMetadata;
  fileName: string;
  password: string;
  addPageNumbers: boolean;
  removeHidden: boolean;
};

const DEFAULT_SETTINGS: ExportSettings = {
  pageSizeId: DEFAULT_PAGE_SIZE,
  metadata: EMPTY_METADATA,
  fileName: "",
  password: "",
  addPageNumbers: false,
  removeHidden: false,
};

/** One call of `addFiles`. */
type FileLoad = {
  isCancelled: boolean;
  /** It has an undo entry, which is made with its first page. */
  isRecorded: boolean;
  /** The user went back to before it. */
  isUndone: boolean;
  /** What could be redone when it was started. Its first page ends that. */
  oldRedo: ReadonlySet<HistorySnapshot>;
  /** Where its next pages go, otherwise to the end. */
  place: Place | undefined;
  /**
   * The pages at its start and all that came since, also those that are gone:
   * a neighbour takes over when the page of `place` is deleted.
   */
  order: { id: string }[];
  /** The pages it has added at a chosen place. */
  insertedIds: Set<string>;
  /** Its files for the remembered changes, until all are read. */
  held: OriginFile[];
  startedAt: Whereabouts;
};

/** What the user was looking at. */
type Whereabouts = {
  focused: Element | null;
  scrollY: number;
  error?: string | null;
};

const findCard = (id: string) =>
  document.querySelector<HTMLElement>(`[data-page-id="${CSS.escape(id)}"]`);

const focusPage = (page: PageItem | undefined) =>
  page && findCard(page.id)?.focus({ preventScroll: true });

/** For a message above the pages whose pressed button is gone. */
const focusPageOrAddFiles = () =>
  (
    document.querySelector<HTMLElement>("[data-page-id]") ??
    document.querySelector<HTMLElement>("[data-add-files]")
  )?.focus({ preventScroll: true });

/** Somebody types there, or has a menu open that closes without the focus. */
const isInUse = (element: Element | null) =>
  !!element?.matches("input, textarea, select, [data-open-menu] *");

/** Files dragged over the grid: where they would be inserted. */
type DropMark = Place & { edge: Edge };

const isSameMark = (a: DropMark | null, b: DropMark | null) =>
  a?.id === b?.id && a?.edge === b?.edge;

/** Whether all of it can be seen: not under a bar or past the edge of the window. */
function isInView(element: Element): boolean {
  const { left, width, top, bottom } = element.getBoundingClientRect();
  return [top + 1, bottom - 1].every((y) =>
    element.contains(document.elementFromPoint(left + width / 2, y))
  );
}

/** Whether both would give the same download. Previews don't matter. */
function hasSameContent(a: PageItem[], b: PageItem[]): boolean {
  const same = (p: PageItem, q: PageItem) =>
    p.id === q.id &&
    p.rotation === q.rotation &&
    p.orientation === q.orientation &&
    p.margin === q.margin &&
    p.annotations === q.annotations;
  return a.length === b.length && a.every((p, i) => same(p, b[i]));
}

/** What the user should check in a finished download, or "" if nothing. */
function exportWarnings(built: {
  incompleteFiles: string[];
  filesAsPictures: string[];
  damagedPictures: string[];
}): string {
  const { incompleteFiles, filesAsPictures, damagedPictures } = built;
  const warnings: string[] = [];
  if (incompleteFiles.length > 0) {
    warnings.push(
      `Some form text or markings in ${incompleteFiles.join(", ")} could not be included in the download. Check the result before you use it.`
    );
  }
  if (filesAsPictures.length > 0) {
    warnings.push(
      `Some pages of ${filesAsPictures.join(", ")} were saved as pictures, because parts of the file can't be read. They look the same, but their text can't be selected.`
    );
  }
  if (damagedPictures.length > 0) {
    warnings.push(
      `Some pictures in ${damagedPictures.join(", ")} are damaged and may be missing in the download. Check the result before you use it.`
    );
  }
  return warnings.join("\n");
}

const NOTHING_SAVED = "Cancelled. Nothing was saved.";
const LOST_OPTIONS = "Turned off together with the old pages:";
const PASSWORD_NOT_KEPT =
  "The export password was not kept. If you need one, set it again under Options.";
const STOPPED_FILES =
  "Removing the pages also stopped files that were still being added. Add them again if you need them.";
const ADD_FILES_ERROR = "Some files could not be added:";

export default function PdfEditor() {
  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  const [sources, setSources] = useState<Source[]>([]);
  const [pages, setPages] = useState<PageItem[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadingMessage, setLoadingMessage] = useState("");

  // When adding a password-protected PDF, pdf.js throws a PasswordException
  // before we can render anything. We park the file here so a modal can
  // collect a password asynchronously; submitting resolves the pending
  // promise created inside `addFiles` and the load retries inline.
  const [passwordPrompt, setPasswordPrompt] = useState<{
    fileName: string;
    incorrect: boolean;
    resolve: (password: string | null) => void;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // It sits above the pages, so it may be far off screen.
    if (error) errorRef.current?.scrollIntoView({ block: "center" });
  }, [error]);
  const [isExporting, setIsExporting] = useState(false);
  /** Of a download that takes long, otherwise null. */
  const [exportPercent, setExportPercent] = useState<number | null>(null);
  const [isUnlockedNoticeRead, setIsUnlockedNoticeRead] = useState(false);
  const exportAbortRef = useRef<AbortController>(undefined);
  /** What a screen reader says about changes that can only be seen. */
  const [announcement, setAnnouncement] = useState("");
  const announce = (message: string) =>
    setAnnouncement((shown) => nextSpoken(shown, message));
  const [isDragOverDrop, setIsDragOverDrop] = useState(false);
  /** Null: files that are dropped now go to the end. */
  const [dropMark, setDropMark] = useState<DropMark | null>(null);
  // The dismissible note about PDF at the top of the page. Once closed it
  // stays closed for the session (no persistence — a reload brings it back).
  const [showAdobeBanner, setShowAdobeBanner] = useState(true);

  /**
   * Set of currently selected page ids. Selection drives bulk operations
   * (rotate / delete / duplicate) and the keyboard shortcuts. An empty set
   * means "operate on the single page whose button was clicked" for
   * per-card actions, or "all pages" for toolbar actions.
   */
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  /**
   * Anchor id used for shift-click range selection. Reset to `null` on
   * plain click or clear. `null` means "start the next range at the
   * clicked page".
   */
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);

  /** Null until the user picks one: medium, which is smaller on phones. */
  const [chosenZoomId, setChosenZoomId] = useState<ZoomLevelId | null>(null);
  const isMobileViewport = useIsMobileViewport();
  const zoomId = chosenZoomId
    ? normalizeZoomId(chosenZoomId, isMobileViewport)
    : isMobileViewport
      ? "sm"
      : "md";

  const [pageSizeId, setPageSizeId] = useState<PageSizeId>(DEFAULT_PAGE_SIZE);
  const [metadata, setMetadata] = useState<PdfMetadata>(EMPTY_METADATA);
  const [isMetadataOpen, setIsMetadataOpen] = useState(false);
  /**
   * User-supplied export filename (without the `.pdf` extension — we append
   * it at save time). Empty string means "derive a default from the loaded
   * sources" (see `handleDownload`).
   */
  const [fileName, setFileName] = useState("");
  /**
   * Optional password. When non-empty, the exported PDF is encrypted and
   * opens with it, without restrictions (see `src/lib/pdf-password.ts`).
   */
  const [password, setPassword] = useState("");
  /** Goes up when the password needs a change; each time opens its field. */
  const [passwordRequests, setPasswordRequests] = useState(0);
  /**
   * When true, every exported page gets its 1-based number stamped
   * bottom-center (export-time only — thumbnails don't preview it).
   */
  const [addPageNumbers, setAddPageNumbers] = useState(false);
  /** Save pages as pictures, so that nothing invisible stays in the file. */
  const [removeHidden, setRemoveHidden] = useState(false);
  const settingsRef = useRef(DEFAULT_SETTINGS);
  useEffect(() => {
    settingsRef.current = {
      pageSizeId,
      metadata,
      fileName,
      password,
      addPageNumbers,
      removeHidden,
    };
  }, [pageSizeId, metadata, fileName, password, addPageNumbers, removeHidden]);
  const [extractTextDialog, setExtractTextDialog] =
    useState<ExtractTextDialogState | null>(null);
  const [isSplitDialogOpen, setIsSplitDialogOpen] = useState(false);
  /** Invalidates async extract when the dialog is dismissed mid-flight. */
  const extractTextGenRef = useRef(0);
  /** Page currently open in the fullscreen content editor. `null` = closed. */
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [editingHistory, setEditingHistory] =
    useState<PageAnnotationHistory | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  /** Where the files chosen in the open file dialog go. */
  const pickedPlaceRef = useRef<Place>(undefined);
  const gridRef = useRef<HTMLDivElement>(null);
  /**
   * The current pages and sources, even if React has not rendered them yet:
   * files arrive at any moment, and a click that starts from the list on
   * screen would drop them. So nothing else may call the two setters.
   */
  const pagesRef = useRef<PageItem[]>([]);
  const sourcesRef = useRef<Source[]>([]);
  const changePages = (change: (pages: PageItem[]) => PageItem[]) => {
    pagesRef.current = change(pagesRef.current);
    setPages(pagesRef.current);
  };
  const changeSources = (change: (sources: Source[]) => Source[]) => {
    sourcesRef.current = change(sourcesRef.current);
    setSources(sourcesRef.current);
  };
  /**
   * The pages in the order without the user's moves. Pages that are gone stay
   * in it: undo can bring them back, and it is no part of the undo steps.
   */
  const originalRef = useRef<{ id: string }[]>([]);
  const [original, setOriginal] = useState<{ id: string }[]>([]);
  /** One per `addFiles` call that is still waiting or running. */
  const activeLoadsRef = useRef(new Set<FileLoad>());
  const addToOriginal = (added: PageItem[], places: Place[]) => {
    const ids = added.map(({ id }) => ({ id }));
    originalRef.current = insertPages(originalRef.current, ids, places);
    for (const load of activeLoadsRef.current) {
      load.order = insertPages(load.order, ids, places);
    }
    setOriginal(originalRef.current);
  };
  const selectedIdsRef = useRef<Set<string>>(new Set());
  const selectionAnchorRef = useRef<string | null>(null);

  useEffect(() => {
    selectedIdsRef.current = selectedIds;
  }, [selectedIds]);
  useEffect(() => {
    selectionAnchorRef.current = selectionAnchor;
  }, [selectionAnchor]);

  useEffect(() => stopZoomIntoFields(), []);
  useEffect(() => void removeOldExports(), []);

  // Fetch what Download needs as soon as there is work to lose. A lost
  // connection or a new version on the server can then no longer prevent it.
  const hasWork = pages.length > 0;
  useEffect(() => {
    if (hasWork) preloadPdfLib();
  }, [hasWork]);

  /** PDFs kept open while thumbnails are rendered. */
  const [previewPool] = useState(() => createPdfPool());
  usePageThumbnails({
    pages,
    width: thumbnailTargetWidthForZoom(zoomId, isMobileViewport),
    renderBase: (page, width) => {
      const src = sourcesRef.current.find((s) => s.id === page.sourceId);
      if (!src) return Promise.resolve(page.baseThumbnail);
      return orGiveUp(
        renderBaseThumbnail(src, page.sourcePageIndex, width, previewPool)
      ).catch((err) => {
        previewPool.close(src.id); // its worker may be dead
        throw err;
      });
    },
    bake: bakeDisplayThumbnail,
    update: changePages,
    onSourceDone: previewPool.close,
    onIdle: previewPool.closeAll,
  });

  // -------------------------------------------------------------------------
  // History (undo / redo)
  //
  // We track history via refs because most mutating callbacks read their
  // "current" value from the parallel `*Ref` values above; rendering only
  // needs to know whether each stack is non-empty.
  // -------------------------------------------------------------------------
  /**
   * Per-page fine-grained edit history, keyed by page id. Lives here (not
   * in the editor component) so closing and reopening the editor keeps the
   * full undo/redo stacks for every page. Cleared by Reset / Clear.
   */
  const annotationHistoryRef = useRef(
    new Map<string, PageAnnotationHistory>()
  );

  const pastRef = useRef<HistorySnapshot[]>([]);
  const futureRef = useRef<HistorySnapshot[]>([]);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  /** Add an undo or redo step. Old ones lose their previews, see `undo-memory.ts`. */
  const pushStep = (steps: HistorySnapshot[], step: HistorySnapshot) => {
    steps.push(step);
    const old = steps.at(-1 - STEPS_WITH_PREVIEWS);
    if (old) old.pages = withoutPreviews(old.pages);
  };
  const historyChanged = () => {
    setCanUndo(pastRef.current.length > 0);
    setCanRedo(futureRef.current.length > 0);
  };

  /** Above what is already shown, so that no message replaces another. */
  const addMessage = (message: string) =>
    setError((prev) => {
      if (prev?.includes(message)) return prev;
      return prev ? `${message}\n\n${prev}` : message;
    });

  const dropMessage = (message: string) =>
    setError((prev) => {
      const others = prev?.split("\n\n").filter((part) => part !== message);
      return others?.join("\n\n") || null;
    });

  /** The password changes, so the message of a stopped download goes. */
  const dropPasswordMessage = (oldPassword: string) => {
    const problem = passwordProblem(oldPassword);
    if (problem) dropMessage(problem);
  };

  const takeSnapshot = (): HistorySnapshot => ({
    sources: sourcesRef.current,
    pages: pagesRef.current,
    selectedIds: new Set(selectedIdsRef.current),
    selectionAnchor: selectionAnchorRef.current,
  });

  /**
   * Push the current state onto the undo stack and clear the redo stack.
   * Must be called BEFORE the mutation (synchronously, not inside a
   * setState updater) so the snapshot reflects the pre-change state.
   */
  const pushHistory = (extra?: Partial<HistorySnapshot>) => {
    pushStep(pastRef.current, { ...takeSnapshot(), ...extra });
    // Steps undone while a file was loading can still be redone.
    const { load } = extra ?? {};
    futureRef.current = load
      ? futureRef.current.filter((snap) => !load.oldRedo.has(snap))
      : [];
    pastRef.current = stepsWithinLimit(pastRef.current, [
      takeSnapshot(),
      ...futureRef.current,
    ]);
    historyChanged();
  };

  /** Before pages go: the focus must not disappear with their buttons. */
  const focusPageAfter = (ids: ReadonlySet<string>) => {
    if (document.activeElement === document.body) return;
    const all = pagesRef.current;
    const first = all.findIndex((p) => ids.has(p.id));
    const next =
      all.slice(first).find((p) => !ids.has(p.id)) ?? all[first - 1];
    focusPage(next);
  };

  const applySnapshot = (snap: HistorySnapshot) => {
    // The page editor's own undo steps no longer fit pages whose edits change.
    const editsBefore = new Map(
      pagesRef.current.map((p) => [p.id, p.annotations])
    );
    for (const p of snap.pages) {
      if (editsBefore.get(p.id) !== p.annotations) {
        annotationHistoryRef.current.delete(p.id);
      }
    }
    // A new page has the focus, and may be about to go.
    const kept = new Set(snap.pages.map((p) => p.id));
    const gone = [...editsBefore.keys()].filter((id) => !kept.has(id));
    const cell = [...(gridRef.current?.children ?? [])].find((c) => c.contains(document.activeElement));
    const focused = cell?.querySelector<HTMLElement>("[data-page-id]")?.dataset.pageId;
    if (focused && gone.includes(focused)) focusPageAfter(new Set(gone));
    // The bar with the actions goes together with the selection.
    if (
      snap.selectedIds.size === 0 &&
      document.activeElement?.closest("[data-selection-bar]")
    ) {
      const stays = pagesRef.current.filter((p) => kept.has(p.id));
      focusPage(stays.find((p) => selectedIdsRef.current.has(p.id)) ?? stays[0]);
    }
    if (snap.settings) applySettings(snap.settings);
    changeSources(() => snap.sources);
    changePages((shown) => withPreviewsOf(snap.pages, shown));
    setSelectedIds(new Set(snap.selectedIds));
    setSelectionAnchor(snap.selectionAnchor);
  };

  const applySettings = (settings: ExportSettings) => {
    dropPasswordMessage(settingsRef.current.password);
    settingsRef.current = settings; // an undo may come before the next render
    setPageSizeId(settings.pageSizeId);
    setMetadata(settings.metadata);
    setFileName(settings.fileName);
    setPassword(settings.password);
    setAddPageNumbers(settings.addPageNumbers);
    setRemoveHidden(settings.removeHidden);
  };

  /** Say which protection the next download no longer has. */
  const reportLostOptions = (
    before: (ExportSettings | undefined)[],
    now: ExportSettings
  ) => {
    const lost = [
      !now.password && before.some((s) => s?.password) && "export password",
      !now.removeHidden &&
        before.some((s) => s?.removeHidden) &&
        "“Remove hidden content”",
    ].filter(Boolean);
    // An older message may be about options that undo has just brought back.
    setError((prev) => {
      const others = prev
        ?.split("\n\n")
        .filter((part) => !part.startsWith(LOST_OPTIONS));
      return others?.join("\n\n") || null;
    });
    if (lost.length > 0) {
      addMessage(
        `${LOST_OPTIONS} ${lost.join(" and ")}. If these pages need that, set it again under Options.`
      );
    }
  };

  /** Swap the current state for the last one in `from`. */
  const step = (
    from: RefObject<HistorySnapshot[]>,
    to: RefObject<HistorySnapshot[]>
  ) => {
    const target = from.current.pop();
    if (!target) return;
    pushStep(to.current, {
      ...takeSnapshot(),
      settings: target.settings && settingsRef.current,
      load: target.load,
    });
    if (target.load) target.load.isUndone = from === pastRef;
    if (target.settings) {
      // Without pages it is said when the next file is added.
      const before = target.pages.length > 0 ? [settingsRef.current] : [];
      reportLostOptions(before, target.settings);
    }
    dropMessage(STOPPED_FILES); // the pages may be gone again
    if (target.isIncomplete) addMessage(STOPPED_FILES);
    applySnapshot(target);
    historyChanged();
    announce(from === pastRef ? "Undone." : "Redone.");
  };
  const undo = () => step(pastRef, futureRef);
  const redo = () => step(futureRef, pastRef);

  /** For the buttons shown without pages: they disappear with a click. */
  const bringPagesBack = (change: () => void) => {
    flushSync(change);
    document
      .querySelector<HTMLElement>("[data-page-id]")
      ?.focus({ preventScroll: true });
  };

  // Separate sensors for mouse vs touch so mobile users can still scroll
  // the page with a finger drag: touch activates the sort only on a
  // press-and-hold (250ms). Mouse drags activate immediately after 5px
  // of movement as before. Without this split, a PointerSensor with a
  // distance constraint on mobile either hijacks vertical scrolling
  // (touch-action: none) or never activates at all.
  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: { distance: 5 },
    }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 250, tolerance: 5 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
      // Enter is left out of `start` because it selects the page.
      keyboardCodes: {
        start: ["Space"],
        end: ["Space", "Enter"],
        cancel: ["Escape"],
      },
    })
  );

  // -------------------------------------------------------------------------
  // Changes from before the browser closed the tab (see "Remembering the
  // changes" below)
  // -------------------------------------------------------------------------

  /** What was found at the start. Offered until files are added. */
  const [offer, setOffer] = useState(() =>
    isNativePlatform() ? null : storedChanges()
  );
  const offerRef = useRef(offer);
  /** Files chosen for it, as long as others are missing. */
  const heldFilesRef = useRef<OriginFile[]>([]);
  const [missingFiles, setMissingFiles] = useState<string[]>([]);
  /** Files chosen for it that all belong to another document. */
  const [otherFiles, setOtherFiles] = useState<OriginFile[]>([]);
  /** The changes were applied; the files that may not be the same as before. */
  const [backNote, setBackNote] = useState<string[] | null>(null);
  const endOffer = () => {
    offerRef.current = null;
    heldFilesRef.current = [];
    setOffer(null);
    setMissingFiles([]);
    setOtherFiles([]);
  };
  const deleteOffer = () => {
    endOffer();
    forgetChanges();
  };

  // -------------------------------------------------------------------------
  // Loading new files
  // -------------------------------------------------------------------------

  /** Loads run one after the other, so files keep the order they came in. */
  const loadQueueRef = useRef(Promise.resolve());
  /** Answers the last question for a password, on screen or about to be. */
  const answerPromptRef = useRef<(password: string | null) => void>(undefined);

  const stopLoading = () => {
    for (const load of activeLoadsRef.current) load.isCancelled = true;
    activeLoadsRef.current.clear();
    // New files must not wait for the one that is still being read.
    loadQueueRef.current = Promise.resolve();
    answerPromptRef.current?.(null);
    setIsLoading(false);
    setLoadingMessage("");
  };

  /** Files that were already added stay. */
  const cancelLoading = () => {
    flushSync(stopLoading);
    announce("Stopped adding files.");
    // The pressed button is gone.
    document
      .querySelector<HTMLElement>("[data-add-files]")
      ?.focus({ preventScroll: true });
  };

  const newLoad = (startedAt: Whereabouts, place?: Place): FileLoad => ({
    isCancelled: false,
    isRecorded: false,
    isUndone: false,
    oldRedo: new Set(futureRef.current),
    place,
    order: pagesRef.current.map(({ id }) => ({ id })),
    insertedIds: new Set(),
    held: [],
    startedAt,
  });

  /** Without a `place` the pages go to the end. */
  const addFiles = (fileList: FileList | File[], place?: Place) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    const startedAt = whereabouts();
    if (activeLoadsRef.current.size === 0) {
      setError(null);
      startedAt.error = null; // the same message may come again
      if (pagesRef.current.length === 0) knownPasswordsRef.current.clear();
    }
    setIsLoading(true);
    if (offerRef.current && isTooOld(offerRef.current)) deleteOffer();
    const load = newLoad(startedAt, place);
    activeLoadsRef.current.add(load);
    loadQueueRef.current = loadQueueRef.current.then(async () => {
      if (load.isCancelled) return;
      await loadFiles(files, load);
      if (!activeLoadsRef.current.delete(load)) return; // cancelled meanwhile
      if (activeLoadsRef.current.size === 0) {
        setIsLoading(false);
        setLoadingMessage("");
      }
    });
  };

  /** Whether the user cleared or went back, so nothing more may be added. */
  const isStopped = (load: FileLoad) => {
    if (load.isUndone && !load.isCancelled) {
      load.isCancelled = true;
      addMessage("Adding files was undone, so the remaining ones were not added.");
    }
    return load.isCancelled;
  };

  /** Add what was read from one file, unless the load was stopped. */
  const appendPages = (
    load: FileLoad,
    newSources: Source[],
    newPages: PageItem[]
  ) => {
    if (isStopped(load)) return;
    // One undo step for the whole batch, made only once there is something
    // to undo. Steps that can be redone stay, and get the new pages as well.
    if (!load.isRecorded) {
      // The options of removed pages must not reach a new document unseen.
      const isNewDocument = pagesRef.current.length === 0;
      const settings = settingsRef.current;
      // Clear and undo have already reset them, but their steps have the old
      // ones. `pushHistory` drops the redo steps, so look before that.
      const before = [
        settings,
        pastRef.current.at(-1)?.settings,
        futureRef.current.at(-1)?.settings,
      ];
      pushHistory({ load, settings: isNewDocument ? settings : undefined });
      load.isRecorded = true;
      load.oldRedo = new Set(); // or the steps it ended would stay in memory
      if (isNewDocument) {
        changeSources(() => []); // the undo steps still have the old ones
        applySettings(DEFAULT_SETTINGS);
        reportLostOptions(before, DEFAULT_SETTINGS);
        setIsUnlockedNoticeRead(false);
        setBackNote(null);
      }
    }
    // The user may have made changes since this batch began. Undoing those
    // must not remove files that arrived later.
    const later = pastRef.current.slice(
      pastRef.current.findIndex((snap) => snap.load === load) + 1
    );
    const places = load.place ? placesAround(load.order, load.place) : [];
    for (const snap of [...later, ...futureRef.current]) {
      snap.sources = [...snap.sources, ...newSources];
      snap.pages = insertPages(snap.pages, newPages, places);
    }
    const add = () => {
      changeSources((prev) => [...prev, ...newSources]);
      changePages((prev) => insertPages(prev, newPages, places));
      addToOriginal(newPages, places);
    };
    if (places.length === 0) return add();

    // The next file of the batch goes behind this one.
    const last = newPages.at(-1);
    if (last) load.place = { id: last.id, side: "after" };
    const isFirst = load.insertedIds.size === 0;
    for (const { id } of newPages) load.insertedIds.add(id);
    flushSync(add);
    if (isFirst) showInserted(newPages[0].id, load.startedAt);
  };

  const whereabouts = (): Whereabouts => ({
    focused: document.activeElement,
    scrollY: window.scrollY,
    error: errorRef.current?.textContent,
  });

  /**
   * Go to a page that was inserted in the middle of the document, unless the
   * user has turned to something else since `before`.
   */
  const showInserted = (id: string, before: Whereabouts) => {
    // The arrow keys and Space go on moving that page.
    if (gridRef.current?.querySelector("[data-moving]")) return;
    const now = whereabouts();
    const hasMovedOn =
      now.focused !== document.body && now.focused !== before.focused;
    const card = findCard(id);
    if (hasMovedOn || isInUse(now.focused) || !card) return;
    card.focus({ preventScroll: true });
    // What is wrong with another file must stay in view.
    const hasNewError = !!now.error && now.error !== before.error;
    const hasScrolled =
      Math.abs(now.scrollY - before.scrollY) > window.innerHeight / 2;
    if (hasNewError || hasScrolled || isInView(card)) return;
    card.scrollIntoView({ block: "center" });
  };

  const announceInserted = (ids: ReadonlySet<string>) => {
    const count = pagesRef.current.filter((p) => ids.has(p.id)).length;
    const first = pagesRef.current.findIndex((p) => ids.has(p.id)) + 1;
    if (count === 1) announce(`Inserted as page ${first}.`);
    if (count > 1) announce(`Inserted ${pagesText(count)}, starting at page ${first}.`);
  };

  /** Of the files of this document, so that nobody types the same one twice. */
  const knownPasswordsRef = useRef(new Set<string>());

  const askPassword = async (name: string, incorrect: boolean) => {
    const answer = await new Promise<string | null>((resolve) => {
      answerPromptRef.current = resolve;
      setPasswordPrompt({ fileName: name, incorrect, resolve });
    });
    setPasswordPrompt(null);
    return answer;
  };

  const loadFiles = async (files: File[], load: FileLoad) => {
    let addedPages = 0;
    /** The files are for the remembered changes, which are applied at the end. */
    const isForOffer = offerRef.current !== null;
    // Shown at once: after a batch was stopped nobody would hear of it.
    const reportFailure = (file: File, reason: string) => {
      if (load.isCancelled) return;
      const line = `\n• ${file.name}: ${reason}`;
      setError((prev) => {
        if (prev?.includes(ADD_FILES_ERROR)) return prev + line;
        return `${prev ? `${prev}\n\n` : ""}${ADD_FILES_ERROR}${line}`;
      });
    };
    const thumbW = thumbnailTargetWidthForZoom(zoomId, isMobileViewport);

    for (let i = 0; i < files.length; i++) {
      if (load.isCancelled) return;
      const file = files[i];
      const progress = files.length > 1 ? `(${i + 1}/${files.length}) ` : "";
      try {
        const plain = await loadFile(
          file,
          thumbW,
          (message) => {
            if (!load.isCancelled) setLoadingMessage(progress + message);
          },
          async (name, incorrect) =>
            isStopped(load) ? null : askPassword(name, incorrect),
          knownPasswordsRef.current
        );
        const loaded = await withOrigin(file, plain);
        if (load.isCancelled) {
          discardFile(loaded);
          return;
        }
        // The previews are rendered next, and close it when they are done.
        if (loaded.doc) previewPool.add(loaded.sources[0].id, loaded.doc);
        if (isForOffer) load.held.push(loaded);
        else appendPages(load, loaded.sources, loaded.pages);
        if (!load.isCancelled) addedPages += loaded.pages.length;
        if (loaded.warning) reportFailure(file, loaded.warning);
      } catch (err) {
        console.error(`Failed to load ${file.name}`, err);
        reportFailure(file, userMessage(err, "unknown error"));
      }
    }
    if (load.isCancelled) return;
    if (isForOffer && addedPages > 0) return applyOffer(load);
    if (load.insertedIds.size > 0) announceInserted(load.insertedIds);
    else if (addedPages > 0) announce(`Added ${pagesText(addedPages)}.`);
  };

  const handleFilesSelected = (files: FileList | null, place?: Place) => {
    if (!files || files.length === 0) return;
    addFiles(files, place);
  };

  const pickFiles = (place?: Place) => {
    // Set every time: not every browser says that the dialog was cancelled.
    pickedPlaceRef.current = place;
    fileInputRef.current?.click();
  };

  const onInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    handleFilesSelected(e.target.files, pickedPlaceRef.current);
    pickedPlaceRef.current = undefined;
    e.target.value = "";
  };

  // -------------------------------------------------------------------------
  // Drag-and-drop (of files onto the page, not dnd-kit reordering)
  // -------------------------------------------------------------------------

  /** Which cards the pointer is between. Null if it isn't close to a gap. */
  const dropMarkAt = (e: globalThis.DragEvent): DropMark | null => {
    const grid = gridRef.current;
    const target = e.target as Node;
    // What lies over the pages, such as the bar at the top, is neither.
    if (!grid || !(grid.contains(target) || target.contains(grid))) return null;
    if (!isOnGrid(grid.getBoundingClientRect(), e.clientX, e.clientY)) return null;
    const boxes = [...grid.children].map((card) => card.getBoundingClientRect());
    const nearest = nearestEdge(boxes, e.clientX, e.clientY);
    if (!nearest || !pages[nearest.index]) return null;
    const { index, edge } = nearest;
    const isBefore = edge === "left" || edge === "top";
    return { id: pages[index].id, side: isBefore ? "before" : "after", edge };
  };

  // On the whole window: a file dropped next to the editor would otherwise
  // replace the app in this tab, and the user's work with it.
  const onFileDrag = useEffectEvent((e: globalThis.DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    const canDrop = !editingPageId && !extractTextDialog && !isSplitDialogOpen;
    // `relatedTarget` is empty when the pointer leaves the window.
    const hasLeft = e.type === "dragleave" && !e.relatedTarget;
    if (e.type === "drop") {
      setIsDragOverDrop(false);
      setDropMark(null);
      if (canDrop) handleFilesSelected(e.dataTransfer.files, dropMarkAt(e) ?? undefined);
    } else if (hasLeft) {
      setIsDragOverDrop(false);
      setDropMark(null);
    } else if (e.type === "dragover") {
      e.dataTransfer.dropEffect = canDrop ? "copy" : "none";
      setIsDragOverDrop(canDrop);
      const mark = canDrop ? dropMarkAt(e) : null;
      // This event keeps coming, so render only when there is something new.
      setDropMark((prev) => (isSameMark(prev, mark) ? prev : mark));
    }
  });
  useEffect(() => {
    const events = ["dragover", "dragleave", "drop"] as const;
    for (const type of events) window.addEventListener(type, onFileDrag);
    return () => {
      for (const type of events) window.removeEventListener(type, onFileDrag);
    };
  }, []);

  const downloadedPagesRef = useRef<PageItem[]>([]);
  /** The page with an open text box, and its edits with what was typed. */
  const unsavedTextRef = useRef<{ pageId: string; edits: () => PageAnnotation[] }>(undefined);
  const hasUnsavedWork = useEffectEvent(() => {
    // Text counts as soon as it is typed, not only once its box is closed.
    if (unsavedTextRef.current) return true;
    return !hasSameContent(downloadedPagesRef.current, pagesRef.current);
  });

  // Ask before the tab is closed or reloaded with work that isn't downloaded.
  useEffect(() => {
    if (!hasWork || isNativePlatform()) return;
    const warn = (e: BeforeUnloadEvent) => {
      if (hasUnsavedWork()) e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasWork]);

  // -------------------------------------------------------------------------
  // Remembering the changes
  //
  // Phones close tabs in the background, without an event. So the changes (not
  // the files, no password, see `change-list.ts`) are written to the
  // `sessionStorage` of the tab while there is something to lose. They are
  // deleted when the page is left or reloaded, after a complete download and
  // when all pages are gone. Not in the native apps.
  // -------------------------------------------------------------------------

  const isPageClosedRef = useRef(false);
  const rememberedRef = useRef<{ pages: PageItem[]; settings: string }>(undefined);
  const rememberChanges = () => {
    if (isNativePlatform() || isPageClosedRef.current || offerRef.current) return;
    const open = unsavedTextRef.current;
    const items = open
      ? pagesRef.current.map((p) => (p.id === open.pageId ? { ...p, annotations: open.edits() } : p))
      : pagesRef.current;
    // Also true without any pages.
    if (items.length === 0 || hasSameContent(downloadedPagesRef.current, items)) {
      rememberedRef.current = undefined;
      forgetChanges();
      return;
    }
    // `pages` also changes with every preview.
    const settings = JSON.stringify(settingsRef.current);
    const last = rememberedRef.current;
    if (last?.settings === settings && hasSameContent(last.pages, items)) return;
    rememberedRef.current = { pages: items, settings };
    storeChanges(buildChangeList(items, sourcesRef.current, settingsRef.current));
  };
  /** Runs also while previews keep coming in, so it is not put off by them. */
  const rememberTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const rememberSoon = () => {
    if (pagesRef.current.length === 0) rememberChanges(); // deletes them
    if (rememberTimerRef.current !== undefined) return;
    rememberTimerRef.current = setTimeout(() => {
      rememberTimerRef.current = undefined;
      rememberChanges();
    }, 400);
  };
  const countAsDownloaded = (items: PageItem[]) => {
    downloadedPagesRef.current = items;
    rememberChanges(); // deletes them, unless something was changed meanwhile
  };

  const onChange = useEffectEvent(() => rememberSoon());
  useEffect(() => {
    onChange();
  }, [pages, pageSizeId, metadata, fileName, password, addPageNumbers, removeHidden]);
  const onHide = useEffectEvent(() => rememberChanges());
  useEffect(() => {
    if (isNativePlatform()) return;
    const onVisibility = () => {
      if (document.hidden) onHide(); // the last moment that is certain
    };
    const onPageHide = (e: PageTransitionEvent) => {
      if (e.persisted) return; // kept for "forward", and may be dropped there
      isPageClosedRef.current = true; // `visibilitychange` still comes
      forgetChanges();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      clearTimeout(rememberTimerRef.current);
      rememberTimerRef.current = undefined;
    };
  }, []);

  /** Apply the remembered changes to the files that were chosen. */
  const applyOffer = (load: FileLoad, isComplete = false) => {
    const list = offerRef.current;
    if (!list) return;
    const held = heldFilesRef.current;
    // All files may have been chosen again, not only the missing one.
    for (const file of load.held) {
      if (!held.some((other) => isSameContent(other.origin, file.origin))) held.push(file);
    }
    const matches = matchFiles(
      list,
      held.map((file) => ({
        origin: file.origin,
        sizes: numberedPages(file).map(({ page, n }) => ({ n, w: page.width, h: page.height })),
      }))
    );
    if (list.files.length > 0 && matches.every((i) => i === -1)) {
      // Another document, or a wrong tap. Not `held`: equal files count too.
      heldFilesRef.current = [];
      setOtherFiles((prev) => {
        const isNew = (file: OriginFile) =>
          !prev.some((other) => isSameContent(other.origin, file.origin));
        return [...prev, ...load.held.filter(isNew)];
      });
      const names = load.held.map((file) => file.origin.name);
      announce(`${notTheseFiles(names)} ${list.files.map((file) => file.name).join(", ")}`);
      return;
    }
    setOtherFiles([]);
    const missing = list.files.filter((_, i) => matches[i] === -1).map((f) => f.name);
    if (missing.length > 0 && !isComplete) {
      setMissingFiles(missing);
      announce(`Still missing: ${missing.join(", ")}`);
      return;
    }
    const width = thumbnailTargetWidthForZoom(zoomId, isMobileViewport);
    const restored = restoredPages(list, held, matches, width);
    endOffer();
    appendPages(load, restored.sources, restored.pages);
    const { hadPassword, ...options } = list.options;
    applySettings({ ...options, password: "" });
    if (hadPassword) addMessage(PASSWORD_NOT_KEPT);
    const unsure = list.files.filter((file, i) => {
      const found = held[matches[i]];
      return found && !isSameContent(file, found.origin);
    });
    setBackNote(unsure.map((file) => file.name));
  };

  /** Start a new document. Its changes take the place of the remembered ones. */
  const openOtherFiles = () => {
    const load = newLoad(whereabouts());
    deleteOffer();
    for (const { sources: added, pages: items } of otherFiles) appendPages(load, added, items);
    announce(`Added ${pagesText(pagesRef.current.length)}.`);
  };

  // The back button closes what is open instead of leaving with all pages.
  const [isLeaveNoteShown, setIsLeaveNoteShown] = useState(false);
  useEffect(() => {
    if (isNativePlatform()) {
      // The Android app calls it for its back button.
      const app = window as { pdfEditorCloseTop?: () => boolean };
      app.pdfEditorCloseTop = closeTopLayer;
      return () => delete app.pdfEditorCloseTop;
    }
    return startBackGuard({
      hasPages: () => pagesRef.current.length > 0,
      isUnsaved: () => hasUnsavedWork(),
      // Browsers on iPhones never ask; two questions elsewhere are too many.
      ask: isIos(navigator) ? () => setIsLeaveNoteShown(true) : undefined,
    });
  }, []);
  useEffect(() => {
    if (!isLeaveNoteShown) return;
    const hide = () => setIsLeaveNoteShown(false);
    window.addEventListener("click", hide, true);
    return () => window.removeEventListener("click", hide, true);
  }, [isLeaveNoteShown]);

  // -------------------------------------------------------------------------
  // dnd-kit reorder handler
  // -------------------------------------------------------------------------

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    changeOrder((items) =>
      movedPages(items, String(active.id), String(over.id))
    );
  };

  /** The order after dropping one page, or the selection, on another page. */
  const movedPages = (items: PageItem[], activeId: string, overId: string) => {
    const ids = selectedIds.has(activeId) ? selectedIds : new Set([activeId]);
    return movePagesOver(items, ids, activeId, overId);
  };

  const changeOrder = (change: (items: PageItem[]) => PageItem[]) => {
    const before = pagesRef.current;
    const next = change(before);
    if (next.every((p, i) => p === before[i])) return false; // nothing to undo
    pushHistory();
    changePages(() => next);
    return true;
  };

  const moveSelectedTo = (position: number) => {
    if (!changeOrder((items) => movePagesTo(items, selectedIds, position))) return;
    announce(movedMessage(pagesRef.current, selectedIds));
  };

  const reverseSelected = () => {
    if (!changeOrder((items) => reversePages(items, selectedIds))) return;
    announce(`Reversed the order of ${pagesText(selectedIds.size)}.`);
  };

  /** What screen readers say while a page is moved with the keyboard. */
  const announcements = (() => {
    const place = (item: { id: string | number }) =>
      pages.findIndex((p) => p.id === item.id) + 1;
    /** Where a page would be if it were dropped now. */
    const target = (active: { id: string | number }, over: { id: string | number }) =>
      movedPages(pages, String(active.id), String(over.id)).findIndex(
        (p) => p.id === active.id
      ) + 1;
    return {
      onDragStart: ({ active }: DragStartEvent) =>
        `Picked up page ${place(active)}.`,
      // Also called right after picking the page up.
      onDragOver: ({ active, over }: DragOverEvent) => {
        if (!over) return undefined;
        return over.id === active.id
          ? `Page ${place(active)} is picked up, at its own position.`
          : `Page ${place(active)} is now at position ${target(active, over)} of ${pages.length}.`;
      },
      onDragEnd: ({ active, over }: DragEndEvent) =>
        over
          ? `Page ${place(active)} was dropped at position ${target(active, over)}.`
          : `Page ${place(active)} was not moved.`,
      onDragCancel: ({ active }: DragCancelEvent) =>
        `Moving was cancelled. Page ${place(active)} is back in its place.`,
    };
  })();

  // -------------------------------------------------------------------------
  // Rotation
  //
  // Two modes, both operate on a set of page ids:
  //
  //   • "page" — rotate the whole page (frame + content). Flips every
  //     affected page's orientation and advances its content rotation by
  //     the same delta so the result looks like each card physically
  //     tipped left/right.
  //   • "content" — rotate just the content inside the page frame. The
  //     frame's orientation is preserved; the content is re-fit inside
  //     after the rotation.
  //
  // The preview follows by itself (see `usePageThumbnails`).
  // -------------------------------------------------------------------------
  const applyRotation = (ids: Set<string>, delta: 90 | -90, mode: "page" | "content") => {
    if (ids.size === 0) return;
    pushHistory();
    announce(rotatedMessage(ids.size, delta, mode));
    changePages((items) =>
      items.map((p) => {
        if (!ids.has(p.id)) return p;
        const flipped =
          p.orientation === "portrait" ? "landscape" : "portrait";
        return {
          ...p,
          // + 360 because `%` keeps the sign of a negative number.
          rotation: ((p.rotation + delta + 360) % 360) as Rotation,
          orientation: mode === "page" ? flipped : p.orientation,
        };
      })
    );
  };

  const handleRotatePage = (id: string) => applyRotation(new Set([id]), -90, "page");
  const handleRotateContent = (id: string) => applyRotation(new Set([id]), -90, "content");

  const handleDelete = (id: string) => {
    if (!pagesRef.current.some((p) => p.id === id)) return;
    focusPageAfter(new Set([id]));
    pushHistory();
    announce("Deleted 1 page.");
    changePages((items) => items.filter((p) => p.id !== id));
    setSelectedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  };

  // -------------------------------------------------------------------------
  // Selection
  // -------------------------------------------------------------------------

  const handleSelectPage = (id: string, opts: { shift: boolean }) => {
    const anchor = opts.shift ? selectionAnchorRef.current : null;
    const range = anchor ? pageRange(pagesRef.current, anchor, id) : null;
    if (range) {
      setSelectedIds(new Set(range));
      // Of a single page the card itself says that it is selected.
      if (range.length > 1) announce(`Selected ${pagesText(range.length)}.`);
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    if (!opts.shift) setSelectionAnchor(id);
  };

  /**
   * Toggle a page's membership via the corner checkmark (same behavior as
   * clicking the card body, but without starting a drag).
   */
  const handleToggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    setSelectionAnchor(id);
  };

  const clearSelection = () => {
    if (selectedIdsRef.current.size > 0) announce("Nothing is selected.");
    // Its bar goes, and the focus must not go with it.
    if (document.activeElement?.closest("[data-selection-bar]")) {
      focusPage(pagesRef.current.find((p) => selectedIdsRef.current.has(p.id)));
    }
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
    setSelectionAnchor(null);
  };

  const selectAll = () => {
    const ids = pagesRef.current.map((p) => p.id);
    setSelectedIds(new Set(ids));
    setSelectionAnchor(ids[0] ?? null);
    // The keys for pages only work with the focus on one.
    if (document.activeElement === document.body) focusPage(pagesRef.current[0]);
    announce(`Selected ${pagesText(ids.length)}.`);
  };

  const deleteSelected = () => {
    const sel = selectedIdsRef.current;
    if (sel.size === 0) return;
    focusPageAfter(sel);
    pushHistory();
    announce(`Deleted ${pagesText(sel.size)}.`);
    changePages((items) => items.filter((p) => !sel.has(p.id)));
    setSelectedIds(new Set());
    setSelectionAnchor(null);
  };

  const rotateSelectedPage = (delta: 90 | -90) => {
    const sel = new Set(selectedIdsRef.current);
    if (sel.size === 0) return;
    applyRotation(sel, delta, "page");
  };

  const rotateSelectedContent = () => {
    const sel = new Set(selectedIdsRef.current);
    if (sel.size === 0) return;
    applyRotation(sel, -90, "content");
  };

  /**
   * Set a uniform page margin (in PDF points) on every currently-selected
   * page. The slider in the Edit menu drives this in mm; the caller is
   * responsible for the mm→pt conversion so this function can stay
   * unit-agnostic. Pushes a single history entry per completed edit
   * (the caller debounces for slider drags, see `EditPagesMenu`). Returns
   * whether anything changed.
   */
  const marginEntryRef = useRef<HistorySnapshot>(undefined);
  const setMarginForSelected = (marginPt: number, opts: { record: boolean } = { record: true }) => {
    const sel = selectedIdsRef.current;
    // Typing the value it has already must not end what can be redone.
    const isNew = pagesRef.current.some((p) => sel.has(p.id) && p.margin !== marginPt);
    if (!isNew) return false;
    // A file that arrives meanwhile gets a step of its own in between.
    const isOwnStep = pastRef.current.at(-1) === marginEntryRef.current;
    if (opts.record || !isOwnStep) {
      pushHistory();
      marginEntryRef.current = pastRef.current.at(-1);
    }
    changePages((items) =>
      items.map((p) =>
        sel.has(p.id) ? { ...p, margin: marginPt } : p
      )
    );
    return true;
  };

  // -------------------------------------------------------------------------
  // Duplicate + insert next to the selection
  // -------------------------------------------------------------------------

  const copyPage = (page: PageItem): PageItem => {
    const copy = { ...page, id: genId("page") };
    addToOriginal([copy], [{ id: page.id, side: "after" }]);
    return copy;
  };

  const duplicatePage = (id: string) => {
    const items = pagesRef.current;
    const idx = items.findIndex((p) => p.id === id);
    if (idx === -1) return;
    pushHistory();
    announce("Duplicated 1 page.");
    const next = [...items];
    next.splice(idx + 1, 0, copyPage(items[idx]));
    changePages(() => next);
  };

  const duplicateSelected = () => {
    const sel = selectedIdsRef.current;
    if (sel.size === 0) return;
    pushHistory();
    announce(`Duplicated ${pagesText(sel.size)}.`);
    changePages((items) => {
      const next: PageItem[] = [];
      for (const p of items) {
        next.push(p);
        if (sel.has(p.id)) next.push(copyPage(p));
      }
      return next;
    });
  };

  /** Next to the selected pages; undefined if there are none. */
  const placeBySelection = (side: Place["side"]): Place | undefined => {
    const selected = pagesRef.current.filter((p) => selectedIdsRef.current.has(p.id));
    const page = side === "before" ? selected[0] : selected.at(-1);
    return page && { id: page.id, side };
  };

  /**
   * Add a blank page as large as the page in front of it (or behind it, at the
   * start). Without a `place` it goes to the end.
   */
  const addBlankPage = (place?: Place): PageItem => {
    const items = pagesRef.current;
    const places = place ? placesAround(items, place) : [];
    const at = placeIndex(items, places);
    const neighbour = items[at - 1] ?? items[at];
    const { source, page } = makeBlankPage(
      neighbour ? exportSize(pageSizeId, neighbour) : PAGE_SIZES.A4,
      thumbnailTargetWidthForZoom(zoomId, isMobileViewport)
    );
    pushHistory(); // only now, or a failure leaves a step that does nothing
    changeSources((prev) => [...prev, source]);
    changePages((prev) => insertPages(prev, [page], places));
    addToOriginal([page], places);
    return page;
  };

  /**
   * From the Options menu, which is far from the pages. The view stays there,
   * so that several can be added.
   */
  const addBlankFromOptions = () => {
    const isOne = selectedIdsRef.current.size === 1;
    addBlankPage(isOne ? placeBySelection("after") : undefined);
    announce("Added a blank page.");
  };

  const insertBlankPage = (side: Place["side"]) => {
    const place = placeBySelection(side);
    if (!place) return;
    const { id } = flushSync(() => addBlankPage(place));
    showInserted(id, whereabouts());
    announceInserted(new Set([id]));
  };

  const insertFiles = (side: Place["side"]) => {
    const place = placeBySelection(side);
    if (place) pickFiles(place);
  };

  // -------------------------------------------------------------------------
  // Page content editing (fullscreen annotation editor)
  //
  // The editor is controlled: it calls `updatePageAnnotations` for every
  // completed gesture (auto-save — no Save button). `record` is true only
  // for the first gesture of an editing session, so the whole session is a
  // single toolbar-Undo step (see `PageAnnotationEditor`'s docstring).
  // -------------------------------------------------------------------------

  /** The undo step that edits of the open page belong to. */
  const editingEntryRef = useRef<HistorySnapshot | null>(null);

  const updatePageAnnotations = (
    pageId: string,
    annotations: PageAnnotation[],
    opts: { record: boolean }
  ) => {
    if (!pagesRef.current.some((p) => p.id === pageId)) return;
    // One undo step per visit of the page editor. If files arrive meanwhile,
    // undoing those must not take later edits along.
    const last = pastRef.current[pastRef.current.length - 1];
    if (opts.record && (!last || last !== editingEntryRef.current)) {
      pushHistory();
      editingEntryRef.current = pastRef.current[pastRef.current.length - 1];
    }
    changePages((items) =>
      items.map((p) => (p.id === pageId ? { ...p, annotations } : p))
    );
  };

  const findPage = (pageId: string) => {
    const page = pagesRef.current.find((p) => p.id === pageId);
    const src = sourcesRef.current.find((source) => source.id === page?.sourceId);
    return page && src ? { page, src } : null;
  };

  const loadEditorImage = async (pageId: string): Promise<EditorPageImage> => {
    const found = findPage(pageId);
    if (!found) throw new Error("Page no longer exists");
    return renderEditorImage(found.src, found.page);
  };

  /**
   * pdf.js document kept open for the page being edited, so pinch-zoom
   * region re-renders don't re-parse the PDF on every gesture. Replaced
   * when a different page opens; destroyed when the editor closes.
   */
  const editorPdfDocRef = useRef<{
    pageId: string;
    doc: ReturnType<typeof openPdf>;
  } | null>(null);
  const closeEditorDoc = useCallback(() => {
    const entry = editorPdfDocRef.current;
    editorPdfDocRef.current = null;
    // It may still be opening.
    entry?.doc.then((doc) => doc.loadingTask.destroy()).catch(() => {});
  }, []);

  useEffect(() => {
    // Runs on close AND when switching pages; the next render request
    // reopens for the new page lazily.
    return closeEditorDoc;
  }, [editingPageId, closeEditorDoc]);

  /**
   * Render a crop of a PDF page at high resolution for the editor's
   * pinch-zoom ("act like a PDF viewer": text is re-rasterized at the
   * zoomed scale instead of upscaling one fixed bitmap). `crop` is in
   * display space, normalized; `pixelWidth` is the wanted bitmap width
   * of the crop. Returns null for image/blank sources — their base
   * bitmap is already at intrinsic resolution.
   */
  const renderEditorRegion = async (
    pageId: string,
    crop: NormRect,
    pixelWidth: number
  ): Promise<string | null> => {
    const found = findPage(pageId);
    if (found?.src.kind !== "pdf") return null;
    const { page, src } = found;

    let entry = editorPdfDocRef.current;
    if (!entry || entry.pageId !== pageId) {
      closeEditorDoc();
      entry = { pageId, doc: openPdf(copyBytesForPdfjs(src.bytes)) };
      editorPdfDocRef.current = entry;
    }
    return renderRegion(await entry.doc, page, crop, pixelWidth);
  };

  const handleEditPage = (id: string) => {
    let history = annotationHistoryRef.current.get(id);
    if (!history) {
      history = { past: [], future: [] };
      annotationHistoryRef.current.set(id, history);
    }
    editingEntryRef.current = null;
    setEditingHistory(history);
    setEditingPageId(id);
  };

  // -------------------------------------------------------------------------
  // Reset / clear
  // -------------------------------------------------------------------------

  /**
   * Restore the original page order (every file where it was added, with its
   * pages in their own order), clear rotations and reset each page's
   * orientation back to its content-derived default.
   */
  const resetChanges = () => {
    pushHistory();
    announce("Undid all changes.");
    // Reset means "back to pristine" — per-page edit history dies with
    // the edits themselves.
    annotationHistoryRef.current.clear();
    changePages((items) =>
      originalOrder(items, originalRef.current).map((p) => ({
        ...p,
        rotation: DEFAULT_ROTATION,
        orientation: defaultOrientation(p.width, p.height),
        margin: DEFAULT_MARGIN,
        annotations: [],
      }))
    );
  };

  /** Wipe everything back to the empty drop-zone state. */
  const clearAll = () => {
    if (sourcesRef.current.length > 0 || pagesRef.current.length > 0) {
      const isIncomplete = activeLoadsRef.current.size > 0;
      pushHistory({ settings: settingsRef.current, isIncomplete });
    }
    stopLoading();
    heldFilesRef.current = [];
    setMissingFiles([]);
    setOtherFiles([]);
    setBackNote(null);
    knownPasswordsRef.current.clear();
    setUnsureFile(null);
    changeSources(() => []);
    changePages(() => []);
    setError(null);
    setSelectedIds(new Set());
    setSelectionAnchor(null);
    applySettings(DEFAULT_SETTINGS);
    setIsMetadataOpen(false);
    extractTextGenRef.current += 1;
    setExtractTextDialog(null);
    setEditingPageId(null);
    annotationHistoryRef.current.clear();
  };

  // -------------------------------------------------------------------------
  // Export (download)
  //
  // The document itself is built in `src/lib/build-pdf.ts`.
  //
  // `exportPages` limits the output to a subset (in display order) — used
  // by the selection banner's "Download selected" to split a document
  // without deleting anything. Omitted = the whole document.
  // -------------------------------------------------------------------------
  const exportOptions = {
    pageSizeId,
    metadata,
    password,
    addPageNumbers,
    removeHidden,
  };

  /** Files whose password the download would not have either. */
  const unlockedNames =
    password || isUnlockedNoticeRead
      ? []
      : sources
          .filter((s) => s.kind === "pdf" && s.wasProtected && pages.some((p) => p.sourceId === s.id))
          .map((s) => s.name);

  // -------------------------------------------------------------------------
  // Files whose owner forbids something
  // -------------------------------------------------------------------------

  const restrictedSource = sources.find(
    (s) => s.kind === "pdf" && s.restricted && pages.some((p) => p.sourceId === s.id)
  );
  const [ownerPrompt, setOwnerPrompt] = useState<{
    source: PdfSource;
    incorrect: boolean;
    isBusy: boolean;
  } | null>(null);

  const unlockAsOwner = async (password: string) => {
    const source = ownerPrompt?.source;
    if (!source?.restricted || ownerPrompt?.isBusy) return;
    setOwnerPrompt({ source, incorrect: false, isBusy: true });
    const { bytes, error } = await unlockForOwner(source.restricted, password).then(
      (unlocked) => ({ bytes: unlocked, error: undefined }),
      (err: unknown) => ({ bytes: undefined, error: err })
    );
    if (!bytes) {
      const isWrong = error instanceof PdfPasswordRequiredError;
      // Null if it was cancelled meanwhile.
      setOwnerPrompt((prev) => (isWrong && prev ? { source, incorrect: true, isBusy: false } : null));
      if (!isWrong) addMessage(`${source.name}: ${userMessage(error, "the file could not be unlocked.")}`);
      return;
    }
    const unlock = (all: Source[]) =>
      all.map((s) =>
        s.id === source.id ? { ...source, bytes, restricted: undefined, wasProtected: true } : s
      );
    changeSources(unlock);
    // No step of its own: going back must not lock the file again.
    for (const snap of [...pastRef.current, ...futureRef.current]) {
      snap.sources = unlock(snap.sources);
    }
    flushSync(() => setOwnerPrompt(null));
    announce(`${source.name} is unlocked.`);
    // The note with the button is gone.
    if (document.activeElement === document.body) focusPage(pagesRef.current[0]);
  };

  /** A file that the browser of another app has perhaps not saved. */
  const [unsureFile, setUnsureFile] = useState<{ file: File; pages: PageItem[] | null } | null>(null);

  /** Save a file, false if the user backed out. `allPages` if everything on screen is in it. */
  const deliver = async (blob: Blob, name: string, allPages: PageItem[] | null) => {
    if (!(await saveBlob(blob, name))) return false;
    if (!isNativePlatform() && isInAppBrowser()) {
      const file = new File([blob], name, { type: blob.type });
      setUnsureFile({ file, pages: allPages });
    } else if (allPages) countAsDownloaded(allPages);
    return true;
  };

  const shareUnsureFile = async () => {
    if (!unsureFile) return;
    const { isShared, error } = await shareFile(unsureFile.file).then(
      (shared) => ({ isShared: shared, error: undefined }),
      (err: unknown) => ({ isShared: false, error: err })
    );
    if (error) addMessage(userMessage(error, "The file could not be shared."));
    if (!isShared) return;
    if (unsureFile.pages) countAsDownloaded(unsureFile.pages);
    dismissUnsureFile();
  };

  const dismissUnsureFile = () => {
    flushSync(() => setUnsureFile(null));
    // The pressed button is gone.
    if (document.activeElement === document.body) focusPage(pagesRef.current[0]);
  };

  /** Open the options at the password, which says what is wrong with it. */
  const requestPassword = () => setPasswordRequests((n) => n + 1);

  const handleDownload = async (exportPages?: PageItem[]) => {
    const pagesToExport = exportPages ?? pages;
    if (pagesToExport.length === 0 || isExporting) return;
    const problem = passwordProblem(password);
    if (problem) {
      // Keep the other messages: nothing was saved, so they still hold.
      addMessage(problem);
      requestPassword();
      return;
    }
    const isSubset = pagesToExport.length !== pages.length;
    const allPages = isSubset ? null : pages;
    const { signal } = (exportAbortRef.current = new AbortController());
    let percent = 0;
    let isLong = false;
    const timer = setTimeout(() => {
      isLong = true;
      setExportPercent(percent);
    }, 1_000);
    const endProgress = () => {
      clearTimeout(timer);
      // Its button "Cancel" goes now.
      const hasFocus = !!document.activeElement?.closest("[data-export-progress]");
      flushSync(() => setExportPercent(null));
      if (hasFocus) {
        document.querySelector<HTMLElement>("[data-download]")?.focus({ preventScroll: true });
      }
    };
    setIsExporting(true);
    announce("Building the PDF…");
    const oldError = error;
    setError(null);
    // Outside of `try`, where the React Compiler accepts no conditions.
    const sayResult = (isSaved: boolean, built: Parameters<typeof exportWarnings>[0]) => {
      announce(isSaved ? "The PDF is ready." : NOTHING_SAVED);
      const warnings = isSaved ? exportWarnings(built) : oldError;
      // Files may have been added meanwhile, and have messages of their own.
      if (warnings) addMessage(warnings);
    };
    try {
      const built = await buildPdf(pagesToExport, sources, exportOptions, signal, (share) => {
        percent = Math.floor(share * 100);
        if (isLong) setExportPercent(percent);
      });
      await nextTask(); // "Cancel" may have been pressed during the last step
      signal.throwIfAborted();
      endProgress(); // the share sheet can stay open for long
      // Anchor download on the web, native share sheet in the Capacitor
      // apps — see src/lib/save.ts.
      const isSaved = await deliver(
        new Blob([built.bytes as BlobPart], { type: "application/pdf" }),
        downloadFileName(fileName, sources, isSubset),
        allPages
      );
      sayResult(isSaved, built);
    } catch (err) {
      if (signal.aborted) {
        if (oldError) addMessage(oldError);
        announce(NOTHING_SAVED);
      } else {
        console.error(err);
        // Nothing was saved, so what was said about the options still holds.
        const lost = oldError?.split("\n\n").find((part) => part.startsWith(LOST_OPTIONS));
        if (lost) addMessage(lost);
        setAnnouncement(""); // the message below is read out by itself
        addMessage(
          userMessage(err, "Something went wrong while building the PDF.")
        );
      }
    }
    endProgress();
    setIsExporting(false);
  };

  const splitResultRef = useRef({ message: "", warnings: "" });

  /** Rejects if nothing was saved; `SplitDialog` then says why. */
  const handleSplit = async (
    parts: PageRange[],
    signal: AbortSignal,
    onProgress: (finished: number) => void
  ) => {
    const baseName = splitBaseName(fileName, sources);
    const built = await buildSplit(
      parts,
      { pages, sources, baseName },
      exportOptions,
      signal,
      onProgress
    );
    const savedPages = parts.reduce((n, p) => n + p.last - p.first + 1, 0);
    const allPages = savedPages === pages.length ? pages : null;
    if (!(await deliver(built.blob, built.fileName, allPages))) {
      splitResultRef.current = { message: NOTHING_SAVED, warnings: error ?? "" };
      return;
    }
    splitResultRef.current = {
      message: parts.length === 1 ? "The PDF is ready." : "The files are ready.",
      warnings: exportWarnings(built),
    };
  };

  const leaveSplitForPassword = () => {
    // First, because the dialog switches off everything behind it.
    flushSync(() => setIsSplitDialogOpen(false));
    requestPassword();
  };

  const finishSplit = () => {
    // First, because nothing behind an open dialog is read out.
    flushSync(() => setIsSplitDialogOpen(false));
    const { message, warnings } = splitResultRef.current;
    announce(message);
    // Not before: a message about a lost password must outlive a cancel.
    setError(null);
    if (warnings) addMessage(warnings);
  };

  const closeExtractTextDialog = () => {
    extractTextGenRef.current += 1;
    setExtractTextDialog(null);
  };

  const handleExtractText = () => {
    if (pagesRef.current.length === 0) return;
    const gen = (extractTextGenRef.current += 1);
    setExtractTextDialog({ status: "loading" });
    void (async () => {
      try {
        const text = await extractText(
          sourcesRef.current,
          pagesRef.current,
          settingsRef.current.removeHidden
        );
        if (gen !== extractTextGenRef.current) return;
        setExtractTextDialog({ status: "ready", text });
      } catch (e) {
        console.error(e);
        if (gen !== extractTextGenRef.current) return;
        const message = userMessage(e, "Something went wrong while extracting text.");
        setExtractTextDialog({ status: "error", message });
      }
    })();
  };

  // -------------------------------------------------------------------------
  // Derived values
  // -------------------------------------------------------------------------

  // The same array until the order changes. A new one makes dnd-kit render
  // every card again.
  const [orderedIds, setOrderedIds] = useState<string[]>([]);
  const isSameOrder =
    orderedIds.length === pages.length &&
    pages.every((page, i) => page.id === orderedIds[i]);
  if (!isSameOrder) setOrderedIds(pages.map((page) => page.id));

  /**
   * True if the current state differs from what `resetChanges` would
   * produce — i.e. rotation is non-zero anywhere, orientation has been
   * flipped away from its default, or the order has changed.
   */
  const hasChanges = (() => {
    if (pages.length === 0) return false;
    if (pages.some((p) => p.rotation !== 0)) return true;
    if (pages.some((p) => p.margin !== 0)) return true;
    if (pages.some((p) => p.annotations.length > 0)) return true;
    if (
      pages.some(
        (p) => p.orientation !== defaultOrientation(p.width, p.height)
      )
    ) {
      return true;
    }
    const expected = originalOrder(pages, original);
    return pages.some((p, i) => p.id !== expected[i].id);
  })();

  const hasPages = pages.length > 0;
  const selectedCount = selectedIds.size;
  const editingPageIndex = editingPageId
    ? pages.findIndex((p) => p.id === editingPageId)
    : -1;
  const editingPage = editingPageIndex >= 0 ? pages[editingPageIndex] : null;
  /**
   * When at least one page is selected, every card shows its empty
   * checkmark so additional pages are easy to toggle.
   */
  const selectionMode = selectedCount > 0;

  const gridTemplateColumns = `repeat(auto-fill, minmax(${ZOOM_MIN_WIDTH[zoomId]}px, 1fr))`;

  /**
   * Aspect ratio for each page's preview frame, based on the current
   * paper size and the page's individual orientation. The React Compiler
   * memoises this per its inputs, so it only rebuilds when `pages` or the
   * paper size changes.
   */
  const frameAspectById = (() => {
    const out = new Map<string, number>();
    for (const p of pages) {
      const { width, height } = exportSize(pageSizeId, p);
      out.set(p.id, width / height);
    }
    return out;
  })();

  /**
   * Per-page margin expressed as fractions of the frame width and height
   * (clamped so the content never collapses below a 2pt strip). Passed to
   * `SortablePage` so the thumbnail preview visually matches what the
   * export pipeline produces.
   */
  const marginFractionsById = (() => {
    const out = new Map<string, { x: number; y: number }>();
    for (const p of pages) {
      const { width, height } = exportSize(pageSizeId, p);
      const m = Math.max(
        0,
        Math.min(p.margin, width / 2 - 1, height / 2 - 1)
      );
      out.set(p.id, { x: m / width, y: m / height });
    }
    return out;
  })();

  // -------------------------------------------------------------------------
  // Keyboard shortcuts
  // -------------------------------------------------------------------------
  const onKeyDown = useEffectEvent((e: KeyboardEvent) => {
    // The fullscreen content editor owns the keyboard while open (its own
    // Escape / undo / delete semantics), grid shortcuts must not fire.
    if (editingPageId) return;
    // Neither may an open dialog's keys, nor ones already dealt with.
    if (e.defaultPrevented) return;
    if (document.querySelector('[aria-modal="true"]')) return;
    const target = e.target as HTMLElement | null;
    const tag = target?.tagName;
    const type = (target as HTMLInputElement | null)?.type;
    if (
      (tag === "INPUT" && type !== "range" && type !== "checkbox") ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      target?.isContentEditable
    ) {
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "a") {
      if (pagesRef.current.length === 0) return;
      e.preventDefault();
      selectAll();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
      if (pagesRef.current.length === 0) return;
      e.preventDefault();
      if (selectedIdsRef.current.size > 0) duplicateSelected();
      return;
    }

    // Cmd/Ctrl+Z → undo; Cmd/Ctrl+Shift+Z or Ctrl+Y → redo. We accept
    // both Mac (Cmd+Shift+Z) and Windows (Ctrl+Y) redo idioms.
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      redo();
      return;
    }

    if (e.metaKey || e.ctrlKey || e.altKey) return;

    // Letters only work on the pages with their buttons. Speech input types
    // letters too, and must not turn pages from anywhere else (WCAG 2.1.4).
    const isOnPages = !!target?.closest?.("[data-page-grid]");

    switch (e.key) {
      case "Escape":
        clearSelection();
        break;
      case "Delete":
      case "Backspace":
        if (selectedIdsRef.current.size === 0) return;
        e.preventDefault();
        deleteSelected();
        break;
      case "r":
      case "R":
        if (!isOnPages || selectedIdsRef.current.size === 0) return;
        rotateSelectedPage(90);
        break;
      case "l":
      case "L":
        if (!isOnPages || selectedIdsRef.current.size === 0) return;
        rotateSelectedPage(-90);
        break;
      case "i":
      case "I":
        if (isOnPages && !e.repeat) insertFiles("after");
        break;
      case "b":
      case "B":
        if (isOnPages && !e.repeat) insertBlankPage("after"); // one per press
        break;
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <main
      className={[
        "flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 flex flex-col gap-6 relative",
        hasPages && "max-sm:gap-4",
        // Room for the actions at the bottom of the screen.
        selectedCount > 0 && "max-sm:pb-28",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {showAdobeBanner && (
        // In the normal flow (not fixed), so it pushes the rest of the page
        // down instead of covering it.
        <div
          data-testid="adobe-banner"
          role="region"
          aria-label="A message about Adobe and PDF"
          className="-mt-4 flex items-center gap-3 rounded-lg border border-blue-300 bg-blue-50 px-4 py-2.5 text-sm text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-4 w-4 shrink-0"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <path d="M12 11v5M12 8v.01" />
          </svg>
          <p className="flex-1">
            <span className="font-semibold">By the way:</span> PDF is an open
            standard. Adobe doesn&apos;t own it.
          </p>
          <button
            type="button"
            onClick={(e) => {
              focusNext(e.currentTarget);
              setShowAdobeBanner(false);
            }}
            aria-label="Dismiss banner"
            className="relative shrink-0 pointer-coarse:before:absolute pointer-coarse:before:-inset-2.5 rounded p-1 hover:bg-blue-100 dark:hover:bg-blue-900 transition-colors"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-4 w-4"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      )}

      <header className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-4">
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight">
            PDF Page Editor
          </h1>
          <a
            href="https://buymeacoffee.com/swaka"
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 dark:border-amber-400/40 bg-amber-50 dark:bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-500/20 transition-colors shrink-0"
            title="Support the developer on Buy Me a Coffee"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="h-3.5 w-3.5"
              aria-hidden="true"
            >
              <path d="M17 8h1a4 4 0 0 1 0 8h-1" />
              <path d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z" />
              <line x1="6" y1="2" x2="6" y2="4" />
              <line x1="10" y1="2" x2="10" y2="4" />
              <line x1="14" y1="2" x2="14" y2="4" />
            </svg>
            <span className="hidden sm:inline">Buy me a coffee</span>
            <span className="sm:hidden">Donate</span>
          </a>
        </div>
        <p
          className={`text-sm text-neutral-600 dark:text-neutral-400 max-w-2xl ${hasPages ? "max-sm:hidden" : ""}`}
        >
          Add PDFs or images. Drag the pages into order, sign or edit them, then
          download one PDF. Your files are never uploaded anywhere.
        </p>
      </header>

      {!hasPages && !isLoading && offer && (
        <ContinueCard
          list={offer}
          missing={missingFiles}
          others={otherFiles.map((file) => file.origin.name)}
          onOpenOthers={() => {
            flushSync(openOtherFiles);
            focusPage(pagesRef.current[0]); // the pressed button is gone
          }}
          onChooseFiles={() => pickFiles()}
          onContinue={() => {
            flushSync(() => applyOffer(newLoad(whereabouts()), true));
            focusPage(pagesRef.current[0]); // the pressed button is gone
          }}
          onDelete={() => {
            flushSync(deleteOffer);
            announce("Your changes were deleted.");
            document.querySelector<HTMLElement>("[data-add-files]")?.focus({ preventScroll: true });
          }}
        />
      )}

      {!hasPages && !isLoading && (
        <DropZone
          isDragOver={isDragOverDrop}
          onPickFile={() => pickFiles()}
        />
      )}

      {!hasPages && !isLoading && canUndo && (
        <button
          type="button"
          onClick={() => bringPagesBack(undo)}
          autoFocus
          className="self-center inline-flex h-11 items-center rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-4 text-sm text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          Undo and bring the pages back
        </button>
      )}

      {!hasPages && !isLoading && !canUndo && canRedo && (
        <button
          type="button"
          onClick={() => bringPagesBack(redo)}
          autoFocus
          className="self-center inline-flex h-11 items-center rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-4 text-sm text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          Redo and bring the pages back
        </button>
      )}

      <div
        className={
          isLoading
            ? `rounded-2xl border border-dashed border-neutral-300 dark:border-neutral-700 flex items-center justify-center gap-3 text-neutral-600 dark:text-neutral-400 ${hasPages ? "p-3 text-sm" : "p-10 flex-col"}`
            : "contents"
        }
      >
        {isLoading && <Spinner />}
        {/* Always there: screen readers only speak changes inside of it. */}
        <span
          role="status"
          className={isLoading ? "min-w-0 [overflow-wrap:anywhere]" : "sr-only"}
        >
          {isLoading && (loadingMessage || "Loading…")}
        </span>
        {isLoading && (
          <button
            type="button"
            onClick={cancelLoading}
            aria-label="Cancel loading"
            className="shrink-0 px-3 h-8 pointer-coarse:h-11 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-sm text-neutral-800 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Cancel
          </button>
        )}
      </div>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      <div role="status" className="contents">
        {isLeaveNoteShown && (
          <p className="fixed inset-x-4 bottom-20 z-40 mx-auto max-w-sm rounded-lg bg-neutral-900 px-4 py-3 text-center text-sm text-white shadow-xl dark:bg-neutral-100 dark:text-neutral-900">
            Go back again to leave this page. Changes you haven&apos;t
            downloaded will be lost.
          </p>
        )}
      </div>

      {error && (
        <div
          role="alert"
          ref={errorRef}
          className="flex items-start gap-3 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-700 dark:text-red-300"
        >
          <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]">
            {error}
          </span>
          <button
            type="button"
            onClick={(e) => {
              focusNext(e.currentTarget);
              setError(null);
            }}
            className="relative shrink-0 underline underline-offset-2 pointer-coarse:before:absolute pointer-coarse:before:-inset-3"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Always there, as above. */}
      <div role="status" className="contents">
        {backNote && hasPages && (
          <Notice onDismiss={() => setBackNote(null)}>
            Your changes are back.
            {backNote.length > 0 &&
              ` The content of ${backNote.join(", ")} is not exactly what it was, so check these pages before you use them.`}
          </Notice>
        )}
        {unsureFile && (
          <Notice onDismiss={dismissUnsureFile}>
            This page is open inside another app, which may not have saved{" "}
            {unsureFile.file.name}.{" "}
            {canShareFile(unsureFile.file) ? (
              <button
                type="button"
                onClick={() => void shareUnsureFile()}
                className="underline underline-offset-2"
              >
                Share or save the file
              </button>
            ) : (
              "If it is missing, open this page in your normal browser."
            )}
          </Notice>
        )}
        {restrictedSource?.kind === "pdf" && (
          <Notice>
            The owner of {restrictedSource.name} has restricted what may be done
            with it, so it can&apos;t be part of the download.{" "}
            <button
              type="button"
              onClick={() =>
                setOwnerPrompt({ source: restrictedSource, incorrect: false, isBusy: false })
              }
              className="underline underline-offset-2"
            >
              Enter the owner&apos;s password
            </button>
          </Notice>
        )}
        {unlockedNames.length > 0 && (
          <Notice onDismiss={() => setIsUnlockedNoticeRead(true)}>
            {unlockedNames.length === 1
              ? `${unlockedNames[0]} has a password. The download will not have one unless you set it.`
              : `${unlockedNames.length} of your files have a password. The download will not have one unless you set it.`}{" "}
            <button
              type="button"
              onClick={requestPassword}
              className="underline underline-offset-2"
            >
              Set a password
            </button>
          </Notice>
        )}
      </div>

      {hasPages && (
        <>
          <Toolbar
            pageCount={pages.length}
            selectedCount={selectedCount}
            hasChanges={hasChanges}
            isExporting={isExporting}
            isLoading={isLoading}
            zoomId={zoomId}
            isMobileViewport={isMobileViewport}
            onZoomChange={setChosenZoomId}
            pageSizeId={pageSizeId}
            onPageSizeChange={setPageSizeId}
            isMetadataOpen={isMetadataOpen}
            onToggleMetadata={() => setIsMetadataOpen((v) => !v)}
            metadata={metadata}
            onMetadataChange={setMetadata}
            fileName={fileName}
            onFileNameChange={setFileName}
            password={password}
            onPasswordChange={(next) => {
              setPassword(next);
              dropPasswordMessage(password);
            }}
            passwordRequests={passwordRequests}
            addPageNumbers={addPageNumbers}
            onAddPageNumbersChange={setAddPageNumbers}
            removeHidden={removeHidden}
            onRemoveHiddenChange={setRemoveHidden}
            onExtractText={handleExtractText}
            onSplit={() => setIsSplitDialogOpen(true)}
            onAddFiles={() => pickFiles()}
            onInsertBlank={addBlankFromOptions}
            onReset={resetChanges}
            onClear={clearAll}
            // Wrapped so the click event can't leak into the optional
            // `exportPages` parameter.
            onDownload={() => void handleDownload()}
            canUndo={canUndo}
            canRedo={canRedo}
            onUndo={undo}
            onRedo={redo}
          />

          {/*
            Rendered as a sibling of the grid (not nested inside the
            Toolbar) so that `position: sticky` keeps it pinned to the
            top of the viewport for as long as there is grid below it to
            scroll through. If it lived inside the Toolbar's own flex
            container, it would unstick the moment the user scrolled
            past the toolbar's bottom edge.
          */}
          <SelectionBanner
            pageCount={pages.length}
            selectedCount={selectedCount}
            selectedPages={pages.filter((p) => selectedIds.has(p.id))}
            isExporting={isExporting}
            exportPercent={exportPercent}
            onCancelExport={() => exportAbortRef.current?.abort()}
            isLoading={isLoading}
            onRotateSelected={rotateSelectedPage}
            onReverseSelected={reverseSelected}
            onRotateContentSelected={rotateSelectedContent}
            onDuplicateSelected={duplicateSelected}
            onDeleteSelected={deleteSelected}
            onDownloadSelected={() =>
              void handleDownload(pages.filter((p) => selectedIds.has(p.id)))
            }
            onSetMarginForSelected={setMarginForSelected}
            onMoveSelectedTo={moveSelectedTo}
            onInsertFiles={insertFiles}
            onInsertBlank={insertBlankPage}
            onSelectAll={selectAll}
            onClearSelection={clearSelection}
          />

          {/*
            Clicking on the grid background (but not on a card) clears the
            selection. We check `e.target === e.currentTarget` so the handler
            only fires on the blank grid space, not bubbled from page cards.
          */}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={handleDragEnd}
            accessibility={{
              announcements,
              screenReaderInstructions: {
                draggable:
                  "Press Enter to select the page. The left and right arrow keys go to the next one. To move it, press Space, use the arrow keys, and press Space again to drop it or Escape to cancel.",
              },
            }}
          >
            <SortableContext items={orderedIds} strategy={rectSortingStrategy}>
              <div
                ref={gridRef}
                data-page-grid
                className="grid gap-4"
                style={{ gridTemplateColumns }}
                onClick={(e) => {
                  if (e.target === e.currentTarget) clearSelection();
                }}
              >
                {pages.map((page, index) => (
                  <SortablePage
                    key={page.id}
                    page={page}
                    displayIndex={index}
                    isSelected={selectedIds.has(page.id)}
                    groupSize={selectedIds.has(page.id) ? selectedCount : 1}
                    selectionMode={selectionMode}
                    frameAspectRatio={frameAspectById.get(page.id) ?? 1}
                    marginFractionX={
                      marginFractionsById.get(page.id)?.x ?? 0
                    }
                    marginFractionY={
                      marginFractionsById.get(page.id)?.y ?? 0
                    }
                    pageNumberPreview={addPageNumbers ? index + 1 : null}
                    dropEdge={dropMark?.id === page.id ? dropMark.edge : null}
                    onSelect={handleSelectPage}
                    onToggleSelect={handleToggleSelect}
                    onRotatePage={handleRotatePage}
                    onRotateContent={handleRotateContent}
                    onDuplicate={duplicatePage}
                    onDelete={handleDelete}
                    onEdit={handleEditPage}
                  />
                ))}
              </div>
            </SortableContext>
          </DndContext>
        </>
      )}

      {/* mt-auto inside the flex column pins the footer to the bottom of the
          viewport even on the short empty-state page. */}
      <div className="mt-auto flex flex-col gap-4">
        <OfflineMode />
        <SourceNotice />
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="application/pdf,.pdf,image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif,.docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,.txt,.md,.markdown"
        multiple
        className="hidden"
        onChange={onInputChange}
      />

      {/* Waits until another dialog is closed. */}
      {passwordPrompt && !ownerPrompt && !editingPage && !extractTextDialog && !isSplitDialogOpen && (
        <PdfPasswordPromptModal
          fileName={passwordPrompt.fileName}
          incorrect={passwordPrompt.incorrect}
          onCancel={() => passwordPrompt.resolve(null)}
          onSubmit={(pw) => passwordPrompt.resolve(pw)}
        />
      )}

      {ownerPrompt && (
        <PdfPasswordPromptModal
          fileName={ownerPrompt.source.name}
          forOwner
          isBusy={ownerPrompt.isBusy}
          incorrect={ownerPrompt.incorrect}
          onCancel={() => setOwnerPrompt(null)}
          onSubmit={(pw) => void unlockAsOwner(pw)}
        />
      )}

      {extractTextDialog && (
        <ExtractedTextModal
          state={extractTextDialog}
          onClose={closeExtractTextDialog}
        />
      )}

      {isSplitDialogOpen && (
        <SplitDialog
          pageCount={pages.length}
          hasPassword={password !== ""}
          passwordProblem={passwordProblem(password)}
          onChangePassword={leaveSplitForPassword}
          hasPageNumbers={addPageNumbers}
          onSplit={handleSplit}
          onClose={() => setIsSplitDialogOpen(false)}
          onSaved={finishSplit}
        />
      )}

      {editingPage && editingHistory && (
        <PageAnnotationEditor
          page={editingPage}
          pageNumber={editingPageIndex + 1}
          history={editingHistory}
          removeHidden={removeHidden}
          onUnsavedText={(edits) => {
            unsavedTextRef.current = edits ? { pageId: editingPage.id, edits } : undefined;
            if (!edits) rememberSoon(); // it may have been thrown away
          }}
          loadImage={() => loadEditorImage(editingPage.id)}
          renderRegion={(crop, pixelWidth) =>
            renderEditorRegion(editingPage.id, crop, pixelWidth)
          }
          onChangeAnnotations={(annotations, opts) =>
            updatePageAnnotations(editingPage.id, annotations, opts)
          }
          onClose={() => setEditingPageId(null)}
        />
      )}

      {hasPages && isDragOverDrop && (
        <div
          aria-hidden
          // At the bottom, so that it doesn't cover the gaps between the pages.
          className="pointer-events-none fixed inset-0 z-50 flex items-end justify-center pb-6"
        >
          <div className="absolute inset-0 bg-blue-500/10 dark:bg-blue-400/10" />
          <div className="relative rounded-2xl border-2 border-dashed border-blue-500 dark:border-blue-400 bg-white/90 dark:bg-neutral-900/90 px-6 py-4 text-blue-700 dark:text-blue-300 shadow-xl">
            {dropMark
              ? `Drop to insert ${dropMark.side} page ${pages.findIndex((p) => p.id === dropMark.id) + 1}`
              : "Drop to add more files"}
          </div>
        </div>
      )}
    </main>
  );
}

/** Something to know that is no error, above the pages. */
function Notice(props: { children: React.ReactNode; onDismiss?: () => void }) {
  const { onDismiss } = props;
  return (
    <div
      className="flex items-start gap-3 rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 px-4 py-3 text-sm text-neutral-700 dark:text-neutral-300"
    >
      <p className="min-w-0 flex-1 [overflow-wrap:anywhere]">{props.children}</p>
      {onDismiss && (
        <button
          type="button"
          aria-label="Dismiss this note"
          onClick={() => {
            flushSync(onDismiss);
            focusPageOrAddFiles();
          }}
          className="relative pointer-coarse:before:absolute pointer-coarse:before:-inset-3 shrink-0 underline underline-offset-2"
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

function PdfPasswordPromptModal(props: {
  fileName: string;
  /** The file is open, but its owner restricted it. */
  forOwner?: boolean;
  isBusy?: boolean;
  incorrect: boolean;
  onSubmit: (password: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useDialogFocus(dialogRef);
  useBackToClose(props.onCancel);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Any new attempt clears the "incorrect" highlight only after the user
  // actually modifies the field, so the error remains visible until they
  // react to it.
  const [dirty, setDirty] = useState(false);
  const showError = props.incorrect && !dirty;

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="pdf-password-prompt-title"
      aria-describedby="pdf-password-prompt-text"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault(); // it must not also clear the selection
        props.onCancel();
      }}
      className="outline-none fixed inset-0 z-50 flex items-center justify-center px-4"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        onClick={props.onCancel}
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.length === 0) return;
          setDirty(false);
          props.onSubmit(value);
        }}
        className="relative w-full max-w-sm max-h-full overflow-y-auto rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3"
      >
        <div className="flex flex-col gap-1">
          <h2
            id="pdf-password-prompt-title"
            className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            {props.forOwner ? "Owner's password" : "Password required"}
          </h2>
          <p
            id="pdf-password-prompt-text"
            className="text-xs text-neutral-600 dark:text-neutral-400 break-words"
          >
            <span className="font-medium text-neutral-800 dark:text-neutral-200">
              {props.fileName}
            </span>{" "}
            {props.forOwner
              ? "was restricted by its owner. Enter the password of the owner, which can be another one than for opening it."
              : "is password-protected. Enter its password to open it."}
          </p>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <div
            className={[
              "flex items-stretch h-9 pointer-coarse:h-11 rounded-md border bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2",
              showError
                ? "border-red-400 dark:border-red-500 focus-within:ring-red-500"
                : "border-neutral-200 dark:border-neutral-700 focus-within:ring-blue-500",
            ].join(" ")}
          >
            <input
              ref={inputRef}
              type={show ? "text" : "password"}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                setDirty(true);
              }}
              placeholder="Enter password"
              aria-label="PDF password"
              aria-invalid={showError}
              aria-describedby={showError ? "pdf-password-error" : undefined}
              className="flex-1 min-w-0 px-2 bg-transparent text-sm focus:outline-hidden"
              autoComplete="current-password"
              // Once shown, some browsers send the text to a spell checker.
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
            />
            <button
              type="button"
              onClick={() => setShow((v) => !v)}
              className="px-2 text-xs text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 border-l border-neutral-200 dark:border-neutral-700"
              title={show ? "Hide password" : "Show password"}
              aria-label={show ? "Hide password" : "Show password"}
            >
              {show ? "Hide" : "Show"}
            </button>
          </div>
          {showError && (
            <span
              id="pdf-password-error"
              className="text-xs text-red-600 dark:text-red-400"
            >
              Incorrect password. Try again.
            </span>
          )}
        </label>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={props.onCancel}
            className="px-3 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={value.length === 0 || props.isBusy}
            className="px-4 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            Unlock
          </button>
        </div>
      </form>
    </div>
  );
}

function ExtractedTextModal(props: {
  state: ExtractTextDialogState;
  onClose: () => void;
}) {
  const { state, onClose } = props;
  const [copied, setCopied] = useState(false);
  const [failure, setFailure] = useState("");
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef);
  useBackToClose(props.onClose);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); // it must not also clear the selection
      onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Reset the transient "copied" flag when a new extraction arrives. Done
  // during render (not in an effect) per React's reset-state-on-prop-change
  // guidance, which also avoids a cascading-render lint error.
  const [prevState, setPrevState] = useState(state);
  if (prevState !== state) {
    setPrevState(state);
    setCopied(false);
    setFailure("");
  }

  const handleCopyAll = async () => {
    if (props.state.status !== "ready") return;
    try {
      await navigator.clipboard.writeText(props.state.text);
      setCopied(true);
      setFailure("");
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setFailure("Copying did not work. Select the text and copy it yourself.");
    }
  };

  const handleDownloadTxt = async () => {
    if (props.state.status !== "ready") return;
    const blob = new Blob([props.state.text], {
      type: "text/plain;charset=utf-8",
    });
    try {
      await saveBlob(blob, "extracted-text.txt");
      setFailure("");
    } catch (err) {
      console.error(err);
      setCopied(false);
      setFailure("The file could not be saved. Copy the text instead.");
    }
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="extracted-text-dialog-title"
      className="outline-none fixed inset-0 z-50 flex items-center justify-center px-4 py-6"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        onClick={props.onClose}
        aria-hidden
      />
      <div className="relative w-full max-w-2xl max-h-[min(100%,720px)] overflow-y-auto rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3 min-h-0">
        <div className="flex flex-col gap-1 shrink-0">
          <h2
            id="extracted-text-dialog-title"
            className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            Extracted text
          </h2>
          <p
            role="status"
            className={
              props.state.status === "loading"
                ? "text-xs text-neutral-600 dark:text-neutral-400"
                : "sr-only"
            }
          >
            {props.state.status === "loading" && "Reading text from your pages…"}
            {props.state.status === "ready" && "The text is ready."}
          </p>
          {props.state.status === "error" && (
            <p className="text-xs text-red-600 dark:text-red-400" role="alert">
              {props.state.message}
            </p>
          )}
        </div>

        {props.state.status === "loading" && (
          <div
            className="flex items-center justify-center py-12 text-neutral-500 dark:text-neutral-400"
          >
            <Spinner size={28} />
          </div>
        )}

        {props.state.status === "ready" && (
          <>
            <textarea
              readOnly
              value={props.state.text}
              aria-label="Extracted document text"
              className="h-[200px] min-h-20 max-h-[50vh] w-full rounded-md border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100 font-mono resize-y focus:outline-hidden focus:ring-2 focus:ring-blue-500"
            />
            <div className="flex items-center justify-end gap-2 shrink-0 flex-wrap">
              <span className="sr-only" aria-live="polite">
                {copied ? "Copied to clipboard" : ""}
              </span>
              {failure && (
                <span
                  role="alert"
                  className="text-xs text-red-600 dark:text-red-400 mr-auto"
                >
                  {failure}
                </span>
              )}
              {copied && (
                <span
                  className="text-xs text-green-700 dark:text-green-400 mr-auto"
                  aria-hidden
                >
                  Copied
                </span>
              )}
              <button
                type="button"
                onClick={() => void handleDownloadTxt()}
                className="px-3 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                title="Save the text as a file"
              >
                Download .txt
              </button>
              <button
                type="button"
                onClick={() => void handleCopyAll()}
                className="px-3 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                aria-label="Copy all extracted text to clipboard"
              >
                Copy all
              </button>
            </div>
          </>
        )}

        <div className="flex justify-end shrink-0">
          <button
            type="button"
            onClick={props.onClose}
            className="px-4 h-9 pointer-coarse:h-11 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function DropZone(props: {
  isDragOver: boolean;
  onPickFile: () => void;
}) {
  return (
    <section
      onClick={props.onPickFile}
      role="button"
      tabIndex={0}
      data-add-files
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          props.onPickFile();
        }
      }}
      className={[
        "rounded-2xl border-2 border-dashed p-10 sm:p-16 flex flex-col items-center justify-center text-center gap-4 transition-colors cursor-pointer",
        props.isDragOver
          ? "border-blue-500 bg-blue-50 dark:bg-blue-950/30"
          : "border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-900/40 hover:border-neutral-400 dark:hover:border-neutral-600",
      ].join(" ")}
    >
      <div className="h-12 w-12 rounded-full bg-neutral-100 dark:bg-neutral-800 flex items-center justify-center text-neutral-500 dark:text-neutral-400">
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <polyline points="17 8 12 3 7 8" />
          <line x1="12" y1="3" x2="12" y2="15" />
        </svg>
      </div>
      <div>
        <div className="text-base font-medium">
          Drop PDFs, images, Word or text files here
        </div>
        <div className="text-sm text-neutral-600 dark:text-neutral-400">
          or{" "}
          <span className="text-blue-600 dark:text-blue-400 underline underline-offset-2 font-medium">
            browse your files
          </span>
        </div>
      </div>
      <div className="text-xs text-neutral-600 dark:text-neutral-400 max-w-md">
        PDFs are merged in the order they are added. Images become one page
        each. <span className="whitespace-nowrap">.docx</span> / .txt / .md
        files are typeset into A4 pages. Nothing is uploaded.
      </div>
    </section>
  );
}

/**
 * Toolbar — the main row of controls above the page grid.
 *
 * Design notes:
 *   - The main row of controls scrolls with the content and is NOT sticky.
 *     Only the selection banner (rendered separately by the parent) sticks
 *     to the top of the viewport so bulk actions stay reachable while
 *     scrolling through a tall grid of pages.
 *   - Rarely-used actions (output paper size, insert blank page, metadata)
 *     live behind an "Options" dropdown so the main row stays scannable.
 */
function Toolbar(props: {
  pageCount: number;
  selectedCount: number;
  hasChanges: boolean;
  isExporting: boolean;
  /** Files are still being added, so a download would be incomplete. */
  isLoading: boolean;
  zoomId: ZoomLevelId;
  isMobileViewport: boolean;
  onZoomChange: (id: ZoomLevelId) => void;
  pageSizeId: PageSizeId;
  onPageSizeChange: (id: PageSizeId) => void;
  isMetadataOpen: boolean;
  onToggleMetadata: () => void;
  metadata: PdfMetadata;
  onMetadataChange: (next: PdfMetadata) => void;
  fileName: string;
  onFileNameChange: (next: string) => void;
  password: string;
  onPasswordChange: (next: string) => void;
  /** Opens the menu at the password field whenever it goes up. */
  passwordRequests: number;
  addPageNumbers: boolean;
  onAddPageNumbersChange: (next: boolean) => void;
  removeHidden: boolean;
  onRemoveHiddenChange: (next: boolean) => void;
  onExtractText: () => void;
  onSplit: () => void;
  onAddFiles: () => void;
  onInsertBlank: () => void;
  onReset: () => void;
  onClear: () => void;
  onDownload: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3 justify-end">
        <div className="flex items-center gap-2 flex-wrap max-sm:w-full">
          <ZoomControl
            value={props.zoomId}
            isMobileViewport={props.isMobileViewport}
            onChange={props.onZoomChange}
          />
          <div
            role="group"
            aria-label="Undo and redo"
            className="flex items-stretch h-9 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
          >
            <button
              type="button"
              onClick={props.onUndo}
              // Not `disabled`: the last step must not take the focus away.
              aria-disabled={!props.canUndo}
              className="px-2 pointer-coarse:px-3 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
              title="Undo (Cmd/Ctrl+Z)"
              aria-label="Undo"
            >
              <UndoIcon />
            </button>
            <div className="w-px bg-neutral-200 dark:bg-neutral-700" />
            <button
              type="button"
              onClick={props.onRedo}
              aria-disabled={!props.canRedo}
              className="px-2 pointer-coarse:px-3 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed"
              title="Redo (Cmd/Ctrl+Shift+Z)"
              aria-label="Redo"
            >
              <RedoIcon />
            </button>
          </div>
          <button
            type="button"
            onClick={props.onAddFiles}
            data-add-files
            className="px-3 h-9 pointer-coarse:h-11 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center gap-1.5"
            title="Add more PDFs, images, Word or text files"
          >
            <PlusIcon />
            Add files
          </button>
          <OptionsMenu
            pageSizeId={props.pageSizeId}
            onPageSizeChange={props.onPageSizeChange}
            onInsertBlank={props.onInsertBlank}
            isMetadataOpen={props.isMetadataOpen}
            onToggleMetadata={props.onToggleMetadata}
            fileName={props.fileName}
            onFileNameChange={props.onFileNameChange}
            password={props.password}
            onPasswordChange={props.onPasswordChange}
            passwordRequests={props.passwordRequests}
            addPageNumbers={props.addPageNumbers}
            onAddPageNumbersChange={props.onAddPageNumbersChange}
            removeHidden={props.removeHidden}
            onRemoveHiddenChange={props.onRemoveHiddenChange}
            onExtractText={props.onExtractText}
            onSplit={props.onSplit}
            canSplit={
              props.pageCount > 1 && !props.isExporting && !props.isLoading
            }
            hasChanges={props.hasChanges}
            onReset={props.onReset}
            onClear={props.onClear}
          />
          <button
            type="button"
            onClick={props.onDownload}
            data-download
            disabled={props.isLoading || props.pageCount === 0}
            // Not `disabled`, which would take the focus away.
            aria-disabled={props.isExporting}
            aria-label={props.isExporting ? undefined : "Download PDF"}
            className="px-4 h-9 pointer-coarse:h-11 max-sm:flex-1 justify-center rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed aria-disabled:opacity-60 aria-disabled:cursor-not-allowed inline-flex items-center gap-2"
          >
            {props.isExporting ? (
              <>
                <Spinner size={14} className="text-white" />
                Exporting…
              </>
            ) : (
              <span>
                Download<span className="max-sm:hidden"> PDF</span>
              </span>
            )}
          </button>
        </div>
      </div>

      {props.isMetadataOpen && (
        <MetadataPanel
          value={props.metadata}
          onChange={props.onMetadataChange}
        />
      )}
    </div>
  );
}

/**
 * Sticky row: always shows page count; when at least one page is selected,
 * also shows selection count and bulk-action controls.
 *
 * Rendered by the parent as a sibling of the grid so `position: sticky`
 * keeps it pinned to the top of the viewport throughout the scroll range
 * of the page list. On phones the actions sit at the bottom of the screen
 * instead: within reach of the thumb, and the pages don't jump when the
 * first one is selected. (No `backdrop-blur` there: it would tie the
 * `fixed` bar to this row.) Buttons are icon-only for rotate page, rotate
 * content, duplicate, and delete to keep the row compact on narrow screens.
 */
function SelectionBanner(props: {
  pageCount: number;
  selectedCount: number;
  selectedPages: PageItem[];
  isExporting: boolean;
  /** Of a download that takes long, otherwise null. */
  exportPercent: number | null;
  onCancelExport: () => void;
  /** Files are still being added, so a download would be incomplete. */
  isLoading: boolean;
  onRotateSelected: (delta: 90 | -90) => void;
  onReverseSelected: () => void;
  onRotateContentSelected: () => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
  onDownloadSelected: () => void;
  onMoveSelectedTo: (position: number) => void;
  onInsertFiles: (side: Place["side"]) => void;
  onInsertBlank: (side: Place["side"]) => void;
  onSetMarginForSelected: (
    marginPt: number,
    opts?: { record: boolean }
  ) => boolean;
  onSelectAll: () => void;
  onClearSelection: () => void;
}) {
  const hasSelection = props.selectedCount > 0;
  const pageLabel =
    props.pageCount === 1 ? "page" : "pages";
  return (
    <div data-selection-bar className="sticky top-[env(safe-area-inset-top)] z-20 -mx-4 sm:-mx-6 lg:-mx-8 px-4 sm:px-6 lg:px-8 py-2 bg-neutral-50 dark:bg-neutral-950 sm:bg-neutral-50/90 sm:dark:bg-neutral-950/90 sm:backdrop-blur border-b border-neutral-200 dark:border-neutral-800 flex min-h-[53px] pointer-coarse:min-h-[61px] min-w-0 flex-wrap items-center gap-2 sm:gap-3">
      {props.exportPercent === null ? (
        <div className="min-w-0 flex-1 md:flex-auto truncate text-sm font-medium">
          {props.pageCount} {pageLabel}
          {hasSelection && (
            <span className="ml-2 text-blue-600 dark:text-blue-400">
              · {props.selectedCount} selected
            </span>
          )}
        </div>
      ) : (
        <div
          data-export-progress
          className="min-w-0 flex-1 md:flex-auto flex items-center gap-2 text-sm font-medium"
        >
          <span className="tabular-nums">Building the PDF: {props.exportPercent}%</span>
          <button
            type="button"
            onClick={props.onCancelExport}
            aria-label="Cancel the download"
            className="px-2.5 h-8 pointer-coarse:h-11 rounded-md text-xs border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Cancel
          </button>
        </div>
      )}
      {hasSelection && (
        <div className="flex min-w-0 items-center gap-2 max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:justify-between max-sm:gap-1 max-sm:border-t max-sm:border-neutral-200 max-sm:bg-neutral-50 max-sm:px-2 max-sm:pt-2 max-sm:pb-[max(0.5rem,env(safe-area-inset-bottom))] max-sm:dark:border-neutral-800 max-sm:dark:bg-neutral-950">
          <EditPagesMenu
            selectedPages={props.selectedPages}
            pageCount={props.pageCount}
            onSetMargin={props.onSetMarginForSelected}
            onMoveTo={props.onMoveSelectedTo}
            onInsertFiles={props.onInsertFiles}
            onInsertBlank={props.onInsertBlank}
            onRotateRight={() => props.onRotateSelected(90)}
            onReverse={props.onReverseSelected}
          />
          <IconButton
            onClick={() => props.onRotateSelected(-90)}
            title="Rotate selected pages 90° left (L)"
            aria-label="Rotate selected pages 90° left"
          >
            <ToolbarRotateLeftIcon />
          </IconButton>
          {/* Narrow screens have no room for it. It is in the Edit menu too. */}
          <div className="max-lg:hidden">
            <IconButton
              onClick={() => props.onRotateSelected(90)}
              title="Rotate selected pages 90° right (R)"
              aria-label="Rotate selected pages 90° right"
            >
              <ToolbarRotateRightIcon />
            </IconButton>
          </div>
          <IconButton
            onClick={props.onRotateContentSelected}
            title="Rotate only the content 90° left on selected pages (page orientation preserved)"
            aria-label="Rotate content within selected pages 90° left"
          >
            <ToolbarRotateContentIcon />
          </IconButton>
          <IconButton
            onClick={props.onDuplicateSelected}
            title="Duplicate selected pages (Cmd/Ctrl+D)"
            aria-label="Duplicate selected pages"
          >
            <ToolbarDuplicateIcon />
          </IconButton>
          <IconButton
            onClick={props.onDownloadSelected}
            disabled={props.isLoading}
            isBusy={props.isExporting}
            title="Download only the selected pages as a new PDF"
            aria-label="Download selected pages"
          >
            <ToolbarDownloadIcon />
          </IconButton>
          <IconButton
            onClick={props.onDeleteSelected}
            title="Delete selected pages (Delete)"
            aria-label="Delete selected pages"
            variant="danger"
          >
            <ToolbarTrashIcon />
          </IconButton>
        </div>
      )}
      {hasSelection && (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={props.onSelectAll}
            className="px-2.5 h-8 pointer-coarse:h-11 rounded-md text-xs border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            title="Select all pages (Cmd/Ctrl+A)"
          >
            Select all
          </button>
          <button
            type="button"
            onClick={props.onClearSelection}
            className="px-2.5 h-8 pointer-coarse:h-11 rounded-md text-xs border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            title="Clear selection (Esc)"
          >
            Clear selection
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Compact icon-only button used throughout the selection banner. Extracted
 * so rotate / content / duplicate / delete actions get identical sizing,
 * colouring, and accessible labels.
 */
function IconButton(props: {
  onClick: () => void;
  title: string;
  "aria-label": string;
  variant?: "default" | "danger";
  disabled?: boolean;
  /** Looks disabled as well, but keeps the focus. */
  isBusy?: boolean;
  children: React.ReactNode;
}) {
  const isDanger = props.variant === "danger";
  return (
    <button
      type="button"
      onClick={props.onClick}
      disabled={props.disabled}
      aria-disabled={props.isBusy}
      title={props.title}
      aria-label={props["aria-label"]}
      className={[
        "shrink-0 h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11 inline-flex items-center justify-center rounded-md text-xs border disabled:opacity-50 disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:cursor-not-allowed",
        isDanger
          ? "border-red-200 dark:border-red-900/60 bg-white dark:bg-neutral-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
          : "border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
      ].join(" ")}
    >
      {props.children}
    </button>
  );
}

/**
 * "Options" dropdown used in the main toolbar. Hosts the controls that
 * most users never touch (paper size, blank-page insertion, metadata
 * toggle) so the toolbar itself stays focused on the frequently-used
 * actions. The menu closes when the user clicks outside it or presses
 * Escape.
 */
/**
 * Clamps a popover/menu's horizontal offset so it stays inside the
 * viewport. Returns refs to attach to the trigger button and the menu
 * container, plus an inline `left` value (px, relative to the button)
 * that should be applied to the menu while it is open.
 *
 * This exists because the toolbar wraps on narrow screens — the menu's
 * trigger button can land near either the left or the right edge of the
 * viewport, and a static `left-0` / `right-0` rule overflows in
 * whichever case it isn't designed for.
 */
function useClampedMenuOffset(open: boolean) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{
    left: string;
    maxHeight: string;
  } | null>(null);

  // Reset the measured offset when the menu closes so the next open
  // re-measures from scratch. Done in render (not an effect) to avoid a
  // cascading-render lint error.
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) setPosition(null);
  }

  useEffect(() => {
    if (!open) return;
    const compute = () => {
      const btn = buttonRef.current;
      const menu = menuRef.current;
      if (!btn || !menu) return;
      const btnRect = btn.getBoundingClientRect();
      const menuWidth = menu.offsetWidth;
      const vw = document.documentElement.clientWidth;
      const margin = 8;
      // Prefer aligning the menu's left edge with the button's left edge
      // (offset 0). If that overflows on the right, slide it left just
      // enough to fit. If that then overflows on the left, clamp so the
      // menu sits `margin` px from the viewport edge.
      let left = 0;
      const overflowRight = btnRect.left + menuWidth - (vw - margin);
      if (overflowRight > 0) left -= overflowRight;
      const minLeft = margin - btnRect.left;
      if (left < minLeft) left = minLeft;
      // Too tall for the window: scroll inside the menu. On phones the one
      // at the bottom of the screen opens upwards.
      const gap = btnRect.top - menu.getBoundingClientRect().bottom;
      const space =
        gap >= 0
          ? btnRect.top - gap - margin
          : window.innerHeight - btnRect.bottom - 4 - margin;
      setPosition({
        left: `${left}px`,
        maxHeight: `${Math.max(240, space)}px`,
      });
    };
    compute();
    window.addEventListener("resize", compute);
    return () => window.removeEventListener("resize", compute);
  }, [open]);

  // Until the offset has been measured the menu is rendered but kept
  // invisible — otherwise it would flash at the default `left-0` /
  // `sm:right-0` position for one frame before the effect runs.
  // `visibility: hidden` (rather than not rendering) is required so the
  // menu has real layout we can measure.
  const style: CSSProperties =
    position != null
      ? { ...position, right: "auto", overflowY: "auto" }
      : { visibility: "hidden" };
  return { buttonRef, menuRef, style, isShown: position != null };
}

function OptionsMenu(props: {
  pageSizeId: PageSizeId;
  onPageSizeChange: (id: PageSizeId) => void;
  onInsertBlank: () => void;
  isMetadataOpen: boolean;
  onToggleMetadata: () => void;
  fileName: string;
  onFileNameChange: (next: string) => void;
  password: string;
  onPasswordChange: (next: string) => void;
  /** Opens the menu at the password field whenever it goes up. */
  passwordRequests: number;
  addPageNumbers: boolean;
  onAddPageNumbersChange: (next: boolean) => void;
  removeHidden: boolean;
  onRemoveHiddenChange: (next: boolean) => void;
  onExtractText: () => void;
  onSplit: () => void;
  /** There is more than one page, and no download or file load is running. */
  canSplit: boolean;
  hasChanges: boolean;
  onReset: () => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const problemRef = useRef<HTMLParagraphElement>(null);
  const problem = passwordProblem(props.password);

  const [seenRequests, setSeenRequests] = useState(props.passwordRequests);
  if (seenRequests !== props.passwordRequests) {
    setSeenRequests(props.passwordRequests);
    setOpen(true);
  }
  const {
    buttonRef,
    menuRef,
    style: menuStyle,
    isShown,
  } = useClampedMenuOffset(open);

  // However the menu was closed, the password is hidden the next time.
  if (!open && showPassword) setShowPassword(false);

  const answeredRequests = useRef(props.passwordRequests);
  useEffect(() => {
    // The menu can only take the focus once it has been measured and shown.
    if (!isShown || answeredRequests.current === props.passwordRequests) return;
    answeredRequests.current = props.passwordRequests;
    passwordRef.current?.focus();
    // In a low window the menu scrolls, and the message is below the field.
    problemRef.current?.scrollIntoView({ block: "nearest" });
  }, [isShown, props.passwordRequests]);

  useEffect(() => {
    if (!open) return;
    // Not `mousedown`: Safari on iPhone sends none for a tap on plain text.
    const onDocClick = (e: MouseEvent) => {
      if (hasLeftMenu(ref.current, e.target as Element)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return; // for a dialog in front
      e.preventDefault(); // it must not also clear the selection
      buttonRef.current?.focus();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDocClick, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocClick, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, buttonRef]);

  /** The chosen item disappears, so the focus goes back to the button. */
  const close = () => {
    buttonRef.current?.focus();
    setOpen(false);
  };

  return (
    <div
      ref={ref}
      data-open-menu={open || undefined}
      className="relative"
      onBlur={(e) => {
        if (hasLeftMenu(e.currentTarget, e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={[
          "px-3 h-9 pointer-coarse:h-11 rounded-md text-sm border inline-flex items-center gap-1.5",
          open
            ? "border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300"
            : "border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800",
        ].join(" ")}
        title="Paper size, password, page numbers, split, extract text and more"
      >
        Options
        <ChevronDownIcon />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="group"
          aria-label="Options"
          style={menuStyle}
          className="absolute left-0 sm:left-auto sm:right-0 top-full mt-1 w-72 max-w-[calc(100vw-1rem)] z-30 rounded-md border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-lg p-3 flex flex-col gap-2 *:shrink-0 overscroll-contain"
        >
          <div className="flex flex-col gap-1.5">
            <span className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium">
              Output size
            </span>
            <PageSizeControl
              value={props.pageSizeId}
              onChange={props.onPageSizeChange}
            />
          </div>
          <div className="h-px bg-neutral-200 dark:bg-neutral-800" />
          <label className="flex flex-col gap-1 text-xs">
            <span className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium">
              File name
            </span>
            <div className="flex items-stretch h-8 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2 focus-within:ring-blue-500">
              <input
                type="text"
                value={props.fileName}
                aria-label="File name"
                placeholder="merged"
                onChange={(e) => props.onFileNameChange(e.target.value)}
                className="flex-1 min-w-0 px-2 bg-transparent text-sm focus:outline-hidden"
                spellCheck={false}
                autoComplete="off"
              />
              <span className="px-2 inline-flex items-center text-xs text-neutral-500 dark:text-neutral-400 bg-neutral-50 dark:bg-neutral-800 border-l border-neutral-200 dark:border-neutral-700 select-none">
                .pdf
              </span>
            </div>
          </label>
          <div className="flex flex-col gap-1">
            <label className="flex flex-col gap-1 text-xs">
              <span className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium">
                Password{" "}
                <span className="normal-case font-normal tracking-normal">
                  (optional)
                </span>
              </span>
              <div className="flex items-stretch h-8 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2 focus-within:ring-blue-500 has-[[aria-invalid=true]]:border-red-500">
                <input
                  ref={passwordRef}
                  type={showPassword ? "text" : "password"}
                  value={props.password}
                  aria-label="Password (optional)"
                  placeholder="Leave empty for no password"
                  onChange={(e) => props.onPasswordChange(e.target.value)}
                  className="flex-1 min-w-0 px-2 bg-transparent text-sm focus:outline-hidden"
                  autoComplete="new-password"
                  // Once shown, some browsers send the text to a spell checker.
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  aria-invalid={problem !== undefined}
                  aria-describedby="export-password-problem"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  className="px-2 text-xs text-neutral-500 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 border-l border-neutral-200 dark:border-neutral-700"
                  title={showPassword ? "Hide password" : "Show password"}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
            </label>
            {/* Always there, so that screen readers announce what appears. */}
            <p
              ref={problemRef}
              id="export-password-problem"
              role="status"
              className="text-xs text-red-600 dark:text-red-400"
            >
              {problem}
            </p>
          </div>
          <label className="flex items-start gap-2 text-xs cursor-pointer select-none">
            <input
              type="checkbox"
              checked={props.addPageNumbers}
              onChange={(e) => props.onAddPageNumbersChange(e.target.checked)}
              aria-label="Add page numbers"
              aria-describedby="page-numbers-hint"
              className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium">
                Add page numbers
              </span>
              <span
                id="page-numbers-hint"
                className="text-[11px] text-neutral-500 dark:text-neutral-400"
              >
                Stamped bottom-center on every exported page.
              </span>
            </span>
          </label>
          <label className="flex items-start gap-2 text-xs cursor-pointer select-none">
            <input
              type="checkbox"
              checked={props.removeHidden}
              onChange={(e) => props.onRemoveHiddenChange(e.target.checked)}
              aria-label="Remove hidden content"
              aria-describedby="remove-hidden-hint"
              className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium">
                Remove hidden content
              </span>
              <span
                id="remove-hidden-hint"
                className="text-[11px] text-neutral-500 dark:text-neutral-400"
              >
                Saves pages as pictures, so nothing under a whiteout, outside a
                cropped page or on a hidden layer stays in the file. Text can&apos;t
                be selected any more, and the file may be larger.
              </span>
            </span>
          </label>
          <div className="h-px bg-neutral-200 dark:bg-neutral-800" />
          <button
            type="button"
            onClick={() => {
              close();
              props.onInsertBlank();
            }}
            className="text-left px-2 h-9 pointer-coarse:h-11 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Add blank page
          </button>
          <button
            type="button"
            onClick={() => {
              close();
              props.onToggleMetadata();
            }}
            aria-expanded={props.isMetadataOpen}
            className="text-left px-2 h-9 pointer-coarse:h-11 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {props.isMetadataOpen ? "Hide" : "Edit"} metadata
          </button>
          <div className="h-px bg-neutral-200 dark:bg-neutral-800" />
          <button
            type="button"
            onClick={() => {
              close();
              props.onSplit();
            }}
            disabled={!props.canSplit}
            className="text-left px-2 h-9 pointer-coarse:h-11 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed"
            title="Save the pages as several PDFs"
          >
            Split into files
          </button>
          <button
            type="button"
            onClick={() => {
              close();
              props.onExtractText();
            }}
            className="text-left px-2 h-9 pointer-coarse:h-11 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 w-full"
          >
            Extract text
          </button>
          <button
            type="button"
            onClick={() => {
              close();
              props.onReset();
            }}
            disabled={!props.hasChanges}
            className="text-left px-2 h-9 pointer-coarse:h-11 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed"
            title="Bring back the original order, rotation, margins and content"
          >
            Undo all changes
          </button>
          <button
            type="button"
            onClick={() => {
              close();
              props.onClear();
            }}
            className="text-left px-2 h-9 pointer-coarse:h-11 rounded-md text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40"
          >
            Remove all pages
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * "Edit page / Edit pages" dropdown shown in the selection banner when at
 * least one page is selected: margin, moving, inserting next to the
 * selection, turning and reversing.
 *
 * Margin is expressed in millimeters in the UI (slider + numeric input)
 * and converted to PDF points internally by the parent. The slider drag
 * applies changes live *without* recording undo entries; the final value
 * is committed with a history entry on `pointerup` / `blur` so the whole
 * drag collapses into a single Undo step.
 */
/** Moving pages without dragging: easier over long distances and on phones. */
function MovePagesField(props: {
  count: number;
  pageCount: number;
  onMoveTo: (position: number) => void;
}) {
  const id = useId();
  const [value, setValue] = useState("");
  const position = Number(value);
  const isValid =
    Number.isInteger(position) && position >= 1 && position <= props.pageCount;
  return (
    <form
      className="flex flex-col gap-1.5 border-t border-neutral-200 dark:border-neutral-800 pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (isValid) props.onMoveTo(position);
      }}
    >
      <label
        htmlFor={id}
        className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium"
      >
        {props.count === 1 ? "Move to page" : `Move ${props.count} pages to page`}
      </label>
      <div className="flex items-center gap-2">
        <input
          id={id}
          type="number"
          inputMode="numeric"
          min={1}
          max={props.pageCount}
          step={1}
          value={value}
          placeholder={`1 to ${props.pageCount}`}
          onChange={(e) => setValue(e.target.value)}
          className="h-8 pointer-coarse:h-11 min-w-0 flex-1 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 px-2 text-sm pointer-coarse:text-base tabular-nums focus:outline-hidden focus:ring-2 focus:ring-blue-500"
        />
        <button
          type="submit"
          disabled={!isValid}
          className="h-8 pointer-coarse:h-11 rounded-md bg-blue-600 px-3 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-40"
        >
          Move
        </button>
      </div>
    </form>
  );
}

/**
 * Whether Tab or a click went on to something that the open menu may cover. A
 * dialog, such as the question for a password, gives the focus back to the menu.
 */
function hasLeftMenu(menu: Element | null, to: Element | null): boolean {
  return !!menu && !!to && !menu.contains(to) && !to.closest("[aria-modal]");
}

/** Adding something next to the selected pages instead of at the end. */
function InsertButtons(props: {
  count: number;
  onInsertFiles: (side: Place["side"]) => void;
  onInsertBlank: (side: Place["side"]) => void;
}) {
  const id = useId();
  const rows = [
    { what: "Files", name: "files", key: "I", insert: props.onInsertFiles },
    { what: "Blank page", name: "a blank page", key: "B", insert: props.onInsertBlank },
  ];
  const selection = props.count === 1 ? "the selected page" : "the selected pages";
  return (
    <div
      role="group"
      aria-labelledby={id}
      className="flex flex-col gap-1.5 border-t border-neutral-200 dark:border-neutral-800 pt-3"
    >
      <span
        id={id}
        className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium"
      >
        Insert
      </span>
      {rows.map(({ what, name, key, insert }) => (
        <div key={what} className="flex items-center gap-2 text-xs">
          <span className="flex-1">{what}</span>
          {(["Before", "After"] as const).map((label) => (
            <button
              key={label}
              type="button"
              onClick={() => insert(label === "Before" ? "before" : "after")}
              aria-label={`Insert ${name} ${label.toLowerCase()} ${selection}`}
              title={`Insert ${name} ${label.toLowerCase()} ${selection}${label === "After" ? ` (${key})` : ""}`}
              className="h-8 pointer-coarse:h-11 w-20 rounded-md border border-neutral-200 dark:border-neutral-700 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              {label}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}

function EditPagesMenu(props: {
  selectedPages: PageItem[];
  pageCount: number;
  onMoveTo: (position: number) => void;
  onInsertFiles: (side: Place["side"]) => void;
  onInsertBlank: (side: Place["side"]) => void;
  onRotateRight: () => void;
  onReverse: () => void;
  onSetMargin: (
    marginPt: number,
    opts?: { record: boolean }
  ) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const {
    buttonRef,
    menuRef,
    style: menuStyle,
  } = useClampedMenuOffset(open);

  const count = props.selectedPages.length;
  const label = count === 1 ? "Edit page" : "Edit pages";

  // Display value in whole mm. If the selection mixes different margins
  // the input is shown as an empty placeholder; committing any value
  // applies it uniformly across the whole selection.
  const { currentMm, mixed } = (() => {
    if (count === 0) return { currentMm: 0, mixed: false };
    const first = props.selectedPages[0].margin;
    const same = props.selectedPages.every((p) => p.margin === first);
    return {
      currentMm: Math.round(first / PT_PER_MM),
      mixed: !same,
    };
  })();

  /**
   * Live edit value while the user drags the slider. `null` means "no
   * pending edit — show the committed value from props".
   */
  const [draftMm, setDraftMm] = useState<number | null>(null);
  /** What is being typed in the number field; may be empty or incomplete. */
  const [draftText, setDraftText] = useState<string | null>(null);
  // One undo step for a whole drag or a typed number: only its first change
  // is recorded.
  const isRecordedRef = useRef(false);
  const valueMm = draftMm ?? currentMm;

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (hasLeftMenu(ref.current, e.target as Element)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return; // for a dialog in front
      e.preventDefault(); // it must not also clear the selection
      buttonRef.current?.focus();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDocClick, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDocClick, true);
      document.removeEventListener("keydown", onKey);
      // The field is gone without having lost the focus first.
      isRecordedRef.current = false;
    };
  }, [open, buttonRef]);

  // Whenever the selection changes, discard any in-progress draft so the
  // displayed value always reflects what the selection actually holds.
  // Done in render (not an effect) to avoid a cascading-render lint error.
  // Keyed on the selected ids (a stable string) rather than the array
  // reference, which is rebuilt every render and would loop forever.
  const selectionKey = props.selectedPages.map((p) => p.id).join(",");
  const [prevSelectionKey, setPrevSelectionKey] = useState(selectionKey);
  if (prevSelectionKey !== selectionKey) {
    setPrevSelectionKey(selectionKey);
    setDraftMm(null);
    setDraftText(null);
  }

  /** Inserting leads to the new pages, which the menu would cover. */
  const close = () => {
    buttonRef.current?.focus();
    setOpen(false);
  };

  const shownText = draftText ?? (mixed && draftMm === null ? "" : `${valueMm}`);

  const change = (mm: number) => {
    const clamped = Math.max(0, Math.min(MAX_MARGIN_MM, mm));
    setDraftMm(clamped);
    const isChanged = props.onSetMargin(clamped * PT_PER_MM, {
      record: !isRecordedRef.current,
    });
    if (isChanged) isRecordedRef.current = true;
  };
  const endChange = () => {
    isRecordedRef.current = false;
    setDraftMm(null);
    setDraftText(null);
  };

  return (
    <div
      ref={ref}
      data-open-menu={open || undefined}
      className="relative"
      onBlur={(e) => {
        if (hasLeftMenu(e.currentTarget, e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={[
          "px-2.5 max-sm:px-2 h-8 pointer-coarse:h-11 whitespace-nowrap rounded-md text-xs border inline-flex items-center gap-1.5",
          open
            ? "border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300"
            : "border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
        ].join(" ")}
        title="Edit properties of the selected pages"
        aria-label={label}
      >
        Edit<span className="max-sm:hidden">{label.replace("Edit", "")}</span>
        <ChevronDownIcon />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="group"
          aria-label="Selected pages"
          style={menuStyle}
          className="absolute left-0 sm:left-auto sm:right-0 top-full mt-1 max-sm:top-auto max-sm:bottom-full max-sm:mb-3 w-72 max-w-[calc(100vw-1rem)] z-30 rounded-md border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-lg p-3 flex flex-col gap-3"
        >
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline">
              <span className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium">
                Margin
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="range"
                min={0}
                max={MAX_MARGIN_MM}
                step={1}
                value={valueMm}
                onChange={(e) => change(Number(e.target.value))}
                onPointerUp={endChange}
                onKeyUp={endChange}
                onBlur={endChange}
                className="flex-1 accent-blue-600"
                aria-label="Page margin in millimeters"
              />
              <div className="flex items-stretch h-7 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2 focus-within:ring-blue-500">
                <input
                  aria-label="Margin in millimetres"
                  type="number"
                  min={0}
                  max={MAX_MARGIN_MM}
                  step={1}
                  value={shownText}
                  placeholder={mixed ? "mixed" : undefined}
                  onChange={(e) => {
                    setDraftText(e.target.value);
                    const next = Number(e.target.value);
                    if (e.target.value !== "" && Number.isFinite(next)) {
                      change(next);
                    }
                  }}
                  onBlur={endChange}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                  className="w-12 px-1.5 text-xs tabular-nums bg-transparent focus:outline-hidden text-right"
                />
                <span className="px-1.5 inline-flex items-center text-[11px] text-neutral-500 dark:text-neutral-400 bg-neutral-50 dark:bg-neutral-800 border-l border-neutral-200 dark:border-neutral-700 select-none">
                  mm
                </span>
              </div>
            </div>
            {(mixed || count !== 1 || valueMm !== 0) && (
              <div
                className={[
                  "flex items-center",
                  mixed || count !== 1 ? "justify-between" : "justify-end",
                ].join(" ")}
              >
                {(mixed || count !== 1) && (
                  <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
                    {mixed
                      ? "Margins differ. A new value applies to all."
                      : `Applies to ${count} selected pages`}
                  </span>
                )}
                {(mixed || valueMm !== 0) && (
                  <button
                    type="button"
                    onClick={(e) => {
                      focusNext(e.currentTarget);
                      change(0);
                      endChange();
                    }}
                    className="relative pointer-coarse:before:absolute pointer-coarse:before:-inset-x-3 pointer-coarse:before:-inset-y-3.5 text-[11px] text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    Reset
                  </button>
                )}
              </div>
            )}
          </div>
          <MovePagesField
            count={count}
            pageCount={props.pageCount}
            onMoveTo={props.onMoveTo}
          />
          <InsertButtons
            count={count}
            onInsertFiles={(side) => {
              close();
              props.onInsertFiles(side);
            }}
            onInsertBlank={(side) => {
              close();
              props.onInsertBlank(side);
            }}
          />
          <div className="flex gap-2 border-t border-neutral-200 dark:border-neutral-800 pt-3">
            <button type="button" onClick={props.onRotateRight} className="h-8 pointer-coarse:h-11 flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-neutral-200 dark:border-neutral-700 px-2 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800">
              <ToolbarRotateRightIcon />
              Rotate right
            </button>
            {count > 1 && (
              <button type="button" onClick={props.onReverse} title="Last page first, for scans that came out backwards" className="h-8 pointer-coarse:h-11 flex-1 inline-flex items-center justify-center gap-1.5 rounded-md border border-neutral-200 dark:border-neutral-700 px-2 text-xs hover:bg-neutral-100 dark:hover:bg-neutral-800">
                Reverse order
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function MetadataPanel(props: {
  value: PdfMetadata;
  onChange: (next: PdfMetadata) => void;
}) {
  const { value, onChange } = props;
  return (
    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-md border border-neutral-200 dark:border-neutral-800 bg-white/60 dark:bg-neutral-900/40 p-3">
      <MetadataField
        label="Title"
        value={value.title}
        onChange={(title) => onChange({ ...value, title })}
        placeholder="Document title"
      />
      <MetadataField
        label="Author"
        value={value.author}
        onChange={(author) => onChange({ ...value, author })}
        placeholder="Document author"
      />
      <MetadataField
        label="Subject"
        value={value.subject}
        onChange={(subject) => onChange({ ...value, subject })}
        placeholder="Short description"
      />
    </div>
  );
}

function MetadataField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="text-neutral-600 dark:text-neutral-400">
        {props.label}
      </span>
      <input
        type="text"
        value={props.value}
        placeholder={props.placeholder}
        onChange={(e) => props.onChange(e.target.value)}
        className="h-8 pointer-coarse:h-11 px-2 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-sm focus:outline-hidden focus:ring-2 focus:ring-blue-500"
      />
    </label>
  );
}

/**
 * Output paper size selector: segmented control.
 * Rendered inside the Options dropdown since most users keep the default. Like
 * every option it belongs to one document and starts afresh with the next.
 */
function PageSizeControl(props: {
  value: PageSizeId;
  onChange: (id: PageSizeId) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Output page size"
      className="flex items-stretch h-8 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden w-full"
    >
      {PAGE_SIZE_IDS.map((id) => {
        const active = id === props.value;
        return (
          <button
            key={id}
            type="button"
            onClick={() => props.onChange(id)}
            className={[
              "flex-auto px-2 text-xs font-semibold tabular-nums",
              active
                ? "bg-blue-600 text-white"
                : "text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
            ].join(" ")}
            title={
              id === "Original"
                ? "Keep the paper size of every PDF page"
                : `Fit every page to ${id}`
            }
            aria-pressed={active}
          >
            {id}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Zoom "slider" — we render it as a horizontal segmented control rather than
 * an `<input type="range">` because there are only a few discrete levels and
 * buttons give clearer hit targets on touch.
 */
function ZoomControl(props: {
  value: ZoomLevelId;
  isMobileViewport: boolean;
  onChange: (id: ZoomLevelId) => void;
}) {
  const levels = props.isMobileViewport
    ? MOBILE_ZOOM_LEVELS
    : DESKTOP_ZOOM_LEVELS;
  const activeId = normalizeZoomId(props.value, props.isMobileViewport);
  return (
    <div
      role="group"
      aria-label="Thumbnail size"
      className="flex items-stretch h-9 pointer-coarse:h-11 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
    >
      {levels.map((level) => {
        const active = level.id === activeId;
        return (
          <button
            key={level.id}
            type="button"
            onClick={() => props.onChange(level.id)}
            className={[
              "px-2 text-xs font-medium tabular-nums",
              active
                ? "bg-neutral-900 text-white dark:bg-white dark:text-neutral-900"
                : "text-neutral-600 dark:text-neutral-300 hover:bg-neutral-100 dark:hover:bg-neutral-800",
            ].join(" ")}
            title={`Thumbnail size: ${level.label}`}
            aria-pressed={active}
          >
            {level.label}
          </button>
        );
      })}
    </div>
  );
}

function PlusIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function UndoIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 7v6h6" />
      <path d="M21 17a9 9 0 0 0-15-6.7L3 13" />
    </svg>
  );
}

function RedoIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M21 7v6h-6" />
      <path d="M3 17a9 9 0 0 1 15-6.7L21 13" />
    </svg>
  );
}

function ChevronDownIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.25"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function ToolbarRotateLeftIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M3 12a9 9 0 1 0 3-6.7" />
      <polyline points="3 4 3 10 9 10" />
    </svg>
  );
}

function ToolbarRotateRightIcon() {
  return (
    <span className="-scale-x-100">
      <ToolbarRotateLeftIcon />
    </span>
  );
}

function ToolbarRotateContentIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <g transform="translate(24 0) scale(-1 1)">
        <path d="M15.5 9.5a4 4 0 1 0 0 5" />
        <polyline points="15.5 7 15.5 9.5 13 9.5" />
      </g>
    </svg>
  );
}

function ToolbarDuplicateIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function ToolbarDownloadIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function ToolbarTrashIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
      <path d="M10 11v6" />
      <path d="M14 11v6" />
      <path d="M9 6V4a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2" />
    </svg>
  );
}

function Spinner({
  size = 20,
  className = "",
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      className={`animate-spin ${className}`}
      aria-hidden
    >
      <circle
        cx="12"
        cy="12"
        r="10"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="4"
        fill="none"
      />
      <path
        d="M22 12a10 10 0 0 1-10 10"
        stroke="currentColor"
        strokeWidth="4"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
}
