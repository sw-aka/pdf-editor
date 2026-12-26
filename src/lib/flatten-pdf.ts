/**
 * Prepare a source PDF page for embedding into the export.
 *
 * pdf-lib's `embedPdf` copies a page's content stream only. Everything a PDF
 * stores as an annotation is left behind: values typed into form fields,
 * signatures and notes added in other apps, highlights. The preview does show
 * them, so they would silently vanish from the download. We draw each
 * annotation's own appearance into the page first; the result looks the same
 * but is no longer interactive.
 *
 * Call `updateFormAppearances` once per document, then `flattenPage` for each
 * page. The latter returns `false` when something the preview shows could not
 * be carried over, so the caller can tell the user instead of losing it
 * quietly. When unsure it errs on the side of reporting.
 *
 * pdf-lib is passed in because it may only be imported dynamically, inside
 * handlers (it must stay out of the initial bundle).
 */

import type {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFField,
  PDFFont,
  PDFName,
  PDFObject,
  PDFPage,
  PDFRef,
  PDFStream,
  PDFTextField,
  PDFWidgetAnnotation,
} from "@cantoo/pdf-lib";
import { joinContents, summaryOf, usesPredictor } from "./page-resources";
import { breakLines } from "./break-lines";
import { DRAWN_MARKINGS, markingLook } from "./draw-markings";
import { fontSupports } from "./pdf-text";
import { readXfaValues } from "./xfa-values";

type PdfLib = typeof import("@cantoo/pdf-lib");

/** Annotation flags (PDF 32000-1, table 165) that mean "not on screen". */
const INVISIBLE = 1 << 0; // only for kinds of annotations viewers don't know
const HIDDEN = 1 << 1;
const NO_VIEW = 1 << 5;
/** Text field flag (table 228). */
const PASSWORD = 1 << 13;
/** Choice field flag (table 230). */
const COMBO = 1 << 17;
/** Button flags (table 226). */
const RADIO = 1 << 15;
const PUSH_BUTTON = 1 << 16;

/** All kinds pdf.js knows, apart from popups. */
const KNOWN = new Set([
  ...DRAWN_MARKINGS,
  ..."Link Text Widget Caret Stamp FileAttachment RichMedia Screen Sound".split(" "),
]);

/** Pages already flattened; a file can list the same page object twice. */
const flattenedNodes = new WeakSet<PDFDict>();

/** Form fields `updateFormAppearances` drew with their current value. */
const drawnFields = new WeakSet<PDFDict>();

/** Form fields whose value the preview shows and we don't have. */
const lostFields = new WeakSet<PDFDict>();

/** Fields of XFA forms without value and look; the preview shows their box. */
const outlinedFields = new WeakSet<PDFDict>();

/** Form fields for which the preview looks into the XML of the form. */
const xfaFields = new WeakSet<PDFDict>();

/** Hostile files have endless parents; their fields are reported. */
const MAX_PARENTS = 100;

/**
 * The work we put into the form fields of a file, counted in letters measured.
 * Hostile files of a few KB ask for hours of it. This takes a laptop one or two
 * seconds. Fields after that are reported instead of drawn.
 */
const MAX_WORK = 10_000_000;
/** Last net: milliseconds for drawing the fields of a file, and again for its pages. */
const MAX_TIME = 15_000;
/** Letters in one text. pdf-lib fails for longer ones anyway. */
const MAX_TEXT = 100_000;
/** What other things cost, about as much time as measuring so many letters. */
const PART_WORK = 300; // a visible part of a field
const LINE_WORK = 30; // a line, a cell for one letter, a field in a list, or its parent
const DECODING_WORK = 0.2; // a letter as stored in the file

/** Milliseconds used by `flattenPage` for the pages of a file. */
const timeUsed = new WeakMap<PDFDocument, number>();

/** For `namesButton`: the last answer for each group of radio buttons. */
const namedButtons = new WeakMap<PDFDict, { state: PDFName; isFound: boolean }>();
/** For `optionOf`: where each button is in the list of its group. */
const placesInGroup = new WeakMap<PDFArray, Map<unknown, number>>();

/** Fonts with pictures or bar codes in place of letters. */
const SIGNS = /dings|dingbats|symbol|bar[ _-]?code|3[ _-]?of[ _-]?9|c(ode)?[ _-]?(39|93|128)/i;

type Matrix = [number, number, number, number, number, number];

/** Box around `[x1 y1 x2 y2]` after applying `m`. */
function transformBox(box: number[], m: Matrix) {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const x of [box[0], box[2]]) {
    for (const y of [box[1], box[3]]) {
      xs.push(m[0] * x + m[2] * y + m[4]);
      ys.push(m[1] * x + m[3] * y + m[5]);
    }
  }
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * The part of a page viewers show: its crop box, limited to the page. pdf-lib
 * embeds the full page by default, which would bring back what was cropped
 * away and shift every edit made on the visible part. Same rules as pdf.js.
 */
export function visiblePageBox(page: PDFPage) {
  const edges = (box: { x: number; y: number; width: number; height: number }) => ({
    left: Math.min(box.x, box.x + box.width),
    bottom: Math.min(box.y, box.y + box.height),
    right: Math.max(box.x, box.x + box.width),
    top: Math.max(box.y, box.y + box.height),
  });
  const letter = { left: 0, bottom: 0, right: 612, top: 792 }; // as pdf.js does
  let media;
  try {
    media = edges(page.getMediaBox());
  } catch {
    media = letter; // missing or damaged
  }
  if (media.right === media.left || media.top === media.bottom) media = letter;
  let crop;
  try {
    crop = edges(page.getCropBox());
  } catch {
    return media; // damaged crop box
  }
  const box = {
    left: Math.max(media.left, crop.left),
    bottom: Math.max(media.bottom, crop.bottom),
    right: Math.min(media.right, crop.right),
    top: Math.min(media.top, crop.top),
  };
  return box.right > box.left && box.top > box.bottom ? box : media;
}

/** Width of the border around a form field that has one. */
function borderWidth(lib: PdfLib, widget: PDFDict): number {
  const style = widget.lookup(lib.PDFName.of("BS"));
  const border = widget.lookup(lib.PDFName.of("Border"));
  let width: unknown;
  if (style instanceof lib.PDFDict) width = style.lookup(lib.PDFName.of("W"));
  else if (border instanceof lib.PDFArray) {
    if (border.size() === 0) return 0;
    if (border.size() > 2) width = border.lookup(2);
  }
  if (!(width instanceof lib.PDFNumber)) return 1;
  // Like the preview, don't let a border cover the whole field.
  const rect = lib.PDFWidgetAnnotation.fromDict(widget).getRectangle();
  const shortSide = Math.min(Math.abs(rect.width), Math.abs(rect.height));
  return width.asNumber() > shortSide / 2 ? 1 : Math.max(0, width.asNumber());
}

