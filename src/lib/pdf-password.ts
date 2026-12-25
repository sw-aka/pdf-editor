/**
 * Password protection for PDFs, working around two gaps in `@cantoo/pdf-lib`
 * (checked against 2.11.1; `pdf-password.test.ts` covers both):
 *
 *  - Writing: `PDFDocument.encrypt` only encrypts streams, although it
 *    declares that strings are encrypted too. Titles, links and form values
 *    stay readable in the file, and readers then "decrypt" those plain bytes,
 *    which blanks the title and ruins the colours of palette images.
 *  - Reading: a decrypted `(literal)` string is stored without escaping its
 *    parentheses and backslashes, so saving it again can damage the file.
 *
 * pdf-lib is passed in because it is only ever loaded with a dynamic import.
 */

import type * as PdfLib from "@cantoo/pdf-lib";

type PdfLibModule = typeof PdfLib;

/** The part of pdf-lib's parser that `parseString` below relies on. */
type DecryptingParser = {
  context: PdfLib.PDFContext;
  cryptoFactory?: {
    /** How strings and streams are encrypted, if the file says so. */
    strf?: PdfLib.PDFName;
    stmf?: PdfLib.PDFName;
    createCipherTransform(
      objectNumber: number,
      generationNumber: number
    ): { decryptBytes(data: Uint8Array): Uint8Array };
  };
};

/** The bytes a PDF string stands for, with its escapes resolved. */
function stringBytes(
  { PDFString }: PdfLibModule,
  value: PdfLib.PDFString | PdfLib.PDFHexString
): Uint8Array {
  if (!(value instanceof PDFString)) return value.asBytes();
  // An escaped line break is dropped, but pdf-lib only drops half of a CRLF.
  const text = value
    .asString()
    .replace(/\\(\r\n|[\s\S])/g, (escape) =>
      escape === "\\\r\n" ? "\\\n" : escape
    );
  return PDFString.of(text).asBytes();
}

const patchedParsers = new WeakSet<object>();

/**
 * Files that protect strings in another way than streams. pdf-lib treats
 * both alike and gets the streams wrong.
 */
const mixedProtection = new WeakSet<PdfLib.PDFContext>();

/** Make pdf-lib keep decrypted strings as hex, which needs no escaping. */
function keepDecryptedStringsIntact(pdfLib: PdfLibModule) {
  const parser = pdfLib.PDFObjectParser.prototype as unknown as {
    parseString(this: DecryptingParser, ref?: PdfLib.PDFRef): PdfLib.PDFObject;
    parseDictOrStream(
      this: DecryptingParser,
      ref?: PdfLib.PDFRef
    ): PdfLib.PDFObject;
  };
  if (patchedParsers.has(parser)) return;
  patchedParsers.add(parser);
  const noteMixedProtection = ({ context, cryptoFactory }: DecryptingParser) => {
    if (cryptoFactory && cryptoFactory.strf !== cryptoFactory.stmf) {
      mixedProtection.add(context);
    }
  };
  const parseDictOrStream = parser.parseDictOrStream;
  parser.parseDictOrStream = function (ref) {
    noteMixedProtection(this);
    return parseDictOrStream.call(this, ref);
  };
  const parsePlain = parser.parseString;
  parser.parseString = function (ref) {
    // Without a ref, pdf-lib returns the string exactly as it is in the file.
    const value = parsePlain.call(this);
    if (!this.cryptoFactory || !ref) return value;
    noteMixedProtection(this);
    const cipher = this.cryptoFactory.createCipherTransform(
      ref.objectNumber,
      ref.generationNumber
    );
    return pdfLib.PDFHexString.fromBytes(
      cipher.decryptBytes(stringBytes(pdfLib, value as PdfLib.PDFString))
    );
  };
}

/**
 * Drop the original's compressed object lists. pdf-lib has already unpacked
 * them, but would save them again, and the old one still says that the file
 * is encrypted, so the copy could not be opened.
 */
