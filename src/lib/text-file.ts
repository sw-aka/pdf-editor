/** Reading plain text files whose encoding is not stated anywhere. */

/** Decode by byte order mark, then as UTF-8, then as Windows Western text. */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes);
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes);
  }
  if (bytes.includes(0)) throw new Error("this is not a text file");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    // Also reads Latin-1: the two differ only in rare control characters.
    return new TextDecoder("windows-1252").decode(bytes);
  }
}
