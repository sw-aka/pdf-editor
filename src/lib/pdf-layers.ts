/**
 * Keep hidden PDF layers hidden in the download.
 *
 * Which layers ("optional content groups") are switched off is stored once
 * for the whole document, in the catalog. Pages are embedded one by one, so
 * that list would be left behind and hidden drafts or notes would suddenly be
 * visible. `markLayers` writes each layer's state onto the layer itself,
 * which does travel with the page; `restoreLayers` then builds the list for
 * the new document.
 *
 * pdf-lib is passed in because it may only be imported dynamically.
 */

import type { PDFDict, PDFDocument, PDFRef } from "@cantoo/pdf-lib";

type PdfLib = typeof import("@cantoo/pdf-lib");

/** Temporary entry on a layer; `restoreLayers` removes it. */
const STATE = "PdfEditorLayerState";

/** Call once per source document, before its pages are embedded. */
export function markLayers(lib: PdfLib, doc: PDFDocument) {
  const { PDFArray, PDFDict, PDFName, PDFRef } = lib;
  /** An optional entry; damaged files may hold another type there. */
  const dict = (parent: PDFDict | undefined, key: string) => {
    const value = parent?.lookup(PDFName.of(key));
    return value instanceof PDFDict ? value : undefined;
  };
  const refs = (parent: PDFDict | undefined, key: string) => {
    const value = parent?.lookup(PDFName.of(key));
    return new Set(
      value instanceof PDFArray
        ? value.asArray().filter((item) => item instanceof PDFRef)
        : []
    );
  };

  const properties = dict(doc.catalog, "OCProperties");
  const defaults = dict(properties, "D");
  if (!defaults) return;
  const on = refs(defaults, "ON");
  const off = refs(defaults, "OFF");
  const isOffByDefault =
    defaults.lookup(PDFName.of("BaseState")) === PDFName.of("OFF");

  // Same rules as pdf.js, so that the download matches the preview.
  for (const ref of refs(properties, "OCGs")) {
    const layer = doc.context.lookup(ref);
    if (!(layer instanceof PDFDict)) continue;
    const view = dict(dict(layer, "Usage"), "View");
    const isHidden =
      off.has(ref) ||
      (isOffByDefault && !on.has(ref)) ||
      view?.lookup(PDFName.of("ViewState")) === PDFName.of("OFF");
    layer.set(PDFName.of(STATE), PDFName.of(isHidden ? "OFF" : "ON"));
  }
}

/** Call once on the finished document, right before saving it. */
export async function restoreLayers(lib: PdfLib, output: PDFDocument) {
  const { PDFDict, PDFName } = lib;
  await output.flush(); // embedded pages are only written now
  const key = PDFName.of(STATE);
  const all: PDFRef[] = [];
  const off: PDFRef[] = [];
  for (const [ref, object] of output.context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict)) continue;
    const state = object.get(key);
    if (!state) continue;
    object.delete(key);
    all.push(ref);
    if (state === PDFName.of("OFF")) off.push(ref);
  }
  if (all.length === 0) return;
  output.catalog.set(
    PDFName.of("OCProperties"),
    output.context.obj({
      OCGs: all,
      // `Order` makes viewers list the layers, so hidden ones can be found.
      D: { ON: all.filter((ref) => !off.includes(ref)), OFF: off, Order: all },
    })
  );
}