function removeOldFileTables(pdfLib: PdfLibModule, context: PdfLib.PDFContext) {
  const { PDFInvalidObject, PDFName, PDFStream } = pdfLib;
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    let type: string | undefined;
    if (object instanceof PDFStream) {
      type = object.dict.get(PDFName.of("Type"))?.toString();
    } else if (object instanceof PDFInvalidObject) {
      // Trying to decrypt the table, which never is encrypted, garbled it.
      const raw = new Uint8Array(object.sizeInBytes());
      object.copyBytesInto(raw, 0);
      const start = new TextDecoder("latin1").decode(raw.subarray(0, 4096));
      type = /\/Type\s*(\/XRef|\/ObjStm)\b/.exec(start)?.[1];
    }
    if (type === "/XRef" || type === "/ObjStm") context.delete(ref);
  }
}

/** Return an unprotected copy of a PDF that opens with `password`. */
export async function removePdfPassword(
  pdfLib: PdfLibModule,
  bytes: Uint8Array,
  password: string
): Promise<Uint8Array> {
  keepDecryptedStringsIntact(pdfLib);
  const doc = await pdfLib.PDFDocument.load(bytes, { password });
  if (mixedProtection.has(doc.context)) {
    throw new Error(
      "This file is protected in an unusual way. Remove its password in another app first."
    );
  }
  removeOldFileTables(pdfLib, doc.context);
  return doc.save({ useObjectStreams: false });
}

/** Encrypt every string in the document; pdf-lib does the streams on save. */
async function encryptStrings(
  pdfLib: PdfLibModule,
  context: PdfLib.PDFContext,
  security: PdfLib.PDFSecurity
) {
  const {
    PDFArray,
    PDFDict,
    PDFHexString,
    PDFInvalidObject,
    PDFStream,
    PDFString,
  } = pdfLib;
  // An object can sit inside two others; encrypt what it holds only once.
  const seen = new Set<PdfLib.PDFObject>();

  let lastPause = performance.now();
  for (const [ref, root] of context.enumerateIndirectObjects()) {
    if (performance.now() - lastPause > 50) {
      await new Promise((resolve) => setTimeout(resolve)); // keep the page alive
      lastPause = performance.now();
    }
    // Readers need the encryption settings before they can decrypt anything.
    if (ref === context.trailerInfo.Encrypt) continue;

    const encrypt = security.getEncryptFn(
      ref.objectNumber,
      ref.generationNumber
    );
    /** The replacement for a string, or undefined for any other object. */
    const encrypted = (value: PdfLib.PDFObject) =>
      value instanceof PDFString || value instanceof PDFHexString
        ? PDFHexString.fromBytes(encrypt(stringBytes(pdfLib, value)))
        : undefined;

    const replacement = encrypted(root);
    if (replacement) {
      context.assign(ref, replacement);
      continue;
    }

    // A list instead of recursion: hostile files can nest very deeply.
    const pending: PdfLib.PDFObject[] = [root];
    for (let item = pending.pop(); item; item = pending.pop()) {
      if (item instanceof PDFInvalidObject) {
        // Copied to the file as it is, so its text would stay readable.
        throw new Error(
          "A damaged part of one of the files can't be password-protected. Download without a password, or remove that file's pages."
        );
      }
      const container = item instanceof PDFStream ? item.dict : item;
      if (seen.has(container)) continue;
      if (container instanceof PDFDict) {
        seen.add(container);
        for (const [key, value] of container.entries()) {
          const text = encrypted(value);
          if (text) container.set(key, text);
          else pending.push(value);
        }
      } else if (container instanceof PDFArray) {
        seen.add(container);
        for (let i = 0; i < container.size(); i++) {
          const value = container.get(i);
          const text = encrypted(value);
          if (text) container.set(i, text);
          else pending.push(value);
        }
      }
    }
  }
}

/**
 * Save `doc` so that it only opens with `password` (AES-256). The document
 * must not be used afterwards: its strings are encrypted in place.
 */
export async function savePdfWithPassword(
  pdfLib: PdfLibModule,
  doc: PdfLib.PDFDocument,
  password: string
): Promise<Uint8Array> {
  // Write out fonts, images and embedded pages now, so that saving adds
  // nothing after the strings are encrypted.
  await doc.flush();
  // One password for both roles: the app only asks for one.
  doc.encrypt({ userPassword: password, ownerPassword: password });
  const { security } = doc.context;
  if (!security) throw new Error("Could not password-protect the PDF.");
  await encryptStrings(pdfLib, doc.context, security);
  return doc.save({
    // Some readers (notably Adobe Acrobat) can't open encrypted object streams.
    useObjectStreams: false,
    addDefaultPage: false,
    updateFieldAppearances: false,
  });
}
