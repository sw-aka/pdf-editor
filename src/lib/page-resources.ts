/**
 * Reduce a PDF page to what it draws.
 *
 * Many programs give every page the same list of fonts and pictures, whether
 * the page uses them or not, and objects can refer to other pages. Copying a
 * page would then also copy pictures and text of pages the user left out,
 * invisible but easy to extract.
 *
 * pdf-lib is passed in because it may only be imported dynamically.
 */

import type {
  PDFContentStream,
  PDFDict,
  PDFName,
  PDFObject,
  PDFPageLeaf,
  PDFStream,
} from "@cantoo/pdf-lib";
import { stripJpegMetadata } from "./jpeg";

type PdfLib = typeof import("@cantoo/pdf-lib");

/**
 * Resource lists that can hold content. `ColorSpace` is kept as it is: images
 * can also use its entries, and all it can tell is the name of a colour.
 */
const LISTS = ["XObject", "Font", "Pattern", "Properties", "Shading", "ExtGState"];

const STANDARD_LISTS = new Set(
  [...LISTS, "ColorSpace", "ProcSet"].map((list) => `/${list}`)
);

/** Objects that lead to content of other pages. */
const OUTSIDE = ["/Page", "/Pages", "/Catalog", "/StructTreeRoot", "/StructElem"];

/** Something that is drawn by name, with resources of its own or without. */
type Drawing = { item: PDFObject; own?: PDFDict; streams: PDFStream[] };

/** Hostile files nest drawings without end. */
const MAX_DEPTH = 50;

/** Extras such as attachments and programs' own notes. Nothing draws them. */
const NOTES = ["/PieceInfo", "/Metadata", "/AF", "/OPI", "/Alternates"];

/** Pages often share drawings, so each one is read only once. */
const namesByStream = new WeakMap<PDFStream, Set<PDFName> | null>();

/**
 * Whether the bytes are stored as differences to the line above. pdf-lib
 * ignores that and returns nonsense.
 */
export function usesPredictor(lib: PdfLib, { dict }: PDFStream): boolean {
  const { PDFArray, PDFDict, PDFName } = lib;
  return ["DecodeParms", "DP"].some((name) => {
    const value = dict.lookup(PDFName.of(name));
    const all =
      value instanceof PDFArray
        ? value.asArray().map((_, i) => value.lookup(i))
        : [value];
    return all.some(
      (parms) =>
        parms instanceof PDFDict &&
        Number(`${parms.lookup(PDFName.of("Predictor")) ?? 1}`) > 1
    );
  });
}

/** Every `/name`, without the slash. Pages can be too large for a string. */
function rawNamesIn(bytes: Uint8Array): Set<string> {
  const names = new Set<string>();
  for (let i = bytes.indexOf(47); i !== -1; i = bytes.indexOf(47, i)) {
    let name = "";
    for (i++; i < bytes.length && !ENDS_NAME.has(bytes[i]); i++) {
      name += String.fromCharCode(bytes[i]);
    }
    names.add(name);
  }
  return names;
}

/** White space and delimiters. */
const ENDS_NAME = new Set([..."\0\t\n\f\r ()<>[]{}/%"].map((c) => c.charCodeAt(0)));

/** Pages often share pictures, so each one is cleaned only once. */
const cleanedPictures = new WeakSet<PDFStream>();

/**
 * Many programs put photos into a PDF as they are, with the place they were
 * taken. No viewer uses that, not even the orientation. A photo packed a
 * second time is stored as a plain JPEG. Damaged ones stay as they are.
 */
function dropPhotoMetadata(lib: PdfLib, stream: PDFStream) {
  if (!(stream instanceof lib.PDFRawStream) || cleanedPictures.has(stream)) return;
  cleanedPictures.add(stream);
  const { PDFArray, PDFName } = lib;
  const listOf = (name: string) => {
    const value = stream.dict.lookup(PDFName.of(name));
    if (!(value instanceof PDFArray)) return value ? [value] : [];
    return value.asArray().map((_, i) => value.lookup(i));
  };
  const filters = listOf("Filter");
  const jpeg = filters.length - 1;
  if (filters[jpeg] !== PDFName.of("DCTDecode")) return;
  let bytes = stream.contents;
  if (jpeg > 0) {
    if (usesPredictor(lib, stream)) return;
    const outer = lib.PDFRawStream.of(stream.dict.clone(), bytes);
    outer.dict.set(PDFName.of("Filter"), stream.dict.context.obj(filters.slice(0, jpeg) as never));
    try {
      bytes = lib.decodePDFRawStream(outer).decode();
    } catch {
      return;
    }
  }
  const cleaned = stripJpegMetadata(bytes);
  if (!cleaned) return;
  stream.updateContents(cleaned);
  if (jpeg === 0) return;
  const parms = listOf("DecodeParms")[jpeg];
  stream.dict.set(PDFName.of("Filter"), PDFName.of("DCTDecode"));
  if (parms instanceof lib.PDFDict) stream.dict.set(PDFName.of("DecodeParms"), parms);
  else stream.dict.delete(PDFName.of("DecodeParms"));
}

