/**
 * Looks for markings (highlights, lines, shapes, notes on the page) that a PDF
 * stores without one. Viewers draw these themselves, each a bit differently; we
 * draw what pdf.js shows in the preview, including what it leaves out: line
 * endings, dashes and the last side of a polygon. See the annotation classes in
 * its worker, `_setDefaultAppearance` and `FakeUnicodeFont`.
 */

import type { PDFDict, PDFDocument } from "@cantoo/pdf-lib";
import { drawableText } from "./pdf-text";

type PdfLib = typeof import("@cantoo/pdf-lib");
/** Left, bottom, right, top. */
type Box = [number, number, number, number];

/** Kinds of annotations pdf.js draws without a stored look. */
export const DRAWN_MARKINGS = new Set(
  (
    "FreeText Line Square Circle PolyLine Polygon Ink Highlight Underline " +
    "Squiggly StrikeOut"
  ).split(" ")
);

/**
 * Numbers read and points drawn for all markings of a file. Far more than any
 * honest file has; the rest is reported instead of drawn.
 */
const MAX_POINTS = 1_000_000;
const pointsUsed = new WeakMap<PDFDocument, number>();

const BLACK = [0, 0, 0];
const YELLOW = [1, 1, 0];

/** Numbers as PDF text, never with an exponent. */
const num = (...values: number[]) =>
  values.map((n) => String(+Math.min(1e9, Math.max(-1e9, n)).toFixed(4))).join(" ");

const around = (points: number[][], extra: number): Box => {
  const box: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    box[0] = Math.min(box[0], x - extra);
    box[1] = Math.min(box[1], y - extra);
    box[2] = Math.max(box[2], x + extra);
    box[3] = Math.max(box[3], y + extra);
  }
  return box;
};

const pairs = (list: number[]) =>
  Array.from({ length: Math.floor(list.length / 2) }, (_, i) => [list[2 * i], list[2 * i + 1]]);

/**
 * The look of `marking` and the part of the page it covers, or null if the
 * preview shows nothing. `textOf` tells what a `FreeText` says and how. Throws if it
 * can't be drawn although there is something to see.
 */
