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
 *   2. `sources` grows only via `addFiles` and shrinks only via `clearAll`.
 *      Individual page removals do NOT prune the source — this keeps the
 *      pdf-lib export pipeline simple and lets the user re-add pages by
 *      hitting Reset.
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
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type CSSProperties,
  type DragEvent,
} from "react";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  rectSortingStrategy,
  sortableKeyboardCoordinates,
} from "@dnd-kit/sortable";
import dynamic from "next/dynamic";

import { embedSourcePages, type EmbeddedSourcePage } from "@/lib/embed-pages";
import { updateFormAppearances } from "@/lib/flatten-pdf";
import { userMessage } from "@/lib/app-files";
import { embeddableImageType } from "@/lib/image-type";
import { markLayers, restoreLayers } from "@/lib/pdf-layers";
import {
  passwordProblem,
  removePdfPassword,
  savePdfWithPassword,
  tryPasswordForms,
} from "@/lib/pdf-password";
import { fontSupports } from "@/lib/pdf-text";
import { readJpegExifOrientation, stripJpegMetadata } from "@/lib/jpeg";
import { openPdf } from "@/lib/pdfjs";
import { saveBlob } from "@/lib/save";
import {
  makeBlankThumbnail,
  renderDocxToPages,
  renderTextToPages,
  type RenderedPage,
} from "@/lib/convert";
import {
  TEXT_BASELINE_RATIO,
  TEXT_LINE_HEIGHT,
  compositeAnnotationsOnDataUrl,
  inkSvgPath,
  renderAnnotationOverlayPng,
  uprightPointToDisplay,
  uprightRectToDisplay,
  type NormRect,
  type PageAnnotation,
  type TextAnnotation,
} from "@/lib/annotations";
import {
  PageAnnotationEditor,
  type EditorPageImage,
  type PageAnnotationHistory,
} from "./PageAnnotationEditor";
import { SourceNotice } from "./SourceNotice";
import {
  SortablePage,
  type Orientation,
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
// Output paper sizes
//
// Every exported page uses one of these paper sizes (in PDF points, 1 pt =
// 1/72 inch), oriented per-page via `PageItem.orientation`. Source content
// — PDF pages or images — is fit inside the chosen page preserving aspect
// ratio. Whole-page rotations flip the orientation; content rotations don't.
// ---------------------------------------------------------------------------

const PAGE_SIZES = {
  A3: { width: 842, height: 1191 },
  A4: { width: 595, height: 842 },
  A5: { width: 420, height: 595 },
} as const;

// Per-page margin. Stored in PDF points internally so it composes directly
// with the paper-size math; the user-facing unit is millimeters.
const PT_PER_MM = 72 / 25.4;
/**
 * Maximum margin a user can set. 40 mm ≈ 113 pt leaves a comfortable
 * content area even on A5 (the smallest supported paper size, ~148 mm
 * wide) without collapsing content to nothing.
 */
const MAX_MARGIN_MM = 40;
const DEFAULT_MARGIN = 0;

type PageSizeId = keyof typeof PAGE_SIZES;
const PAGE_SIZE_IDS = ["A3", "A4", "A5"] as const satisfies readonly PageSizeId[];
const DEFAULT_PAGE_SIZE: PageSizeId = "A4";

/**
 * Compute the oriented (width, height) tuple for a given paper size +
 * orientation. Portrait is the native orientation of the entries in
 * `PAGE_SIZES`; landscape swaps the axes.
 */
function orientedSize(
  id: PageSizeId,
  orientation: Orientation
): { width: number; height: number } {
  const base = PAGE_SIZES[id];
  return orientation === "landscape"
    ? { width: base.height, height: base.width }
    : { width: base.width, height: base.height };
}

/** Portrait if content is taller than wide, landscape otherwise. */
function defaultOrientation(width: number, height: number): Orientation {
  return width > height ? "landscape" : "portrait";
}

// ---------------------------------------------------------------------------
// Source + page types
// ---------------------------------------------------------------------------

/**
 * A PDF source holds the pristine uploaded bytes so pdf-lib can re-open the
 * original document at export time. We never mutate these bytes.
 */
type PdfSource = {
  id: string;
  kind: "pdf";
  name: string;
  /** Pristine PDF bytes used by pdf-lib during export. Never mutated. */
  bytes: Uint8Array;
  /** Number of pages in the original document (for display + sanity checks). */
  pageCount: number;
};

/**
 * An image source already holds bytes in a format pdf-lib can embed directly
 * (`embedPng` / `embedJpg`). Non-PNG/JPEG uploads are re-encoded to PNG at
 * load time so this is always true at export time.
 */
type ImageSource = {
  id: string;
  kind: "image";
  name: string;
  /** Raw bytes ready for pdf-lib embedJpg/embedPng (already normalized). */
  embedBytes: Uint8Array;
  /** Must be image/jpeg or image/png — pdf-lib only embeds those two. */
  embedMime: "image/jpeg" | "image/png";
  /** Intrinsic pixel dimensions; used as PDF page size (1px == 1pt). */
  width: number;
  height: number;
};

/**
 * A blank page source. No image bytes — at export time we just call
 * `addPage([width, height])` with nothing drawn on it. Width/height are
 * PDF points; the thumbnail is a simple white-rectangle canvas.
 */
type BlankSource = {
  id: string;
  kind: "blank";
  name: string;
  width: number;
  height: number;
};

type Source = PdfSource | ImageSource | BlankSource;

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
  const canvas = document.createElement("canvas");
  canvas.width = rotated ? img.height : img.width;
  canvas.height = rotated ? img.width : img.height;

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");

  ctx.translate(canvas.width / 2, canvas.height / 2);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.drawImage(img, -img.width / 2, -img.height / 2);
  return canvas.toDataURL("image/png");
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

/**
 * Scale a decoded image to a thumbnail whose width is at most `targetWidth`
 * (up to intrinsic size — we never upscale raster pixels).
 */
function bakeImageThumbnailFromDecodedImage(
  img: HTMLImageElement,
  targetWidth: number
): string {
  const naturalW = img.naturalWidth || img.width;
  const naturalH = img.naturalHeight || img.height;
  const thumbScale = Math.min(1, targetWidth / naturalW);
  const tCanvas = document.createElement("canvas");
  tCanvas.width = Math.max(1, Math.floor(naturalW * thumbScale));
  tCanvas.height = Math.max(1, Math.floor(naturalH * thumbScale));
  const tCtx = tCanvas.getContext("2d");
  if (!tCtx) throw new Error("Could not create 2D canvas context");
  tCtx.drawImage(img, 0, 0, tCanvas.width, tCanvas.height);
  return tCanvas.toDataURL("image/png");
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
    return bakeImageThumbnailFromDecodedImage(img, targetWidth);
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

/**
 * Read a PDF file, render each page to a thumbnail, and return the source
 * record + page items ready to append to state.
 *
 * `onProgress` receives human-readable progress strings for the loading UI.
 *
 * If the PDF is encrypted, `password` is forwarded to pdf.js. When the
 * document opens successfully under a password, we also round-trip the
 * bytes through @cantoo/pdf-lib (a decrypt-capable pdf-lib fork) and store
 * the *decrypted* bytes, so the export path can embed real PDF pages
 * rather than rasterized images.
 */
async function loadPdfFile(
  file: File,
  onProgress: (message: string) => void,
  targetWidth: number,
  password?: string
): Promise<{ source: PdfSource; pages: PageItem[] }> {
  const pristine = new Uint8Array(await file.arrayBuffer());

  let doc;
  try {
    // pdf.js takes over the bytes it is given, so each attempt gets a copy.
    doc = await tryPasswordForms(
      password ?? "",
      (form) => openPdf(pristine.slice(), form),
      (err) => isPdfjsPasswordException(err) !== null
    );
  } catch (err) {
    const pw = isPdfjsPasswordException(err);
    if (pw) throw new PdfPasswordRequiredError(pw.incorrect);
    throw err;
  }

  // For encrypted inputs we can't keep the raw bytes — pdf-lib can't decrypt
  // at embed time, which would break export. Instead, round-trip through
  // @cantoo/pdf-lib (a pdf-lib fork that supports both decrypting *and*
  // encrypting) to produce equivalent unencrypted bytes, and store those.
  // The rendered document is still a real PDF with text and vectors intact.
  let storedBytes: Uint8Array = pristine;
  if (password) {
    const pdfLib = await import("@cantoo/pdf-lib");
    storedBytes = await removePdfPassword(pdfLib, pristine, password);
  }

  const sourceId = genId("src-pdf");
  const source: PdfSource = {
    id: sourceId,
    kind: "pdf",
    name: file.name,
    bytes: storedBytes,
    pageCount: doc.numPages,
  };
  const pages: PageItem[] = [];

  try {
    for (let i = 1; i <= doc.numPages; i++) {
      onProgress(`Rendering ${file.name} — page ${i} of ${doc.numPages}…`);

      const page = await doc.getPage(i);
      const baseViewport = page.getViewport({ scale: 1, rotation: 0 });
      const scale = targetWidth / baseViewport.width;
      const viewport = page.getViewport({ scale, rotation: 0 });

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("Could not create 2D canvas context for rendering");
      }

      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
      const thumbnail = canvas.toDataURL("image/png");
      page.cleanup();

      // For PDF sources the rendered viewport already includes the page's
      // own /Rotate, so the "upright" thumbnail width/height tell us the
      // visible orientation of the page. Pick landscape or portrait based
      // on that so the preview frame matches the content out of the box.
      const orientation = defaultOrientation(
        baseViewport.width,
        baseViewport.height
      );

      pages.push({
        id: genId("page"),
        sourceId,
        sourcePageIndex: i - 1,
        sourceLabel: `${file.name} · p.${i}`,
        rotation: 0,
        orientation,
        baseThumbnail: thumbnail,
        displayThumbnail: thumbnail,
        width: baseViewport.width,
        height: baseViewport.height,
        margin: DEFAULT_MARGIN,
        annotations: [],
      });
    }
  } finally {
    doc.loadingTask.destroy();
  }

  return { source, pages };
}

/** Decode image bytes the way the browser shows them. */
async function decodeImage(
  bytes: Uint8Array,
  type: string,
  name: string
): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type }));
  try {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () =>
        reject(new Error(`Could not decode ${name} as an image`));
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The picture as a plain PNG that pdf-lib can always embed. */
async function reencodeAsPng(img: HTMLImageElement): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  ctx.drawImage(img, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png")
  );
  if (!blob) throw new Error("Could not convert the image to PNG");
  return new Uint8Array(await blob.arrayBuffer());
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

  const thumbnail = bakeImageThumbnailFromDecodedImage(img, targetWidth);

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
      const full = document.createElement("canvas");
      full.width = naturalW;
      full.height = naturalH;
      const ctx = full.getContext("2d");
      if (!ctx) throw new Error("Could not create 2D canvas context");
      ctx.drawImage(img, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) =>
        full.toBlob(resolve, "image/jpeg", 0.92)
      );
      if (!blob) throw new Error("Failed to re-encode oriented JPEG");
      embedBytes = new Uint8Array(await blob.arrayBuffer());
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

