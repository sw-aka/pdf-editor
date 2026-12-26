import type { PDFFont } from "@cantoo/pdf-lib";

type Box = { width: number; height: number };

/** The sizes pdf-lib tries if a field leaves the size open. */
const SMALLEST = 4;
const LARGEST = 500;

/** The largest size at which `paragraphs` fit into `box`, found like pdf-lib does. */
function fittingSize(
  font: PDFFont,
  paragraphs: string[],
  box: Box,
  spend: (work: number) => void
): number {
  const widths = paragraphs.map((text) => {
    const words = text.split(" ");
    return words.map((word, i) =>
      font.widthOfTextAtSize(i < words.length - 1 ? `${word} ` : word, 1)
    );
  });
  for (let size = SMALLEST; size < LARGEST; size++) {
    let lines = 0;
    for (const words of widths) {
      lines++;
      spend(words.length / 100); // adding is fast compared to measuring
      let room = box.width;
      for (const word of words) {
        const width = word * size;
        room -= width;
        if (room > 0) continue;
        lines += Math.max(1, Math.floor(width / box.width));
        room = box.width - width;
      }
    }
    if (font.heightAtSize(size) * 1.2 * lines > box.height) return size - 1;
  }
  return LARGEST;
}

/**
 * Break the text of a form field into lines that fit into `box`. A `size` of 0
 * means as large as fits.
 *
 * pdf-lib can do this as well, with the same result, but measures the rest of
 * the paragraph again and again: a page of text takes seconds. It also puts all
 * that follows a word longer than a line, such as a web address, into a single
 * line that leaves the field. Here such words are broken, as in the preview,
 * or get a line of their own without `breaksWords`.
 *
 * `spend` is told about work besides measuring, in letters measured.
 */
export function breakLines(
  font: PDFFont,
  text: string,
  box: Box,
  size: number,
  {
    breaksWords = true,
    spend = () => {},
  }: { breaksWords?: boolean; spend?: (work: number) => void } = {}
): { lines: string[]; size: number } {
  const paragraphs = text.replace(/\t/g, "    ").split(/\r\n?|\n/);
  const usedSize = size || fittingSize(font, paragraphs, box, spend);
  const lines: string[] = [];
  let line = "";
  let lineWidth = 0;

  /** Width that `part` adds to the line. The distance of two letters varies. */
  const addedWidth = (part: string) => {
    const last = line.slice(-1);
    return (
      font.widthOfTextAtSize(last + part, usedSize) -
      (last ? font.widthOfTextAtSize(last, usedSize) : 0)
    );
  };
  const endLine = () => {
    lines.push(line);
    line = "";
    lineWidth = 0;
  };
  /** Add `part` if it fits. */
  const add = (part: string) => {
    const width = addedWidth(part);
    if (lineWidth + width >= box.width) return false;
    line += part;
    lineWidth += width;
    return true;
  };

  for (const paragraph of paragraphs) {
    let isFirstLine = true;
    // Words, each with the space in front of it.
    for (const word of paragraph.match(/^\S+|\s\S*/g) ?? []) {
      if (add(isFirstLine || line ? word : word.trimStart())) continue;
      if (line) endLine();
      isFirstLine = false;
      if (add(word.trimStart())) continue;
      if (!breaksWords) {
        line = word.trimStart();
        lineWidth = Infinity;
        continue;
      }
      for (const letter of word.trimStart()) {
        if (add(letter)) continue;
        if (line) endLine();
        if (!add(letter)) lines.push(letter); // wider than the field
      }
    }
    endLine();
  }
  return { lines, size: usedSize };
}