/**
 * Some appearances use fonts that only the list of the whole form has, or none
 * at all. Each gets those it lacks. Otherwise viewers would leave the text out
 * or use another font that has the same name on the page.
 */
function addMissingFonts(
  lib: PdfLib,
  doc: PDFDocument,
  look: PDFStream,
  isTick: boolean
) {
  const dictIn = (parent: PDFDict | undefined, name: string) => {
    const value = parent?.lookup(lib.PDFName.of(name));
    return value instanceof lib.PDFDict ? value : undefined;
  };
  const resources = dictIn(look.dict, "Resources");
  const own = dictIn(resources, "Font");
  const uses = [...(summaryOf(lib, look)?.uses ?? [])];
  const nameOf = (use: string) => lib.PDFName.of(use.slice(use.indexOf("/") + 1));
  const missing = uses
    .filter((use) => use.startsWith("Font/"))
    .map(nameOf)
    .filter((name) => !own?.lookup(name));
  if (missing.length === 0) return;

  const { context } = doc;
  const shared = dictIn(dictIn(dictIn(doc.catalog, "AcroForm"), "DR"), "Font");
  // Not the whole list: thousands of looks can share a very long one.
  const fonts = context.obj({});
  for (const name of uses.map(nameOf)) {
    const font = own?.get(name);
    if (font) fonts.set(name, font);
  }
  for (const name of missing) {
    // Ticks are letters of a font of signs, "4" for example. Like the preview,
    // don't trust the form's list with that.
    const standard = isTick
      ? { BaseFont: "ZapfDingbats" }
      : { BaseFont: "Helvetica", Encoding: "WinAnsiEncoding" };
    const font =
      (isTick ? undefined : shared?.get(name)) ??
      context.obj({ Type: "Font", Subtype: "Type1", ...standard });
    fonts.set(name, font);
  }
  const complete = resources?.clone(context) ?? context.obj({});
  complete.set(lib.PDFName.of("Font"), fonts);
  look.dict.set(lib.PDFName.of("Resources"), complete);
}

/** Letters that are signs in ZapfDingbats, with their widths. */
let signWidths: Map<string, number> | undefined;

function signWidth(lib: PdfLib, sign: string): number | undefined {
  if (!signWidths) {
    const font = lib.StandardFontEmbedder.for(
      lib.StandardFonts.ZapfDingbats as unknown as Parameters<typeof lib.StandardFontEmbedder.for>[0]
    );
    signWidths = new Map(
      font.encoding.supportedCodePoints.map((point) => {
        const { code, name } = font.encoding.encodeUnicodeCodePoint(point);
        return [String.fromCharCode(code), font.font.getWidthOfGlyph(name) ?? 0] as const;
      })
    );
  }
  return signWidths.get(sign);
}

type Tick = { sign: string; size: number; color: string };

/**
 * A form field without text: its background and border, and `tick` if it is a
 * ticked box. Null if there is nothing to see.
 */
function boxLook(
  lib: PdfLib,
  doc: PDFDocument,
  dict: PDFDict,
  isRound: boolean,
  tick?: Tick
) {
  const widget = lib.PDFWidgetAnnotation.fromDict(dict);
  const look = widget.getAppearanceCharacteristics();
  const line = borderWidth(lib, dict);
  const borderColor = line > 0 ? lib.componentsToColor(look?.getBorderColor()) : undefined;
  const color = lib.componentsToColor(look?.getBackgroundColor());
  if (!borderColor && !color && !tick) return null;

  const rect = widget.getRectangle(); // corners can be in any order
  const [w, h] = [Math.abs(rect.width), Math.abs(rect.height)];
  const turn = lib.reduceRotation((look?.getRotation() ?? 0) % 360 + 360);
  const [width, height] = turn % 180 === 0 ? [w, h] : [h, w];
  const inset = borderColor ? line : 0;
  const style = { color, borderColor, borderWidth: inset };
  const radius = (Math.min(width, height) - inset) / 2;
  const operators: unknown[] = isRound
    ? lib.drawEllipse({
        ...style, x: width / 2, y: height / 2, xScale: radius, yScale: radius,
      })
    : lib.drawRectangle({
        ...style, x: inset / 2, y: inset / 2,
        width: width - inset, height: height - inset,
        rotate: lib.degrees(0), xSkew: lib.degrees(0), ySkew: lib.degrees(0),
      });
  if (!borderColor && !color) operators.length = 0;
  if (tick) {
    // In the middle, as large as in the preview.
    const size = tick.size || 0.8 * Math.min(width, height);
    const x = (width - ((signWidth(lib, tick.sign) ?? 0) / 1000) * size) / 2;
    const y = (height - 0.705 * size) / 2;
    const code = tick.sign.charCodeAt(0).toString(16).padStart(2, "0");
    const place = [size, x, y].map((n) => n.toFixed(3));
    operators.push(
      `BT /ZaDb ${place[0]} Tf ${tick.color} ${place[1]} ${place[2]} Td <${code}> Tj ET`
    );
  }
  const matrix = {
    0: [1, 0, 0, 1, 0, 0],
    90: [0, 1, -1, 0, w, 0],
    180: [-1, 0, 0, -1, w, h],
    270: [0, -1, 1, 0, 0, h],
  }[turn];
  const stream = doc.context.stream(operators.join("\n"), {
    Type: "XObject", Subtype: "Form", BBox: [0, 0, width, height], Matrix: matrix,
  } as never);
  return { ref: doc.context.register(stream), stream, dict: stream.dict };
}

/**
 * Text stored in the file, null for anything else. Throws before touching one
 * that is too long: thousands of fields can share it. Titles, names and the like
 * are short in honest files.
 */
function textOf(lib: PdfLib, value: unknown, maxLength = 1000, spend?: (work: number) => void) {
  const isHex = value instanceof lib.PDFHexString;
  const isName = value instanceof lib.PDFName;
  if (!isHex && !isName && !(value instanceof lib.PDFString)) return null;
  const { length } = value.asString();
  if (length > (isHex ? 4 : 1) * maxLength) throw new Error("The text is too long");
  spend?.(length * DECODING_WORK);
  const text = value.decodeText();
  // pdf-lib doesn't know the mark of UTF-8.
  if (isName || !text.startsWith("\u00ef\u00bb\u00bf")) return text;
  return new TextDecoder().decode(value.asBytes());
}

