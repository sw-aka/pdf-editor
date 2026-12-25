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
 * It also takes care of letters beyond ASCII, which programs store in
 * different ways (see `passwordForms`).
 *
 * pdf-lib is passed in because it is only ever loaded with a dynamic import.
 */

import type * as PdfLib from "@cantoo/pdf-lib";

import { pdfKitForm } from "./pdfkit-password";

type PdfLibModule = typeof PdfLib;

const CANNOT_UNLOCK =
  "This file is protected in an unusual way. Remove its password in another app first.";

/** Longest password a PDF can have, in UTF-8. */
const MAX_PASSWORD_BYTES = 127;

const TOO_LONG =
  "This password is too long for PDF readers. Please shorten it. Emoji, accents and some scripts take up more space than plain letters.";

/**
 * The form in which PDF 2.0 wants AES-256 passwords (SASLprep, RFC 4013).
 * Forbidden characters are left in, because the password was typed already.
 */
function saslPrep(password: string): string {
  return password
    .replace(/[\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .replace(/[\u00ad\u034f\u1806\u180b-\u180d\u200b-\u200d\u2060\ufe00-\ufe0f\ufeff]/g, "")
    .normalize("NFKC");
}

/** Characters that PDFDocEncoding keeps in another place than Latin-1 does. */
const PDF_DOC_ENCODING = new Map(
  (
    [
      [0x18, "\u02d8\u02c7\u02c6\u02d9\u02dd\u02db\u02da\u02dc"],
      [
        0x80,
        "\u2022\u2020\u2021\u2026\u2014\u2013\u0192\u2044\u2039\u203a\u2212\u2030\u201e\u201c\u201d\u2018" +
          "\u2019\u201a\u2122\ufb01\ufb02\u0141\u0152\u0160\u0178\u017d\u0131\u0142\u0153\u0161\u017e",
      ],
      [0xa0, "\u20ac"],
    ] as const
  ).flatMap(([first, characters]) =>
    [...characters].map((c, i) => [c, String.fromCharCode(first + i)] as const)
  )
);

/**
 * Why `password` can't protect a download, in words for the user, or undefined
 * if it can: PDFKit, poppler, pdf.js and others then open the file with what
 * was typed.
 */
export function passwordProblem(password: string): string | undefined {
  if (!password) return undefined;
  // First, because a huge pasted text would keep the page busy below.
  if (password.length > MAX_PASSWORD_BYTES) return TOO_LONG;
  const appleForm = pdfKitForm(password);
  if (appleForm === undefined) {
    return "This password has hidden or incomplete characters that some PDF readers refuse. Please remove them, or type the password again.";
  }
  // Readers disagree on longer ones: some cut them off, some refuse them. Cut
  // off, a password would also open the file without its last part.
  const isTooLong = [password, saslPrep(password), appleForm].some(
    (form) => new TextEncoder().encode(form).length > MAX_PASSWORD_BYTES
  );
  return isTooLong ? TOO_LONG : undefined;
}

/**
 * The form an export accepts besides the typed one. There is room for only one
 * more. Apple's readers come first, because they refuse the typed text if it
 * is not in their form. Otherwise it is the form PDF 2.0 asks for. The two
 * differ for few passwords, such as "\u2764\ufe0f"; a reader that insists on
 * PDF 2.0's then refuses them.
 */
function secondForm(password: string): string {
  const appleForm = pdfKitForm(password) ?? password;
  return appleForm === password ? saslPrep(password) || password : appleForm;
}

/**
 * What to try for one typed password. Programs disagree on how to store
 * letters beyond ASCII, and pdf.js and pdf-lib each know only some ways. Older
 * protection takes bytes, given here as one character per byte.
 */
function passwordForms(password: string): string[] {
  const texts = [password, saslPrep(password)];
  const forms = [...texts];
  for (const text of texts) {
    const pdfDoc = Array.from(text, (c) => PDF_DOC_ENCODING.get(c) ?? c);
    if (pdfDoc.every((c) => c <= "\xff")) forms.push(pdfDoc.join(""));
    const utf8 = Array.from(new TextEncoder().encode(text), (byte) =>
      String.fromCharCode(byte)
    );
    forms.push(utf8.join(""));
  }
  // pdf-lib reports an empty password in another way than a wrong one.
  return password ? [...new Set(forms)].filter(Boolean) : [password];
}

/** Call `open` with each form of the password until one is not wrong. */
export async function tryPasswordForms<T>(
  password: string,
  open: (password: string) => Promise<T>,
  isWrongPassword: (err: unknown) => boolean
): Promise<T> {
  let lastError: unknown;
  for (const form of passwordForms(password)) {
    try {
      return await open(form);
    } catch (err) {
      if (!isWrongPassword(err)) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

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

/**
 * Return an unprotected copy of a PDF. pdf.js must have opened it with
 * `password` before, so a failure here is never the user's mistake.
 */
export async function removePdfPassword(
  pdfLib: PdfLibModule,
  bytes: Uint8Array,
  password: string
): Promise<Uint8Array> {
  keepDecryptedStringsIntact(pdfLib);
  let doc: PdfLib.PDFDocument;
  try {
    doc = await tryPasswordForms(
      password,
      (form) => pdfLib.PDFDocument.load(bytes, { password: form }),
      (err) => err instanceof Error && err.message === "Password incorrect"
    );
  } catch (cause) {
    throw new Error(CANNOT_UNLOCK, { cause });
  }
  if (mixedProtection.has(doc.context)) throw new Error(CANNOT_UNLOCK);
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
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  // Write out fonts, images and embedded pages now, so that saving adds
  // nothing after the strings are encrypted.
  await doc.flush();
  // The app asks for one password, but readers look for it in several forms:
  // as it was typed, in Apple's or as PDF 2.0 says (see `secondForm`).
  // Whoever knows it may do everything, so nothing is restricted.
  doc.encrypt({
    userPassword: password,
    ownerPassword: secondForm(password),
    permissions: {
      printing: "highResolution",
      modifying: true,
      copying: true,
      annotating: true,
      fillingForms: true,
      contentAccessibility: true,
      documentAssembly: true,
    },
  });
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
