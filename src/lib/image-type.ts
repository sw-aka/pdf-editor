/**
 * Recognise image files by their content. Names and the type the browser
 * derives from them are often wrong: "photo.png" may well hold a JPEG.
 */

/**
 * The two formats pdf-lib can embed, or null for anything else. The browser
 * may still be able to show the rest, which then has to be re-encoded.
 */
export function embeddableImageType(
  bytes: Uint8Array
): "image/jpeg" | "image/png" | null {
  const startsWith = (...signature: number[]) =>
    signature.every((byte, i) => bytes[i] === byte);
  if (startsWith(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    return "image/png";
  }
  return null;
}
