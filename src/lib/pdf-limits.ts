/**
 * Limits for pdf-lib, which has none of its own.
 *
 * A PDF of a few KB can unpack to gigabytes, repeat its pages without end or
 * keep the parser busy for hours, all in the browser tab the user works in.
 * With these limits pdf-lib fails instead, and the caller takes another way:
 * pages it can't read become pictures.
 *
 * pdf-lib is passed in because it may only be imported dynamically.
 */

import type { PDFDocument } from "@cantoo/pdf-lib";

type PdfLib = typeof import("@cantoo/pdf-lib");

/** Bytes of one unpacked stream. Drawing instructions rarely reach 10 MB. */
const MAX_UNPACKED = 128 * 1024 * 1024;
/** Milliseconds for reading a file, a lot for the largest on old phones. */
const MAX_PARSE_TIME = 60_000;
/** The same for looking for objects between rubbish. Good files have none. */
const MAX_SEARCH_TIME = 2000;

type Parser = {
  shouldWaitForTick: () => boolean;
  parseDocument(this: Parser): Promise<unknown>;
  matchIndirectObjectHeader(this: Parser): boolean;
};
type DecodeStream = { ensureBuffer(this: DecodeStream, requested: number): Uint8Array };

const limited = new WeakSet<PdfLib>();

/** Call before opening a file. Changes pdf-lib itself, once. */
export function limitPdfLib(lib: PdfLib) {
  if (limited.has(lib)) return;
  limited.add(lib);

  const parser = lib.PDFParser.prototype as unknown as Parser;
  const { parseDocument, matchIndirectObjectHeader } = parser;
  parser.parseDocument = function () {
    const end = performance.now() + MAX_PARSE_TIME;
    const { shouldWaitForTick } = this;
    this.shouldWaitForTick = () => {
      if (performance.now() > end) throw new Error("The file takes too long to read");
      return shouldWaitForTick();
    };
    return parseDocument.call(this);
  };
  // It tries every single byte and can read up to the end of the file each time.
  const searched = new WeakMap<Parser, number>();
  parser.matchIndirectObjectHeader = function () {
    const start = performance.now();
    if (matchIndirectObjectHeader.call(this)) return true;
    const total = (searched.get(this) ?? 0) + performance.now() - start;
    if (total > MAX_SEARCH_TIME) throw new Error("The file has too much rubbish in it");
    searched.set(this, total);
    return false;
  };

  // Where objects are, which pdf-lib reads but never uses. The table can claim
  // to have billions of entries.
  const tables = lib.PDFXRefStreamParser.prototype as unknown as { parseEntries(): unknown[] };
  tables.parseEntries = () => [];

  // The class all unpackers extend isn't exported. This makes one of them.
  const sample = lib.decodePDFRawStream(
    lib.PDFRawStream.of(
      lib.PDFContext.create().obj({ Filter: "ASCIIHexDecode" }), new Uint8Array()
    )
  );
  const unpacker = Object.getPrototypeOf(Object.getPrototypeOf(sample)) as DecodeStream;
  const { ensureBuffer } = unpacker;
  unpacker.ensureBuffer = function (requested) {
    if (requested > MAX_UNPACKED) throw new Error("A part of the file is too large to unpack");
    return ensureBuffer.call(this, requested);
  };
}

/**
 * Whether `doc` has exactly `expected` pages. pdf-lib's own count follows a
 * list that names itself, or the same pages again and again, without end.
 */
export function hasPageCount(lib: PdfLib, doc: PDFDocument, expected: number): boolean {
  const { PDFArray, PDFName, PDFPageLeaf, PDFPageTree } = lib;
  /** Lists of pages; files can nest them, but have few without pages. */
  let listsLeft = expected + 10_000;
  let count = 0;
  const pending: unknown[] = [doc.catalog.Pages()];
  while (pending.length > 0) {
    const item = pending.pop();
    if (item instanceof PDFPageLeaf && ++count > expected) return false;
    if (!(item instanceof PDFPageTree)) continue;
    const kids = item.lookup(PDFName.of("Kids"));
    if (--listsLeft < 0 || !(kids instanceof PDFArray)) return false;
    // One list can't have more entries than there are pages and empty lists.
    if (kids.size() > expected + 10_000) return false;
    for (let i = 0; i < kids.size(); i++) pending.push(kids.lookup(i));
  }
  return count === expected && doc.getPageCount() === expected;
}
