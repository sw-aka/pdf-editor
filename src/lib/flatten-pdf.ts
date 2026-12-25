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
  PDFDict,
  PDFDocument,
  PDFField,
  PDFPage,
  PDFRef,
} from "@cantoo/pdf-lib";
import { fontSupports } from "./pdf-text";

type PdfLib = typeof import("@cantoo/pdf-lib");

/** Annotation flags (PDF 32000-1, table 165) that mean "not on screen". */
const INVISIBLE = 1 << 0; // applies to everything except form fields
const HIDDEN = 1 << 1;
const NO_VIEW = 1 << 5;
/** Text field flag (table 228). */
const PASSWORD = 1 << 13;
/** Button flags (table 226). */
const RADIO = 1 << 15;
const PUSH_BUTTON = 1 << 16;

/**
 * Annotations pdf.js draws in the preview even when the file stores no
 * appearance for them. We can't draw those, so they are reported.
 */
const DRAWN_WITHOUT_APPEARANCE = new Set(
  (
    "FreeText Line Square Circle PolyLine Polygon Ink Highlight Underline " +
    "Squiggly StrikeOut"
  ).split(" ")
);

/** Pages already flattened; a file can list the same page object twice. */
const flattenedNodes = new WeakSet<PDFDict>();

/** Form fields `updateFormAppearances` drew with their current value. */
const drawnFields = new WeakSet<PDFDict>();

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
  const media = edges(page.getMediaBox());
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

/** Whether the file asks the viewer to draw its text and choice fields. */
function needsAppearances(lib: PdfLib, doc: PDFDocument): boolean {
  const acroForm = doc.catalog.lookup(lib.PDFName.of("AcroForm"));
  if (!(acroForm instanceof lib.PDFDict)) return false;
  const flag = acroForm.lookup(lib.PDFName.of("NeedAppearances"));
  return flag instanceof lib.PDFBool && flag.asBoolean();
}

/**
 * Draw the current values of text and choice fields. Some tools only store a
 * field's value and set `NeedAppearances`, asking the viewer to draw it.
 * pdf.js does so in the preview, ignoring any stored appearance; without that
 * flag it shows the stored one, and so do we.
 *
 * Fields that can't be drawn are left alone. `flattenPage` then reports them,
 * if they are visible on a page it handles.
 */
