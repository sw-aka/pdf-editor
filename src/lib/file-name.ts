/** File names that every system the app runs on accepts. */

/** Most file systems allow 255 bytes; leave room for "(1)" and the like. */
const MAX_NAME_BYTES = 200;

/** Names Windows keeps for devices, whatever the extension. */
const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

const byteLength = (text: string) => new TextEncoder().encode(text).length;

/**
 * Turn any text into a safe file name, keeping its extension. `suffix` goes in
 * front of the extension and is never cut off, so names that differ only there
 * stay different.
 */
export function safeFileName(
  name: string,
  suffix = "",
  maxBytes = MAX_NAME_BYTES
): string {
  const clean = name
    // These turn the letters after them around, extension included.
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    // Half of a surrogate pair can't be stored either.
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])/g, "-")
    .replace(/(^|[^\ud800-\udbff])[\udc00-\udfff]/g, "$1-")
    .replace(/[/\\:*?"<>|\u0000-\u001f\u007f-\u009f]/g, "-")
    .replace(/[. ]+$/, "");
  const extension = /\.[a-z0-9]{1,10}$/i.exec(clean)?.[0] ?? "";
  let base = clean
    .slice(0, clean.length - extension.length)
    .replace(/^[. ]+|[. ]+$/g, "");
  if (RESERVED.test(base)) base = `_${base}`;

  const room = maxBytes - byteLength(suffix + extension);
  if (byteLength(base) > room) {
    let kept = "";
    let used = 0;
    for (const { segment } of new Intl.Segmenter().segment(base)) {
      used += byteLength(segment);
      if (used > room) break;
      kept += segment;
    }
    base = kept.replace(/[. ]+$/, "");
  }
  return (base || "document") + suffix + extension;
}
