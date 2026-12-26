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

import type { PDFDict, PDFDocument, PDFEmbeddedPage, PDFPage, PDFPageLeaf, PDFStream } from "@cantoo/pdf-lib";
import { flattenPage, visiblePageBox } from "./flatten-pdf";
import { limitPdfLib } from "./pdf-limits";
import { dropStrays, keepOnlyWhatIsDrawn, unpack } from "./page-resources";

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
 * Objects pdf-lib reads before it lets the browser do something else. It waits
 * with a timer, which browsers stretch to 4 ms, and in hidden tabs far more.
 * With its default of 100 most of the time is spent waiting.
 */
const parseSpeed = 5000;

function mentions(bytes: Uint8Array, word: string): boolean {
  const codes = Array.from(word, (c) => c.charCodeAt(0));
  let i = bytes.indexOf(codes[0]);
  while (i >= 0 && !codes.every((code, k) => bytes[i + k] === code)) {
    i = bytes.indexOf(codes[0], i + 1);
  }
  return i >= 0;
}

/**
 * pdf-lib only finds pages, and lists of them, that say what they are. Viewers
 * recognize them by their place in the file.
 */
function recognizePages(lib: PdfLib, doc: PDFDocument) {
  const { PDFArray, PDFDict, PDFName, PDFPageLeaf, PDFPageTree, PDFRef } = lib;
  const { context } = doc;
  const kidsKey = PDFName.of("Kids");
  const seen = new Set<unknown>();
  const pending = [doc.catalog.get(PDFName.of("Pages"))];
  while (pending.length > 0) {
    const ref = pending.pop();
    if (!(ref instanceof PDFRef) || seen.has(ref)) continue;
    seen.add(ref);
    const item = context.lookup(ref);
    if (!(item instanceof PDFDict) || item instanceof PDFPageLeaf) continue;
    const kids = item.lookup(kidsKey);
    if (!(item instanceof PDFPageTree)) {
      const kind = kids ? PDFPageTree : PDFPageLeaf;
      const found = kind.fromMapWithContext(new Map(item.entries()), context);
      found.set(PDFName.of("Type"), PDFName.of(kids ? "Pages" : "Page"));
      context.assign(ref, found);
    }
    if (kids instanceof PDFArray) {
      for (let i = 0; i < kids.size(); i++) pending.push(kids.get(i));
    }
  }
}

/**
 * Open a source file for `embedSourcePages`. Fails if pdf-lib can't make sense
 * of any object in it. By default it would skip those, sometimes along with
 * intact ones next to them, while pdf.js may well show them: drawings, stamps
 * or form text would be missing, and hidden layers would appear.
 *
 * Throws `EncryptedPDFError` if the owner locked the file against editing.
 */
export async function loadSourcePdf(lib: PdfLib, bytes: Uint8Array): Promise<PDFDocument> {
  limitPdfLib(lib);
  try {
    const doc = await lib.PDFDocument.load(bytes, { throwOnInvalidObject: true, parseSpeed });
    recognizePages(lib, doc);
    return doc;
  } catch (err) {
    // Encrypted objects look damaged too, and are met before the lock is.
    if (mentions(bytes, "/Encrypt")) await lib.PDFDocument.load(bytes, { parseSpeed });
    throw err;
  }
}

/**
 * Damaged files may name parts of the content that don't exist. Returns false
 * if pdf-lib can't read what is there.
 */
function dropMissingContents(lib: PdfLib, node: PDFPageLeaf): boolean {
  const { PDFArray, PDFName, PDFNull, PDFStream } = lib;
  const key = PDFName.of("Contents");
  const value = node.lookup(key);
  const refs = value instanceof PDFArray ? value.asArray() : [node.get(key)];
  const parts = refs.flatMap((ref) => {
    const part = node.context.lookup(ref);
    return ref && part && part !== PDFNull ? [{ ref, part }] : [];
  });
  if (parts.length === 0) node.delete(key);
  else if (parts.length < refs.length) {
    node.set(key, node.context.obj(parts.map(({ ref }) => ref)));
  }
  return parts.every(
    ({ part }) => part instanceof PDFStream && unpack(lib, part) !== null
  );
}