export async function updateFormAppearances(lib: PdfLib, doc: PDFDocument) {
  const V = lib.PDFName.of("V");

  /**
   * Store the text people see as the field's value, because that is what
   * pdf-lib draws: the default if there is no value, labels instead of a
   * choice's internal codes, and accents as single letters.
   */
  const storeVisibleValue = (field: PDFField): string => {
    const { acroField } = field;
    if (!acroField.getInheritableAttribute(V)) {
      const initial = acroField.getInheritableAttribute(lib.PDFName.of("DV"));
      if (initial) acroField.dict.set(V, initial);
    }
    if (field instanceof lib.PDFTextField) {
      const text = (field.getText() ?? "").normalize();
      if (text) acroField.dict.set(V, lib.PDFHexString.fromText(text));
      return text;
    }
    if (!(field instanceof lib.PDFDropdown || field instanceof lib.PDFOptionList)) {
      return "";
    }
    const options = field.acroField.getOptions().map(({ value, display }) => ({
      code: value.decodeText(),
      label: (display ?? value).decodeText().normalize(),
    }));
    const selected = field.acroField.getValues().map((value) => {
      const code = value.decodeText();
      return options.find((o) => o.code === code)?.label ?? code.normalize();
    });
    if (selected.length > 0) {
      const labels = selected.map((label) => lib.PDFHexString.fromText(label));
      acroField.dict.set(V, labels.length > 1 ? doc.context.obj(labels) : labels[0]);
    }
    if (field instanceof lib.PDFDropdown) return selected.join("\n");
    // A list box shows all its options.
    acroField.dict.set(
      lib.PDFName.of("Opt"),
      doc.context.obj(options.map((o) => lib.PDFHexString.fromText(o.label)))
    );
    return [...selected, ...options.map((o) => o.label)].join("\n");
  };

  try {
    if (!needsAppearances(lib, doc)) return;
    const form = doc.getForm();
    const font = form.getDefaultFont();
    for (const field of form.getFields()) {
      try {
        const isText = field instanceof lib.PDFTextField;
        const isChoice =
          field instanceof lib.PDFDropdown || field instanceof lib.PDFOptionList;
        if (!isText && !isChoice) continue;
        // Never write a password out in readable letters.
        if (isText && field.isPassword()) continue;
        if (!fontSupports(font, storeVisibleValue(field))) continue;
        field.defaultUpdateAppearances(font);
        // A choice in a list box can end up scrolled out of view or without
        // its highlight, so those are drawn but still reported.
        if (
          field instanceof lib.PDFOptionList &&
          field.getSelected().length > 0
        ) {
          continue;
        }
        for (const { dict } of field.acroField.getWidgets()) {
          drawnFields.add(dict);
        }
      } catch {
        continue; // damaged field
      }
    }
    // The font is only written into the document on flush.
    await doc.flush();
  } catch {
    return; // damaged form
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

  /** Look up a field entry, which may be stored on a parent field. */
  const inherited = (annotation: PDFDict, key: string) => {
    let dict: unknown = annotation;
    for (let depth = 0; dict instanceof lib.PDFDict && depth < 16; depth++) {
      const value = dict.lookup(PDFName.of(key));
      if (value) return value;
      dict = dict.lookup(PDFName.of("Parent"));
    }
    return undefined;
  };

  /** The looks stored for each state of a checkbox or radio button. */
  const stateLooks = (annotation: PDFDict) => {
    const appearances = annotation.lookup(PDFName.of("AP"));
    if (!(appearances instanceof lib.PDFDict)) return null;
    const looks = appearances.lookup(PDFName.of("N"));
    return looks instanceof lib.PDFDict ? looks : null;
  };

  const viewerDrawsFields = needsAppearances(lib, doc);
  const OFF = PDFName.of("Off");

  /**
   * State of a checkbox or radio button. Files may store it on the button,
   * as the field's value, or as both that disagree. Same choice as pdf.js:
   * the button's own state, except that a radio group's value wins if the
   * viewer draws the fields or the button has no look for its own state.
   */
  const buttonState = (annotation: PDFDict) => {
    const own = annotation.lookup(PDFName.of("AS"));
    const stored = inherited(annotation, "V");
    const value =
      stored instanceof lib.PDFString || stored instanceof lib.PDFHexString
        ? PDFName.of(stored.decodeText())
        : stored;
    const flags = inherited(annotation, "Ff");
    const bits = flags instanceof PDFNumber ? flags.asNumber() : 0;
    const isRadio = (bits & RADIO) !== 0 && (bits & PUSH_BUTTON) === 0;
    const looks = stateLooks(annotation);
    const ownIsShown =
      own instanceof PDFName &&
      !(isRadio && looks && (viewerDrawsFields || !looks.has(own)));
    if (ownIsShown) return own;

    if (isRadio && looks && value instanceof PDFName && !looks.has(value)) {
      const group = annotation.lookup(PDFName.of("Parent"));
      const kids =
        group instanceof lib.PDFDict ? group.lookup(PDFName.of("Kids")) : null;
      const isAnotherButton =
        kids instanceof PDFArray &&
        kids.asArray().some((kid) => {
          const button = context.lookup(kid);
          return button instanceof lib.PDFDict && stateLooks(button)?.has(value);
        });
      if (isAnotherButton) return OFF;
      // The value names no button at all, so only the own state is of use.
      return own instanceof PDFName ? own : OFF;
    }
    if (value instanceof PDFName) return value;
    return own instanceof PDFName ? own : OFF;
  };

  /**
   * Whether the preview shows this annotation although we found no
   * appearance to draw: a marking, or a ticked box without a stored tick.
   */
  const isLost = (annotation: PDFDict) => {
    const subtype = annotation.lookup(PDFName.of("Subtype"));
    if (!(subtype instanceof PDFName)) return false;
    if (DRAWN_WITHOUT_APPEARANCE.has(subtype.decodeText())) return true;
    if (inherited(annotation, "FT") !== PDFName.of("Btn")) return false;
    const state = buttonState(annotation);
    if (state === OFF) return false;
    // A state found only in the field's value may belong to another button.
    return (
      !stateLooks(annotation) || annotation.lookup(PDFName.of("AS")) === state
    );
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
    return { ref, dict: stream.dict };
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
   * Whether the preview draws this field's value itself, and we could not.
   * A stored look may be blank or out of date, so having one doesn't help.
   */
  const isOutdatedField = (annotation: PDFDict) => {
    if (!viewerDrawsFields || drawnFields.has(annotation)) return false;
    const type = inherited(annotation, "FT");
    if (type !== PDFName.of("Tx") && type !== PDFName.of("Ch")) return false;
    const flags = inherited(annotation, "Ff");
    const isPassword =
      type === PDFName.of("Tx") &&
      flags instanceof PDFNumber &&
      (flags.asNumber() & PASSWORD) !== 0;
    if (isPassword) return false; // the preview doesn't show it either
    const value = inherited(annotation, "V") ?? inherited(annotation, "DV");
    return value instanceof lib.PDFString || value instanceof lib.PDFHexString
      ? value.decodeText() !== ""
      : value !== undefined;
  };

  let complete = true;
  const operators: string[] = [];
  const annotations = node.lookup(PDFName.of("Annots"));
  if (annotations instanceof PDFArray) {
    for (const item of annotations.asArray()) {
      try {
        const annotation = context.lookup(item);
        if (!(annotation instanceof lib.PDFDict)) continue;
        const flags = annotation.lookup(PDFName.of("F"));
        const subtype = annotation.lookup(PDFName.of("Subtype"));
        if (subtype === PDFName.of("Popup")) continue;
        const notShown =
          subtype === PDFName.of("Widget")
            ? HIDDEN | NO_VIEW
            : INVISIBLE | HIDDEN | NO_VIEW;
        if (flags instanceof PDFNumber && flags.asNumber() & notShown) continue;
        const appearance = normalAppearance(annotation);
        if (isOutdatedField(annotation) || (!appearance && isLost(annotation))) {
          complete = false;
        }
        const rect = numbers(annotation.lookup(PDFName.of("Rect")), 4);
        if (!appearance || !rect) continue;
        const box = numbers(appearance.dict.lookup(PDFName.of("BBox")), 4);
        if (!box) {
          complete = false;
          continue;
        }
        const matrix = (numbers(appearance.dict.lookup(PDFName.of("Matrix")), 6) ??
          [1, 0, 0, 1, 0, 0]) as Matrix;

        // PDF 32000-1, 12.5.5: fit the transformed appearance box onto the
        // annotation's rectangle. The stream applies its own Matrix.
        const from = transformBox(box, matrix);
        const to = transformBox(rect, [1, 0, 0, 1, 0, 0]);
        if (!from.width || !from.height) continue;
        const sx = to.width / from.width;
        const sy = to.height / from.height;
        const cm = [sx, 0, 0, sy, to.x - from.x * sx, to.y - from.y * sy];

        // Some files leave this out, but drawing the stream requires it.
        appearance.dict.set(PDFName.of("Subtype"), PDFName.of("Form"));
        if (operators.length === 0) ownResources();
        const name = node.newXObject("FlatAnnotation", appearance.ref);
        const content = `q ${cm.map((n) => n.toFixed(5)).join(" ")} cm ${name} Do Q`;
        operators.push(onLayer(annotation, content));
      } catch {
        complete = false;
      }
    }
  }
  if (operators.length === 0) return complete;

  // Isolate the original content, which may leave a changed coordinate
  // system behind.
  const before = context.register(context.stream("q\n"));
  const after = context.register(context.stream(`\nQ\n${operators.join("\n")}\n`));
  node.wrapContentStreams(before, after);
  return complete;
}
