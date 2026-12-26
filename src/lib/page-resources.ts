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
  PDFContext,
  PDFDict,
  PDFName,
  PDFObject,
  PDFRef,
  PDFPageLeaf,
  PDFRawStream,
  PDFStream,
} from "@cantoo/pdf-lib";
import { stripJpegMetadata } from "./jpeg";
import { readContent, type ContentSummary } from "./read-content";

type PdfLib = typeof import("@cantoo/pdf-lib");

/** Resource lists that can hold content. `ColorSpace` has its own rules. */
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
const NOTES = ["/PieceInfo", "/Metadata", "/AF", "/OPI", "/Alternates", "/Ref"];

/**
 * What a form, pattern or picture needs to be drawn. Programs may add entries
 * of their own, which can lead anywhere.
 */
const DRAWING_KEYS = new Set(
  [
    "Type Subtype Length Filter F DecodeParms DP Resources OC Name",
    // Forms and patterns
    "FormType BBox Matrix Group PatternType PaintType TilingType XStep YStep",
    // Pictures, some with their short names
    "Width W Height H ColorSpace CS BitsPerComponent BPC Decode D Interpolate I",
    "ImageMask IM Mask SMask SMaskInData Matte Intent",
    // PostScript, as good as extinct
    "Level1 PS",
  ]
    .flatMap((keys) => keys.split(" "))
    .map((name) => `/${name}`)
);

const keySet = (keys: string) => new Set(keys.split(" ").map((name) => `/${name}`));

/** The same for the entries of other lists, and what these lead to. */
const LIST_KEYS = new Map([
  [
    "Font",
    keySet(
      "Type Subtype Name BaseFont FirstChar LastChar Widths FontDescriptor Encoding ToUnicode " +
        "FontBBox FontMatrix CharProcs Resources DescendantFonts CIDSystemInfo DW W DW2 W2 CIDToGIDMap"
    ),
  ],
  [
    "FontDescriptor",
    keySet(
      "Type FontName FontFamily FontStretch FontWeight Flags FontBBox ItalicAngle Ascent Descent " +
        "Leading CapHeight XHeight StemV StemH AvgWidth MaxWidth MissingWidth FontFile FontFile2 " +
        "FontFile3 CharSet Style Lang FD CIDSet"
    ),
  ],
  [
    "ExtGState",
    keySet(
      "Type LW LC LJ ML D RI OP op OPM Font BG BG2 UCR UCR2 TR TR2 HT FL SM SA BM SMask CA ca AIS TK"
    ),
  ],
]);

/**
 * A name with the list it is looked up in, such as `Font/F1`. The list is `*`
 * if that isn't clear.
 */
type Use = string;

/** What drawing instructions look up and show. */
type Summary = Omit<ContentSummary, "uses"> & { uses: Set<Use> };

/** Pages often share drawings, so each one is read only once. */
const summaryByStream = new WeakMap<PDFStream, Summary | null>();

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

/** pdf-lib only knows the long names, but viewers accept both. */
const FILTER_NAMES = new Map([
  ["/Fl", "FlateDecode"],
  ["/LZW", "LZWDecode"],
  ["/A85", "ASCII85Decode"],
  ["/AHx", "ASCIIHexDecode"],
  ["/RL", "RunLengthDecode"],
  ["/CCF", "CCITTFaxDecode"],
  ["/DCT", "DCTDecode"],
]);

function spellOutFilters(lib: PdfLib, { dict }: PDFStream) {
  const { PDFArray, PDFName } = lib;
  const key = PDFName.of("Filter");
  const value = dict.lookup(key);
  const isList = value instanceof PDFArray;
  const filters = isList ? value.asArray().map((_, i) => value.lookup(i)) : [value];
  if (!filters.some((filter) => FILTER_NAMES.has(`${filter}`))) return;
  const full = filters.map((filter) => {
    const name = FILTER_NAMES.get(`${filter}`);
    return name ? PDFName.of(name) : filter;
  });
  dict.set(key, isList ? dict.context.obj(full as never) : full[0]!);
}

/** Bytes unpacked for a file, so that thousands of large streams don't add up. */
const unpackedByFile = new WeakMap<PDFContext, number>();
const MAX_UNPACKED = 2 ** 31;