/** The lists of fonts, pictures and so on that a page can have. */
const PAGE_LISTS = "ColorSpace ExtGState Font Pattern Properties Shading XObject".split(" ");

/**
 * Give the page the lists that pdf.js uses for it (`#getInheritableProperty` and
 * `#getMergedResources` in its worker): each whole list from the nearest place
 * in the page tree that has one. Damaged files store lists on the content;
 * those come first, and there single entries are added as well.
 */
function gatherResources(lib: PdfLib, node: PDFPageLeaf) {
  const { PDFDict, PDFName, PDFStream } = lib;
  const { context } = node;
  const key = PDFName.of("Resources");
  const all = context.obj({});
  let places = 0;

  const contents = node.lookup(PDFName.of("Contents"));
  const onContent = contents instanceof PDFStream && contents.dict.lookup(key);
  const own = new Map<string, PDFDict>();
  if (onContent instanceof PDFDict && onContent.keys().length > 0) {
    places++;
    for (const list of PAGE_LISTS.map((name) => PDFName.of(name))) {
      const value = onContent.get(list);
      if (value) all.set(list, value);
      if (value instanceof PDFDict) own.set(list.toString(), value);
    }
  }

  const seen = new Set<unknown>();
  const inTree = context.obj({});
  let isFirst = true;
  for (let at: unknown = node; at instanceof PDFDict && !seen.has(at); ) {
    seen.add(at);
    const found = at.lookup(key);
    at = at.lookup(PDFName.of("Parent"));
    if (found === undefined) continue;
    if (!(found instanceof PDFDict)) {
      if (isFirst) return; // damaged; see `hasProperResources`
      continue;
    }
    isFirst = false;
    places++;
    for (const list of PAGE_LISTS.map((name) => PDFName.of(name))) {
      const value = found.get(list);
      if (value && !inTree.has(list)) inTree.set(list, value);
    }
  }
  if (places < 2 && all.keys().length === 0) return;

  for (const [list, value] of inTree.entries()) {
    const first = own.get(list.toString());
    if (first && value instanceof PDFDict) {
      const merged = value.clone(context);
      for (const [name, entry] of first.entries()) merged.set(name, entry);
      all.set(list, merged);
    } else if (!all.has(list)) all.set(list, value);
  }
  node.set(key, all);
}

/** pdf-lib refuses pages whose lists of fonts and pictures are no lists. */
function hasProperResources(lib: PdfLib, node: PDFPageLeaf): boolean {
  const { PDFDict, PDFName } = lib;
  const resources = node.context.lookup(
    node.getInheritableAttribute(PDFName.of("Resources"))
  );
  if (!resources) return true;
  if (!(resources instanceof PDFDict)) return false;
  return ["Font", "XObject", "ExtGState"].every((list) => {
    const value = resources.lookup(PDFName.of(list));
    return !value || value instanceof PDFDict;
  });
}

/** Viewers ignore angles that are not a quarter turn, or no numbers. */
function rotationOf(page: PDFPage): number {
  try {
    const { angle } = page.getRotation();
    return angle % 90 === 0 ? angle : 0;
  } catch {
    return 0;
  }
}

type PreparedPage = {
  page: PDFPage;
  isComplete: boolean;
  hasDamagedPictures: boolean;
  isReadable: boolean;
  /** Nothing of other pages comes along. */
  isCertain: boolean;
};

/** Pages can only be prepared once, because that changes them. */
const preparedPages = new WeakMap<PDFDocument, Map<number, PreparedPage>>();

/**
 * Reduce pages of `source` to what is needed to draw them. If a file is
 * exported in several parts, call this with the pages of all parts first: they
 * can share drawings, which should be reduced after all are complete. `pause`
 * runs between the pages and can stop the work by throwing.
 */
