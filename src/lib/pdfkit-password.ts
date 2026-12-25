/**
 * The form in which Apple's PDFKit (Preview, Safari) looks for a password.
 *
 * PDFKit goes through the text by UTF-16 unit and adds, for each one, the
 * whole visible character around it in NFKD. So an emoji of two units goes in
 * twice, and "\u00e9" becomes "e" plus an accent. A file that has only the
 * typed text therefore never opens there.
 *
 * Nothing documents this, and it looks like a mistake in PDFKit. It was
 * measured on macOS 27.0.1 and 27.3, by opening protected files and by reading
 * what PDFKit hands to Core Graphics for some 21,000 characters and for words
 * in 40 scripts. `Intl.Segmenter` splits some of them differently, and not
 * alike in all browsers, so the pattern below does it.
 *
 * If Apple mends it, so that each character goes in once: letters of one unit,
 * with or without accents, are never repeated and stay as they are. Emoji
 * alone or with plain letters open through the typed text, which the file has
 * as well. Files with an emoji or a joined letter next to an accented one, such
 * as "\u{1f600}\u00e9", would stop opening in PDFKit only; it would then look
 * for a form that is neither the typed nor the repeated one.
 *
 * It also means that PDFKit opens a file protected with "\u{1f600}\u{1f600}", by
 * whatever program, when only "\u{1f600}" is typed.
 */

/** Accents and other signs on the character before, skin tones, flag tags. */
const MARK =
  "[\\p{M}\\uff9e\\uff9f\\u{1f3fb}-\\u{1f3ff}\\u{e0020}-\\u{e007f}]";

/** Signs that join the letter after them too, as in Hindi or Burmese. */
const JOINER =
  "[\\u094d\\u09cd\\u0a4d\\u0acd\\u0b4d\\u0c4d\\u0ccd\\u0d3b\\u0d3c\\u0d4d" +
  "\\u0dca\\u0e3a\\u0eba\\u0f84\\u1039\\u103a\\u1714\\u1715\\u1734\\u17d2" +
  "\\u1a60\\u1b44\\u1baa\\u1bab\\u1bf2\\u1bf3\\u2d7f\\ua806\\ua82c\\ua8c4" +
  "\\ua953\\ua9c0\\uaaf6\\uabed]";

/** Korean letters that form a syllable: first, middle, last. */
const FIRST = "[\\u1100-\\u115f\\ua960-\\ua97c]";
const MIDDLE = "[\\u1160-\\u11a7\\ud7b0-\\ud7c6]";
const LAST = "[\\u11a8-\\u11ff\\ud7cb-\\ud7fb]";

const VISIBLE_CHARACTER = new RegExp(
  [
    "\\r\\n",
    // Country flags, then other emoji, also joined ones such as families.
    "\\p{RI}\\p{RI}",
    `\\p{Extended_Pictographic}${MARK}*(?:\\u200d\\p{Extended_Pictographic}${MARK}*)*`,
    `${FIRST}*(?:[\\uac00-\\ud7a3]|${MIDDLE})${MIDDLE}*${LAST}*${MARK}*`,
    `${FIRST}+${MARK}*`,
    `${LAST}+${MARK}*`,
    // Tamil joins only in these two.
    `(?:\\u0b95\\u0bcd\\u0bb7|\\u0bb8\\u0bcd\\u0bb0(?=\\u0bc0))${MARK}*`,
    // An invisible joiner may stand before a sign (Bengali, Marathi) or after
    // the last one (Malayalam).
    `\\p{L}(?:${JOINER}+(?:\\u200d?\\p{L}|\\u200d)|${MARK}|\\u200d(?=\\p{M}))*`,
    `[^]${MARK}*`,
  ].join("|"),
  "gu"
);

/** Characters PDFKit leaves out. */
const LEFT_OUT = /^[\u00ad\u1806\u200b\u200c\u2060\ufeff]$/;

/** Signs without the character they belong to, and other hidden ones. */
const STARTS_INCOMPLETE = /^(?:[\p{M}\u200d\uff9e\uff9f]|[\u{1f3fb}-\u{1f3ff}])/u;
const UNCLEAR =
  /^[\0\u00ad\u1680\u1806\u200b-\u200d\u2060\ufeff]|\u034f|\p{Cs}/u;

/**
 * What PDFKit looks for when `password` is typed. Undefined if that is not
 * known because of stray invisible or incomplete characters. Jumbled old Korean
 * letters and Apple's private characters can still come out wrong.
 */
export function pdfKitForm(password: string): string | undefined {
  if (STARTS_INCOMPLETE.test(password)) return undefined;
  let form = "";
  let previous = "";
  for (const character of password.match(VISIBLE_CHARACTER) ?? []) {
    if (LEFT_OUT.test(character)) {
      // Known between letters, where Persian and others need it.
      if (previous && !/^[\p{L}\p{N}]/u.test(previous)) return undefined;
      continue;
    }
    if (UNCLEAR.test(character)) return undefined;
    form += character
      .normalize("NFKD")
      .repeat(character === "\r\n" ? 1 : character.length);
    previous = character;
  }
  // Nothing left would mean a file that opens without a password.
  return form || undefined;
}
