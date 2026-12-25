/**
 * Copy pages of a source PDF into the exported document.
 *
 * All pages of a file are copied in one go, so that fonts and pictures they
 * share are stored once instead of once per page. Each page is first reduced
 * to what is needed to draw it, because pdf-lib copies whatever a page leads
 * to. A link, for example, refers to another page, and the text of pages the
 * user left out could then be found in the file.
 *
 * pdf-lib is passed in because it may only be imported dynamically.
 */

import type { PDFDocument, PDFEmbeddedPage, PDFPageLeaf } from "@cantoo/pdf-lib";
import { flattenPage, visiblePageBox } from "./flatten-pdf";
import { keepOnlyWhatIsDrawn, usesPredictor } from "./page-resources";

type PdfLib = typeof import("@cantoo/pdf-lib");

const NEEDED_TO_DRAW = new Set(
  ["Type", "Parent", "Contents", "Resources", "MediaBox", "CropBox", "Rotate"]
    .map((key) => `/${key}`)
);

export type EmbeddedSourcePage = {
  embedded: PDFEmbeddedPage;
  /** The page's own clockwise rotation, which embedding ignores. */
  rotation: number;
};

/**
 * Damaged files may name parts of the content that don't exist. Returns false
 * if pdf-lib can't read what is there.
 */
function dropMissingContents(lib: PdfLib, node: PDFPageLeaf): boolean {
  const { PDFArray, PDFName, PDFStream } = lib;
  const key = PDFName.of("Contents");
  const value = node.lookup(key);
  const refs = value instanceof PDFArray ? value.asArray() : [node.get(key)];
  const parts = refs.flatMap((ref) => {
    const part = node.context.lookup(ref);
    return ref && part instanceof PDFStream ? [{ ref, part }] : [];
  });
  if (parts.length === 0) node.delete(key);
  else if (parts.length < refs.length) {
    node.set(key, node.context.obj(parts.map(({ ref }) => ref)));
  }
  return !parts.some(({ part }) => usesPredictor(lib, part));
}

/**
 * Embed the pages of `source` at `indexes`. The source is changed on the way
 * and must not be used for anything else. `complete` is false when something
 * the preview shows could not be drawn (see `flattenPage`).
 */
export async function embedSourcePages(
  lib: PdfLib,
  output: PDFDocument,
  source: PDFDocument,
  indexes: Iterable<number>
): Promise<{ pages: Map<number, EmbeddedSourcePage>; complete: boolean }> {
  const { PDFArray, PDFName } = lib;
  const unique = [...new Set(indexes)];
  const pages = unique.map((index) => source.getPage(index));
  const isReadable = pages.map(({ node }) => dropMissingContents(lib, node));
  // Annotations are drawn into the page, so this has to come first.
  const complete = pages
    .map((page) => flattenPage(lib, source, page))
    .concat(isReadable)
    .every(Boolean);

  for (const { node } of pages) {
    const resources = node.getInheritableAttribute(PDFName.of("Resources"));
    if (resources) node.set(PDFName.of("Resources"), resources);
    for (const key of node.keys()) {
      if (!NEEDED_TO_DRAW.has(key.toString())) node.delete(key);
    }
    keepOnlyWhatIsDrawn(lib, node);
    // pdf-lib joins the parts of the content into one new stream. Without
    // references it does not copy the original parts as well.
    const contents = node.Contents();
    if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        const part = contents.lookup(i);
        if (part) contents.set(i, part);
      }
    }
  }

  const embedded = await output.embedPages(pages, pages.map(visiblePageBox));
  return {
    pages: new Map(
      unique.map((index, i) => [
        index,
        { embedded: embedded[i], rotation: pages[i].getRotation().angle },
      ])
    ),
    complete,
  };
}