/**
 * Build a blank page sized to the currently selected output paper size.
 * The width/height stored on the source only governs the thumbnail's
 * aspect ratio — the export pipeline draws every blank at the active
 * page size regardless. Caller splices the result into state.
 */
function makeBlankPage(
  pageSizeId: PageSizeId,
  targetWidth: number
): {
  source: BlankSource;
  page: PageItem;
} {
  const { width, height } = PAGE_SIZES[pageSizeId];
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
    sourceLabel: `Blank page (${pageSizeId})`,
    rotation: 0,
    orientation: "portrait",
    baseThumbnail: thumbnail,
    displayThumbnail: thumbnail,
    width,
    height,
    margin: DEFAULT_MARGIN,
    annotations: [],
  };
  return { source, page };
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
 * pdf.js may transfer the buffer to its worker via `postMessage`, which
 * detaches the underlying `ArrayBuffer`. Never hand `PdfSource.bytes`
 * directly to `getDocument` — keep the copy stored on the source intact.
 */
function copyBytesForPdfjs(data: Uint8Array): Uint8Array {
  return data.slice();
}

/**
 * Re-render every page's `baseThumbnail` at `targetWidth`, then re-apply
 * content rotation into `displayThumbnail`. Used when the user changes
 * thumbnail zoom so previews stay sharp instead of upscaling a fixed 240px bitmap.
 */
async function rebuildPagesThumbnails(
  sources: Source[],
  pages: PageItem[],
  targetWidth: number
): Promise<PageItem[]> {
  const byId = new Map(sources.map((s) => [s.id, s]));
  type PdfDoc = Awaited<ReturnType<typeof openPdf>>;
  const pdfDocs = new Map<string, PdfDoc>();

  for (const s of sources) {
    if (s.kind === "pdf") {
      const doc = await openPdf(copyBytesForPdfjs(s.bytes));
      pdfDocs.set(s.id, doc);
    }
  }

  try {
    return await Promise.all(
      pages.map(async (p) => {
        const src = byId.get(p.sourceId);
        if (!src) return p;

        let base: string;
        if (src.kind === "pdf") {
          const doc = pdfDocs.get(src.id);
          if (!doc) return p;
          const page = await doc.getPage(p.sourcePageIndex + 1);
          const baseViewport = page.getViewport({ scale: 1, rotation: 0 });
          const scale = targetWidth / baseViewport.width;
          const viewport = page.getViewport({ scale, rotation: 0 });
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, Math.floor(viewport.width));
          canvas.height = Math.max(1, Math.floor(viewport.height));
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("Could not create 2D canvas context");
          await page.render({ canvas, canvasContext: ctx, viewport }).promise;
          base = canvas.toDataURL("image/png");
          page.cleanup();
        } else if (src.kind === "image") {
          base = await bakeImageThumbnailFromSource(src, targetWidth);
        } else {
          base = makeBlankThumbnail(src.width, src.height, targetWidth);
        }

        const displayThumbnail = await bakeDisplayThumbnail(
          base,
          p.annotations,
          p.rotation
        );

        return { ...p, baseThumbnail: base, displayThumbnail };
      })
    );
  } finally {
    for (const doc of pdfDocs.values()) {
      doc.loadingTask.destroy();
    }
  }
}

/**
 * Pull plain text from every page in display order using pdf.js. PDF pages
 * use `getTextContent`; image and blank pages produce short placeholders so
 * the output still aligns with the grid.
 */
async function extractDocumentTextFromPages(
  sources: Source[],
  pages: PageItem[]
): Promise<string> {
  const byId = new Map(sources.map((s) => [s.id, s]));
  type PdfDoc = Awaited<ReturnType<typeof openPdf>>;
  const pdfDocs = new Map<string, PdfDoc>();

  for (const s of sources) {
    if (s.kind === "pdf") {
      const doc = await openPdf(copyBytesForPdfjs(s.bytes));
      pdfDocs.set(s.id, doc);
    }
  }

  try {
    const parts: string[] = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i]!;
      const displayNum = i + 1;
      const src = byId.get(p.sourceId);
      if (!src) {
        parts.push(`--- Page ${displayNum} ---\n[Unknown source]`);
        continue;
      }
      if (src.kind === "pdf") {
        const doc = pdfDocs.get(src.id);
        if (!doc) {
          parts.push(`--- Page ${displayNum} ---\n[Could not open PDF]`);
          continue;
        }
        const pdfPage = await doc.getPage(p.sourcePageIndex + 1);
        const textContent = await pdfPage.getTextContent();
        const raw = textContent.items
          .map((item) => ("str" in item ? item.str : ""))
          .join("");
        const pageText = raw.replace(/\u00a0/g, " ").trim();
        pdfPage.cleanup();
        parts.push(
          `--- Page ${displayNum} ---\n${
            pageText.length > 0
              ? pageText
              : "[No text layer on this page]"
          }`
        );
      } else if (src.kind === "image") {
        parts.push(
          `--- Page ${displayNum} ---\n[No text on this page — image]`
        );
      } else {
        parts.push(`--- Page ${displayNum} ---\n[Blank page]`);
      }
    }
    return parts.join("\n\n");
  } finally {
    for (const doc of pdfDocs.values()) {
      doc.loadingTask.destroy();
    }
  }
}

/**
 * Metadata that callers can set on the exported PDF. All fields are
 * optional; empty strings are skipped so we don't clobber pdf-lib defaults.
 */
type PdfMetadata = {
  title: string;
  author: string;
  subject: string;
};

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
};

/** Upper bound on retained undo entries. Tuned to keep memory in check even
 * for very large documents; duplicates of PageItem references are cheap but
 * we don't want the list to grow unbounded across a long session. */