/** Remove everything from `page` that is not needed to draw it. */
export function keepOnlyWhatIsDrawn(lib: PdfLib, page: PDFPageLeaf) {
  const { PDFArray, PDFDict, PDFName, PDFNull, PDFPageLeaf, PDFPageTree, PDFStream } = lib;
  const key = (name: string) => PDFName.of(name);

  const dictOf = (parent: PDFDict, name: string): PDFDict | undefined => {
    const value = parent.lookup(key(name));
    return value instanceof PDFDict ? value : undefined;
  };

  /** Every name in the drawing instructions; null if they can't be read. */
  const namesIn = (stream: PDFStream): Set<PDFName> | null => {
    const known = namesByStream.get(stream);
    if (known !== undefined) return known;
    let names: Set<PDFName> | null = null;
    try {
      if (!usesPredictor(lib, stream)) {
        const bytes =
          stream instanceof lib.PDFRawStream
            ? lib.decodePDFRawStream(stream).decode()
            : (stream as PDFContentStream).getUnencodedContents();
        // `PDFName.of` resolves escapes such as #2B, but only in capitals.
        names = new Set(
          [...rawNamesIn(bytes)].map((name) =>
            key(name.replace(/#[\da-f]{2}/gi, (e) => e.toUpperCase()))
          )
        );
      }
    } catch {
      // Damaged or in a format pdf-lib doesn't know.
    }
    namesByStream.set(stream, names);
    return names;
  };

  const streamsIn = (value: PDFObject | undefined): PDFStream[] => {
    if (value instanceof PDFStream) return [value];
    if (!(value instanceof PDFArray)) return [];
    return value
      .asArray()
      .map((_, i) => value.lookup(i))
      .filter((part) => part instanceof PDFStream);
  };

  /** Drawing instructions inside a font whose letters are small drawings. */
  const letterDrawings = (font: PDFDict): PDFStream[] => {
    const letters = dictOf(font, "CharProcs");
    return letters
      ? letters.keys().flatMap((name) => streamsIn(letters.lookup(name)))
      : [];
  };

  /** What `item` draws, and could draw with resources of whoever uses it. */
  const drawingsOf = (item: PDFObject | undefined): Drawing[] => {
    if (item instanceof PDFStream) {
      const isPattern = `${item.dict.lookup(key("PatternType"))}` === "1";
      const isForm = item.dict.lookup(key("Subtype")) === key("Form");
      const own = dictOf(item.dict, "Resources");
      return isPattern || isForm ? [{ item, own, streams: [item] }] : [];
    }
    if (!(item instanceof PDFDict)) return [];
    // A font, or graphics settings that choose a mask or a font.
    const mask = dictOf(item, "SMask")?.lookup(key("G"));
    const chosen = item.lookup(key("Font"));
    const fonts = [item, chosen instanceof PDFArray ? chosen.lookup(0) : null];
    return [
      ...(mask instanceof PDFStream ? drawingsOf(mask) : []),
      ...fonts.flatMap((font) => {
        if (!(font instanceof PDFDict)) return [];
        const streams = letterDrawings(font);
        const own = dictOf(font, "Resources");
        return streams.length > 0 ? [{ item: font, own, streams }] : [];
      }),
    ];
  };

  const listsIn = (resources: PDFDict) =>
    LISTS.flatMap((list) => dictOf(resources, list) ?? []);

  /**
   * All names that `streams`, and what they draw, look up in `resources`.
   * Null if something can't be read; then everything has to stay.
   */
  const namesUsed = (
    resources: PDFDict,
    streams: PDFStream[],
    depth: number
  ): Set<PDFName> | null => {
    const lists = listsIn(resources);
    const names = new Set<PDFName>();
    const seen = new Set<PDFObject>(streams);
    const found: (Iterable<PDFName> | null)[] = streams.map(namesIn);
    for (let group = found.pop(); group !== undefined; group = found.pop()) {
      if (!group) return null;
      for (const name of group) {
        if (names.has(name)) continue;
        names.add(name);
        for (const drawing of lists.flatMap((list) => drawingsOf(list.lookup(name)))) {
          if (seen.has(drawing.item)) continue;
          seen.add(drawing.item);
          found.push(openNames(drawing, depth + 1));
        }
      }
    }
    return names;
  };

  /** The names in a drawing that its own resources, if any, don't explain. */
  const openNames = (drawing: Drawing, depth: number): PDFName[] | null => {
    const { item, own, streams } = drawing;
    const known = openByDrawing.get(item);
    if (known !== undefined) return known;
    openByDrawing.set(item, []); // for drawings that contain themselves
    let names: Iterable<PDFName> | null;
    if (own) names = depth > MAX_DEPTH ? null : namesUsed(own, streams, depth);
    else {
      const all = streams.map(namesIn);
      names = all.includes(null) ? null : all.flatMap((some) => [...some!]);
    }
    const lists = own ? listsIn(own) : [];
    const open =
      names && [...names].filter((name) => !lists.some((list) => list.has(name)));
    openByDrawing.set(item, open);
    return open;
  };
  const openByDrawing = new Map<PDFObject, PDFName[] | null>();

  /** A copy of `resources` without the entries `streams` never mention. */
  const reduced = (resources: PDFDict, streams: PDFStream[]): PDFDict => {
    const names = namesUsed(resources, streams, 0);
    if (!names) return resources;

    const copy = resources.clone();
    for (const list of copy.keys()) {
      if (!STANDARD_LISTS.has(list.toString())) copy.delete(list);
    }
    for (const list of LISTS) {
      const entries = dictOf(resources, list)?.clone();
      if (!entries) continue;
      for (const name of entries.keys()) {
        if (!names.has(name)) entries.delete(name);
      }
      copy.set(key(list), entries);
    }
    return copy;
  };

  /** Objects with drawing instructions and resources of their own. */
  const reduceOwnResources = (item: PDFObject) => {
    const dict = item instanceof PDFStream ? item.dict : item;
    if (!(dict instanceof PDFDict)) return;
    const resources = dictOf(dict, "Resources");
    if (!resources) return;
    let streams = letterDrawings(dict);
    if (dict === page) streams = streamsIn(page.Contents());
    else if (item instanceof PDFStream) streams = [item];
    if (streams.length > 0) {
      dict.set(key("Resources"), reduced(resources, streams));
    }
  };

  /** Pages, and what describes the whole document. */
  const isOutside = (item: PDFObject | undefined) =>
    item instanceof PDFPageLeaf ||
    item instanceof PDFPageTree ||
    (item instanceof PDFDict &&
      OUTSIDE.includes(`${item.lookup(key("Type"))}`));

  // Go through everything the page leads to. A list instead of recursion:
  // hostile files can nest very deeply.
  const seen = new Set<PDFObject>();
  const pending: PDFObject[] = [page];
  /** Lists whose keys are names chosen by the file, such as "AF". */
  const nameLists = new Set<PDFObject>();
  for (let item = pending.pop(); item; item = pending.pop()) {
    if (seen.has(item)) continue;
    seen.add(item);
    reduceOwnResources(item);
    if (item instanceof PDFStream) dropPhotoMetadata(lib, item);
    const container = item instanceof PDFStream ? item.dict : item;
    if (container instanceof PDFDict) {
      for (const list of [...LISTS, "ColorSpace", "CharProcs"]) {
        const entries = dictOf(container, list);
        if (entries) nameLists.add(entries);
      }
      for (const name of container.keys()) {
        if (container === page && name === key("Parent")) continue;
        if (NOTES.includes(name.toString()) && !nameLists.has(container)) {
          container.delete(name);
          continue;
        }
        const value = container.lookup(name);
        if (isOutside(value)) container.delete(name);
        else if (value) pending.push(value);
      }
    } else if (container instanceof PDFArray) {
      for (let i = 0; i < container.size(); i++) {
        const value = container.lookup(i);
        if (isOutside(value)) container.set(i, PDFNull);
        else if (value) pending.push(value);
      }
    }
  }
}
