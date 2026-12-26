import type { PDFFont } from "@cantoo/pdf-lib";

/**
 * `text` as it has to be drawn with a PDF font. Letters with a separate accent
 * become one letter. Characters that browsers don't show, common in text
 * copied from websites, are left out: a PDF would show soft hyphens.
 * Marks for the writing direction stay, although nobody sees them either: they
 * change the order of what follows.
 */
export function drawableText(text: string): string {
  return text.normalize().replace(/[\u00ad\u200b\u2060\ufeff]/g, "");
}

/**
 * Whether `font` has every character of `text`. Ask before drawing: pdf-lib
 * doesn't throw for a missing character, it silently prints "?" instead.
 * Pass text through `drawableText` first, and draw the result: letters with a
 * separate accent (common in text from macOS) are missing from every font.
 * Line breaks and tabs count as supported: pdf-lib lays them out itself.
 */
export function fontSupports(font: PDFFont, text: string): boolean {
  const supported = new Set(font.getCharacterSet());
  return Array.from(text.replace(/[\r\n\t]/g, "")).every((char) =>
    supported.has(char.codePointAt(0)!)
  );
}
