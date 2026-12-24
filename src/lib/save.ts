/**
 * Platform-aware "save this file" helper.
 *
 * The editor produces output files (rebuilt PDFs, extracted-text .txt) as
 * Blobs. How they reach the user differs per platform:
 *
 *  - **Web**: the classic invisible-anchor download. Unchanged behavior.
 *  - **Capacitor (iOS / Android)**: anchor downloads don't work inside the
 *    native webview (no downloads UI, blob: URLs go nowhere). Instead we
 *    write the Blob to the app's cache directory and hand it to the native
 *    share sheet, which lets the user "Save to Files", AirDrop, mail it, etc.
 *
 * Invariants:
 *  - Browser-only (Blob, URL, FileReader) — call only from client
 *    components / handlers, same as the rest of the PDF pipeline.
 *  - Capacitor plugins are imported dynamically inside the native branch so
 *    the web bundle never ships them.
 *  - The user backing out of the share sheet is a normal outcome, not an
 *    error — it must NOT surface in the editor's error banner.
 */

/** Matches "share canceled" / "cancelled" errors thrown by @capacitor/share. */
function isShareCancel(err: unknown): boolean {
  return err instanceof Error && /cancel/i.test(err.message);
}

/**
 * True when running inside the Capacitor native shell (not the web build).
 * Reads the global injected by the native bridge instead of importing
 * @capacitor/core so web code paths pay zero cost.
 */
export function isNativePlatform(): boolean {
  if (typeof window === "undefined") return false;
  const cap = (window as { Capacitor?: { isNativePlatform?: () => boolean } })
    .Capacitor;
  return cap?.isNativePlatform?.() === true;
}

/** Blob → raw base64 (no data-URL prefix), the format Filesystem.writeFile expects. */
async function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      // readAsDataURL yields "data:<mime>;base64,<payload>" — strip the prefix.
      const dataUrl = reader.result as string;
      resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Deliver `blob` to the user as a file named `filename`.
 *
 * Web: triggers a download. Native: writes to the app cache and opens the
 * share sheet. Resolves normally if the user cancels the share sheet;
 * rejects on real failures (out of disk, plugin missing, …).
 */
export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  if (isNativePlatform()) {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([
      import("@capacitor/filesystem"),
      import("@capacitor/share"),
    ]);
    const { uri } = await Filesystem.writeFile({
      path: filename,
      data: await blobToBase64(blob),
      // Cache, not Documents: the share sheet copies the file to its final
      // destination, so keeping our copy would only leak storage.
      directory: Directory.Cache,
    });
    try {
      await Share.share({ title: filename, files: [uri] });
    } catch (err) {
      if (!isShareCancel(err)) throw err;
    }
    return;
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // Delay the revoke so the browser has started the download first.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
