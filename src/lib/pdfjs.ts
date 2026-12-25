/**
 * Dynamic loader for `pdfjs-dist`.
 *
 * Why this module exists:
 *  1. pdf.js is *browser-only* — it uses DOM APIs, Workers, and `Blob`. It
 *     cannot run during SSR / in a Node context, so we never import it at
 *     module top-level from a server component.
 *  2. pdf.js needs a Worker file at runtime, plus wasm image decoders and
 *     character maps for some documents. They are vendored into
 *     `public/pdfjs-<version>/` by `npm run vendor:pdfjs`; rerun it after
 *     upgrading `pdfjs-dist` (`pdfjs.test.ts` fails until you do).
 *  3. We intentionally use the **legacy** build rather than the default
 *     modern build. The modern build of `pdfjs-dist` relies on the TC39
 *     Upsert proposal (`Map.prototype.getOrInsertComputed`), which is not
 *     yet available in all browsers. The legacy build is the officially
 *     supported broadly-compatible flavour and ships in the same package.
 */

import type * as PdfjsModule from "pdfjs-dist";
import type { DocumentInitParameters } from "pdfjs-dist/types/src/display/api";
import assets from "./pdfjs-assets.json";

type Pdfjs = typeof PdfjsModule;

/**
 * Module-level promise used to ensure pdf.js is only imported and
 * configured once per page load. Subsequent callers get the cached module.
 */
let pdfjsPromise: Promise<Pdfjs> | null = null;

const PDFJS_BASE = `/pdfjs-${assets.version}/`;

/** Every vendored pdf.js runtime file, as site paths (for offline mode). */
export const PDFJS_ASSET_PATHS: readonly string[] = assets.files;

/**
 * Lazily import `pdfjs-dist`'s legacy build and configure its Worker.
 *
 * This must only ever be called in the browser. Calling it from server code
 * rejects with a descriptive error rather than crashing at import time.
 */
export function loadPdfjs(): Promise<Pdfjs> {
  if (typeof window === "undefined") {
    return Promise.reject(
      new Error("pdfjs-dist can only be loaded in the browser")
    );
  }
  if (!pdfjsPromise) {
    pdfjsPromise = import(
      /* webpackChunkName: "pdfjs" */
      "pdfjs-dist/legacy/build/pdf.mjs"
    ).then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = `${PDFJS_BASE}pdf.worker.min.mjs`;
      // Cast because TypeScript resolves the legacy subpath with the same
      // exported shape as the root module.
      return mod as unknown as Pdfjs;
    });
    // Let the next file try again after a lost connection.
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

/**
 * Open a PDF with the settings every caller needs. Always use this instead
 * of calling `getDocument` directly: without the asset URLs, scanned
 * (JBIG2 / fax / JPEG 2000) images and some CJK text silently go missing.
 *
 * pdf.js takes ownership of `data` and detaches its buffer, so pass a copy
 * if you still need the bytes.
 */
export async function openPdf(data: Uint8Array, password?: string) {
  const pdfjs = await loadPdfjs();
  // pdf.js resolves these inside its worker, where a root-relative path has
  // no page to resolve against, so they must be absolute.
  const base = new URL(PDFJS_BASE, window.location.origin).href;
  const params: DocumentInitParameters = {
    data,
    password,
    wasmUrl: `${base}wasm/`,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
  };
  const task = pdfjs.getDocument(params);
  try {
    return await task.promise;
  } catch (err) {
    // Or its worker keeps running with a copy of the file, for example after
    // every wrong password.
    task.destroy().catch(() => {});
    throw err;
  }
}