/** The content of a stream; null if pdf-lib can't unpack it. */
export function unpack(lib: PdfLib, stream: PDFStream): Uint8Array | null {
  const { context } = stream.dict;
  const total = unpackedByFile.get(context) ?? 0;
  if (total > MAX_UNPACKED) return null;
  try {
    spellOutFilters(lib, stream);
    if (usesPredictor(lib, stream)) return null;
    const content =
      stream instanceof lib.PDFRawStream
        ? lib.decodePDFRawStream(stream).decode()
        : (stream as PDFContentStream).getUnencodedContents();
    unpackedByFile.set(context, total + content.length);
    return content;
  } catch {
    return null; // damaged or in a format pdf-lib doesn't know
  }
}

/** Read drawing instructions; null if pdf-lib can't unpack them. */
export function summaryOf(lib: PdfLib, stream: PDFStream): Summary | null {
  const known = summaryByStream.get(stream);
  if (known !== undefined) return known;
  const bytes = unpack(lib, stream);
  const summary = bytes && readContent(bytes);
  if (summary) {
    summary.uses = new Set(
      [...summary.uses].map((use) => {
        const slash = use.indexOf("/");
        // `PDFName.of` resolves escapes such as #2B, but only in capitals.
        const name = use
          .slice(slash + 1)
          .replace(/#[\da-f]{2}/gi, (e) => e.toUpperCase());
        return `${use.slice(0, slash)}${lib.PDFName.of(name)}`;
      })
    );
  }
  summaryByStream.set(stream, summary);
  return summary;
}

/** The parts of a page's content as one stream; null if one can't be read. */
export function joinContents(lib: PdfLib, page: PDFPageLeaf): PDFStream | null {
  const contents = page.Contents();
  if (!(contents instanceof lib.PDFArray)) return contents ?? null;
  const streams = contents.asArray().map((_, i) => contents.lookup(i));
  const parts = streams.filter((part) => part instanceof lib.PDFStream);
  if (parts.length === 1) return parts[0];
  const unpacked = parts.map((part) => unpack(lib, part));
  if (!unpacked.every((part) => part !== null)) return null;
  const joined = new Uint8Array(unpacked.reduce((sum, part) => sum + part.length + 1, 0));
  let at = 0;
  for (const part of unpacked) {
    joined.set(part, at);
    at += part.length;
    joined[at++] = 10; // as when the page is embedded
  }
  return lib.PDFRawStream.of(page.context.obj({}), joined);
}

/** Content without strays, by the original. Pages can share it. */
const withoutStrays = new WeakMap<PDFStream, PDFRef>();

/**
 * Leave out what pdf.js ignores in the content of a page, but not in that of the
 * drawing the page becomes in the download: a `Q` too many would undo the scale,
 * the font and the colour for the rest of the page.
 */
export function dropStrays(lib: PdfLib, page: PDFPageLeaf) {
  const joined = joinContents(lib, page);
  const strays = joined && summaryOf(lib, joined)?.strays;
  if (!strays || strays.length === 0) return;
  let ref = withoutStrays.get(joined);
  if (!ref) {
    const bytes = unpack(lib, joined)?.slice();
    if (!bytes) return;
    for (const at of strays) bytes[at] = 0x20;
    ref = page.context.register(lib.PDFRawStream.of(page.context.obj({}), bytes));
    withoutStrays.set(joined, ref);
  }
  page.set(lib.PDFName.of("Contents"), ref);
}

/** Pages often share pictures, so each one is cleaned only once. */
const cleanedPictures = new WeakSet<PDFStream>();

/** Where the bytes `a` `b` are for the first time, or -1. */
function findPair(bytes: Uint8Array, a: number, b: number): number {
  let i = bytes.indexOf(a);
  while (i >= 0 && bytes[i + 1] !== b) i = bytes.indexOf(a, i + 1);
  return i;
}

/**
 * Many programs put photos into a PDF as they are, with the place they were
 * taken. No viewer uses that, not even the orientation. A photo packed a
 * second time is stored as a plain JPEG. Damaged ones stay as they are.
 */
function dropPhotoMetadata(lib: PdfLib, stream: PDFStream) {
  if (!(stream instanceof lib.PDFRawStream) || cleanedPictures.has(stream)) return;
  cleanedPictures.add(stream);
  const { PDFArray, PDFName } = lib;
  spellOutFilters(lib, stream);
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
  // Viewers skip what comes in front, such as a line break.
  const start = Math.max(0, findPair(bytes, 0xff, 0xd8));
  const cleaned = stripJpegMetadata(bytes.subarray(start), { allowsCutOff: true });
  if (!cleaned) return;
  stream.updateContents(cleaned);
  if (jpeg === 0) return;
  // Still as lists: some viewers treat a lone entry differently. If the file
  // has a lone one, it belongs to no filter and stays as it is.
  const { context } = stream.dict;
  stream.dict.set(PDFName.of("Filter"), context.obj([PDFName.of("DCTDecode")]));
  for (const name of ["DecodeParms", "DP"]) {
    if (!(stream.dict.lookup(PDFName.of(name)) instanceof PDFArray)) continue;
    const parms = listOf(name)[jpeg];
    if (parms instanceof lib.PDFDict) stream.dict.set(PDFName.of(name), context.obj([parms]));
    else stream.dict.delete(PDFName.of(name));
  }
}

/**
 * Whether a picture is damaged so badly that viewers leave it out, or show
 * something else. pdf.js does that without an error. Not every case: finding
 * all would take as long as drawing the page.
 */
function isDamagedPicture(lib: PdfLib, { dict, contents }: PDFRawStream): boolean {
  const { PDFArray, PDFName, PDFNumber } = lib;
  const entry = (...names: string[]) =>
    names.map((name) => dict.lookup(PDFName.of(name))).find((value) => value);
  const isSize = (size: unknown) => size instanceof PDFNumber && size.asNumber() > 0;
  if (!isSize(entry("Width", "W")) || !isSize(entry("Height", "H"))) return true;
  if (contents.length === 0) return true;
  const filter = entry("Filter");
  const filters = filter instanceof PDFArray ? filter.asArray().map(String) : [`${filter}`];
  const format = filters.at(-1);
  if (format === "/DCTDecode" || format === "/JPXDecode") {
    if (filters.length > 1) return false; // packed a second time
    const start = format === "/DCTDecode" ? findPair(contents, 0xff, 0xd8) : findPair(contents, 0xff, 0x4f);
    return start < 0 || (format === "/DCTDecode" && findPair(contents.subarray(start), 0xff, 0xda) < 0);
  }
  return !entry("ColorSpace", "CS") && `${entry("ImageMask", "IM")}` !== "true";
}

/**
 * Names of the letters in `font` that `codes` stand for, of a font whose
 * letters are small drawings. Null if that isn't certain.
 */
function lettersFor(lib: PdfLib, font: PDFDict, codes: Set<number>): Set<string> | null {
  const { PDFArray, PDFDict, PDFName, PDFNumber } = lib;
  const letters = font.lookup(PDFName.of("CharProcs"));
  const encoding = font.lookup(PDFName.of("Encoding"));
  const differences =
    encoding instanceof PDFDict ? encoding.lookup(PDFName.of("Differences")) : undefined;
  if (!(letters instanceof PDFDict) || !(differences instanceof PDFArray)) return null;
  const nameByCode = new Map<number, string>();
  let code = 0;
  for (let i = 0; i < differences.size(); i++) {
    const item = differences.lookup(i);
    if (item instanceof PDFNumber) code = item.asNumber();
    else if (item instanceof PDFName) nameByCode.set(code++, item.toString());
  }
  const named = new Set(nameByCode.values());
  const used = new Set([...codes].flatMap((c) => nameByCode.get(c) ?? []));
  // Other codes get their names from a standard list. Few letters are left for
  // those, mostly a space, so all of them stay.
  const isListed = [...codes].every((c) => nameByCode.has(c));
  return new Set(
    letters
      .keys()
      .map(String)
      .filter((name) => used.has(name) || (!isListed && !named.has(name)))
  );
}

/**
 * Remove everything from `page` that is not needed to draw it. `isCertain` is
 * false if it draws something that can't be read. Then all it could use is
 * still there, maybe with content of other pages.
 */
export function keepOnlyWhatIsDrawn(
  lib: PdfLib,
  page: PDFPageLeaf
): { isCertain: boolean; hasDamagedPictures: boolean } {
  const { PDFArray, PDFDict, PDFName, PDFNull, PDFPageLeaf, PDFPageTree, PDFRawStream, PDFStream } = lib;
  const key = (name: string) => PDFName.of(name);

  const dictOf = (parent: PDFDict, name: string): PDFDict | undefined => {
    const value = parent.lookup(key(name));
    return value instanceof PDFDict ? value : undefined;
  };

  const streamsIn = (value: PDFObject | undefined): PDFStream[] => {
    if (value instanceof PDFStream) return [value];
    if (!(value instanceof PDFArray)) return [];
    return value
      .asArray()
      .map((_, i) => value.lookup(i))
      .filter((part) => part instanceof PDFStream);
  };

  /** Codes of all letters the page shows. Null: not certain, or not known yet. */
  let codes: Set<number> | null = null;

  /** Drawing instructions inside a font whose letters are small drawings. */
  const letterDrawings = (font: PDFDict): PDFStream[] => {
    const letters = dictOf(font, "CharProcs");
    if (!letters) return [];
    const used = codes && lettersFor(lib, font, codes);
    return letters
      .keys()
      .filter((name) => !used || used.has(name.toString()))
      .flatMap((name) => streamsIn(letters.lookup(name)));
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

  /** The entries of `resources` that `use` can mean. */
  const entriesFor = (resources: PDFDict, use: Use): PDFObject[] => {
    const slash = use.indexOf("/");
    const list = use.slice(0, slash);
    const name = key(use.slice(slash + 1));
    return (list === "*" ? LISTS : [list]).flatMap(
      (some) => dictOf(resources, some)?.lookup(name) ?? []
    );
  };

  /**
   * All that `streams`, and what they draw, look up in `resources`. Null if
   * something can't be read; then everything has to stay.
   */
  const usesOf = (
    resources: PDFDict,
    streams: PDFStream[],
    depth: number
  ): Set<Use> | null => {
    const uses = new Set<Use>();
    const seen = new Set<PDFObject>(streams);
    const found = streams.map(
      (stream): Iterable<Use> | null => summaryOf(lib, stream)?.uses ?? null
    );
    for (let group = found.pop(); group !== undefined; group = found.pop()) {
      if (!group) return null;
      for (const use of group) {
        if (uses.has(use)) continue;
        uses.add(use);
        for (const drawing of entriesFor(resources, use).flatMap(drawingsOf)) {
          if (seen.has(drawing.item)) continue;
          seen.add(drawing.item);
          found.push(openUses(drawing, depth + 1));
        }
      }
    }
    return uses;
  };

  /** What a drawing looks up that its own resources, if any, don't have. */
  const openUses = (drawing: Drawing, depth: number): Use[] | null => {
    const { item, own, streams } = drawing;
    const known = openByDrawing.get(item);
    if (known !== undefined) return known;
    openByDrawing.set(item, []); // for drawings that contain themselves
    let uses: Iterable<Use> | null;
    if (own) uses = depth > MAX_DEPTH ? null : usesOf(own, streams, depth);
    else {
      const all = streams.map((stream) => summaryOf(lib, stream));
      uses = all.includes(null) ? null : all.flatMap((some) => [...some!.uses]);
    }
    const open =
      uses && [...uses].filter((use) => !own || entriesFor(own, use).length === 0);
    openByDrawing.set(item, open);
    return open;
  };
  const openByDrawing = new Map<PDFObject, Use[] | null>();

  /** Codes of the letters that `streams`, and what they draw, show. */
  const findCodes = (resources: PDFDict, streams: PDFStream[]): Set<number> | null => {
    const all = new Set<number>();
    const isAllRead = (streams: PDFStream[]) =>
      streams.every((stream) => {
        const shown = summaryOf(lib, stream)?.letters;
        shown?.forEach((code) => all.add(code));
        return shown;
      });
    if (!isAllRead(streams)) return null;
    const seen = new Set<PDFObject>();
    const pending = [{ resources, streams }];
    for (let next = pending.pop(); next; next = pending.pop()) {
      const { resources } = next;
      const uses = usesOf(resources, next.streams, 0);
      if (!uses) return null;
      for (const use of uses) {
        for (const { item, own, streams } of entriesFor(resources, use).flatMap(drawingsOf)) {
          if (seen.has(item)) continue;
          seen.add(item);
          if (!isAllRead(streams)) return null;
          // `uses` has the rest already.
          if (own) pending.push({ resources: own, streams });
        }
      }
    }
    return all;
  };

  let isCertain = true;
  let hasDamagedPictures = false;

  const reducedFonts = new Map<PDFDict, PDFDict>();
  // Asking pdf-lib for the reference searches all objects of the file.
  const refs = new Map<PDFObject, PDFRef>();
  /** `font`, or a copy without the letters that only other pages show. */
  const reducedFont = (font: PDFDict): PDFDict => {
    const letters = dictOf(font, "CharProcs");
    const used = codes && letters && lettersFor(lib, font, codes);
    if (!used || !letters || used.size === letters.keys().length) return font;
    const known = reducedFonts.get(font);
    if (known) return known;
    const copy = font.clone();
    const kept = letters.clone();
    for (const name of kept.keys()) {
      if (!used.has(name.toString())) kept.delete(name);
    }
    copy.set(key("CharProcs"), kept);
    refs.set(copy, page.context.register(copy));
    reducedFonts.set(font, copy);
    return copy;
  };

  /** Put `reducedFont` into a list of fonts or of settings that choose one. */
  const reduceFonts = (entries: PDFDict) => {
    for (const name of entries.keys()) {
      const entry = entries.lookup(name);
      if (!(entry instanceof PDFDict)) continue;
      const chosen = entry.lookup(key("Font"));
      const font = chosen instanceof PDFArray ? chosen.lookup(0) : entry;
      const smaller = font instanceof PDFDict ? reducedFont(font) : font;
      if (!smaller || smaller === font) continue;
      if (chosen instanceof PDFArray) {
        const settings = entry.clone();
        const choice = chosen.clone();
        choice.set(0, refs.get(smaller) ?? smaller);
        settings.set(key("Font"), choice);
        entries.set(name, settings);
      } else entries.set(name, refs.get(smaller) ?? smaller);
    }
  };

  /** Names of colours that pictures, shadings and groups in `resources` use. */
  const colorsUsedIn = (resources: PDFDict): Set<string> => {
    const names = new Set<string>();
    const lists = ["XObject", "Pattern", "Shading"].map((list) => dictOf(resources, list));
    for (const item of lists.flatMap((list) => list?.keys().map((name) => list.lookup(name)) ?? [])) {
      const dict = item instanceof PDFStream ? item.dict : item;
      if (!(dict instanceof PDFDict)) continue;
      const shading = dict.lookup(key("Shading"));
      const parts = [
        dict, dictOf(dict, "Group"), shading instanceof PDFStream ? shading.dict : shading,
      ];
      for (const part of parts) {
        if (!(part instanceof PDFDict)) continue;
        for (const entry of ["ColorSpace", "CS"]) {
          const value = part.lookup(key(entry));
          const all = value instanceof PDFArray ? value.asArray() : [value];
          for (const name of all) if (name instanceof PDFName) names.add(name.toString());
        }
      }
    }
    return names;
  };

  /** A copy of `resources` without the entries `streams` never mention. */
  const reduced = (resources: PDFDict, streams: PDFStream[]): PDFDict => {
    const uses = usesOf(resources, streams, 0);
    if (!uses) {
      isCertain = false;
      return resources;
    }

    const copy = resources.clone();
    for (const list of copy.keys()) {
      if (!STANDARD_LISTS.has(list.toString())) copy.delete(list);
    }
    for (const list of LISTS) {
      const entries = dictOf(resources, list)?.clone();
      if (!entries) continue;
      for (const name of entries.keys()) {
        if (uses.has(`${list}${name}`)) continue;
        if (uses.has(`*${name}`)) isCertain = false;
        else entries.delete(name);
      }
      if (list === "Font" || list === "ExtGState") reduceFonts(entries);
      copy.set(key(list), entries);
    }
    const colors = dictOf(copy, "ColorSpace")?.clone();
    if (colors) {
      const used = colorsUsedIn(copy);
      for (const name of colors.keys()) {
        const isUsed = uses.has(`ColorSpace${name}`) || uses.has(`*${name}`) || used.has(`${name}`);
        // Viewers use these without being asked.
        if (!isUsed && !/^\/Default/.test(`${name}`)) colors.delete(name);
      }
      copy.set(key("ColorSpace"), colors);
    }
    return copy;
  };

  const hasContents = streamsIn(page.Contents()).length > 0;
  const pageContent = hasContents ? joinContents(lib, page) : null;
  if (hasContents && !pageContent) isCertain = false;
  const pageResources = dictOf(page, "Resources");
  if (pageContent && pageResources) {
    codes = findCodes(pageResources, [pageContent]);
    openByDrawing.clear(); // fewer letters count from now on
  }

  /** Objects with drawing instructions and resources of their own. */
  const reduceOwnResources = (item: PDFObject) => {
    const dict = item instanceof PDFStream ? item.dict : item;
    if (!(dict instanceof PDFDict)) return;
    const resources = dictOf(dict, "Resources");
    if (!resources) return;
    let streams = letterDrawings(dict);
    if (dict === page) streams = pageContent ? [pageContent] : [];
    else if (item instanceof PDFStream) streams = [item];
    if (streams.length > 0) {
      dict.set(key("Resources"), reduced(resources, streams));
    }
  };

  /** Pages, even without a type, and what describes the whole document. */
  const isOutside = (item: PDFObject | undefined) =>
    item instanceof PDFPageLeaf ||
    item instanceof PDFPageTree ||
    (item instanceof PDFDict &&
      !nameLists.has(item) &&
      (OUTSIDE.includes(`${item.lookup(key("Type"))}`) ||
        ["Kids", "Contents", "MediaBox"].some((name) => item.has(key(name)))));

  /**
   * Notes on a part of the content can hold anything. Only layers decide
   * whether something is drawn.
   */
  const keepOnlyLayer = (notes: PDFDict) => {
    const type = `${notes.lookup(key("Type"))}`;
    if (type === "/OCG" || type === "/OCMD") return;
    for (const name of notes.keys()) {
      const value = notes.lookup(name);
      if (value instanceof PDFDict || value instanceof PDFArray || value instanceof PDFStream) {
        notes.delete(name);
      }
    }
  };

  const isDrawnByName = (dict: PDFDict) =>
    dict.has(key("PatternType")) ||
    [key("Form"), key("Image")].includes(dict.lookup(key("Subtype")) as PDFName);

  // Go through everything the page leads to. A list instead of recursion:
  // hostile files can nest very deeply.
  const seen = new Set<PDFObject>();
  const pending: PDFObject[] = [page];
  /** Lists whose keys are names chosen by the file, such as "AF". */
  const nameLists = new Map<PDFObject, string>();
  const keepKeys = (item: PDFObject | undefined, kind: string) => {
    const keys = LIST_KEYS.get(kind);
    if (!keys || !(item instanceof PDFDict)) return;
    for (const name of item.keys()) {
      if (!keys.has(name.toString())) item.delete(name);
    }
  };
  for (let item = pending.pop(); item; item = pending.pop()) {
    if (seen.has(item)) continue;
    seen.add(item);
    reduceOwnResources(item);
    if (item instanceof PDFStream) dropPhotoMetadata(lib, item);
    if (item instanceof PDFRawStream && item.dict.lookup(key("Subtype")) === key("Image")) {
      hasDamagedPictures ||= isDamagedPicture(lib, item);
    }
    const container = item instanceof PDFStream ? item.dict : item;
    if (item instanceof PDFStream && isDrawnByName(item.dict)) {
      for (const name of item.dict.keys()) {
        if (!DRAWING_KEYS.has(name.toString())) item.dict.delete(name);
      }
    }
    if (container instanceof PDFDict) {
      // In a list itself, "Font" is only a name the file chose for one entry.
      for (const list of nameLists.has(container) ? [] : [...LISTS, "ColorSpace", "CharProcs"]) {
        // The one shading of a pattern, not a list of them.
        if (list === "Shading" && container.has(key("PatternType"))) continue;
        const entries = dictOf(container, list);
        if (entries) nameLists.set(entries, list);
      }
      const list = nameLists.get(container);
      for (const name of container.keys()) {
        if (container === page && name === key("Parent")) continue;
        if (NOTES.includes(name.toString()) && !nameLists.has(container)) {
          container.delete(name);
          continue;
        }
        const value = container.lookup(name);
        if (list) keepKeys(value, list);
        else if (name === key("FontDescriptor")) keepKeys(value, "FontDescriptor");
        else if (value instanceof PDFArray) {
          if (name === key("DescendantFonts")) keepKeys(value.lookup(0), "Font");
          // Settings that choose a font
          if (name === key("Font")) keepKeys(value.lookup(0), "Font");
        }
        if (list === "Properties" && value instanceof PDFDict) keepOnlyLayer(value);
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
  return { isCertain, hasDamagedPictures };
}
