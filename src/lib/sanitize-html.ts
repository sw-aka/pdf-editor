/**
 * Allowlist sanitizer for HTML produced from user-supplied documents
 * (`convert.ts`). mammoth escapes text correctly, but it copies link targets
 * and image types straight out of the `.docx`, so its output is treated as
 * hostile.
 *
 * Works on a `DOMParser` document, which never runs scripts, fires event
 * handlers, or loads images while we walk it. Browser-only.
 *
 * The converted page is rasterized, so nothing interactive is worth
 * keeping: links lose their target, and every attribute that isn't needed
 * for layout goes.
 */

const ALLOWED_TAGS = new Set(
  (
    "a b blockquote br code del div em h1 h2 h3 h4 h5 h6 hr i img ins li ol p " +
    "pre s span strong sub sup table tbody td tfoot th thead tr u ul"
  ).split(" ")
);

/** Marks the `br` that stands for a page break in the file. */
export const PAGE_BREAK_CLASS = "page-break";

const ALLOWED_ATTRIBUTES: Record<string, readonly string[]> = {
  br: ["class"],
  div: ["dir"],
  img: ["src", "alt"],
  td: ["colspan", "rowspan"],
  th: ["colspan", "rowspan"],
  ol: ["start"],
};

/**
 * Raster `data:` images only. SVG is excluded because it is a document
 * format of its own; anything with a real URL would leak that the file was
 * opened.
 */
const SAFE_IMAGE_SRC = /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,/i;

/** Largest table span kept; hostile files use huge values to hang layout. */
const MAX_SPAN = 100;

/** Reduce `html` to static, self-contained layout markup. */
export function sanitizeDocumentHtml(html: string): string {
  const doc = new DOMParser().parseFromString(
    `<!doctype html><body>${html}`,
    "text/html"
  );
  for (const el of Array.from(doc.body.querySelectorAll("*"))) {
    const tag = el.localName;
    // Word's tick boxes. Form controls aren't kept, their state is.
    if (tag === "input" && el.getAttribute("type") === "checkbox") {
      el.replaceWith(el.hasAttribute("checked") ? "\u2612" : "\u2610");
      continue;
    }
    if (!ALLOWED_TAGS.has(tag) || el.namespaceURI !== doc.body.namespaceURI) {
      el.remove();
      continue;
    }
    const allowed = ALLOWED_ATTRIBUTES[tag] ?? [];
    for (const { name } of Array.from(el.attributes)) {
      if (!allowed.includes(name)) el.removeAttribute(name);
    }
    if (tag === "br" && el.className !== PAGE_BREAK_CLASS) {
      el.removeAttribute("class");
    }
    if (tag === "img" && !SAFE_IMAGE_SRC.test(el.getAttribute("src") ?? "")) {
      el.remove();
    }
    for (const span of ["colspan", "rowspan"]) {
      const value = el.getAttribute(span);
      if (value !== null && !(Number(value) >= 1 && Number(value) <= MAX_SPAN)) {
        el.removeAttribute(span);
      }
    }
  }
  return doc.body.innerHTML;
}
