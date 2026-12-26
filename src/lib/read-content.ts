/**
 * Reads the drawing instructions of a PDF, to find out what they look up in the
 * lists of fonts and pictures. Splits them like pdf.js does. Pure, no pdf-lib.
 */

/**
 * A name with the list it is looked up in, such as `Font/F1`. The list is `*`
 * if that isn't certain. Escapes such as #2B are still in it.
 */
export type RawUse = string;

export type ContentSummary = {
  uses: Set<RawUse>;
  /** Codes of the letters shown; null if that isn't certain. */
  letters: Set<number> | null;
  /** How many `q` were never closed. */
  openSaves: number;
  /**
   * Where bytes are that viewers ignore, but only as long as nothing is put
   * around the page: a `Q` without a `q` in front of it, and a sign at the end.
   */
  strays: number[];
  /** How many `BDC` and `BMC` were never closed. */
  openMarks: number;
  /**
   * There are mistakes in it. Viewers may stop anywhere, or take what is put
   * behind it for the rest of a text or a list.
   */
  isDamaged: boolean;
};

/** The list in which an instruction looks up the name in front of it. */
const LIST_BY_OPERATOR = new Map([
  ["Do", "XObject"],
  ["Tf", "Font"],
  ["scn", "Pattern"],
  ["SCN", "Pattern"],
  ["sh", "Shading"],
  ["gs", "ExtGState"],
  ["cs", "ColorSpace"],
  ["CS", "ColorSpace"],
  ["BDC", "Properties"],
  ["DP", "Properties"],
]);

/** All instructions, by how many operands they take. */
const OPERATORS = new Map(
  [
    [0, "q Q h S s f F f* B B* b b* n W W* BT ET T* BI ID EMC BX EX"],
    [1, "w J j M ri i gs Tc Tw Tz TL Tr Ts Tj TJ ' CS cs G g sh EI Do MP BMC"],
    [2, "d m l Tf Td TD d0 DP BDC"],
    [3, "\" RG rg"],
    [4, "v y re K k"],
    [6, "cm c Tm d1"],
    [null, "SC SCN sc scn"], // any number
  ].flatMap(([count, names]) =>
    (names as string).split(" ").map((name) => [name, count as number | null] as const)
  )
);
const LONGEST_OPERATOR = 3;

const codes = (characters: string) => {
  const table = new Uint8Array(256);
  for (const c of characters) table[c.charCodeAt(0)] = 1;
  return table;
};
const WHITE_SPACE = codes("\0\t\n\f\r ");
/** White space and delimiters. */
const ENDS_WORD = codes("\0\t\n\f\r ()<>[]{}/%");
const STARTS_NUMBER = codes("0123456789+-.");
const HEX = codes("0123456789abcdefABCDEF");

/** How much behind a possible end of a picture pdf.js looks at. */
const PRINTABLE_AFTER_PICTURE = 15;
const READ_AFTER_PICTURE = 5 * PRINTABLE_AFTER_PICTURE;

/** The longest instruction at the start of `word`, as in "QBT"; or "". */
function operatorIn(word: string): string {
  let end = Math.min(word.length, LONGEST_OPERATOR);
  while (end > 0 && !OPERATORS.has(word.slice(0, end))) end--;
  return word.slice(0, end);
}

const TOKEN = /[\0\t\n\f\r ]+|%[^\r\n]*|([\d+.-]+|\/[^\0\t\n\f\r ()<>[\]{}/%]*|<[^<>]*>)|([^\0\t\n\f\r ()<>[\]{}/%]+)|[^]/y;

