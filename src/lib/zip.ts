/**
 * Writes ZIP files without compression, and looks at the size of others. PDFs are compressed already, so a
 * library would add weight and time but hardly make the file smaller.
 *
 * Everything added is kept as a `Blob`, which the browser may move from memory
 * to disk. Limits of the plain format (4 GB, 65,534 files) are errors: the
 * extension for larger files, ZIP64, can't be opened everywhere.
 *
 * Format: https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 */

/** The highest values are reserved: they announce ZIP64. */
const MAX_BYTES = 0xffff_fffe;
const MAX_FILES = 0xfffe;

const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_BYTES = 22;

const VERSION = 20;
/** Made on Unix, so that the permissions below are used. */
const MADE_BY = (3 << 8) | VERSION;
const NAMES_ARE_UTF8 = 0x0800;
const STORED = 0;
/** A normal file that its owner can write and everyone can read. */
const PERMISSIONS = (0o100644 << 16) >>> 0;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let crc = n;
  for (let bit = 0; bit < 8; bit++) {
    crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc;
});

/** The checksum ZIP uses (CRC-32 of IEEE 802.3). */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Local time in the format of MS-DOS: 1980 to 2107, in steps of 2 seconds. */
function dosTime(date: Date): { time: number; day: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time:
      (date.getHours() << 11) |
      (date.getMinutes() << 5) |
      (date.getSeconds() >> 1),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

type Field = [bytes: 2 | 4, value: number];

/** Numbers one after the other, lowest byte first, then `tail`. */
function record(fields: Field[], tail = new Uint8Array()): Uint8Array<ArrayBuffer> {
  const length = fields.reduce((sum, [bytes]) => sum + bytes, 0);
  const out = new Uint8Array(length + tail.length);
  const view = new DataView(out.buffer);
  let at = 0;
  for (const [bytes, value] of fields) {
    if (bytes === 2) view.setUint16(at, value, true);
    else view.setUint32(at, value, true);
    at += bytes;
  }
  out.set(tail, at);
  return out;
}

export class ZipWriter {
  private readonly content: Blob[] = [];
  private readonly directory: Uint8Array<ArrayBuffer>[] = [];
  private readonly names = new Set<string>();
  private readonly modified: { time: number; day: number };
  private contentBytes = 0;
  private directoryBytes = 0;

  constructor(modified = new Date()) {
    this.modified = dosTime(modified);
  }

  /** Add a file. `bytes` is copied and can be let go of afterwards. */
  add(name: string, bytes: Uint8Array): void {
    // Windows shows letters stored as base plus accent wrongly.
    const composed = name.normalize("NFC");
    // Windows and macOS ignore case, so the second file would replace the first.
    const key = composed.toLowerCase();
    if (this.names.has(key)) throw new Error(`Two files are called ${composed}.`);
    if (this.names.size >= MAX_FILES) {
      throw new Error("These are too many files for one ZIP file.");
    }

    const encodedName = new TextEncoder().encode(composed);
    const localBytes = LOCAL_HEADER_BYTES + encodedName.length + bytes.length;
    const centralBytes = CENTRAL_HEADER_BYTES + encodedName.length;
    const total =
      this.contentBytes + localBytes + this.directoryBytes + centralBytes + END_BYTES;
    if (total > MAX_BYTES) {
      throw new Error(
        "The files are larger than 4 GB together, which is too much for one ZIP file."
      );
    }

    const shared: Field[] = [
      [2, VERSION],
      [2, NAMES_ARE_UTF8],
      [2, STORED],
      [2, this.modified.time],
      [2, this.modified.day],
      [4, crc32(bytes)],
      [4, bytes.length], // compressed
      [4, bytes.length], // uncompressed
      [2, encodedName.length],
      [2, 0], // extra field
    ];
    const local = record([[4, 0x04034b50], ...shared], encodedName);
    this.content.push(new Blob([local, bytes as BlobPart]));
    this.directory.push(
      record(
        [
          [4, 0x02014b50],
          [2, MADE_BY],
          ...shared,
          [2, 0], // comment
          [2, 0], // disk
          [2, 0], // internal attributes
          [4, PERMISSIONS],
          [4, this.contentBytes], // where the local header is
        ],
        encodedName
      )
    );
    this.names.add(key);
    this.contentBytes += localBytes;
    this.directoryBytes += centralBytes;
  }

  /** The finished ZIP file. */
  finish(): Blob {
    const end = record([
      [4, 0x06054b50],
      [2, 0], // this disk
      [2, 0], // disk of the directory
      [2, this.names.size], // files on this disk
      [2, this.names.size],
      [4, this.directoryBytes],
      [4, this.contentBytes],
      [2, 0], // comment
    ]);
    return new Blob([...this.content, ...this.directory, end], {
      type: "application/zip",
    });
  }
}

/**
 * How large the XML files in a ZIP file, such as a Word file, say they are when
 * unpacked. 0 if it isn't a proper ZIP file.
 */
export function unpackedXmlSize(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The list of files is at the end, behind it only a comment of up to 64 KB.
  let end = bytes.length - END_BYTES;
  const first = Math.max(0, end - 0xffff);
  while (end >= first && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < first) return 0;
  let size = 0;
  let at = view.getUint32(end + 16, true);
  while (at + CENTRAL_HEADER_BYTES <= end && view.getUint32(at, true) === 0x02014b50) {
    const nameStart = at + CENTRAL_HEADER_BYTES;
    const nameEnd = nameStart + view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameEnd));
    if (/\.(xml|rels)$/i.test(name)) size += view.getUint32(at + 24, true);
    at = nameEnd + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return size;
}
