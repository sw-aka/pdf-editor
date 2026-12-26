/**
 * Converters that turn non-PDF / non-image files into a list of rendered
 * page bitmaps (PNG bytes + intrinsic size) ready to be fed to pdf-lib as
 * image sources.
 *
 * Used by the `.docx` / `.txt` / `.md` loaders in `PdfEditor.tsx`. Everything
 * in here is browser-only — mammoth and html2canvas both need the DOM and
 * are dynamically imported so they stay out of the initial bundle.
 *
 * Approach:
 *   1. Produce an HTML string from the source (`mammoth` for .docx, one
 *      escaped paragraph per line for .txt/.md).
 *   2. Mount that HTML into a hidden off-screen frame as wide as A4 at
 *      96 DPI (794 CSS px), as one long column.
 *   3. Measure lines, pictures and table rows, and cut the column between
 *      them into slices that fit an A4 page (`page-slices.ts`).
 *   4. Rasterize each slice with `html2canvas` and draw it on a white A4
 *      canvas inside the page margins.
 *
 * The output page size is returned in **PDF points** (A4 = 595 × 842) so
 * that the existing image-source export pipeline in `PdfEditor.tsx` creates
 * correctly-sized PDF pages even though we render at a higher pixel
 * resolution for crisp text.
 */

import { scaleWithinLimit, takeDataUrl } from "./canvas";
import { pageSlices, type Span } from "./page-slices";
import { PAGE_BREAK_CLASS, sanitizeDocumentHtml } from "./sanitize-html";
import { decodeText } from "./text-file";
import { unpackedXmlSize } from "./zip";

/** A4 CSS-pixel dimensions at 96 DPI — the size of our hidden render surface. */
const A4_CSS_WIDTH_PX = 794;
const A4_CSS_HEIGHT_PX = 1123;

/** A4 in PDF points — the size the resulting PDF page should have. */
export const A4_PT_WIDTH = 595;
export const A4_PT_HEIGHT = 842;

/** Letter in PDF points — used by the blank-page helper. */
export const LETTER_PT_WIDTH = 612;
export const LETTER_PT_HEIGHT = 792;

/** Policy of the hidden document that converted files are laid out in. */
const CONVERSION_CSP =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

/** ~1-inch page margin, in CSS pixels at 96 DPI. */
const PAGE_PADDING_PX = 64;

/** Room for content between the top and bottom margins of a page. */
const CONTENT_HEIGHT_PX = A4_CSS_HEIGHT_PX - 2 * PAGE_PADDING_PX;

/**
 * Device-pixel scale factor for html2canvas. 2× keeps text crisp when the
 * PDF is viewed at 100% on a high-DPI display without ballooning memory for
 * long documents.
 */
const RENDER_SCALE = 2;

/** Every page is drawn on its own, which takes about a second on phones. */
const MAX_PAGES = 2000;
/**
 * Characters of HTML or XML. Laying out more would freeze the tab, and a small
 * hostile Word file can unpack to gigabytes.
 */
const MAX_CHARACTERS = 50e6;

const refuseLong = () => {
  throw new Error("it would fill more than 2,000 pages, which is more than this app can convert");
};

/**
 * One rendered page worth of image data, sized in PDF points. The caller
 * turns this into an `ImageSource` with matching width/height.
 */
export type RenderedPage = {
  /** PNG bytes ready for pdf-lib.embedPng. */
  bytes: Uint8Array;
  /** Page width in PDF points. */
  width: number;
  /** Page height in PDF points. */
  height: number;
};

// ---------------------------------------------------------------------------
// HTML pagination
// ---------------------------------------------------------------------------

/**
 * Lay out `html` in a hidden frame as wide as A4 and rasterize it into one
 * PNG per page.
 *
 * The HTML comes from an untrusted file, so it is parsed inertly and
 * sanitized first (see `sanitize-html.ts`), and the document it is written
 * into carries its own Content-Security-Policy: no scripts, and nothing
 * loaded except `data:` images. A document that slips something past the
 * sanitizer still can't run code or phone home. The frame deliberately has
 * no `sandbox` attribute: without `allow-scripts`, WebKit also suppresses
 * the load handlers html2canvas needs on its own nested frame.
 *
 * The container lives inside an `<iframe>` so html2canvas never
 * walks up into the host app's stylesheet. This matters because Tailwind v4
 * (and many modern frameworks) define `--color-*` custom properties using
 * `oklch()` / `lab()` at `:root`, and html2canvas v1.4 cannot parse those
 * color functions — one inherited variable is enough to abort a render with
 * "Attempting to parse an unsupported color function 'lab'". Inside the
 * iframe the default UA stylesheet is the only style that applies, so our
 * explicit container styles win.
 *
 * html2canvas always copies and draws the whole document, however small the
 * area asked for. So for each page only the blocks on it stay in the frame;
 * otherwise the time would grow with the square of the page count.
 */