/** Whether the file asks the viewer to draw its text and choice fields. */
function needsAppearances(lib: PdfLib, doc: PDFDocument): boolean {
  const acroForm = doc.catalog.lookup(lib.PDFName.of("AcroForm"));
  if (!(acroForm instanceof lib.PDFDict)) return false;
  const flag = acroForm.lookup(lib.PDFName.of("NeedAppearances"));
  return flag instanceof lib.PDFBool && flag.asBoolean();
}

/** How many parents a field has, or `Infinity` if there are too many. */
function countParents(lib: PdfLib, field: PDFDict) {
  let next: unknown = field;
  for (let count = 0; count <= MAX_PARENTS; count++) {
    next = (next as PDFDict).lookup(lib.PDFName.of("Parent"));
    if (!(next instanceof lib.PDFDict)) return count;
  }
  return Infinity; // hostile, or parents that go in circles
}

/**
 * Look up a field entry, which may be stored on a parent field. Like in the
 * preview, `null` is an entry as well and hides those of the parents.
 */
function inheritedEntry(lib: PdfLib, field: PDFDict, key: string) {
  const name = lib.PDFName.of(key);
  let next: unknown = field;
  for (let i = 0; i <= MAX_PARENTS && next instanceof lib.PDFDict; i++) {
    const value = next.get(name, true);
    if (value) return next.context.lookup(value) ?? lib.PDFNull;
    next = next.lookup(lib.PDFName.of("Parent"));
  }
  return undefined;
}

function fieldFlags(lib: PdfLib, field: PDFDict): number {
  const flags = inheritedEntry(lib, field, "Ff");
  return flags instanceof lib.PDFNumber ? flags.asNumber() : 0;
}

/**
 * The font, size and colour in a field's default look, `0 g /Helv 12 Tf` for
 * example. A size of 0 means as large as fits.
 */
function parseStyle(style: string) {
  const COLORS: Record<string, number> = { g: 1, rg: 3, k: 4 };
  let [font, size, color] = ["", 0, "0 g"];
  const words = style.match(/\/[^\s/]*|[^\s/]+/g) ?? [];
  words.forEach((word, i) => {
    if (word === "Tf" && words[i - 2]?.startsWith("/")) {
      font = words[i - 2].slice(1);
      size = Math.max(0, Number(words[i - 1]) || 0);
    } else if (Object.hasOwn(COLORS, word) && i >= COLORS[word]) {
      const parts = words.slice(i - COLORS[word], i).map(Number);
      if (parts.some(Number.isNaN)) return;
      color = [...parts.map((n) => Math.min(1, Math.max(0, n))), word].join(" ");
    }
  });
  return { font, size, color };
}

/**
 * What an XFA form stores as XML for a field title; null if there is no XML.
 * XML that only pdf.js can read may have a value for every field.
 */
function xfaValues(lib: PdfLib, doc: PDFDocument, spend: (work: number) => void) {
  const { PDFArray, PDFDict, PDFHexString, PDFName, PDFRawStream, PDFString } = lib;
  const form = doc.catalog.lookup(PDFName.of("AcroForm"));
  const xfa = form instanceof PDFDict ? form.lookup(PDFName.of("XFA")) : undefined;
  const read = (part: unknown, isWhole: boolean) => {
    if (!(part instanceof PDFRawStream)) return null;
    try {
      if (!usesPredictor(lib, part)) {
        const bytes = lib.decodePDFRawStream(part).decode();
        spend(bytes.length * DECODING_WORK);
        return bytes.length > 0
          ? readXfaValues(new TextDecoder().decode(bytes), isWhole)
          : null;
      }
    } catch {
      // Damaged, too large, or in a format pdf-lib doesn't know.
    }
    return () => "text" as const;
  };
  if (!(xfa instanceof PDFArray)) return read(xfa, true);
  // Pairs of a name and its part. Like pdf.js, take the first for the whole.
  for (let i = 2; i + 2 < xfa.size(); i += 2) {
    const name = xfa.lookup(i);
    const isText = name instanceof PDFString || name instanceof PDFHexString;
    const values =
      isText && textOf(lib, name) === "datasets" ? read(xfa.lookup(i + 1), false) : null;
    if (values) return values;
  }
  return xfa.size() > 1 ? read(xfa.lookup(1), true) : null;
}

/** Whether a text or choice field, or a state of a button, has a stored look. */
function hasLook(lib: PdfLib, widget: PDFDict): boolean {
  const looks = widget.lookup(lib.PDFName.of("AP"));
  if (!(looks instanceof lib.PDFDict)) return false;
  let look = looks.lookup(lib.PDFName.of("N"));
  const state = widget.lookup(lib.PDFName.of("AS"));
  if (look instanceof lib.PDFDict && state instanceof lib.PDFName) look = look.lookup(state);
  return look instanceof lib.PDFStream;
}

/**
 * XFA forms store their values a second time as XML. The preview takes the
 * value from there if a field has neither value nor look; remember those.
 */
function findLostXfaValues(lib: PdfLib, doc: PDFDocument, spend: (work: number) => void) {
  const { PDFArray, PDFDict, PDFHexString, PDFName, PDFString } = lib;
  const valueOf = xfaValues(lib, doc, spend);
  if (!valueOf) return;
  const viewerDrawsFields = needsAppearances(lib, doc);

  const check = (widget: PDFDict) => {
    const title = widget.lookup(PDFName.of("T"));
    if (!(title instanceof PDFString || title instanceof PDFHexString)) return;
    spend((1 + countParents(lib, widget)) * LINE_WORK);
    if (inheritedEntry(lib, widget, "V")) return;
    xfaFields.add(widget);
    if (hasLook(lib, widget) && !viewerDrawsFields) return;

    const flags = fieldFlags(lib, widget);
    const type = inheritedEntry(lib, widget, "FT");
    const value = valueOf(textOf(lib, title) ?? "");
    if (type === PDFName.of("Tx")) {
      if (flags & PASSWORD) return;
      if (value === "text") lostFields.add(widget);
    } else if (type === PDFName.of("Ch")) {
      // The preview draws lists only on request, but always the chosen option.
      if (!(flags & COMBO) && !viewerDrawsFields) return;
      const numbers = widget.lookup(PDFName.of("I"));
      const hasChoice = numbers instanceof PDFArray && numbers.size() > 0;
      if (hasChoice ? !viewerDrawsFields : value !== "none") lostFields.add(widget);
    } else return;
    if (!viewerDrawsFields) outlinedFields.add(widget);
  };

  for (const page of doc.getPages()) {
    const annotations = page.node.lookup(PDFName.of("Annots"));
    if (!(annotations instanceof PDFArray)) continue;
    for (let i = 0; i < annotations.size(); i++) {
      const widget = annotations.lookup(i);
      if (!(widget instanceof PDFDict)) continue;
      if (xfaFields.has(widget) || lostFields.has(widget)) continue; // on another page as well
      try {
        check(widget);
      } catch {
        lostFields.add(widget); // damaged, or too much work
      }
    }
  }
}

