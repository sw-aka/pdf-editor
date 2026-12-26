/**
 * Byte-level JPEG helpers: reading the EXIF orientation and removing
 * metadata without touching the compressed pixels. Pure, no DOM.
 */

/**
 * Read the EXIF "Orientation" tag (tag 0x0112) from a JPEG's APP1 segment.
 * Returns a value in the range 1..8, or 1 when no orientation metadata is
 * present / the file isn't a JPEG we can parse.
 *
 * Why this matters: modern browsers apply EXIF orientation automatically
 * when decoding into `<img>`, so `naturalWidth`/`naturalHeight` reflect the
 * rotated dimensions. pdf-lib's `embedJpg`, on the other hand, reads width
 * and height straight from the JPEG SOF marker and ignores EXIF. If we
 * silently hand the original bytes to pdf-lib while sizing the draw box by
 * `naturalWidth`/`naturalHeight`, a 4000×3000 photo stored with "rotate 90°
 * CW" EXIF gets stretched into a 3000×4000 box — the image squashes and
 * aspect ratio is lost. We use this value to decide whether we must
 * re-encode through a canvas so the stored bytes match what the user sees.
 *
 * The parser only walks segment headers (it never decodes image data) and
 * bails out on the first non-0xFF marker, so it's cheap and safe for
 * arbitrary inputs.
 */
export function readJpegExifOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return 1;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1; // padding before a marker
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return 1;
    const segLen = view.getUint16(offset + 2, false);
    if (segLen < 2 || offset + 2 + segLen > bytes.length) return 1;
    if (
      marker === 0xe1 &&
      segLen >= 14 &&
      bytes[offset + 4] === 0x45 &&
      bytes[offset + 5] === 0x78 &&
      bytes[offset + 6] === 0x69 &&
      bytes[offset + 7] === 0x66 &&
      bytes[offset + 8] === 0x00 &&
      bytes[offset + 9] === 0x00
    ) {
      const tiffStart = offset + 10;
      const b0 = bytes[tiffStart];
      const b1 = bytes[tiffStart + 1];
      const little = b0 === 0x49 && b1 === 0x49;
      const big = b0 === 0x4d && b1 === 0x4d;
      if (!little && !big) return 1;
      const get16 = (o: number) => view.getUint16(o, little);
      const get32 = (o: number) => view.getUint32(o, little);
      if (get16(tiffStart + 2) !== 0x002a) return 1;
      const ifd0 = tiffStart + get32(tiffStart + 4);
      if (ifd0 + 2 > bytes.length) return 1;
      const count = get16(ifd0);
      for (let i = 0; i < count; i++) {
        const entry = ifd0 + 2 + i * 12;
        if (entry + 12 > bytes.length) return 1;
        if (get16(entry) === 0x0112) {
          const value = get16(entry + 8);
          if (value >= 1 && value <= 8) return value;
          return 1;
        }
      }
      return 1;
    }
    offset += 2 + segLen;
  }
  return 1;
}

/** ASCII tag check at `offset`, used to recognize APPn segment owners. */
function hasTag(bytes: Uint8Array, offset: number, tag: string): boolean {
  for (let i = 0; i < tag.length; i++) {
    if (bytes[offset + i] !== tag.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Whether a segment is needed to show the picture correctly. Everything else
 * in the application (APPn) and comment ranges is metadata: EXIF with GPS,
 * XMP, IPTC, maker notes, embedded previews.
 */
function isEssentialSegment(
  bytes: Uint8Array,
  marker: number,
  payload: number
): boolean {
  if (marker === 0xfe) return false; // comment
  if (marker < 0xe0 || marker > 0xef) return true; // tables, frame, scan
  if (marker === 0xe0) return hasTag(bytes, payload, "JFIF\0");
  if (marker === 0xe2) return hasTag(bytes, payload, "ICC_PROFILE\0");
  // Adobe's segment says how the color channels are encoded.
  if (marker === 0xee) return hasTag(bytes, payload, "Adobe");
  return false;
}

/**
 * A JFIF header can carry a small preview, which may still show what was
 * cropped away. Keep only its fixed 14 bytes, with a preview size of 0 x 0.
 */
function jfifWithoutThumbnail(segment: Uint8Array): Uint8Array {
  const header = new Uint8Array(18);
  header.set(segment.subarray(0, 16));
  header[2] = 0;
  header[3] = 16;
  return header;
}

/**
 * Return a copy of a JPEG without its metadata, pixels untouched. Data after
 * the end of the image (motion-photo videos, extra pictures) goes too.
 * Returns `null` if the file isn't a complete, well-formed JPEG; callers
 * should re-encode it instead of embedding the original. With `allowsCutOff`,
 * the end of the pixels may be missing, as after a broken download, and bytes
 * among them may be damaged.
 */
export function stripJpegMetadata(
  bytes: Uint8Array,
  { allowsCutOff = false } = {}
): Uint8Array | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  const joined = () => {
    const out = new Uint8Array(kept.reduce((n, part) => n + part.length, 0));
    let at = 0;
    for (const part of kept) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };
  let hasPixels = false;
  /** What is left if the file ends here. */
  const cutOff = () => (allowsCutOff && hasPixels ? joined() : null);
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1; // padding before a marker
      continue;
    }
    if (marker === 0xd9) {
      kept.push(bytes.subarray(offset, offset + 2));
      return joined();
    }
    if (offset + 4 > bytes.length) return cutOff();
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    let end = offset + 2 + length;
    if (length < 2) return null;
    if (end > bytes.length) return cutOff();
    if (marker === 0xda) {
      // Compressed pixels follow the scan header, up to the next real
      // marker. Inside them 0xFF is always followed by 0x00 or a restart.
      hasPixels = true;
      while (end + 1 < bytes.length) {
        const next = bytes[end + 1];
        if (bytes[end] === 0xff && next !== 0 && !(next >= 0xd0 && next <= 0xd7)) {
          // A damaged byte among the pixels: viewers go on after it.
          if (!allowsCutOff || next >= 0xc0) break;
        }
        end += 1;
      }
      if (end + 1 === bytes.length) end += 1; // cut off
    }
    if (isEssentialSegment(bytes, marker, offset + 4)) {
      kept.push(
        marker === 0xe0
          ? jfifWithoutThumbnail(bytes.subarray(offset, end))
          : bytes.subarray(offset, end)
      );
    }
    offset = end;
  }
  return cutOff();
}