const MAX_HISTORY = 100;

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
  const [isExporting, setIsExporting] = useState(false);
  const [isDragOverDrop, setIsDragOverDrop] = useState(false);
  // The dismissible marketing banner at the top of the page. Once closed it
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

  const [zoomId, setZoomId] = useState<ZoomLevelId>("md");
  const isMobileViewport = useIsMobileViewport();

  useEffect(() => {
    setZoomId((prev) => {
      let next = normalizeZoomId(prev, isMobileViewport);
      // Mobile labels: S=xxs, M=sm, L=md. Default desktop "M" (md) would show
      // as "L" on mobile; map that case to sm so the default is M on mobile.
      // Skip when `prev` was lg/xl (normalized to md) so large stays L.
      if (isMobileViewport && prev === "md" && next === "md") {
        next = "sm";
      }
      return next === prev ? prev : next;
    });
  }, [isMobileViewport]);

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
  /** Counts downloads stopped by the password; each opens its field. */
  const [passwordRequests, setPasswordRequests] = useState(0);
  /**
   * When true, every exported page gets its 1-based number stamped
   * bottom-center (export-time only — thumbnails don't preview it).
   */
  const [addPageNumbers, setAddPageNumbers] = useState(false);
  const [extractTextDialog, setExtractTextDialog] =
    useState<ExtractTextDialogState | null>(null);
  /** Invalidates async extract when the dialog is dismissed mid-flight. */
  const extractTextGenRef = useRef(0);
  /** Page currently open in the fullscreen content editor. `null` = closed. */
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const editingPageIdRef = useRef<string | null>(null);
  useEffect(() => {
    editingPageIdRef.current = editingPageId;
  }, [editingPageId]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const pagesRef = useRef<PageItem[]>([]);
  const sourcesRef = useRef<Source[]>([]);
  const selectedIdsRef = useRef<Set<string>>(new Set());
  const selectionAnchorRef = useRef<string | null>(null);
  const pageSizeIdRef = useRef<PageSizeId>(DEFAULT_PAGE_SIZE);

  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);
  useEffect(() => {
    sourcesRef.current = sources;
  }, [sources]);
  useEffect(() => {
    selectedIdsRef.current = selectedIds;
  }, [selectedIds]);
  useEffect(() => {
    selectionAnchorRef.current = selectionAnchor;
  }, [selectionAnchor]);
  useEffect(() => {
    pageSizeIdRef.current = pageSizeId;
  }, [pageSizeId]);

  // Fetch what Download needs as soon as there is work to lose. A lost
  // connection or a new version on the server can then no longer prevent it.
  const hasWork = pages.length > 0;
  useEffect(() => {
    if (hasWork) import("@cantoo/pdf-lib").catch(() => {});
  }, [hasWork]);

  /** Cancels stale thumbnail re-renders when the user changes zoom quickly. */
  const thumbnailRebuildGen = useRef(0);

  useEffect(() => {
    if (pagesRef.current.length === 0) return;
    const gen = ++thumbnailRebuildGen.current;
    const targetWidth = thumbnailTargetWidthForZoom(zoomId, isMobileViewport);
    void (async () => {
      try {
        const next = await rebuildPagesThumbnails(
          sourcesRef.current,
          pagesRef.current,
          targetWidth
        );
        if (gen !== thumbnailRebuildGen.current) return;
        setPages(next);
      } catch (e) {
        console.error("Failed to re-render thumbnails for zoom", e);
      }
    })();
  }, [zoomId, isMobileViewport]);

  // -------------------------------------------------------------------------
  // History (undo / redo)
  //
  // We track history via refs because most mutating callbacks read their
  // "current" value from the parallel `*Ref` values above; rendering only
  // needs to know whether each stack is non-empty, which `historyVersion`
  // bumps whenever either stack changes.
  // -------------------------------------------------------------------------
  const pastRef = useRef<HistorySnapshot[]>([]);
  const futureRef = useRef<HistorySnapshot[]>([]);
  const [historyVersion, setHistoryVersion] = useState(0);

  const takeSnapshot = useCallback(
    (): HistorySnapshot => ({
      sources: sourcesRef.current,
      pages: pagesRef.current,
      selectedIds: new Set(selectedIdsRef.current),
      selectionAnchor: selectionAnchorRef.current,
    }),
    []
  );

  /**
   * Push the current state onto the undo stack and clear the redo stack.
   * Must be called BEFORE the mutation (synchronously, not inside a
   * setState updater) so the snapshot reflects the pre-change state.
   */
  const pushHistory = useCallback(() => {
    pastRef.current.push(takeSnapshot());
    if (pastRef.current.length > MAX_HISTORY) {
      pastRef.current.splice(0, pastRef.current.length - MAX_HISTORY);
    }
    futureRef.current = [];
    setHistoryVersion((v) => v + 1);
  }, [takeSnapshot]);

  const applySnapshot = useCallback((snap: HistorySnapshot) => {
    setSources(snap.sources);
    setPages(snap.pages);
    setSelectedIds(new Set(snap.selectedIds));
    setSelectionAnchor(snap.selectionAnchor);
  }, []);

  const undo = useCallback(() => {
    const prev = pastRef.current.pop();
    if (!prev) return;
    futureRef.current.push(takeSnapshot());
    applySnapshot(prev);
    setHistoryVersion((v) => v + 1);
  }, [applySnapshot, takeSnapshot]);

  const redo = useCallback(() => {
    const next = futureRef.current.pop();
    if (!next) return;
    pastRef.current.push(takeSnapshot());
    applySnapshot(next);
    setHistoryVersion((v) => v + 1);
  }, [applySnapshot, takeSnapshot]);

  const canUndo = historyVersion >= 0 && pastRef.current.length > 0;
  const canRedo = historyVersion >= 0 && futureRef.current.length > 0;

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
    })
  );

  // -------------------------------------------------------------------------
  // Loading new files
  // -------------------------------------------------------------------------
  const addFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    // Record the pre-load state once for the whole batch — undoing a
    // drag-and-drop of 5 files should step back to the state before any
    // of them were added, not page-by-page.
    pushHistory();

    setError(null);
    setIsLoading(true);

    const failures: string[] = [];
    const thumbW = thumbnailTargetWidthForZoom(zoomId, isMobileViewport);

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const progressPrefix =
        files.length > 1 ? `(${i + 1}/${files.length}) ` : "";
      setLoadingMessage(`${progressPrefix}Loading ${file.name}…`);

      try {
        if (isPdfFile(file)) {
          // Retry loop: if pdf.js reports the file is encrypted, prompt for
          // a password via the modal and feed it back into `loadPdfFile`.
          // The user can cancel at any point to skip the file.
          let password: string | undefined = undefined;
          let incorrect = false;
          while (true) {
            try {
              const { source, pages: newPages } = await loadPdfFile(
                file,
                (msg) => setLoadingMessage(`${progressPrefix}${msg}`),
                thumbW,
                password
              );
              setSources((prev) => [...prev, source]);
              setPages((prev) => [...prev, ...newPages]);
              break;
            } catch (err) {
              if (err instanceof PdfPasswordRequiredError) {
                incorrect = err.incorrect;
                setLoadingMessage(
                  `${progressPrefix}Waiting for password for ${file.name}…`
                );
                const answer = await new Promise<string | null>((resolve) => {
                  setPasswordPrompt({
                    fileName: file.name,
                    incorrect,
                    resolve,
                  });
                });
                setPasswordPrompt(null);
                if (answer === null) {
                  failures.push(
                    `${file.name}: password required — skipped`
                  );
                  break;
                }
                password = answer;
                setLoadingMessage(`${progressPrefix}Loading ${file.name}…`);
                continue;
              }
              throw err;
            }
          }
        } else if (isSvgFile(file)) {
          failures.push(
            `${file.name}: SVG files aren't supported. Export it as PNG or PDF first`
          );
        } else if (isImageFile(file)) {
          const { source, page } = await loadImageFile(file, thumbW);
          setSources((prev) => [...prev, source]);
          setPages((prev) => [...prev, page]);
        } else if (isDocxFile(file)) {
          const { sources: newSources, pages: newPages } = await loadDocxFile(
            file,
            (msg) => setLoadingMessage(`${progressPrefix}${msg}`)
          );
          setSources((prev) => [...prev, ...newSources]);
          setPages((prev) => [...prev, ...newPages]);
        } else if (isLegacyDocFile(file)) {
          failures.push(
            `${file.name}: legacy .doc files aren't supported — save as .docx first`
          );
        } else if (isTextFile(file)) {
          const { sources: newSources, pages: newPages } = await loadTextFile(
            file,
            (msg) => setLoadingMessage(`${progressPrefix}${msg}`)
          );
          setSources((prev) => [...prev, ...newSources]);
          setPages((prev) => [...prev, ...newPages]);
        } else {
          failures.push(`${file.name}: unsupported file type`);
        }
      } catch (err) {
        console.error(`Failed to load ${file.name}`, err);
        failures.push(`${file.name}: ${userMessage(err, "unknown error")}`);
      }
    }

    setIsLoading(false);
    setLoadingMessage("");
    if (failures.length > 0) {
      setError(
        `Some files could not be added:\n• ${failures.join("\n• ")}`
      );
    }
  };

  const handleFilesSelected = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    void addFiles(files);
  };

  const onInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    handleFilesSelected(e.target.files);
    e.target.value = "";
  };

  // -------------------------------------------------------------------------
  // Drag-and-drop (of files onto the page, not dnd-kit reordering)
  // -------------------------------------------------------------------------

  const onDrop = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    setIsDragOverDrop(false);
    handleFilesSelected(e.dataTransfer.files);
  };

  const onDragOver = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes("Files")) {
      setIsDragOverDrop(true);
    }
  };

  const onDragLeave = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    if (e.currentTarget === e.target) setIsDragOverDrop(false);
  };

  // -------------------------------------------------------------------------
  // dnd-kit reorder handler
  // -------------------------------------------------------------------------

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const items = pagesRef.current;
    const oldIndex = items.findIndex((p) => p.id === active.id);
    const newIndex = items.findIndex((p) => p.id === over.id);
    if (oldIndex === -1 || newIndex === -1) return;
    pushHistory();
    setPages(arrayMove(items, oldIndex, newIndex));
  };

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
  // Both re-bake `displayThumbnail` from `baseThumbnail` using the new
  // content rotation, and apply all updates in a single `setPages` call
  // so React batches the re-render.
  // -------------------------------------------------------------------------
  const applyRotation = useCallback(
    async (
      ids: Set<string>,
      delta: 90 | -90,
      mode: "page" | "content"
    ) => {
      if (ids.size === 0) return;
      pushHistory();
      const currentPages = pagesRef.current;
      const updates = await Promise.all(
        currentPages.map(async (p) => {
          if (!ids.has(p.id)) return null;
          // `(x + d + 360) % 360` keeps the value in [0, 360) for both
          // positive and negative deltas — a plain `%` in JS can produce a
          // negative result for negative inputs.
          const nextRotation = ((((p.rotation + delta) % 360) + 360) %
            360) as Rotation;
          const nextOrientation: Orientation =
            mode === "page"
              ? p.orientation === "portrait"
                ? "landscape"
                : "portrait"
              : p.orientation;
          const displayThumbnail = await bakeDisplayThumbnail(
            p.baseThumbnail,
            p.annotations,
            nextRotation
          );
          return {
            id: p.id,
            rotation: nextRotation,
            orientation: nextOrientation,
            displayThumbnail,
          };
        })
      );

      const byId = new Map(
        updates
          .filter((u): u is NonNullable<typeof u> => u !== null)
          .map((u) => [u.id, u])
      );
      setPages((items) =>
        items.map((p) => {
          const upd = byId.get(p.id);
          if (!upd) return p;
          return {
            ...p,
            rotation: upd.rotation,
            orientation: upd.orientation,
            displayThumbnail: upd.displayThumbnail,
          };
        })
      );
    },
    [pushHistory]
  );

  const handleRotatePage = (id: string) => void applyRotation(new Set([id]), -90, "page");
  const handleRotateContent = (id: string) => void applyRotation(new Set([id]), -90, "content");

  const handleDelete = (id: string) => {
    if (!pagesRef.current.some((p) => p.id === id)) return;
    pushHistory();
    setPages((items) => items.filter((p) => p.id !== id));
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
    const currentPages = pagesRef.current;
    const currentAnchor = selectionAnchor;
    setSelectedIds((prev) => {
      if (opts.shift && currentAnchor) {
        const a = currentPages.findIndex((p) => p.id === currentAnchor);
        const b = currentPages.findIndex((p) => p.id === id);
        if (a === -1 || b === -1) {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id);
          else next.add(id);
          return next;
        }
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const next = new Set<string>();
        for (let i = lo; i <= hi; i++) next.add(currentPages[i].id);
        return next;
      }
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

  const clearSelection = useCallback(() => {
    setSelectedIds((prev) => (prev.size === 0 ? prev : new Set()));
    setSelectionAnchor(null);
  }, []);

  const selectAll = useCallback(() => {
    const ids = pagesRef.current.map((p) => p.id);
    setSelectedIds(new Set(ids));
    setSelectionAnchor(ids[0] ?? null);
  }, []);

  const deleteSelected = useCallback(() => {
    const sel = selectedIdsRef.current;
    if (sel.size === 0) return;
    pushHistory();
    setPages((items) => items.filter((p) => !sel.has(p.id)));
    setSelectedIds(new Set());
    setSelectionAnchor(null);
  }, [pushHistory]);

  const rotateSelectedPage = useCallback(
    (delta: 90 | -90) => {
      const sel = new Set(selectedIdsRef.current);
      if (sel.size === 0) return;
      void applyRotation(sel, delta, "page");
    },
    [applyRotation]
  );

  const rotateSelectedContent = () => {
    const sel = new Set(selectedIdsRef.current);
    if (sel.size === 0) return;
    void applyRotation(sel, -90, "content");
  };

  /**
   * Set a uniform page margin (in PDF points) on every currently-selected
   * page. The slider in the Edit menu drives this in mm; the caller is
   * responsible for the mm→pt conversion so this function can stay
   * unit-agnostic. Pushes a single history entry per completed edit
   * (the caller debounces for slider drags — see `EditPagesMenu`).
   */
  const setMarginForSelected = (marginPt: number, opts: { record: boolean } = { record: true }) => {
    const sel = selectedIdsRef.current;
    if (sel.size === 0) return;
    if (opts.record) pushHistory();
    setPages((items) =>
      items.map((p) =>
        sel.has(p.id) ? { ...p, margin: marginPt } : p
      )
    );
  };

  // -------------------------------------------------------------------------
  // Duplicate + insert-blank
  // -------------------------------------------------------------------------

  const duplicatePage = (id: string) => {
    const items = pagesRef.current;
    const idx = items.findIndex((p) => p.id === id);
    if (idx === -1) return;
    pushHistory();
    const copy: PageItem = { ...items[idx], id: genId("page") };
    const next = [...items];
    next.splice(idx + 1, 0, copy);
    setPages(next);
  };

  const duplicateSelected = useCallback(() => {
    const sel = selectedIdsRef.current;
    if (sel.size === 0) return;
    pushHistory();
    setPages((items) => {
      const next: PageItem[] = [];
      for (const p of items) {
        next.push(p);
        if (sel.has(p.id)) {
          next.push({ ...p, id: genId("page") });
        }
      }
      return next;
    });
  }, [pushHistory]);

  /**
   * Insert a blank page sized to the currently selected output paper size.
   * When exactly one page is selected we insert immediately after it (so
   * "select spot → insert blank" works); otherwise we append at the end.
   */
  const insertBlankPage = () => {
    pushHistory();
    const { source, page } = makeBlankPage(
      pageSizeIdRef.current,
      thumbnailTargetWidthForZoom(zoomId, isMobileViewport)
    );
    setSources((prev) => [...prev, source]);
    setPages((items) => {
      const sel = selectedIdsRef.current;
      if (sel.size === 1) {
        const onlyId = [...sel][0];
        const idx = items.findIndex((p) => p.id === onlyId);
        if (idx !== -1) {
          const next = [...items];
          next.splice(idx + 1, 0, page);
          return next;
        }
      }
      return [...items, page];
    });
  };

  // -------------------------------------------------------------------------
  // Page content editing (fullscreen annotation editor)
  //
  // The editor is controlled: it calls `updatePageAnnotations` for every
  // completed gesture (auto-save — no Save button). `record` is true only
  // for the first gesture of an editing session, so the whole session is a
  // single toolbar-Undo step (see `PageAnnotationEditor`'s docstring).
  // -------------------------------------------------------------------------

  /** Drops stale async thumbnail bakes when a page's edits change quickly. */
  const annotationBakeGenRef = useRef(new Map<string, number>());

  /**
   * Per-page fine-grained edit history, keyed by page id. Lives here (not
   * in the editor component) so closing and reopening the editor keeps the
   * full undo/redo stacks for every page. Cleared by Reset / Clear.
   */
  const annotationHistoryRef = useRef(
    new Map<string, PageAnnotationHistory>()
  );

  const getAnnotationHistory = (pageId: string): PageAnnotationHistory => {
    let h = annotationHistoryRef.current.get(pageId);
    if (!h) {
      h = { past: [], future: [] };
      annotationHistoryRef.current.set(pageId, h);
    }
    return h;
  };

  const updatePageAnnotations = (
    pageId: string,
    annotations: PageAnnotation[],
    opts: { record: boolean }
  ) => {
    const page = pagesRef.current.find((p) => p.id === pageId);
    if (!page) return;
    if (opts.record) pushHistory();
    setPages((items) =>
      items.map((p) => (p.id === pageId ? { ...p, annotations } : p))
    );
    // Re-bake the grid thumbnail asynchronously so the preview reflects
    // the edits the moment the user returns to the grid.
    const gen = (annotationBakeGenRef.current.get(pageId) ?? 0) + 1;
    annotationBakeGenRef.current.set(pageId, gen);
    void (async () => {
      try {
        const displayThumbnail = await bakeDisplayThumbnail(
          page.baseThumbnail,
          annotations,
          page.rotation
        );
        if (annotationBakeGenRef.current.get(pageId) !== gen) return;
        setPages((items) =>
          items.map((p) =>
            p.id === pageId ? { ...p, displayThumbnail } : p
          )
        );
      } catch (e) {
        console.error("Failed to re-bake edited thumbnail", e);
      }
    })();
  };

  /**
   * Render a high-resolution upright bitmap of a page for the fullscreen
   * editor (grid thumbnails are too small to edit against). Same rendering
   * paths as the thumbnail pipeline, at `editorRenderWidth()`.
   */
  const renderEditorImage = async (pageId: string): Promise<EditorPageImage> => {
    const page = pagesRef.current.find((p) => p.id === pageId);
    if (!page) throw new Error("Page no longer exists");
    const src = sourcesRef.current.find((s) => s.id === page.sourceId);
    if (!src) throw new Error("Missing source for this page");

    let dataUrl: string;
    let uprightWidth: number;
    let uprightHeight: number;

    if (src.kind === "pdf") {
      const doc = await openPdf(copyBytesForPdfjs(src.bytes));
      try {
        const pdfPage = await doc.getPage(page.sourcePageIndex + 1);
        const baseViewport = pdfPage.getViewport({ scale: 1, rotation: 0 });
        const scale = editorRenderWidth() / baseViewport.width;
        const viewport = pdfPage.getViewport({ scale, rotation: 0 });
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Could not create 2D canvas context");
        await pdfPage.render({ canvas, canvasContext: ctx, viewport })
          .promise;
        dataUrl = canvas.toDataURL("image/png");
        uprightWidth = canvas.width;
        uprightHeight = canvas.height;
        pdfPage.cleanup();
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
  };

  /**
   * pdf.js document kept open for the page being edited, so pinch-zoom
   * region re-renders don't re-parse the PDF on every gesture. Replaced
   * when a different page opens; destroyed when the editor closes.
   */
  const editorPdfDocRef = useRef<{
    pageId: string;
    doc: Awaited<ReturnType<typeof openPdf>>;
  } | null>(null);

  useEffect(() => {
    // Runs on close AND when switching pages; the next render request
    // reopens for the new page lazily.
    return () => {
      editorPdfDocRef.current?.doc.loadingTask.destroy();
      editorPdfDocRef.current = null;
    };
  }, [editingPageId]);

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
    const page = pagesRef.current.find((p) => p.id === pageId);
    if (!page) return null;
    const src = sourcesRef.current.find((s) => s.id === page.sourceId);
    if (!src || src.kind !== "pdf") return null;

    let entry = editorPdfDocRef.current;
    if (!entry || entry.pageId !== pageId) {
      entry?.doc.loadingTask.destroy();
      editorPdfDocRef.current = null;
      const doc = await openPdf(copyBytesForPdfjs(src.bytes));
      entry = { pageId, doc };
      editorPdfDocRef.current = entry;
    }
    const { doc } = entry;

    const pdfPage = await doc.getPage(page.sourcePageIndex + 1);
    // `rotation` is absolute in pdf.js (it replaces /Rotate), which
    // matches the editor's display space: MediaBox-upright content
    // rotated by the user rotation only — same as the base bitmap.
    const base = pdfPage.getViewport({ scale: 1, rotation: page.rotation });
    const fullWidth = Math.min(12000, pixelWidth / Math.max(0.01, crop.w));
    const viewport = pdfPage.getViewport({
      scale: fullWidth / base.width,
      rotation: page.rotation,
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
    await pdfPage.render({ canvas, canvasContext: ctx, viewport }).promise;
    pdfPage.cleanup();
    return canvas.toDataURL("image/png");
  };

  const handleEditPage = (id: string) => {
    setEditingPageId(id);
  };

  // -------------------------------------------------------------------------
  // Reset / clear
  // -------------------------------------------------------------------------

  /**
   * Restore the original page order (sources in the order they were added,
   * pages within each source in their original order), clear rotations and
   * reset each page's orientation back to its content-derived default.
   */
  const resetChanges = () => {
    pushHistory();
    // Reset means "back to pristine" — per-page edit history dies with
    // the edits themselves.
    annotationHistoryRef.current.clear();
    const sourceOrder = new Map(
      sourcesRef.current.map((s, i) => [s.id, i] as const)
    );
    setPages((items) => {
      const sorted = [...items].sort((a, b) => {
        const sa = sourceOrder.get(a.sourceId) ?? 0;
        const sb = sourceOrder.get(b.sourceId) ?? 0;
        if (sa !== sb) return sa - sb;
        return a.sourcePageIndex - b.sourcePageIndex;
      });
      return sorted.map((p) => ({
        ...p,
        rotation: DEFAULT_ROTATION,
        orientation: defaultOrientation(p.width, p.height),
        displayThumbnail: p.baseThumbnail,
        margin: DEFAULT_MARGIN,
        annotations: [],
      }));
    });
  };

  /** Wipe everything back to the empty drop-zone state. */
  const clearAll = () => {
    if (sourcesRef.current.length > 0 || pagesRef.current.length > 0) {
      pushHistory();
    }
    setSources([]);
    setPages([]);
    setError(null);
    setIsLoading(false);
    setLoadingMessage("");
    setSelectedIds(new Set());
    setSelectionAnchor(null);
    setMetadata(EMPTY_METADATA);
    setIsMetadataOpen(false);
    setFileName("");
    setPassword("");
    setAddPageNumbers(false);
    extractTextGenRef.current += 1;
    setExtractTextDialog(null);
    setEditingPageId(null);
    annotationHistoryRef.current.clear();
  };

  // -------------------------------------------------------------------------
  // Export (download)
  //
  // Builds a new pdf-lib document by walking `pages` in order. Each output
  // page's MediaBox uses the currently selected paper size oriented to the
  // page item's own `orientation`, so landscape pages export as landscape.
  //
  // `exportPages` limits the output to a subset (in display order) — used
  // by the selection banner's "Download selected" to split a document
  // without deleting anything. Omitted = the whole document.
  // -------------------------------------------------------------------------
  const handleDownload = async (exportPages?: PageItem[]) => {
    const pagesToExport = exportPages ?? pages;
    if (pagesToExport.length === 0) return;
    const problem = passwordProblem(password);
    if (problem) {
      setError(problem);
      setPasswordRequests((n) => n + 1);
      return;
    }
    setIsExporting(true);
    setError(null);
    try {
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
        setLineJoin,
      } = pdfLib;
      const output = await PDFDocument.create();

      // Embedded lazily, once per export, only when a page has text edits.
      let helveticaFont: Awaited<
        ReturnType<typeof output.embedFont>
      > | null = null;
      const getHelvetica = async () =>
        (helveticaFont ??= await output.embedFont(StandardFonts.Helvetica));

      /** Per source file: its exported pages by page index. */
      const embeddedPdfPages = new Map<
        string,
        Map<number, EmbeddedSourcePage>
      >();
      const embeddedImageCache = new Map<
        string,
        Awaited<ReturnType<typeof output.embedPng>>
      >();

      // Files with form text or markings that can't be drawn into the export.
      const incompleteFiles = new Set<string>();

      const loadSourcePdf = async (src: PdfSource) => {
        let doc;
        try {
          doc = await PDFDocument.load(src.bytes);
        } catch (err) {
          // The file opens without a password but its owner restricted
          // editing. We don't lift that restriction for the user.
          if (err instanceof EncryptedPDFError) {
            throw new Error(
              `${src.name} is protected against editing, so it can't be part of the download. Remove its pages, or add a copy without that protection.`
            );
          }
          throw err;
        }
        await updateFormAppearances(pdfLib, doc);
        markLayers(pdfLib, doc);
        return doc;
      };

      const getEmbeddedPdfPage = async (
        source: PdfSource,
        pageIndex: number
      ) => {
        let embedded = embeddedPdfPages.get(source.id);
        if (!embedded) {
          const { pages: embeddedPages, complete } = await embedSourcePages(
            pdfLib,
            output,
            await loadSourcePdf(source),
            pagesToExport
              .filter((p) => p.sourceId === source.id)
              .map((p) => p.sourcePageIndex)
          );
          if (!complete) incompleteFiles.add(source.name);
          embedded = embeddedPages;
          embeddedPdfPages.set(source.id, embedded);
        }
        return embedded.get(pageIndex)!;
      };

      for (const pageItem of pagesToExport) {
        const src = sources.find((s) => s.id === pageItem.sourceId);
        if (!src) continue;

        const { width: pageW, height: pageH } = orientedSize(
          pageSizeId,
          pageItem.orientation
        );
        const page = output.addPage([pageW, pageH]);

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
          const { embedded, rotation } = await getEmbeddedPdfPage(
            src,
            pageItem.sourcePageIndex
          );
          const totalCw = (((rotation + pageItem.rotation) % 360) + 360) %
            360 as 0 | 90 | 180 | 270;
          const fit = computeFitDraw(
            embedded.width,
            embedded.height,
            innerW,
            innerH,
            totalCw
          );
          page.drawPage(embedded, {
            x: fit.x + margin,
            y: fit.y + margin,
            width: fit.width,
            height: fit.height,
            rotate: degrees(fit.rotateCcwDeg),
          });
          overlayGeom = {
            contentW: embedded.width,
            contentH: embedded.height,
            totalCw,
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
          // Blank source: nothing to draw — but edits still need the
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

        // Content edits. Whiteouts export as native vector rectangles —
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
          // Axis-aligned bounding box of the drawn content on the page —
          // `computeFitDraw` centres the (possibly rotated) content in
          // the inner box, so the bbox is the rotated size, centred.
          const rotated90 = totalCw % 180 !== 0;
          const bboxW = rotated90 ? fit.height : fit.width;
          const bboxH = rotated90 ? fit.width : fit.height;
          const bboxX = margin + (innerW - bboxW) / 2;
          const bboxY = margin + (innerH - bboxH) / 2;

          for (const a of pageItem.annotations) {
            if (a.kind !== "whiteout") continue;
            // 90°-multiple rotations keep rects axis-aligned; flip y for
            // PDF's bottom-left origin.
            const r = uprightRectToDisplay(a, totalCw);
            const fill = hexToRgb01(a.color ?? "#ffffff");
            page.drawRectangle({
              x: bboxX + r.x * bboxW,
              y: bboxY + (1 - r.y - r.h) * bboxH,
              width: r.w * bboxW,
              height: r.h * bboxH,
              color: rgb(fill.r, fill.g, fill.b),
            });
          }

          // Content units → page points via the fit scale.
          const contentScale = fit.width / contentW;

          // Ink exports as native vector paths — infinitely zoomable and
          // far smaller than a bitmap. Round joins keep dense freehand
          // polylines smooth at fat widths.
          page.pushOperators(setLineJoin(LineJoinStyle.Round));
          for (const a of pageItem.annotations) {
            if (a.kind !== "ink") continue;
            const strokeWidth =
              Math.max(0.1, a.width * Math.min(contentW, contentH)) *
              contentScale;
            const color = hexToRgb01(a.color);
            const pts = a.points.map((p) =>
              uprightPointToDisplay(p, totalCw)
            );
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

          // Text exports as native PDF text (crisp, selectable, tiny)
          // in Helvetica. WinAnsi encoding covers Latin-1 only, so
          // annotations with other characters fall back to the raster
          // overlay. Encoding is checked up front (nothing drawn yet) to
          // keep the draw order right: raster overlay below, text on top.
          const nativeTexts: TextAnnotation[] = [];
          const overlayAnnotations: PageAnnotation[] = [];
          for (const t of pageItem.annotations) {
            if (t.kind !== "text") continue;
            const text = t.text.normalize();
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

      if (metadata.title.trim()) output.setTitle(metadata.title.trim());
      if (metadata.author.trim()) output.setAuthor(metadata.author.trim());
      if (metadata.subject.trim()) output.setSubject(metadata.subject.trim());
      output.setProducer("PDF Page Editor (client-side)");
      output.setCreator("PDF Page Editor");

      await restoreLayers(pdfLib, output);

      const outBytes = password
        ? await savePdfWithPassword(pdfLib, output, password)
        : await output.save();
      const blob = new Blob([outBytes as BlobPart], {
        type: "application/pdf",
      });

      const customName = fileName.trim().replace(/\.pdf$/i, "");
      const pdfSources = sources.filter(
        (s): s is PdfSource => s.kind === "pdf"
      );
      const isSubset = pagesToExport.length !== pages.length;
      let downloadName: string;
      if (customName) {
        downloadName = isSubset
          ? `${customName}-pages.pdf`
          : `${customName}.pdf`;
      } else if (isSubset) {
        downloadName = "selected-pages.pdf";
      } else if (sources.length === 1 && pdfSources.length === 1) {
        const base = pdfSources[0].name.replace(/\.pdf$/i, "");
        downloadName = `${base || "document"}-edited.pdf`;
      } else {
        downloadName = "merged.pdf";
      }

      // Anchor download on the web, native share sheet in the Capacitor
      // apps — see src/lib/save.ts.
      await saveBlob(blob, downloadName);
      if (incompleteFiles.size > 0) {
        setError(
          `Some form text or markings in ${[...incompleteFiles].join(", ")} could not be included in the download. Check the result before you use it.`
        );
      }
    } catch (err) {
      console.error(err);
      setError(
        userMessage(err, "Something went wrong while building the PDF.")
      );
    } finally {
      setIsExporting(false);
    }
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
        const text = await extractDocumentTextFromPages(
          sourcesRef.current,
          pagesRef.current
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

  const orderedIds = pages.map((p) => p.id);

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
    const sourceOrder = new Map(sources.map((s, i) => [s.id, i] as const));
    const expected = [...pages].sort((a, b) => {
      const sa = sourceOrder.get(a.sourceId) ?? 0;
      const sb = sourceOrder.get(b.sourceId) ?? 0;
      if (sa !== sb) return sa - sb;
      return a.sourcePageIndex - b.sourcePageIndex;
    });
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

  const gridTemplateColumns = (() => {
    const id = normalizeZoomId(zoomId, isMobileViewport);
    const w = ZOOM_MIN_WIDTH[id];
    return `repeat(auto-fill, minmax(${w}px, 1fr))`;
  })();

  /**
   * Aspect ratio for each page's preview frame, based on the current
   * paper size and the page's individual orientation. The React Compiler
   * memoises this per its inputs, so it only rebuilds when `pages` or the
   * paper size changes.
   */
  const frameAspectById = (() => {
    const out = new Map<string, number>();
    for (const p of pages) {
      const { width, height } = orientedSize(pageSizeId, p.orientation);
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
      const { width, height } = orientedSize(pageSizeId, p.orientation);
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
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // The fullscreen content editor owns the keyboard while open (its own
      // Escape / undo / delete semantics) — grid shortcuts must not fire.
      if (editingPageIdRef.current) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (
        tag === "INPUT" ||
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
          if (selectedIdsRef.current.size === 0) return;
          rotateSelectedPage(90);
          break;
        case "l":
        case "L":
          if (selectedIdsRef.current.size === 0) return;
          rotateSelectedPage(-90);
          break;
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    clearSelection,
    deleteSelected,
    duplicateSelected,
    redo,
    rotateSelectedPage,
    selectAll,
    undo,
  ]);

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <div
      onDragOver={hasPages ? onDragOver : undefined}
      onDragLeave={hasPages ? onDragLeave : undefined}
      onDrop={hasPages ? onDrop : undefined}
      className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 flex flex-col gap-6 relative"
    >
      {showAdobeBanner && (
        // In-flow bar (not fixed) so it pushes the rest of the page down
        // instead of overlapping it. Negative margins break it out of the
        // container's horizontal padding and top padding to hug the top edge.
        <div
          data-testid="adobe-banner"
          role="region"
          aria-label="A message about Adobe and PDF"
          className="-mt-8 -mx-4 sm:-mx-6 lg:-mx-8 flex items-center gap-3 bg-red-600 px-4 sm:px-6 lg:px-8 py-2.5 text-sm font-medium text-white"
        >
          <p className="flex-1">
            Adobe spends <strong>$1.4 billion</strong> &nbsp;a year on advertising to
            make you think they own PDF. They don&apos;t — PDF is an open
            standard, and this editor is 100% free.
          </p>
          <button
            type="button"
            onClick={() => setShowAdobeBanner(false)}
            aria-label="Dismiss banner"
            className="shrink-0 rounded p-1 text-white/90 hover:bg-white/20 hover:text-white transition-colors"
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
        <p className="text-sm text-neutral-600 dark:text-neutral-400 max-w-2xl">
          Drop one or more PDFs or images to combine, reorder, rotate, or remove
          pages — then download the result. Everything happens locally in your
          browser; your files are never uploaded anywhere.
        </p>
      </header>

      {!hasPages && !isLoading && (
        <DropZone
          onDrop={onDrop}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          isDragOver={isDragOverDrop}
          onPickFile={() => fileInputRef.current?.click()}
        />
      )}

      {isLoading && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-2xl border border-dashed border-neutral-300 dark:border-neutral-700 p-10 flex flex-col items-center justify-center gap-3 text-neutral-600 dark:text-neutral-400"
        >
          <Spinner />
          <span>{loadingMessage || "Loading…"}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-700 dark:text-red-300 whitespace-pre-wrap"
        >
          {error}
        </div>
      )}

      {hasPages && (
        <>
          <Toolbar
            pageCount={pages.length}
            selectedCount={selectedCount}
            hasChanges={hasChanges}
            isExporting={isExporting}
            zoomId={zoomId}
            isMobileViewport={isMobileViewport}
            onZoomChange={setZoomId}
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
              // Don't leave the message of a stopped download behind.
              setError((e) => (e && e === passwordProblem(password) ? null : e));
            }}
            passwordRequests={passwordRequests}
            addPageNumbers={addPageNumbers}
            onAddPageNumbersChange={setAddPageNumbers}
            onExtractText={handleExtractText}
            onAddFiles={() => fileInputRef.current?.click()}
            onInsertBlank={insertBlankPage}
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
            onRotateSelected={() => rotateSelectedPage(-90)}
            onRotateContentSelected={rotateSelectedContent}
            onDuplicateSelected={duplicateSelected}
            onDeleteSelected={deleteSelected}
            onDownloadSelected={() =>
              void handleDownload(pages.filter((p) => selectedIds.has(p.id)))
            }
            onSetMarginForSelected={setMarginForSelected}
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
          >
            <SortableContext items={orderedIds} strategy={rectSortingStrategy}>
              <div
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
                    selectionMode={selectionMode}
                    frameAspectRatio={frameAspectById.get(page.id) ?? 1}
                    marginFractionX={
                      marginFractionsById.get(page.id)?.x ?? 0
                    }
                    marginFractionY={
                      marginFractionsById.get(page.id)?.y ?? 0
                    }
                    pageNumberPreview={addPageNumbers ? index + 1 : null}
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

      {passwordPrompt && (
        <PdfPasswordPromptModal
          fileName={passwordPrompt.fileName}
          incorrect={passwordPrompt.incorrect}
          onCancel={() => passwordPrompt.resolve(null)}
          onSubmit={(pw) => passwordPrompt.resolve(pw)}
        />
      )}

      {extractTextDialog && (
        <ExtractedTextModal
          state={extractTextDialog}
          onClose={closeExtractTextDialog}
        />
      )}

      {editingPage && (
        <PageAnnotationEditor
          page={editingPage}
          pageNumber={editingPageIndex + 1}
          history={getAnnotationHistory(editingPage.id)}
          loadImage={() => renderEditorImage(editingPage.id)}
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
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center"
        >
          <div className="absolute inset-0 bg-blue-500/10 dark:bg-blue-400/10" />
          <div className="relative rounded-2xl border-2 border-dashed border-blue-500 dark:border-blue-400 bg-white/90 dark:bg-neutral-900/90 px-6 py-4 text-blue-700 dark:text-blue-300 shadow-xl">
            Drop to add more files
          </div>
        </div>
      )}
    </div>
  );
}

function PdfPasswordPromptModal(props: {
  fileName: string;
  incorrect: boolean;
  onSubmit: (password: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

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
      role="dialog"
      aria-modal="true"
      aria-labelledby="pdf-password-prompt-title"
      className="fixed inset-0 z-50 flex items-center justify-center px-4"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        onClick={props.onCancel}
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.length === 0) return;
          props.onSubmit(value);
        }}
        className="relative w-full max-w-sm rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3"
      >
        <div className="flex flex-col gap-1">
          <h2
            id="pdf-password-prompt-title"
            className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            Password required
          </h2>
          <p className="text-xs text-neutral-600 dark:text-neutral-400 break-words">
            <span className="font-medium text-neutral-800 dark:text-neutral-200">
              {props.fileName}
            </span>{" "}
            is password-protected. Enter its password to open it.
          </p>
        </div>

        <label className="flex flex-col gap-1 text-xs">
          <span className="sr-only">PDF password</span>
          <div
            className={[
              "flex items-stretch h-9 rounded-md border bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2",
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
              className="flex-1 min-w-0 px-2 bg-transparent text-sm focus:outline-none"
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
            <span className="text-xs text-red-600 dark:text-red-400">
              Incorrect password — try again.
            </span>
          )}
        </label>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={props.onCancel}
            className="px-3 h-9 rounded-md text-sm font-medium text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={value.length === 0}
            className="px-4 h-9 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed"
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
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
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
  }

  const handleCopyAll = async () => {
    if (props.state.status !== "ready") return;
    try {
      await navigator.clipboard.writeText(props.state.text);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const handleDownloadTxt = () => {
    if (props.state.status !== "ready") return;
    const blob = new Blob([props.state.text], {
      type: "text/plain;charset=utf-8",
    });
    // Fire-and-forget: saveBlob already swallows share-sheet cancels, and
    // there is no error UI in this dialog to surface rare write failures.
    void saveBlob(blob, "extracted-text.txt").catch(console.error);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="extracted-text-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center px-4 py-6"
    >
      <div
        className="absolute inset-0 bg-black/40 dark:bg-black/60"
        onClick={props.onClose}
        aria-hidden
      />
      <div className="relative w-full max-w-2xl max-h-[min(85vh,720px)] rounded-xl border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-xl p-4 flex flex-col gap-3 min-h-0">
        <div className="flex flex-col gap-1 shrink-0">
          <h2
            id="extracted-text-dialog-title"
            className="text-sm font-semibold text-neutral-900 dark:text-neutral-100"
          >
            Extracted text
          </h2>
          {props.state.status === "loading" && (
            <p className="text-xs text-neutral-600 dark:text-neutral-400">
              Reading text from your pages…
            </p>
          )}
          {props.state.status === "error" && (
            <p className="text-xs text-red-600 dark:text-red-400" role="alert">
              {props.state.message}
            </p>
          )}
        </div>

        {props.state.status === "loading" && (
          <div
            className="flex items-center justify-center py-12 text-neutral-500 dark:text-neutral-400"
            role="status"
            aria-live="polite"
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
              className="flex-1 min-h-[200px] max-h-[50vh] w-full rounded-md border border-neutral-200 dark:border-neutral-700 bg-neutral-50 dark:bg-neutral-950 px-3 py-2 text-sm text-neutral-900 dark:text-neutral-100 font-mono resize-y focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <div className="flex items-center justify-end gap-2 shrink-0 flex-wrap">
              <span className="sr-only" aria-live="polite">
                {copied ? "Copied to clipboard" : ""}
              </span>
              {copied && (
                <span
                  className="text-xs text-green-600 dark:text-green-400 mr-auto"
                  aria-hidden
                >
                  Copied
                </span>
              )}
              <button
                type="button"
                onClick={handleDownloadTxt}
                className="px-3 h-9 rounded-md text-sm font-medium border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                aria-label="Download extracted text as a text file"
              >
                Download .txt
              </button>
              <button
                type="button"
                onClick={() => void handleCopyAll()}
                className="px-3 h-9 rounded-md text-sm font-medium border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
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
            className="px-4 h-9 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function DropZone(props: {
  onDrop: (e: DragEvent<HTMLElement>) => void;
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onDragLeave: (e: DragEvent<HTMLElement>) => void;
  isDragOver: boolean;
  onPickFile: () => void;
}) {
  return (
    <section
      onDrop={props.onDrop}
      onDragOver={props.onDragOver}
      onDragLeave={props.onDragLeave}
      onClick={props.onPickFile}
      role="button"
      tabIndex={0}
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
      <div className="text-xs text-neutral-500 dark:text-neutral-500 max-w-md">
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
  onExtractText: () => void;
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
        <div className="flex items-center gap-2 flex-wrap">
          <ZoomControl
            value={props.zoomId}
            isMobileViewport={props.isMobileViewport}
            onChange={props.onZoomChange}
          />
          <div
            role="group"
            aria-label="Undo and redo"
            className="flex items-stretch h-9 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
          >
            <button
              type="button"
              onClick={props.onUndo}
              disabled={!props.canUndo}
              className="px-2 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed"
              title="Undo (Cmd/Ctrl+Z)"
              aria-label="Undo"
            >
              <UndoIcon />
            </button>
            <div className="w-px bg-neutral-200 dark:bg-neutral-700" />
            <button
              type="button"
              onClick={props.onRedo}
              disabled={!props.canRedo}
              className="px-2 inline-flex items-center justify-center text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-40 disabled:cursor-not-allowed"
              title="Redo (Cmd/Ctrl+Shift+Z)"
              aria-label="Redo"
            >
              <RedoIcon />
            </button>
          </div>
          <button
            type="button"
            onClick={props.onAddFiles}
            className="px-3 h-9 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800 inline-flex items-center gap-1.5"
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
            onExtractText={props.onExtractText}
          />
          <button
            type="button"
            onClick={props.onReset}
            disabled={!props.hasChanges}
            className="px-3 h-9 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800 disabled:opacity-50 disabled:cursor-not-allowed"
            title="Restore original order, rotations, and page edits"
          >
            Reset
          </button>
          <button
            type="button"
            onClick={props.onClear}
            className="px-3 h-9 rounded-md text-sm border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            title="Remove all files and start over"
          >
            Clear
          </button>
          <button
            type="button"
            onClick={props.onDownload}
            disabled={props.isExporting || props.pageCount === 0}
            className="px-4 h-9 rounded-md text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60 disabled:cursor-not-allowed inline-flex items-center gap-2"
          >
            {props.isExporting ? (
              <>
                <Spinner size={14} className="text-white" />
                Exporting…
              </>
            ) : (
              <>Download PDF</>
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
 * of the page list. Buttons are icon-only for rotate page, rotate
 * content, duplicate, and delete to keep the row compact on narrow screens.
 */
function SelectionBanner(props: {
  pageCount: number;
  selectedCount: number;
  selectedPages: PageItem[];
  isExporting: boolean;
  onRotateSelected: () => void;
  onRotateContentSelected: () => void;
  onDuplicateSelected: () => void;
  onDeleteSelected: () => void;
  onDownloadSelected: () => void;
  onSetMarginForSelected: (
    marginPt: number,
    opts?: { record: boolean }
  ) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
}) {
  const hasSelection = props.selectedCount > 0;
  const pageLabel =
    props.pageCount === 1 ? "page" : "pages";
  return (
    <div className="sticky top-0 z-20 -mx-4 sm:-mx-6 lg:-mx-8 px-4 sm:px-6 lg:px-8 py-2 bg-neutral-50/90 dark:bg-neutral-950/90 backdrop-blur border-b border-neutral-200 dark:border-neutral-800 flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
      <div className="min-w-0 shrink-0 truncate text-sm font-medium sm:flex-1 sm:basis-0">
        {props.pageCount} {pageLabel}
        {hasSelection && (
          <span className="ml-2 text-blue-600 dark:text-blue-400">
            · {props.selectedCount} selected
          </span>
        )}
      </div>
      {hasSelection && (
        <div className="flex min-w-0 w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          <EditPagesMenu
            selectedPages={props.selectedPages}
            onSetMargin={props.onSetMarginForSelected}
          />
          <IconButton
            onClick={props.onRotateSelected}
            title="Rotate selected pages 90° left (L)"
            aria-label="Rotate selected pages 90° left"
          >
            <ToolbarRotateLeftIcon />
          </IconButton>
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
            disabled={props.isExporting}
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
          <button
            type="button"
            onClick={props.onSelectAll}
            className="px-2.5 h-8 rounded-md text-xs border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            title="Select all pages (Cmd/Ctrl+A)"
          >
            Select all
          </button>
          <button
            type="button"
            onClick={props.onClearSelection}
            className="px-2.5 h-8 rounded-md text-xs border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800"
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
  children: React.ReactNode;
}) {
  const isDanger = props.variant === "danger";
  return (
    <button
      type="button"
      onClick={props.onClick}
      disabled={props.disabled}
      title={props.title}
      aria-label={props["aria-label"]}
      className={[
        "h-8 w-8 inline-flex items-center justify-center rounded-md text-xs border disabled:opacity-50 disabled:cursor-not-allowed",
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
  const [leftPx, setLeftPx] = useState<number | null>(null);

  // Reset the measured offset when the menu closes so the next open
  // re-measures from scratch. Done in render (not an effect) to avoid a
  // cascading-render lint error.
  const [prevOpen, setPrevOpen] = useState(open);
  if (prevOpen !== open) {
    setPrevOpen(open);
    if (!open) setLeftPx(null);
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
      setLeftPx(left);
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
    leftPx != null
      ? { left: `${leftPx}px`, right: "auto" }
      : { visibility: "hidden" };
  return { buttonRef, menuRef, style, isShown: leftPx != null };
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
  onExtractText: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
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

  const answeredRequests = useRef(props.passwordRequests);
  useEffect(() => {
    // The menu can only take the focus once it has been measured and shown.
    if (!isShown || answeredRequests.current === props.passwordRequests) return;
    answeredRequests.current = props.passwordRequests;
    passwordRef.current?.focus();
  }, [isShown, props.passwordRequests]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!ref.current) return;
      // Clicks inside the menu (including its inputs) must NOT close it —
      // password/filename typing would be impossible if mousedown on an
      // input bubbled up to the document listener before focus moved in.
      if (!ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={[
          "px-3 h-9 rounded-md text-sm border inline-flex items-center gap-1.5",
          open
            ? "border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300"
            : "border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 hover:bg-neutral-100 dark:hover:bg-neutral-800",
        ].join(" ")}
        title="Output size, blank page, metadata, extract text"
      >
        Options
        <ChevronDownIcon />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          style={menuStyle}
          className="absolute left-0 sm:left-auto sm:right-0 top-full mt-1 w-72 max-w-[calc(100vw-1rem)] z-30 rounded-md border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-lg p-3 flex flex-col gap-3"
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
            <div className="flex items-stretch h-8 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2 focus-within:ring-blue-500">
              <input
                type="text"
                value={props.fileName}
                placeholder="merged"
                onChange={(e) => props.onFileNameChange(e.target.value)}
                className="flex-1 min-w-0 px-2 bg-transparent text-sm focus:outline-none"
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
                <span className="text-neutral-400 dark:text-neutral-500 normal-case font-normal tracking-normal">
                  (optional)
                </span>
              </span>
              <div className="flex items-stretch h-8 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2 focus-within:ring-blue-500 has-[[aria-invalid=true]]:border-red-500">
                <input
                  ref={passwordRef}
                  type={showPassword ? "text" : "password"}
                  value={props.password}
                  placeholder="Leave empty for no password"
                  onChange={(e) => props.onPasswordChange(e.target.value)}
                  className="flex-1 min-w-0 px-2 bg-transparent text-sm focus:outline-none"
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
              className="mt-0.5 h-4 w-4 accent-blue-600"
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-xs uppercase tracking-wide text-neutral-500 dark:text-neutral-400 font-medium">
                Add page numbers
              </span>
              <span className="text-[11px] text-neutral-500 dark:text-neutral-400">
                Stamped bottom-center on every exported page.
              </span>
            </span>
          </label>
          <div className="h-px bg-neutral-200 dark:bg-neutral-800" />
          <button
            type="button"
            onClick={() => {
              props.onInsertBlank();
              setOpen(false);
            }}
            className="text-left px-2 h-9 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            Add blank page
          </button>
          <button
            type="button"
            onClick={() => {
              props.onToggleMetadata();
              setOpen(false);
            }}
            aria-pressed={props.isMetadataOpen}
            className="text-left px-2 h-9 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            {props.isMetadataOpen ? "Hide" : "Edit"} metadata
          </button>
          <div className="h-px bg-neutral-200 dark:bg-neutral-800" />
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              props.onExtractText();
              setOpen(false);
            }}
            className="text-left px-2 h-9 rounded-md text-sm hover:bg-neutral-100 dark:hover:bg-neutral-800 w-full"
          >
            Extract text
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * "Edit page / Edit pages" dropdown shown in the selection banner when at
 * least one page is selected. Currently exposes a single property —
 * per-page margin — but is the intended home for future per-page
 * settings (custom page size override, crop, etc.).
 *
 * Margin is expressed in millimeters in the UI (slider + numeric input)
 * and converted to PDF points internally by the parent. The slider drag
 * applies changes live *without* recording undo entries; the final value
 * is committed with a history entry on `pointerup` / `blur` so the whole
 * drag collapses into a single Undo step.
 */
function EditPagesMenu(props: {
  selectedPages: PageItem[];
  onSetMargin: (
    marginPt: number,
    opts?: { record: boolean }
  ) => void;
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
  const valueMm = draftMm ?? currentMm;

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      if (!ref.current) return;
      if (!ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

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
  }

  const commit = (mm: number) => {
    const clamped = Math.max(0, Math.min(MAX_MARGIN_MM, mm));
    props.onSetMargin(clamped * PT_PER_MM, { record: true });
    setDraftMm(null);
  };

  const previewLive = (mm: number) => {
    const clamped = Math.max(0, Math.min(MAX_MARGIN_MM, mm));
    setDraftMm(clamped);
    props.onSetMargin(clamped * PT_PER_MM, { record: false });
  };

  return (
    <div ref={ref} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className={[
          "px-2.5 h-8 rounded-md text-xs border inline-flex items-center gap-1.5",
          open
            ? "border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/30 text-blue-700 dark:text-blue-300"
            : "border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
        ].join(" ")}
        title="Edit properties of the selected pages"
      >
        {label}
        <ChevronDownIcon />
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          style={menuStyle}
          className="absolute left-0 sm:left-auto sm:right-0 top-full mt-1 w-72 max-w-[calc(100vw-1rem)] z-30 rounded-md border border-neutral-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 shadow-lg p-3 flex flex-col gap-3"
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
                onChange={(e) => previewLive(Number(e.target.value))}
                onPointerUp={(e) =>
                  commit(Number((e.target as HTMLInputElement).value))
                }
                onKeyUp={(e) => {
                  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                    commit(Number((e.target as HTMLInputElement).value));
                  }
                }}
                className="flex-1 accent-blue-600"
                aria-label="Page margin in millimeters"
              />
              <div className="flex items-stretch h-7 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden focus-within:ring-2 focus-within:ring-blue-500">
                <input
                  type="number"
                  min={0}
                  max={MAX_MARGIN_MM}
                  step={1}
                  value={valueMm}
                  placeholder={mixed ? "—" : undefined}
                  onChange={(e) => {
                    const raw = e.target.value;
                    if (raw === "") {
                      setDraftMm(0);
                      return;
                    }
                    const next = Number(raw);
                    if (!Number.isFinite(next)) return;
                    previewLive(next);
                  }}
                  onBlur={() => commit(valueMm)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commit(valueMm);
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  className="w-12 px-1.5 text-xs tabular-nums bg-transparent focus:outline-none text-right"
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
                      ? "Pages have different margins — editing applies one value"
                      : `Applies to ${count} selected pages`}
                  </span>
                )}
                {valueMm !== 0 && (
                  <button
                    type="button"
                    onClick={() => commit(0)}
                    className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    Reset
                  </button>
                )}
              </div>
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
        placeholder="(uses filename if empty)"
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
        className="h-8 px-2 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
      />
    </label>
  );
}

/**
 * Output paper size selector — segmented control between A3 / A4 / A5.
 * Rendered inside the Options dropdown since it is a setting the user
 * typically picks once per session.
 */
function PageSizeControl(props: {
  value: PageSizeId;
  onChange: (id: PageSizeId) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Output page size"
      className="flex items-stretch h-8 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden w-full"
    >
      {PAGE_SIZE_IDS.map((id) => {
        const active = id === props.value;
        return (
          <button
            key={id}
            type="button"
            onClick={() => props.onChange(id)}
            className={[
              "flex-1 px-3 text-xs font-semibold tabular-nums",
              active
                ? "bg-blue-600 text-white"
                : "text-neutral-700 dark:text-neutral-200 hover:bg-neutral-100 dark:hover:bg-neutral-800",
            ].join(" ")}
            title={`Export every page at ${id}`}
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
      className="flex items-stretch h-9 rounded-md border border-neutral-200 dark:border-neutral-700 bg-white dark:bg-neutral-900 overflow-hidden"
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