/**
 * Damaged forms list the visible parts of a field without telling these which
 * field they belong to. The preview finds that out from the list.
 */
function adoptOrphans(lib: PdfLib, doc: PDFDocument) {
  const { PDFArray, PDFDict, PDFName, PDFRef } = lib;
  const PARENT = PDFName.of("Parent");
  const form = doc.catalog.lookup(PDFName.of("AcroForm"));
  const seen = new Set<unknown>();
  const pending: { list: unknown; parent?: PDFRef }[] = [
    { list: form instanceof PDFDict ? form.lookup(PDFName.of("Fields")) : undefined },
  ];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { list, parent } = next;
    if (!(list instanceof PDFArray) || seen.has(list)) continue;
    seen.add(list);
    for (const ref of list.asArray()) {
      const field = ref instanceof PDFRef && !seen.has(ref) ? doc.context.lookup(ref) : undefined;
      if (!(field instanceof PDFDict)) continue;
      seen.add(ref);
      const isWidget = field.lookup(PDFName.of("Subtype")) === PDFName.of("Widget");
      if (parent && isWidget && !field.has(PARENT)) field.set(PARENT, parent);
      pending.push({ list: field.lookup(PDFName.of("Kids")), parent: ref as PDFRef });
    }
  }
}

/**
 * Draw the current values of text and choice fields. Some tools only store a
 * field's value and set `NeedAppearances`, asking the viewer to draw it.
 * pdf.js does so in the preview, ignoring any stored appearance; without that
 * flag it shows the stored one, and so do we.
 *
 * Fields that can't be drawn are left alone, as are all fields once the file
 * has cost `MAX_WORK`. `flattenPage` then reports them, if they are visible on
 * a page it handles.
 */