/** Whether an instruction with the right number of operands comes next. */
function startsWithInstruction(text: string): boolean {
  let count = 0;
  for (let at = 0; at < text.length; ) {
    TOKEN.lastIndex = at;
    const [all, operand, word] = TOKEN.exec(text)!;
    at += all.length;
    if (operand) count++;
    else if (word) {
      const value = /^(null|true|false)/.exec(word)?.[0];
      const name = value ?? operatorIn(word);
      if (!name) return false;
      at += name.length - word.length;
      if (value) {
        count++;
        continue;
      }
      const wanted = OPERATORS.get(name);
      if (wanted === null ? count <= 33 : count === wanted) return true;
      count = 0;
    } else if (all === "(") {
      for (let open = 1; open > 0 && at < text.length; at++) {
        if (text[at] === "\\") at++;
        else if (text[at] === "(") open++;
        else if (text[at] === ")") open--;
      }
      count++;
    } else if (/[^\0\t\n\f\r %]/.test(all[0])) return false; // a list, or damaged
  }
  return false;
}

/** Behind the `EI` that comes after the marker at the end of a picture. */
function skipEnd(bytes: Uint8Array, from: number): number {
  let state = 0;
  let i = from;
  for (; i < bytes.length && state < 3; i++) {
    if (state === 2) state = 3;
    else if (state === 1) state = bytes[i] === 0x49 ? 2 : 0;
    else if (bytes[i] === 0x45) state = 1;
  }
  return i;
}

/** The end of a JPEG that starts at `from`, or -1. */
function endOfJpeg(bytes: Uint8Array, from: number): number {
  for (let i = from; i < bytes.length; ) {
    if (bytes[i++] !== 0xff) continue;
    const marker = bytes[i++];
    if (marker === 0xff) i--;
    else if (marker === 0xd9) return i;
    else if (marker >= 0xc0 && marker <= 0xfe && !(marker >= 0xd0 && marker <= 0xd8)) {
      if (marker === 0xc8 || (marker > 0xef && marker < 0xfe)) continue;
      const size = bytes[i] * 256 + bytes[i + 1];
      if (size > 2) i += size;
    }
  }
  return -1;
}

/**
 * Where the instructions go on behind the pixels of a small picture, as in
 * `makeInlineImage` of pdf.js. The pixels can hold anything, even " EI ".
 * -1 if there is no end.
 */
function endOfPicture(bytes: Uint8Array, from: number, filter: string | null): number {
  let marker = -1;
  if (filter === "DCT" || filter === "DCTDecode") marker = endOfJpeg(bytes, from);
  else if (filter === "A85" || filter === "ASCII85Decode") {
    marker = bytes.indexOf(0x7e, from) + 1 || -1;
  } else if (filter === "AHx" || filter === "ASCIIHexDecode") {
    marker = bytes.indexOf(0x3e, from) + 1 || -1;
  }
  if (marker >= 0) return skipEnd(bytes, marker);

  let last = -1;
  let state = 0;
  for (let i = from; i < bytes.length; ) {
    const byte = bytes[i++];
    if (state === 0) state = byte === 0x45 ? 1 : 0;
    else if (state === 1) state = byte === 0x49 ? 2 : 0;
    else {
      state = 0;
      if (byte !== 0x20 && byte !== 0x0a && byte !== 0x0d) continue;
      last = i;
      if (i === bytes.length) return i;
      const next = bytes.subarray(i, i + PRINTABLE_AFTER_PICTURE);
      const isText = next.every(
        (b, k) =>
          (b === 0 && next[k + 1] !== 0) ||
          b === 0x0a ||
          b === 0x0d ||
          (b >= 0x20 && b <= 0x7f)
      );
      if (!isText) continue;
      const text = String.fromCharCode(...bytes.subarray(i, i + READ_AFTER_PICTURE));
      if (startsWithInstruction(text)) return i;
    }
  }
  if (last < 0 && state === 2) return bytes.length; // nothing follows
  return last;
}

/**
 * Every `/name` anywhere, even in texts and pictures, with the list its
 * surroundings suggest. For content that can't be split into instructions.
 */
function namesAnywhere(bytes: Uint8Array): Set<RawUse> {
  const uses = new Set<RawUse>();
  let i = 0;
  const readWord = () => {
    let word = "";
    for (; i < bytes.length && !ENDS_WORD[bytes[i]]; i++) {
      word += String.fromCharCode(bytes[i]);
    }
    return word;
  };
  for (i = bytes.indexOf(47); i !== -1; i = bytes.indexOf(47, i)) {
    i++;
    uses.add(`*/${readWord()}`);
  }
  return uses;
}

