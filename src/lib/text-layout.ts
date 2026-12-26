/**
 * Keeps text that was typed on a page the same in the editor (DOM), on the
 * thumbnail (canvas) and in the download (PDF). Each of them treats tabs, long
 * lines and the height of a line in its own way, so the text is stored in a
 * form that leaves nothing to decide: `cleanText` and `wrapText`.
 */

import {
  ANNOTATION_FONT_FAMILY,
  TEXT_BASELINE_RATIO,
  TEXT_LINE_HEIGHT,
} from "./annotations";

/** Text as it is stored: letters, spaces and "\n", nothing else. */
export function cleanText(text: string): string {
  return (
    text
      .normalize()
      .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n")
      .replace(/\t/g, "    ")
      // Shown as nothing, a box or "?", depending on the program.
      .replace(/[\u0000-\u0009\u000e-\u001f\u007f-\u009f]/g, "")
  );
}

/** Letters as people count them, so that no emoji or accent is torn apart. */
function lettersOf(text: string): string[] {
  if (typeof Intl.Segmenter !== "function") return Array.from(text);
  return Array.from(new Intl.Segmenter().segment(text), (s) => s.segment);
}

/** Scripts without spaces, where a line may end after every character. */
const CJK = "\\u3000-\\u30ff\\u3400-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef";
/** Spaces, one such character, or a word, which may end with a hyphen. */
const PARTS = new RegExp(`\\s+|[${CJK}]|[^\\s${CJK}-]*-+|[^\\s${CJK}-]+`, "g");

/**
 * Break the lines wider than `maxWidth` where a text box does: between words,
 * or inside a word that is longer than a line.
 */
export function wrapText(
  text: string,
  maxWidth: number,
  measure: (text: string) => number
): string {
  const fits = (line: string) => measure(line.trimEnd()) <= maxWidth;
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    if (fits(paragraph)) {
      lines.push(paragraph);
      continue;
    }
    let line = "";
    for (const part of paragraph.match(PARTS) ?? []) {
      if (fits(line + part)) {
        line += part;
        continue;
      }
      if (line.trim()) lines.push(line.trimEnd());
      line = "";
      if (fits(part)) {
        line = part;
        continue;
      }
      for (const letter of lettersOf(part)) {
        if (line && !fits(line + letter)) {
          lines.push(line);
          line = "";
        }
        line += letter;
      }
    }
    if (line.trim()) lines.push(line.trimEnd());
  }
  return lines.join("\n");
}

let measuring: CanvasRenderingContext2D | null | undefined;
function measuringContext(fontPx: number): CanvasRenderingContext2D | null {
  if (measuring === undefined) {
    measuring = document.createElement("canvas").getContext("2d");
  }
  if (!measuring) return null;
  measuring.font = `${fontPx}px ${ANNOTATION_FONT_FAMILY}`;
  measuring.fontKerning = "none";
  return measuring;
}

/** Width in px. 0 if it can't be measured, so that nothing is broken then. */
export function textWidth(line: string, fontPx: number): number {
  return measuringContext(fontPx)?.measureText(line).width ?? 0;
}

/**
 * How far (em) the browser has to move text down to have it on the baseline
 * of the canvas and the PDF. It depends on the font: about 0 for Helvetica,
 * less than 0 for Arial and Roboto.
 */
export function domTextShift(): number {
  const metrics = measuringContext(100)?.measureText("x");
  const ascent = metrics?.fontBoundingBoxAscent;
  if (!metrics || !ascent) return 0;
  const free = TEXT_LINE_HEIGHT - (ascent + metrics.fontBoundingBoxDescent) / 100;
  const shift = TEXT_BASELINE_RATIO - (free / 2 + ascent / 100);
  return Math.abs(shift) < 0.01 ? 0 : shift;
}