export async function updateFormAppearances(
  lib: PdfLib,
  doc: PDFDocument,
  maxWork = MAX_WORK // tests can't wait that long
) {
  const { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber } = lib;
  const V = PDFName.of("V");

  let workLeft = maxWork;
  const end = performance.now() + MAX_TIME;
  /** Ask before doing the work. */
  const spend = (work: number) => {
    if (work > workLeft || performance.now() > end) throw new Error("The form takes too long");
    workLeft -= work;
  };

  const decoded = new Map<unknown, string | null>(); // fields can share long texts
  /** Text stored in the file, accents as single letters; null for anything else. */
  const decode = (value: unknown) => {
    spend(1);
    let text = decoded.get(value);
    if (text === undefined) {
      text = textOf(lib, value, MAX_TEXT, spend);
      // Sorting a long run of accents takes forever, and no font has them.
      if (text && !/\p{M}{30}/u.test(text)) text = text.normalize();
      decoded.set(value, text);
    }
    return text;
  };

  /**
   * pdf-lib collects all fields at once, however often a file repeats them, and
   * looks at all parents of each again and again.
   */
  const countFields = (fields: unknown) => {
    if (!(fields instanceof PDFArray)) return;
    spend(fields.size());
    for (let i = 0; i < fields.size(); i++) {
      const field = fields.lookup(i);
      if (!(field instanceof PDFDict)) continue;
      spend((1 + countParents(lib, field)) * LINE_WORK);
      countFields(field.lookup(PDFName.of("Kids")));
    }
  };

  /** `font`, with everything it measures and draws counted. */
  const countingFont = (font: PDFFont) => {
    const { widthOfTextAtSize, encodeText } = font;
    font.widthOfTextAtSize = (text, size) => {
      spend(1 + text.length);
      return widthOfTextAtSize.call(font, text, size);
    };
    font.encodeText = (text) => {
      spend(LINE_WORK + text.length);
      return encodeText.call(font, text);
    };
    return font;
  };

  /** The name of the font a part of a field asks for, or "". */
  const fontNameOf = (widget: PDFDict, resource: string, form: PDFDict) => {
    const looks = widget.lookup(PDFName.of("AP"));
    const stored = looks instanceof PDFDict && looks.lookup(PDFName.of("N"));
    // The preview looks for the font in this order.
    const lists = [
      inheritedEntry(lib, widget, "DR"),
      stored instanceof lib.PDFStream && stored.dict.lookup(PDFName.of("Resources")),
      form.lookup(PDFName.of("DR")),
    ];
    for (const list of lists) {
      const fonts = list instanceof PDFDict && list.lookup(PDFName.of("Font"));
      const font = fonts instanceof PDFDict && fonts.lookup(PDFName.of(resource));
      if (!(font instanceof PDFDict)) continue;
      return textOf(lib, font.lookup(PDFName.of("BaseFont"))) ?? "";
    }
    return "";
  };

  const standardFonts = new Map<string, PDFFont>();
  /**
   * The font every viewer has that comes closest to the one named `name`. The
   * file's own often lacks letters, and pdf-lib can't draw with it.
   */
  const similarFont = (name: string): PDFFont => {
    const { StandardFonts } = lib;
    const isBold = /bold|black|heavy/i.test(name) ? 1 : 0;
    const isItalic = /italic|oblique/i.test(name) ? 2 : 0;
    const family = /cour|mono|consol|typewriter/i.test(name)
      ? [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique]
      : /times|roman|georgia|garamond|minion|cambria|palatino|bookman|(?<!sans.?)serif/i.test(name)
        ? [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic]
        : [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique];
    const similar = family[isBold + isItalic];
    let font = standardFonts.get(similar);
    if (!font) {
      font = countingFont(doc.embedStandardFont(similar));
      standardFonts.set(similar, font);
    }
    return font;
  };

  /**
   * What the preview shows in a visible part of a field, and how. Each part
   * can have entries of its own; others come from the field, its parents or
   * the form.
   */
  const partOf = (field: PDFField, widget: PDFWidgetAnnotation, form: PDFDict) => {
    const { dict } = widget;
    const isText = field instanceof lib.PDFTextField;
    const isList = field instanceof lib.PDFOptionList;
    const entry = (key: string) =>
      inheritedEntry(lib, dict, key) ?? inheritedEntry(lib, field.acroField.dict, key);
    const listOf = (value: unknown) => {
      if (!(value instanceof PDFArray)) return [value];
      spend(value.size());
      return value.asArray().map((_, i) => value.lookup(i));
    };
    const flags = entry("Ff");
    const isCombo = flags instanceof PDFNumber && (flags.asNumber() & COMBO) !== 0;
    if (!isText && isCombo === isList) throw new Error("A list box and a combo box in one");

    const stored = isText ? undefined : entry("Opt");
    const options = (stored instanceof PDFArray ? listOf(stored) : []).map((option) => {
      const isPair = option instanceof PDFArray;
      const code = decode(isPair ? option.lookup(0) : option) ?? "";
      return { code, label: decode(isPair ? option.lookup(1) : null) ?? code };
    });
    const labels = new Map(options.map(({ code, label }) => [code, label] as const).reverse());

    // The XML of a form, even without a value, counts more than the default.
    const value = entry("V") ?? (xfaFields.has(dict) ? undefined : entry("DV"));
    // Options chosen by number count more than the value, but only here.
    const numbers = dict.lookup(PDFName.of("I"));
    const isByNumber = !isText && numbers instanceof PDFArray && numbers.size() > 0;
    const values = listOf(isByNumber ? numbers : value)
      .map((one) =>
        isByNumber ? one instanceof PDFNumber && options[one.asNumber()]?.code : decode(one)
      )
      .filter((text) => typeof text === "string")
      .map((text) => {
        spend(text.length);
        const code = isList ? text : text.trimEnd();
        return labels.get(code) || code;
      });
    const look = decode(entry("DA")) ?? decode(form.lookup(PDFName.of("DA"))) ?? "";
    spend(look.length * DECODING_WORK);
    const style = parseStyle(look);
    return {
      widget,
      values: isText && value instanceof PDFArray ? [] : values, // damaged
      labels: options.map(({ label }) => label),
      style,
      fontName: fontNameOf(dict, style.font, form),
      entries: { Ff: flags, MaxLen: entry("MaxLen"), Q: entry("Q") ?? form.lookup(PDFName.of("Q")) },
    };
  };

  /**
   * Text for a field with one cell per letter. pdf-lib starts in the first cell
   * whatever the alignment says, and fails if there are more letters than
   * cells. The preview cuts those off at the edge of the field.
   */
  const fitCells = (text: string, cells: number, alignment: unknown) => {
    spend(cells);
    const free = cells - text.length;
    const Q = alignment instanceof PDFNumber ? alignment.asNumber() : 0;
    const start = Q === 1 ? Math.floor(free / 2) : Q === 2 ? free : 0;
    return (start > 0 ? " ".repeat(start) + text : text.slice(-start)).slice(0, cells);
  };

  /** Get a part ready for pdf-lib, which takes what to draw from the field. */
  const prepare = (
    field: PDFField,
    { widget, values, labels, style, fontName, entries }: ReturnType<typeof partOf>,
    font: PDFFont
  ) => {
    const { dict } = field.acroField;
    const isList = field instanceof lib.PDFOptionList;
    for (const [key, value] of Object.entries(entries)) {
      if (value) dict.set(PDFName.of(key), value);
      else dict.delete(PDFName.of(key));
    }
    if (isList) field.disableSorting(); // as in the preview
    const toStored = (texts: string[]) =>
      doc.context.obj(texts.map((text) => PDFHexString.fromText(text)));
    let text = values.join("\n");
    const allText = isList ? [text, ...labels].join("\n") : text;
    spend(allText.length);
    // "4" is a tick in ZapfDingbats, but we only have fonts with letters.
    if (!fontSupports(font, allText) || (allText && SIGNS.test(fontName))) {
      throw new Error("The font lacks letters");
    }

    // pdf-lib leaves borders of the usual width out, and makes room for
    // borders without a colour, which nobody sees.
    const look = widget.getAppearanceCharacteristics();
    const border = look?.getBorderColor()?.length ? borderWidth(lib, widget.dict) : 0;
    widget.dict.set(PDFName.of("BS"), doc.context.obj({ W: border }));

    let { size } = style;
    if (field instanceof lib.PDFTextField && !field.isMultiline()) {
      text = text.replace(/[\r\n]+/g, ""); // or pdf-lib puts a space there
      if (field.isCombed()) text = fitCells(text, field.getMaxLength() ?? 0, entries.Q);
    }
    if (isList || (field instanceof lib.PDFTextField && field.isMultiline())) {
      const { width, height } = lib.adjustDimsForRotation(
        widget.getRectangle(), lib.reduceRotation((look?.getRotation() ?? 0) % 360 + 360)
      );
      const inset = 2 * (border + 1); // the same room as in pdf-lib
      const broken = breakLines(
        font, isList ? labels.join("\n") : text,
        { width: width - inset, height: height - inset }, size,
        { breaksWords: !isList, spend }
      );
      size = broken.size;
      if (isList) {
        spend((broken.lines.length * values.length) / 10); // to find the chosen ones
        dict.set(PDFName.of("Opt"), toStored(broken.lines));
      } else text = broken.lines.join("\n");
    }
    dict.set(V, field instanceof lib.PDFTextField ? PDFHexString.fromText(text) : toStored(values));
    // pdf-lib searches styles in a way that can take minutes for odd ones, so
    // it only gets to see clean ones.
    widget.setDefaultAppearance(`${style.color} /Helv ${size} Tf`);
  };

  try {
    adoptOrphans(lib, doc);
    findLostXfaValues(lib, doc, spend); // before `getForm`, which removes the XML
  } catch {
    // Damaged form or pages
  }
  try {
    if (!needsAppearances(lib, doc)) return;
    countFields(doc.catalog.lookup(PDFName.of("AcroForm"), PDFDict).lookup(PDFName.of("Fields")));
    const form = doc.getForm();
    const seen = new Set<PDFDict>(); // files can list a field twice
    for (const field of form.getFields()) {
      const { acroField } = field;
      const { dict } = acroField;
      if (seen.has(dict)) continue;
      seen.add(dict);
      const isText = field instanceof lib.PDFTextField;
      const isList = field instanceof lib.PDFOptionList;
      if (!isText && !isList && !(field instanceof lib.PDFDropdown)) continue;
      const value = dict.get(V, true);
      try {
        spend(PART_WORK * (acroField.Kids()?.size() ?? 1));
        const widgets = acroField.getWidgets();
        // Never write a password out in readable letters.
        const isPassword = (part: { dict: PDFDict }) => fieldFlags(lib, part.dict) & PASSWORD;
        if (isText && [acroField, ...widgets].some(isPassword)) continue;
        // All before the first is drawn, which changes the field.
        const parts = widgets.map((widget) => partOf(field, widget, form.acroForm.dict));
        acroField.setDefaultAppearance("0 g /Helv 0 Tf");
        const look = isText
          ? lib.defaultTextFieldAppearanceProvider
          : isList ? lib.defaultOptionListAppearanceProvider : lib.defaultDropdownAppearanceProvider;
        const font = similarFont(parts[0]?.fontName ?? "");
        let next = 0;
        // All three kinds work the same way, but have types of their own.
        (field as PDFTextField).updateAppearances(font, (own, widget) => {
          prepare(field, parts[next++], font);
          return (look as typeof lib.defaultTextFieldAppearanceProvider)(own, widget, font);
        });
        for (const { widget, values } of parts) {
          // A choice in a list box can end up scrolled out of view or without
          // its highlight, so those are drawn but still reported.
          if (isList ? values.every((text) => !text) : values.length < 2) drawnFields.add(widget.dict);
        }
      } catch {
        // Damaged, or too much work
      } finally {
        // `flattenPage` needs the value it had.
        if (value) dict.set(V, value);
        else dict.delete(V);
      }
    }
    // The font is only written into the document on flush.
    await doc.flush();
  } catch {
    return; // damaged form, or too much work
  }
}