/** Summarize drawing instructions. Reads every byte about once. */
export function readContent(bytes: Uint8Array): ContentSummary {
  const uses = new Set<RawUse>();
  const letters = new Set<number>();
  const { length } = bytes;
  let isCertain = true;
  let isDamaged = false;
  /** Called where viewers may disagree on what the content says. */
  const doubt = () => {
    isCertain = false;
    isDamaged = true;
  };
  let i = 0;
  let depth = 0; // of lists and dictionaries
  let saves = 0;
  const strays: number[] = [];
  /** Where the last sign without a number is. */
  let loneSign = -1;
  /** The last three operands: a name without its slash, or null. */
  let operands: (string | null)[] = [];
  let operandCount = 0;
  /** Inside a small picture: the name in front, to find its colours. */
  let pictureKey: string | null | undefined;
  /** How the picture is packed, by the two names of that setting. */
  let filters: Record<string, string | null> = {};
  /** The next name is the first of a list of filters. */
  let filterList: string | null = null;
  let openMarks = 0;

  const operand = (value: string | null) => {
    if (depth > 0) {
      if (filterList) filters[filterList] = value;
      filterList = null;
      return;
    }
    if (pictureKey !== undefined) {
      if (pictureKey === "F" || pictureKey === "Filter") {
        filters[pictureKey] = value;
        if (value === null && bytes[i] === 0x5b) filterList = pictureKey;
        pictureKey = null;
      } else if (pictureKey === "CS" || pictureKey === "ColorSpace") {
        if (value !== null) uses.add(`ColorSpace/${value}`);
        pictureKey = null;
      } else pictureKey = pictureKey === null ? value : null;
      return;
    }
    operandCount++;
    operands.push(value);
    if (operands.length > 3) operands.shift();
  };

  const readString = () => {
    let open = 1;
    for (i++; i < length; i++) {
      let byte = bytes[i];
      if (byte === 0x29 && --open === 0) {
        i++;
        return;
      }
      if (byte === 0x28) open++;
      if (byte === 0x5c) {
        byte = bytes[++i];
        const octal = byte >= 0x30 && byte <= 0x37;
        if (octal) {
          let value = 0;
          let digits = 0;
          for (; digits < 3 && bytes[i] >= 0x30 && bytes[i] <= 0x37; digits++, i++) {
            value = value * 8 + bytes[i] - 0x30;
          }
          i--;
          byte = value & 255;
        } else {
          const escaped = "nrtbf".indexOf(String.fromCharCode(byte));
          if (escaped >= 0) byte = "\n\r\t\b\f".charCodeAt(escaped);
        }
      }
      if (byte !== undefined) letters.add(byte);
    }
    doubt(); // never ends
  };

  const readHexString = () => {
    let first = -1;
    for (i++; i < length && bytes[i] !== 0x3e; i++) {
      if (!HEX[bytes[i]]) {
        if (!WHITE_SPACE[bytes[i]]) doubt();
        continue;
      }
      const digit = parseInt(String.fromCharCode(bytes[i]), 16);
      if (first < 0) first = digit;
      else {
        letters.add(first * 16 + digit);
        first = -1;
      }
    }
    if (first >= 0) letters.add(first * 16);
    if (i >= length) doubt();
    i++;
  };

  const skipPicture = () => {
    isCertain = false; // viewers look for its end in different ways
    const filter = filters.F !== undefined ? filters.F : (filters.Filter ?? null);
    const name = filter?.replace(/#([\da-f]{2})/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
    const end = endOfPicture(bytes, i + 1, name ?? null);
    if (end < 0) isDamaged = true;
    i = end < 0 ? length : end;
  };

  const run = (operator: string, at: number) => {
    if (depth > 0) {
      // A list that never ends. Viewers disagree on what comes next.
      doubt();
      depth = 0;
    }
    // What is too much here belongs to a later instruction in pdf.js, but not in
    // every viewer.
    const wanted = OPERATORS.get(operator);
    if (wanted !== null && wanted !== operandCount) doubt();
    const name = operands.at(operator === "Tf" ? -2 : -1);
    const list = LIST_BY_OPERATOR.get(operator);
    if (list && typeof name === "string") uses.add(`${list}/${name}`);
    operands = [];
    operandCount = 0;
    if (operator === "q") saves++;
    else if (operator === "Q") {
      if (saves > 0) saves--;
      else strays.push(at);
    } else if (operator === "BDC" || operator === "BMC") openMarks++;
    else if (operator === "EMC") openMarks = Math.max(0, openMarks - 1);
    else if (operator === "BI") {
      pictureKey = null;
      filters = {};
    } else if (operator === "ID") {
      if (pictureKey === undefined) doubt(); // no picture starts here
      pictureKey = undefined;
      skipPicture();
    }
  };

  const readNumber = () => {
    const start = i;
    let digits = 0;
    let dots = 0;
    for (; i < length && STARTS_NUMBER[bytes[i]]; i++) {
      if (bytes[i] === 0x2e) dots++;
      else if (bytes[i] === 0x2b && i > start) doubt();
      else if (bytes[i] >= 0x30) digits++;
    }
    // pdf.js reads "1.5.5" and "1+5" as two numbers, and a sign with a number on
    // the next line as one.
    if (dots > 1) doubt();
    if (digits === 0 && dots === 0) {
      doubt();
      loneSign = start;
    }
    operand(null);
  };

  const readWord = () => {
    const start = i;
    while (i < length && !ENDS_WORD[bytes[i]]) i++;
    const word = String.fromCharCode(...bytes.subarray(start, Math.min(i, start + 20)));
    if (OPERATORS.has(word)) return run(word, start);
    const value = /^(null|true|false)/.exec(word)?.[0];
    if (value) {
      i = start + value.length;
      if (value !== "null") operand(null); // that is as if it wasn't there
      return;
    }
    const operator = operatorIn(word);
    if (!operator) {
      doubt(); // or a language we don't know
      operands = [];
      operandCount = 0;
      return;
    }
    i = start + operator.length;
    run(operator, start);
  };

  while (i < length) {
    const byte = bytes[i];
    if (WHITE_SPACE[byte]) i++;
    else if (STARTS_NUMBER[byte]) readNumber();
    else if (byte === 0x2f) {
      let name = "";
      for (i++; i < length && !ENDS_WORD[bytes[i]]; i++) {
        name += String.fromCharCode(bytes[i]);
      }
      operand(name);
    } else if (byte === 0x28) {
      readString();
      operand(null);
    } else if (byte === 0x3c && bytes[i + 1] !== 0x3c) {
      readHexString();
      operand(null);
    } else if (byte === 0x5b || byte === 0x3c) {
      operand(null);
      depth++;
      i += byte === 0x5b ? 1 : 2;
    } else if (byte === 0x5d || (byte === 0x3e && bytes[i + 1] === 0x3e)) {
      if (depth > 0) depth--;
      else doubt();
      i += byte === 0x5d ? 1 : 2;
    } else if (byte === 0x25) {
      while (i < length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
    } else if (byte === 0x29 || byte === 0x3e || byte === 0x7b || byte === 0x7d) {
      doubt();
      i++;
    } else readWord();
  }
  if (depth > 0) doubt();
  if (loneSign >= 0) {
    let end = length;
    while (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d) end--;
    let at = end;
    while (at > loneSign && STARTS_NUMBER[bytes[at - 1]]) at--;
    if (at === loneSign) for (; at < end; at++) strays.push(at);
  }

  if (!isCertain) {
    for (const use of namesAnywhere(bytes)) uses.add(use);
  }
  return {
    uses,
    letters: isCertain ? letters : null,
    openSaves: saves,
    strays,
    openMarks,
    isDamaged,
  };
}
