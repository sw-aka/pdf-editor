import type { PDFFont } from "@cantoo/pdf-lib";

/**
 * Whether `font` has every character of `text`. Ask before drawing: pdf-lib
 * doesn't throw for a missing character, it silently prints "?" instead.
 * Pass text through `normalize()` first, and draw the result: letters with a
 * separate accent (common in text from macOS) are missing from every font.
 * Line breaks and tabs count as supported: pdf-lib lays them out itself.
 */
export function fontSupports(font: PDFFont, text: string): boolean {
  const supported = new Set(font.getCharacterSet());
  return Array.from(text.replace(/[\r\n\t]/g, "")).every((char) =>
    supported.has(char.codePointAt(0)!)
  );
}