export function markingLook(
  lib: PdfLib,
  doc: PDFDocument,
  marking: PDFDict,
  kind: string,
  textOf: () => { content: string; size: number; color: string }
) {
  const { PDFArray, PDFDict, PDFName, PDFNumber } = lib;
  const { context } = doc;
  const entry = (key: string, dict = marking) => dict.lookup(PDFName.of(key));

  const spend = (points: number) => {
    const used = (pointsUsed.get(doc) ?? 0) + points;
    if (used > MAX_POINTS) throw new Error("Too many points");
    pointsUsed.set(doc, used);
  };
  /** Entries of a list, `NaN` for those that are no numbers; null if it is no list. */
  const read = (value: unknown) => {
    if (!(value instanceof PDFArray)) return null;
    spend(1 + value.size());
    return value.asArray().map((item) => {
      const n = context.lookup(item);
      return n instanceof PDFNumber ? n.asNumber() : NaN;
    });
  };
  const numbers = (value: unknown) => {
    const list = read(value);
    return list?.every(Number.isFinite) ? list : null;
  };
  /** Red, green and blue, or the four of CMYK. An empty list means no colour. */
  const colorOf = (value: unknown, missing: number[] | null) => {
    const parts = value instanceof PDFArray && value.size() <= 4 ? read(value) : null;
    if (!parts || parts.length === 2) return missing;
    const [gray, ...others] = parts.map((n) => Math.min(1, Math.max(0, n || 0)));
    if (gray === undefined) return null;
    return others.length ? [gray, ...others] : [gray, gray, gray];
  };

  const corners = numbers(entry("Rect"));
  const [x1, y1, x2, y2] = corners?.length === 4 ? corners : [0, 0, 0, 0];
  let rect: Box = around([[x1, y1], [x2, y2]], 0);
  const [width, height] = [rect[2] - rect[0], rect[3] - rect[1]];
  const alpha = entry("CA");
  const opacity =
    alpha instanceof PDFNumber && alpha.asNumber() >= 0 && alpha.asNumber() <= 1
      ? alpha.asNumber()
      : 1;
  const finish = (operators: string[], box: Box, extra = {}) => {
    const isMultiplied = kind === "Highlight";
    const state = { CA: opacity, ca: opacity, ...(isMultiplied && { BM: "Multiply" }) };
    const { Resources, ...entries } = { Resources: {}, BBox: box, ...extra };
    const stream = context.stream(["/GS0 gs", ...operators].join("\n"), {
      Type: "XObject", Subtype: "Form", ...entries,
      Resources: { ExtGState: { GS0: state }, ...Resources },
    } as never);
    return { ref: context.register(stream), stream, dict: stream.dict, box };
  };

  if (kind === "FreeText") {
    const text = textOf();
    const content = drawableText(text.content).replace(/\t/g, " ");
    if (!content.trim() || !width || !height) return null;
    spend(content.length);
    const font = lib.StandardFontEmbedder.for(
      lib.StandardFonts.Helvetica as unknown as Parameters<typeof lib.StandardFontEmbedder.for>[0]
    );
    const letters = new Set(font.encoding.supportedCodePoints);
    const lines = content.split(/\r\n?|\n/);
    if (lines.some((line) => Array.from(line).some((c) => !letters.has(c.codePointAt(0)!)))) {
      throw new Error("The font lacks letters");
    }
    const style = entry("MK");
    const angle = style instanceof PDFDict ? entry("R", style) : entry("Rotate");
    const turn = angle instanceof PDFNumber ? ((angle.asNumber() % 360) + 360) % 360 : 0;
    const [w, h] = turn === 90 || turn === 270 ? [height, width] : [width, height];
    const size = text.size || 10;
    // Text that is too large shrinks, but its lines stay as far apart.
    const longest = lines.reduce((max, line) => Math.max(max, font.widthOfTextAtSize(line, size)), 0);
    const scale = Math.min(1, w / longest, h / (1.35 * size * lines.length));
    const operators = [`BT ${text.color} /Helv ${num(size * scale)} Tf`];
    lines.forEach((line, i) => {
      const y = h + 0.35 * size - 1.35 * size * (i + 1);
      if (y > -size) operators.push(`1 0 0 1 0 ${num(y)} Tm ${font.encodeText(line)} Tj`);
    });
    const Matrix = {
      90: [0, 1, -1, 0, w, 0],
      180: [-1, 0, 0, -1, w, h],
      270: [0, -1, 1, 0, 0, h],
    }[turn];
    const Helv = { Type: "Font", Subtype: "Type1", BaseFont: "Helvetica", Encoding: "WinAnsiEncoding" };
    return finish([...operators, "ET"], rect, {
      BBox: [0, 0, w, h], Resources: { Font: { Helv } }, ...(Matrix && { Matrix }),
    });
  }

  // Replies can belong to a group, which has the colour of the first.
  const first = entry("RT") === PDFName.of("Group") ? entry("IRT") : undefined;
  const leader = first instanceof PDFDict && first.has(PDFName.of("C")) ? first : marking;
  const color = colorOf(entry("C", leader), BLACK);
  const fill = kind === "Highlight" ? (color ?? YELLOW) : colorOf(entry("IC"), null);
  const paint = (parts: number[], isLine: boolean) => {
    const operator = parts.length === 4 ? "k" : "rg";
    return `${num(...parts)} ${isLine ? operator.toUpperCase() : operator}`;
  };
  const line = color ?? BLACK;
  const operators = [paint(line, true), ...(fill ? [paint(fill, false)] : [])];

  if (/^(Highlight|Underline|Squiggly|StrikeOut)$/.test(kind)) {
    const quads = numbers(entry("QuadPoints"));
    if (!quads?.length || quads.length % 8) return null;
    if (kind !== "Highlight") operators.push(`${kind === "Underline" ? 0.571 : 1} w`);
    const boxes: number[][] = [];
    for (let i = 0; i < quads.length; i += 8) {
      const [left, bottom, right, top] = around(pairs(quads.slice(i, i + 8)), 0);
      const stroke = (y: number) => `${num(left, y)} m ${num(right, y)} l S`;
      const wave = (top - bottom) / 6;
      if (kind === "Highlight") {
        operators.push(`${num(left, bottom, right - left, top - bottom)} re f`);
      } else if (kind === "Underline") operators.push(stroke(bottom + 1.3));
      else if (kind === "StrikeOut") operators.push(stroke((bottom + top) / 2));
      else {
        const steps = Math.max(1, Math.ceil((right - left) / 2));
        spend(steps);
        operators.push(`${num(left, bottom + wave)} m`);
        for (let step = 1; step <= steps; step++) {
          operators.push(`${num(left + 2 * step, bottom + (step % 2 ? 0 : wave))} l`);
        }
        operators.push("S");
      }
      const isWave = kind === "Squiggly";
      boxes.push([left, isWave ? bottom - 2 * wave : bottom], [right, isWave ? bottom + 2 * wave : top]);
    }
    return finish(operators, around(boxes, 0));
  }

  const borderWidth = () => {
    const limited = (value: unknown, dashes: unknown) => {
      const pattern = read(dashes) ?? [];
      const isDamaged = pattern.length > 0 && !(pattern.every((n) => n >= 0) && pattern.some((n) => n > 0));
      if (value instanceof PDFName || isDamaged) return 0;
      const wanted = value instanceof PDFNumber ? value.asNumber() : 1;
      const half = Math.min(width, height) / 2;
      return !(wanted >= 0) || (half > 0 && wanted > half) ? 1 : wanted;
    };
    const style = entry("BS");
    if (marking.has(PDFName.of("BS"))) {
      const type = style instanceof PDFDict && (entry("Type", style) ?? PDFName.of("Border"));
      if (type !== PDFName.of("Border")) return 1;
      return limited(entry("W", style as PDFDict), entry("D", style as PDFDict));
    }
    const border = entry("Border");
    if (!(border instanceof PDFArray)) return 0;
    if (border.size() < 3) return border.size() && 1;
    return limited(border.lookup(2), border.size() === 4 ? border.lookup(3) : undefined);
  };
  const border = borderWidth();

  if (kind === "Square" || kind === "Circle") {
    if (!border && !fill) return null;
    const [w, h] = [width - border, height - border];
    const [x, y] = [rect[0] + border / 2, rect[1] + border / 2];
    operators.push(`${num(border)} w`);
    if (kind === "Square") operators.push(`${num(x, y, w, h)} re`);
    else {
      const at = (...points: number[]) =>
        num(...points.map((n, i) => (i % 2 ? y + (h * (1 + n)) / 2 : x + (w * (1 + n)) / 2)));
      const c = (4 / 3) * Math.tan(Math.PI / 8);
      operators.push(
        `${at(0, -1)} m ${at(c, -1, 1, -c, 1, 0)} c ${at(1, c, c, 1, 0, 1)} c`,
        `${at(-c, 1, -1, c, -1, 0)} c ${at(-1, -c, -c, -1, 0, -1)} c h`
      );
    }
    return finish([...operators, fill ? "B" : "S"], rect);
  }

  const thickness = border || 1;
  let strokes: number[][][] = [];
  let end = "S";
  if (kind === "Line") {
    const ends = numbers(entry("L"));
    if (ends?.length !== 4) return null;
    strokes = [pairs(ends)];
  } else if (kind === "Ink") {
    const lists = entry("InkList");
    if (!(lists instanceof PDFArray)) return null;
    spend(lists.size());
    strokes = lists.asArray().map((_, i) =>
      // A damaged point counts as 0, 0.
      pairs(read(lists.lookup(i)) ?? []).map((point) => (point.every(Number.isFinite) ? point : [0, 0]))
    );
  } else {
    strokes = [pairs(numbers(entry("Vertices")) ?? [])];
    const isSame = fill?.every((n, i) => Math.round(255 * n) === Math.round(255 * line[i]));
    if (fill) end = !color || isSame ? "f" : "B";
  }
  const drawn = around(strokes.flat(), 2 * thickness);
  if (drawn[0] > drawn[2]) return null; // no points
  const isApart =
    rect[0] > drawn[2] || rect[2] < drawn[0] || rect[1] > drawn[3] || rect[3] < drawn[1];
  if (isApart) rect = drawn;
  if (kind === "Line") rect = around(pairs(rect), thickness);
  operators.push(`${num(thickness)} w`);
  for (const points of strokes) {
    if (points.length === 0) continue;
    operators.push(points.map((point, i) => `${num(...point)} ${i ? "l" : "m"}`).join("\n"), end);
  }
  return finish(operators, rect);
}