/**
 * Draw the annotations of `page` into its content, and give a page without
 * any content an empty stream (`embedPdf` rejects the whole document
 * otherwise). Damaged annotations are skipped; they must not cost the user
 * the export.
 */
export function flattenPage(
  lib: PdfLib,
  doc: PDFDocument,
  page: PDFPage
): boolean {
  const { PDFArray, PDFName, PDFNumber, PDFStream } = lib;
  const { context } = doc;
  const { node } = page;
  if (flattenedNodes.has(node)) return true;
  flattenedNodes.add(node);

  // Pages may share their content list and resources, and pdf-lib edits both
  // in place. Give this page its own, or its annotations would also show up
  // on (and be copied with) every page after it.
  const ownContents = context.obj([]);
  const rawContents = node.get(PDFName.of("Contents"));
  const contents = context.lookup(rawContents);
  if (contents instanceof PDFArray) {
    for (const item of contents.asArray()) ownContents.push(item);
  } else if (contents instanceof PDFStream) {
    ownContents.push(
      rawContents instanceof lib.PDFRef ? rawContents : context.register(contents)
    );
  }
  if (ownContents.size() === 0) {
    ownContents.push(context.register(context.stream("")));
  }
  node.set(PDFName.of("Contents"), ownContents);

  const numbers = (value: unknown, length: number): number[] | null => {
    if (!(value instanceof PDFArray) || value.size() !== length) return null;
    const out = value
      .asArray()
      .map((item) => context.lookup(item))
      .map((n) => (n instanceof PDFNumber ? n.asNumber() : NaN));
    return out.every(Number.isFinite) ? out : null;
  };

  const inherited = (annotation: PDFDict, key: string) =>
    inheritedEntry(lib, annotation, key);

  /** The looks stored for each state of a checkbox or radio button. */
  const stateLooks = (annotation: PDFDict) => {
    const appearances = annotation.lookup(PDFName.of("AP"));
    if (!(appearances instanceof lib.PDFDict)) return null;
    const looks = appearances.lookup(PDFName.of("N"));
    return looks instanceof lib.PDFDict ? looks : null;
  };

  /**
   * Whether this is a checkbox or radio button. Like in pdf.js, a radio button
   * counts only with looks for its states.
   */
  const isTickBox = (annotation: PDFDict) => {
    const flags = fieldFlags(lib, annotation);
    return (
      annotation.lookup(PDFName.of("Subtype")) === PDFName.of("Widget") &&
      inherited(annotation, "FT") === PDFName.of("Btn") &&
      (flags & PUSH_BUTTON) === 0 &&
      ((flags & RADIO) === 0 || stateLooks(annotation) !== null)
    );
  };

  const viewerDrawsFields = needsAppearances(lib, doc);
  const OFF = PDFName.of("Off");

  /**
   * Whether `state` belongs to a button of `group`. The answer is remembered,
   * because all buttons of a group ask the same, and there can be thousands.
   */
  const namesButton = (group: PDFDict, state: PDFName) => {
    const known = namedButtons.get(group);
    if (known?.state === state) return known.isFound;
    const kids = group.lookup(PDFName.of("Kids"));
    const isFound =
      kids instanceof PDFArray &&
      kids.asArray().some((kid) => {
        const button = context.lookup(kid);
        return button instanceof lib.PDFDict && !!stateLooks(button)?.has(state);
      });
    namedButtons.set(group, { state, isFound });
    return isFound;
  };

  /**
   * What the form stores as value if this button is ticked, in case that isn't
   * the name of its state. One entry of a list on the field, in the order of
   * the buttons.
   */
  const optionOf = (annotation: PDFDict): PDFName | undefined => {
    const options = inherited(annotation, "Opt");
    if (!(options instanceof PDFArray)) return undefined;
    const group = annotation.lookup(PDFName.of("Parent"));
    const kids = group instanceof lib.PDFDict ? group.lookup(PDFName.of("Kids")) : undefined;
    let index = options.size() === 1 ? 0 : -1;
    if (kids instanceof PDFArray) {
      let places = placesInGroup.get(kids);
      if (!places) {
        places = new Map(kids.asArray().map((kid, i) => [context.lookup(kid), i]));
        placesInGroup.set(kids, places);
      }
      index = places.get(annotation) ?? -1;
    }
    if (index < 0 || index >= options.size()) return undefined;
    const text = textOf(lib, options.lookup(index));
    return text === null ? undefined : PDFName.of(text);
  };

  /**
   * State of a checkbox or radio button. Files may store it on the button,
   * as the field's value, or as both that disagree. Same choice as pdf.js:
   * the button's own state, except that a radio group's value wins if the
   * viewer draws the fields or the button has no look for its own state.
   */
  const buttonState = (annotation: PDFDict) => {
    const own = annotation.lookup(PDFName.of("AS"));
    const flags = fieldFlags(lib, annotation);
    const isRadio = (flags & RADIO) !== 0 && (flags & PUSH_BUTTON) === 0;
    const looks = stateLooks(annotation);
    const group = annotation.lookup(PDFName.of("Parent"));
    // Like in the preview, the value of a radio group counts more than one
    // stored on its button.
    const chosen =
      isRadio && group instanceof lib.PDFDict ? group.lookup(PDFName.of("V")) : undefined;
    const stored =
      chosen instanceof PDFName
        ? chosen
        : (inherited(annotation, "V") ?? inherited(annotation, "DV"));
    let value =
      stored instanceof lib.PDFString || stored instanceof lib.PDFHexString
        ? PDFName.of(textOf(lib, stored) ?? "")
        : stored;
    const tick = looks?.keys().find((state) => state !== OFF);
    if (tick && value instanceof PDFName && !looks?.has(value)) {
      if (optionOf(annotation) === value) value = tick;
    }
    const ownIsShown =
      own instanceof PDFName &&
      !(isRadio && looks && (viewerDrawsFields || !looks.has(own)));
    if (ownIsShown) return own;

    if (isRadio && looks && value instanceof PDFName && !looks.has(value)) {
      if (group instanceof lib.PDFDict && namesButton(group, value)) return OFF;
      // The value names no button at all, so only the own state is of use.
      return own instanceof PDFName ? own : OFF;
    }
    if (value instanceof PDFName) return value;
    return own instanceof PDFName ? own : OFF;
  };

  /** The default look for text of an annotation, which the form can have for all. */
  const defaultStyle = (annotation: PDFDict) => {
    const form = doc.catalog.lookup(PDFName.of("AcroForm"));
    const look =
      textOf(lib, inherited(annotation, "DA")) ??
      (form instanceof lib.PDFDict ? textOf(lib, form.lookup(PDFName.of("DA"))) : null);
    return parseStyle(look ?? "");
  };

  /** What the preview draws for a marking without a stored look. */
  const drawnMarking = (annotation: PDFDict) => {
    const subtype = annotation.lookup(PDFName.of("Subtype"));
    const kind = subtype instanceof PDFName ? (textOf(lib, subtype) ?? "") : "";
    if (!DRAWN_MARKINGS.has(kind)) return null;
    return markingLook(lib, doc, annotation, kind, () => ({
      ...defaultStyle(annotation),
      content: textOf(lib, annotation.lookup(PDFName.of("Contents")), MAX_TEXT) ?? "",
    }));
  };

  /** The appearance stream shown on screen, following the current state. */
  const normalAppearance = (annotation: PDFDict) => {
    const appearances = annotation.lookup(PDFName.of("AP"));
    if (!(appearances instanceof lib.PDFDict)) return null;
    let entry = appearances.get(PDFName.of("N"));
    const states = context.lookup(entry);
    if (states instanceof lib.PDFDict && !(states instanceof PDFStream)) {
      // Checkboxes and radio buttons: one appearance per state.
      entry = states.get(buttonState(annotation));
    }
    const stream = context.lookup(entry);
    if (!(stream instanceof PDFStream)) return null;
    const ref: PDFRef =
      entry instanceof lib.PDFRef ? entry : context.register(stream);
    return { ref, stream, dict: stream.dict };
  };

  /**
   * The box or circle, with its tick, that the preview draws for a checkbox or
   * radio button without a look. An empty one only if the viewer draws the
   * fields or no tick is stored either.
   */
  const drawnButton = (annotation: PDFDict) => {
    if (!isTickBox(annotation)) return null;
    const looks = stateLooks(annotation);
    const isRadio = (fieldFlags(lib, annotation) & RADIO) !== 0;
    const state = buttonState(annotation);
    const states = looks?.keys().filter((name) => name !== OFF) ?? [];
    const isTicked =
      state !== OFF && (states.includes(state) || (states.length === 0 && !isRadio));
    const hasTick = states.some((name) => looks?.lookup(name) instanceof PDFStream);
    if (hasTick && !isTicked && !viewerDrawsFields) return null;

    const style = annotation.lookup(PDFName.of("MK"));
    const caption = style instanceof lib.PDFDict ? textOf(lib, style.lookup(PDFName.of("CA"))) : null;
    const usual = isRadio ? "l" : "3"; // a dot or a tick, as letters of its font
    const sign = caption && signWidth(lib, caption[0]) ? caption[0] : usual;
    // Another sign than a dot comes with a square.
    const isRound = isRadio && sign === "l";
    if (!isTicked) return boxLook(lib, doc, annotation, isRound);
    return boxLook(lib, doc, annotation, isRound, { sign, ...defaultStyle(annotation) });
  };

  /** The page's names for layers; set by `ownResources`. */
  let layerNames = context.obj({});

  /** Copy the shared dictionaries that new drawings and layers are added to. */
  const ownResources = () => {
    const shared = context.lookup(
      node.getInheritableAttribute(PDFName.of("Resources"))
    );
    const own =
      shared instanceof lib.PDFDict ? shared.clone(context) : context.obj({});
    const xObjects = own.lookup(PDFName.of("XObject"));
    own.set(
      PDFName.of("XObject"),
      xObjects instanceof lib.PDFDict ? xObjects.clone(context) : context.obj({})
    );
    const properties = own.lookup(PDFName.of("Properties"));
    layerNames =
      properties instanceof lib.PDFDict
        ? properties.clone(context)
        : context.obj({});
    own.set(PDFName.of("Properties"), layerNames);
    node.set(PDFName.of("Resources"), own);
  };

  /** Draw `content` on the layer the annotation is on, if it is on one. */
  const onLayer = (annotation: PDFDict, content: string) => {
    const layer = annotation.get(PDFName.of("OC"));
    if (!layer) return content;
    const name = layerNames.uniqueKey("FlatLayer");
    layerNames.set(name, layer);
    return `/OC ${name} BDC ${content} EMC`;
  };

  /**
   * Text and choice fields that the preview draws itself and we did not: "lost"
   * if there is something to see, else "empty". A stored look doesn't help, it
   * may show a value that was changed or deleted.
   */
  const undrawnField = (annotation: PDFDict): "lost" | "empty" | null => {
    if (lostFields.has(annotation)) return "lost";
    if (!viewerDrawsFields || drawnFields.has(annotation)) return null;
    const type = inherited(annotation, "FT");
    const isChoice = type === PDFName.of("Ch");
    if (!isChoice && type !== PDFName.of("Tx")) return null;
    const flags = fieldFlags(lib, annotation);
    if (!isChoice && flags & PASSWORD) return null; // the preview doesn't draw it either
    // A list box shows all options, a combo box the one chosen by number.
    const items =
      flags & COMBO ? annotation.lookup(PDFName.of("I")) : inherited(annotation, "Opt");
    if (isChoice && items instanceof PDFArray && items.size() > 0) return "lost";
    const value =
      inherited(annotation, "V") ??
      (xfaFields.has(annotation) ? undefined : inherited(annotation, "DV"));
    if (value instanceof PDFArray) return value.size() > 0 ? "lost" : "empty";
    if (value === undefined || value === lib.PDFNull) return "empty";
    const isText = value instanceof lib.PDFString || value instanceof lib.PDFHexString;
    // Empty text can still have a mark for its encoding.
    const isEmpty = isText && value.asString().length <= 8 && textOf(lib, value)?.trim() === "";
    return isEmpty ? "empty" : "lost";
  };

  let complete = true;
  const operators: string[] = [];
  const annotations = node.lookup(PDFName.of("Annots"));
  if (annotations instanceof PDFArray) {
    const end = performance.now() + MAX_TIME - (timeUsed.get(doc) ?? 0);
    // Form fields last, above everything else, like in the preview.
    const isField = (item: PDFObject) => {
      const annotation = context.lookup(item);
      return (
        annotation instanceof lib.PDFDict &&
        annotation.lookup(PDFName.of("Subtype")) === PDFName.of("Widget")
      );
    };
    const [others, fields] = [false, true].map((wanted) =>
      annotations.asArray().filter((item) => isField(item) === wanted)
    );
    for (const item of [...others, ...fields]) {
      if (performance.now() > end) {
        complete = false;
        break;
      }
      try {
        const annotation = context.lookup(item);
        if (!(annotation instanceof lib.PDFDict)) continue;
        const flags = annotation.lookup(PDFName.of("F"));
        const subtype = annotation.lookup(PDFName.of("Subtype"));
        if (subtype === PDFName.of("Popup")) continue;
        // The preview hides the text behind a bar code.
        const isBarCode =
          annotation.has(PDFName.of("PMD")) && inherited(annotation, "FT") === PDFName.of("Tx");
        if (isBarCode) continue;
        const isKnown = subtype instanceof PDFName && KNOWN.has(textOf(lib, subtype) ?? "");
        const notShown = HIDDEN | NO_VIEW | (isKnown ? 0 : INVISIBLE);
        if (flags instanceof PDFNumber && flags.asNumber() & notShown) continue;
        const stored = normalAppearance(annotation);
        const marking = stored ? null : drawnMarking(annotation);
        const isUnclear =
          subtype === PDFName.of("Widget") && countParents(lib, annotation) > MAX_PARENTS;
        const undrawn = undrawnField(annotation);
        if (isUnclear || undrawn === "lost") complete = false;
        const appearance =
          undrawn === "empty" || (!stored && outlinedFields.has(annotation))
            ? boxLook(lib, doc, annotation, false)
            : (stored ?? marking ?? drawnButton(annotation));
        // A marking can reach beyond its rectangle.
        const rect = marking?.box ?? numbers(annotation.lookup(PDFName.of("Rect")), 4);
        if (!appearance || !rect) continue;
        const to = transformBox(rect, [1, 0, 0, 1, 0, 0]);
        if (!to.width || !to.height) continue; // nothing to see, like most signatures
        // Same as in the preview if it is missing.
        const ownBox = numbers(appearance.dict.lookup(PDFName.of("BBox")), 4);
        const box = ownBox ?? [0, 0, to.width, to.height];
        const matrix = (numbers(appearance.dict.lookup(PDFName.of("Matrix")), 6) ??
          [1, 0, 0, 1, 0, 0]) as Matrix;

        // PDF 32000-1, 12.5.5: fit the transformed appearance box onto the
        // annotation's rectangle. The stream applies its own Matrix.
        const from = transformBox(box, matrix);
        const isEmpty = !from.width || !from.height;
        const sx = isEmpty ? 1 : to.width / from.width;
        const sy = isEmpty ? 1 : to.height / from.height;
        const cm = isEmpty
          ? [1, 0, 0, 1, to.x, to.y]
          : [sx, 0, 0, sy, to.x - from.x * sx, to.y - from.y * sy];

        // Some files leave this out, but drawing the stream requires it.
        appearance.dict.set(PDFName.of("Subtype"), PDFName.of("Form"));
        addMissingFonts(lib, doc, appearance.stream, isTickBox(annotation));
        // Without a list of its own, viewers would look in the one of the page.
        if (!appearance.dict.has(PDFName.of("Resources"))) {
          appearance.dict.set(PDFName.of("Resources"), context.obj({}));
        }
        if (operators.length === 0) ownResources();
        let { ref } = appearance;
        let clip = "";
        if (isEmpty || !ownBox) {
          // An empty box would hide everything. The preview cuts the drawing
          // off at the edge of the annotation instead.
          const copy = appearance.stream.clone(context);
          const far = 1e5;
          copy.dict.set(PDFName.of("BBox"), context.obj(isEmpty ? [-far, -far, far, far] : box));
          ref = context.register(copy);
          clip = `${[to.x, to.y, to.width, to.height].map((n) => n.toFixed(5)).join(" ")} re W n `;
        }
        const name = node.newXObject("FlatAnnotation", ref);
        const content = `q ${clip}${cm.map((n) => n.toFixed(5)).join(" ")} cm ${name} Do Q`;
        operators.push(onLayer(annotation, content));
      } catch {
        complete = false;
      }
    }
    timeUsed.set(doc, MAX_TIME - (end - performance.now()));
  }
  if (operators.length === 0) return complete;

  // Isolate the original content, which may leave a changed coordinate system
  // behind, and open more than it closes. The opposite is gone, see `dropStrays`.
  const joined = joinContents(lib, node);
  const summary = joined && summaryOf(lib, joined);
  // The page becomes a picture then, with the annotations.
  if (summary?.isDamaged) {
    throw new Error("Annotations can't be put behind damaged content");
  }
  const { openSaves, openMarks } = summary ?? { openSaves: 0, openMarks: 0 };
  const before = context.register(context.stream("q\n"));
  const after = context.register(
    context.stream(
      `\n${"EMC\n".repeat(openMarks)}${"Q\n".repeat(1 + openSaves)}${operators.join("\n")}\n`
    )
  );
  node.wrapContentStreams(before, after);
  return complete;
}