async function paginateHtml(
  untrustedHtml: string,
  css: string
): Promise<RenderedPage[]> {
  if (untrustedHtml.length > MAX_CHARACTERS) refuseLong();
  const html = sanitizeDocumentHtml(untrustedHtml);

  // Dynamically import html2canvas — it pulls in a large parser and must
  // not end up in the initial bundle. Also, it is browser-only.
  const html2canvas = (await import("html2canvas")).default;

  // A hidden iframe gives us a pristine document whose :root does NOT
  // inherit Tailwind's oklch/lab custom properties. html2canvas reads
  // computed styles recursively, so screenshotting a node in the host
  // document picks up those variables and crashes on unsupported color
  // functions; isolating here avoids that.
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.cssText = [
    "position: absolute",
    "left: -10000px",
    "top: 0",
    `width: ${A4_CSS_WIDTH_PX}px`,
    // Height is temporary — we resize once we know the content height.
    `height: ${A4_CSS_HEIGHT_PX}px`,
    "border: 0",
    "visibility: hidden",
  ].join(";");
  document.body.appendChild(iframe);

  // Safari returns `null` for `contentDocument` if the iframe is removed or
  // not yet initialized; wait a microtask for the browser to spin it up.
  const iframeDoc = await new Promise<Document>((resolve, reject) => {
    const tryResolve = () => {
      const doc = iframe.contentDocument;
      if (doc) resolve(doc);
      else setTimeout(tryResolve, 10);
    };
    const fail = setTimeout(
      () => reject(new Error("Conversion iframe failed to initialize")),
      2000
    );
    iframe.addEventListener("load", () => {
      clearTimeout(fail);
      tryResolve();
    });
    // Give the iframe a blank document to populate — some browsers won't
    // fire 'load' for about:blank iframes, so also poll.
    tryResolve();
  });

  try {
    iframeDoc.open();
    iframeDoc.write(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="${CONVERSION_CSP}" />
    <style>
      html, body { margin: 0; padding: 0; background: #ffffff; color: #111111; }
      body {
        width: ${A4_CSS_WIDTH_PX}px;
        padding: ${PAGE_PADDING_PX}px;
        box-sizing: border-box;
        font-family: 'Helvetica Neue', Arial, sans-serif;
        font-size: 14px;
        line-height: 1.55;
        word-wrap: break-word;
        overflow-wrap: anywhere;
      }
      img { max-height: ${CONTENT_HEIGHT_PX}px; }
      .${PAGE_BREAK_CLASS} { display: block; }
      ${css}
    </style>
  </head>
  <body>${html}</body>
</html>`);
    iframeDoc.close();

    const body = iframeDoc.body;

    // Pictures have no height until they are loaded. Not `decode()`: hidden
    // tabs may put that off until they are shown.
    await Promise.all(
      Array.from(iframeDoc.images, (img) =>
        img.complete
          ? undefined
          : new Promise((resolve) => (img.onload = img.onerror = resolve))
      )
    );
    const { blocks, boxes, breaks } = measureContent(body);
    const slices = pageSlices(boxes, breaks, PAGE_PADDING_PX, CONTENT_HEIGHT_PX);
    if (slices.length > MAX_PAGES) refuseLong();

    const results: RenderedPage[] = [];
    for (const { top, bottom } of slices) {
      const canvas = document.createElement("canvas");
      canvas.width = A4_CSS_WIDTH_PX * RENDER_SCALE;
      canvas.height = A4_CSS_HEIGHT_PX * RENDER_SCALE;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Could not create 2D canvas context");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const own = blocks.filter((b) => b.top < bottom && b.bottom > top);
      // Nothing to draw between two page breaks.
      if (own.length > 0 && bottom > top) {
        body.replaceChildren(...own.map((b) => b.element));
        // Without the blocks before it, the content has moved up.
        const moved = own[0].element.getBoundingClientRect().top - own[0].top;
        const content = await html2canvas(body, {
          x: 0,
          y: top + moved,
          width: A4_CSS_WIDTH_PX,
          height: bottom - top,
          windowWidth: A4_CSS_WIDTH_PX,
          windowHeight: A4_CSS_HEIGHT_PX,
          scale: RENDER_SCALE,
          backgroundColor: "#ffffff",
          logging: false,
        });
        ctx.drawImage(content, 0, PAGE_PADDING_PX * RENDER_SCALE);
        // Safari frees canvas memory late unless the canvas is emptied.
        content.width = content.height = 0;
      }

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png")
      );
      if (!blob) throw new Error("Failed to encode converted page as PNG");
      canvas.width = canvas.height = 0;
      const bytes = new Uint8Array(await blob.arrayBuffer());

      results.push({
        bytes,
        // The embedded image is hi-res but the PDF page is always exactly
        // A4 in points — pdf-lib downscales the bitmap when drawing.
        width: A4_PT_WIDTH,
        height: A4_PT_HEIGHT,
      });
    }
    return results;
  } finally {
    iframe.remove();
  }
}

/**
 * Positions of everything in the laid-out `body`: its top-level blocks, the
 * boxes that must not be cut in half, and the page breaks from the file.
 */
function measureContent(body: HTMLElement): {
  blocks: (Span & { element: Element })[];
  boxes: Span[];
  breaks: number[];
} {
  const doc = body.ownerDocument;
  // Text directly in the body has no element to measure or move.
  for (const node of Array.from(body.childNodes)) {
    if (node.nodeType !== Node.TEXT_NODE) continue;
    const wrapper = doc.createElement("span");
    node.replaceWith(wrapper);
    wrapper.append(node);
  }
  // A `br` takes up a line of its own; an empty block has no height.
  for (const br of body.querySelectorAll(`br.${PAGE_BREAK_CLASS}`)) {
    const marker = doc.createElement("span");
    marker.className = PAGE_BREAK_CLASS;
    br.replaceWith(marker);
  }

  const boxes: Span[] = [];
  const add = ({ top, bottom }: DOMRect) => boxes.push({ top, bottom });
  const texts = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  while (texts.nextNode()) {
    if (!texts.currentNode.nodeValue?.trim()) continue;
    range.selectNodeContents(texts.currentNode);
    // One rectangle per line.
    Array.from(range.getClientRects()).forEach(add);
  }
  for (const el of body.querySelectorAll("img, tr, hr")) {
    add(el.getBoundingClientRect());
  }

  return {
    blocks: Array.from(body.children, (element) => {
      const { top, bottom } = element.getBoundingClientRect();
      return { element, top, bottom };
    }),
    boxes,
    // A break inside a table would tear its row apart.
    breaks: Array.from(body.querySelectorAll(`.${PAGE_BREAK_CLASS}`))
      .filter((el) => !el.closest("table"))
      .map((el) => el.getBoundingClientRect().top),
  };
}

// ---------------------------------------------------------------------------
// Converters
// ---------------------------------------------------------------------------

/** Read `file`, refusing one without any content. */
async function readBytes(file: File): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length === 0) throw new Error("the file is empty");
  return bytes;
}

/**
 * Old `.doc` files and password-protected `.docx` files share a container
 * format that mammoth can't read. Explain which one it is.
 */
function refuseOldContainer(bytes: Uint8Array): void {
  if (![0xd0, 0xcf, 0x11, 0xe0].every((byte, i) => bytes[i] === byte)) return;
  const isProtected = new TextDecoder("utf-16le")
    .decode(bytes)
    .includes("EncryptedPackage");
  throw new Error(
    isProtected
      ? "this Word file is password-protected. Remove the password in Word, save it and add it again"
      : "this is an old .doc file. Open it in Word and save it as .docx first"
  );
}

/**
 * Convert a `.docx` file to one rendered PNG per A4 page.
 *
 * Uses mammoth's browser build (`mammoth/mammoth.browser`) so we don't
 * accidentally pull its Node-only entry point into the bundle. mammoth
 * produces semantic HTML (headings, lists, bold/italic, tables, inline
 * images as data URLs), which html2canvas can then rasterize faithfully.
 */
export async function renderDocxToPages(file: File): Promise<RenderedPage[]> {
  const bytes = await readBytes(file);
  refuseOldContainer(bytes);
  if (unpackedXmlSize(bytes) > MAX_CHARACTERS) refuseLong();

  // The browser bundle is UMD (`module.exports = mammoth`). Webpack's
  // esModuleInterop wraps it so the module object *is* the mammoth API,
  // but depending on bundler settings it might instead arrive as
  // `{ default: mammoth }`. Accept both shapes.
  const mod = await import("mammoth/mammoth.browser");
  type MammothApi = {
    convertToHtml: (
      input: { arrayBuffer: ArrayBuffer },
      options: { styleMap: string[] }
    ) => Promise<{ value: string }>;
  };
  const mammoth: MammothApi =
    "convertToHtml" in mod
      ? mod
      : ((mod as unknown as { default: MammothApi }).default ?? mod);
  if (typeof mammoth.convertToHtml !== "function") {
    throw new Error("mammoth failed to load — convertToHtml is unavailable");
  }

  let html: string;
  try {
    const result = await mammoth.convertToHtml(
      { arrayBuffer: bytes.buffer },
      // Not `hr`: that would end the paragraph the break is in.
      { styleMap: [`br[type='page'] => br.${PAGE_BREAK_CLASS}:fresh`] }
    );
    html = result.value;
  } catch (cause) {
    throw new Error(
      "this Word file is damaged or not a real .docx. Open it in Word and save it as .docx again",
      { cause }
    );
  }

  // Baseline styles that approximate Word's defaults: headings bold and spaced, paragraphs
  // separated, images constrained to page width.
  const css = `
      h1, h2, h3, h4 { font-weight: 600; margin: 1.2em 0 0.6em; line-height: 1.25; }
      h1 { font-size: 1.8em; }
      h2 { font-size: 1.5em; }
      h3 { font-size: 1.25em; }
      h4 { font-size: 1.1em; }
      p { margin: 0 0 0.9em; }
      ul, ol { margin: 0 0 0.9em 1.4em; padding: 0; }
      li { margin: 0.15em 0; }
      table { border-collapse: collapse; width: 100%; margin: 0 0 0.9em; font-size: 0.95em; }
      td, th { border: 1px solid #d4d4d8; padding: 6px 8px; text-align: left; vertical-align: top; }
      img { max-width: 100%; height: auto; }
      a { color: #1d4ed8; text-decoration: underline; }
      blockquote { border-left: 3px solid #d4d4d8; margin: 0 0 0.9em; padding: 0 0 0 12px; color: #52525b; }
      pre, code { font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace; font-size: 0.92em; }
      pre { background: #f4f4f5; padding: 10px; border-radius: 6px; overflow-wrap: anywhere; white-space: pre-wrap; }
  `;

  return paginateHtml(html || "<p><em>(Empty document)</em></p>", css);
}

/**
 * Convert a plain text file to rendered PDF pages. `.md` is supported as a
 * first-class extension but without markdown parsing — the content is
 * rendered as pre-formatted text so whitespace / code / indentation are
 * preserved, which is what users usually want for quick conversions.
 *
 * Every line is its own paragraph with its own direction, so Arabic and
 * Hebrew run from right to left.
 */
export async function renderTextToPages(file: File): Promise<RenderedPage[]> {
  const text = decodeText(await readBytes(file));
  const escaped = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const css = `
      div {
        font-family: 'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace;
        font-size: 13px;
        line-height: 1.5;
        white-space: pre-wrap;
        word-break: break-word;
      }
  `;
  const html = escaped
    .split(/\r\n|\r|\n/)
    // The line feed gives empty lines their height.
    .map((line) => `<div dir="auto">${line}\n</div>`)
    .join("");
  return paginateHtml(html, css);
}

// ---------------------------------------------------------------------------
// Blank page helper
// ---------------------------------------------------------------------------

/**
 * Generate a 1-point-per-unit pure white PNG at the given size for use as a
 * blank page thumbnail. The bytes are tiny (a single color PNG) so we don't
 * worry about caching.
 */
export function makeBlankThumbnail(
  widthPt: number,
  heightPt: number,
  /** Long edge of the bitmap in CSS pixels; should track preview zoom. */
  targetWidthPx = 240
): string {
  const canvas = document.createElement("canvas");
  const height = (targetWidthPx * heightPt) / widthPt;
  const scale = scaleWithinLimit(targetWidthPx, height);
  canvas.width = Math.max(1, Math.floor(targetWidthPx * scale));
  canvas.height = Math.max(1, Math.floor(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create 2D canvas context");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  // A faint border so the blank page is visible against the light card bg.
  ctx.strokeStyle = "#e5e7eb";
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, canvas.width - 2, canvas.height - 2);
  return takeDataUrl(canvas);
}