export async function preparePages(
  lib: PdfLib,
  source: PDFDocument,
  indexes: Iterable<number>,
  pause: () => Promise<void> = async () => {}
) {
  const { PDFArray, PDFName, PDFStream } = lib;
  const prepared = preparedPages.get(source) ?? new Map<number, PreparedPage>();
  preparedPages.set(source, prepared);
  const missing = [...new Set(indexes)].filter((index) => !prepared.has(index));
  const pages = missing.map((index) => source.getPage(index));
  /** One page that is damaged in an odd way must not cost the others. */
  const attempt = (page: PDFPage, work: () => boolean) => {
    try {
      return work();
    } catch (err) {
      console.error(`Could not read page ${source.getPages().indexOf(page) + 1}`, err);
      return false;
    }
  };
  const isReadable: boolean[] = [];
  for (const page of pages) {
    await pause();
    const isFine = attempt(page, () => {
      gatherResources(lib, page.node);
      if (!dropMissingContents(lib, page.node)) return false;
      dropStrays(lib, page.node);
      return hasProperResources(lib, page.node);
    });
    isReadable.push(isFine);
  }
  // Annotations are drawn into the page, so this has to come first.
  const isComplete: boolean[] = [];
  for (const [i, page] of pages.entries()) {
    await pause();
    isComplete.push(false);
    const isDrawn = attempt(page, () => {
      isComplete[i] = flattenPage(lib, source, page);
      return true;
    });
    isReadable[i] &&= isDrawn;
  }

  const reduce = (page: PDFPage) => {
    const { node } = page;
    const resources = node.getInheritableAttribute(PDFName.of("Resources"));
    if (resources) node.set(PDFName.of("Resources"), resources);
    for (const key of node.keys()) {
      if (!NEEDED_TO_DRAW.has(key.toString())) node.delete(key);
    }
    const reduced = keepOnlyWhatIsDrawn(lib, node);
    // pdf-lib joins the parts of the content into one new stream. Without
    // references it does not copy the original parts as well.
    const contents = node.Contents();
    if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        let part = contents.lookup(i);
        if (part instanceof PDFStream && part.dict.has(PDFName.of("Resources"))) {
          // Not used here, see `gatherResources`. Other pages may need it.
          part = part.clone(node.context);
          (part as PDFStream).dict.delete(PDFName.of("Resources"));
        }
        if (part) contents.set(i, part);
      }
    }
    return reduced;
  };
  for (const [i, page] of pages.entries()) {
    await pause();
    let reduced = { isCertain: false, hasDamagedPictures: false };
    const isReduced = attempt(page, () => {
      reduced = reduce(page);
      return true;
    });
    prepared.set(missing[i], {
      page, ...reduced, isComplete: isComplete[i], isReadable: isReadable[i] && isReduced,
    });
  }
  return prepared;
}

/**
 * Embed the pages of `source` at `indexes`. The source is changed on the way
 * and must not be used for anything else, but this can be called again for
 * another output. `complete` is false when something the preview shows could not
 * be drawn (see `flattenPage`). `hasDamagedPictures` means that viewers can't
 * show one of them.
 *
 * Pages that can't be read are missing in the result. So are, if only a part of
 * the file is exported, pages that could bring along content of the others.
 */
export async function embedSourcePages(
  lib: PdfLib,
  output: PDFDocument,
  source: PDFDocument,
  indexes: Iterable<number>
): Promise<{
  pages: Map<number, EmbeddedSourcePage>;
  complete: boolean;
  hasDamagedPictures: boolean;
}> {
  const unique = [...new Set(indexes)];
  const prepared = await preparePages(lib, source, unique);
  const isPartOfFile = unique.length < source.getPageCount();
  const usable = unique.flatMap((index) => {
    const page = prepared.get(index)!;
    const isUsable = page.isReadable && (page.isCertain || !isPartOfFile);
    // The same page can be listed twice, so remember the number as well.
    return isUsable ? [{ ...page, index }] : [];
  });

  const embedded = await output.embedPages(
    usable.map(({ page }) => page),
    usable.map(({ page }) => visiblePageBox(page))
  );
  return {
    pages: new Map(
      usable.map(({ page, index }, i) => {
        return [index, { embedded: embedded[i], rotation: rotationOf(page) }];
      })
    ),
    complete: usable.every((page) => page.isComplete),
    hasDamagedPictures: usable.some((page) => page.hasDamagedPictures),
  };
}
