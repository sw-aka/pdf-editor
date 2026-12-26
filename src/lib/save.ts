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
 *    Our copy stays for a while, because the app that got the file may still
 *    be reading it. `removeOldExports` deletes it later.
 *
 * Invariants:
 *  - Browser-only (Blob, URL, FileReader) — call only from client
 *    components / handlers, same as the rest of the PDF pipeline.
 *  - Capacitor plugins are imported dynamically inside the native branch so
 *    the web bundle never ships them.
 *  - The user backing out of the share sheet is a normal outcome, not an
 *    error — it must NOT surface in the editor's error banner.
 */

import { safeFileName } from "./file-name";

/**
 * How long a download may take to start. Safari asks the user first, and
 * loses the file if its URL is gone by the time they answer.
 */
const REVOKE_AFTER_MS = 120_000;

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

/** Folder in the app's cache. Each export gets a folder of its own in there. */
const EXPORT_DIR = "exports";

/** A mail or upload app may read the shared file long after the share sheet. */
const KEEP_EXPORT_MS = 60 * 60 * 1000;

/**
 * Bytes handed to the native side at once. A whole large PDF as one base64
 * text can take more memory than the app has. A multiple of 3, so the texts of
 * the pieces can be decoded one by one.
 */
export const PIECE_BYTES = 3 * 1024 * 1024;

/**
 * Native only: delete exports that no other app can still be reading. They may
 * be confidential, and phones clear the cache only when space runs out.
 */
export async function removeOldExports(): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    const { Filesystem, Directory } = await import("@capacitor/filesystem");
    const directory = Directory.Cache;
    const { files } = await Filesystem.readdir({ path: EXPORT_DIR, directory });
    const now = Date.now();
    for (const { name } of files) {
      const age = now - Number(name);
      // Below zero: the clock was set back. Such a folder would stay for good.
      if (age >= 0 && age < KEEP_EXPORT_MS) continue;
      await Filesystem.rmdir({
        path: `${EXPORT_DIR}/${name}`,
        directory,
        recursive: true,
      }).catch(() => {});
    }
  } catch {
    // No exports yet.
  }
}

/** Blob → raw base64 (no data-URL prefix), the format Filesystem expects. */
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
 * Deliver `blob` to the user as a file named `filename`, minus anything a
 * file name can't contain.
 *
 * Web: triggers a download. Native: writes to the app cache and opens the
 * share sheet. Resolves with false if the user closes the share sheet without
 * choosing anything; rejects on real failures (out of disk, plugin missing, …).
 */
export async function saveBlob(blob: Blob, filename: string): Promise<boolean> {
  const name = safeFileName(filename);
  if (isNativePlatform()) {
    const [{ Filesystem, Directory }, { Share }] = await Promise.all([
      import("@capacitor/filesystem"),
      import("@capacitor/share"),
    ]);
    await removeOldExports();
    // Cache, not Documents: the user keeps the copy the share sheet makes.
    const directory = Directory.Cache;
    const folder = `${EXPORT_DIR}/${Date.now()}`;
    const path = `${folder}/${name}`;
    try {
      const { uri } = await Filesystem.writeFile({
        path,
        data: await blobToBase64(blob.slice(0, PIECE_BYTES)),
        directory,
        recursive: true,
      });
      for (let at = PIECE_BYTES; at < blob.size; at += PIECE_BYTES) {
        const data = await blobToBase64(blob.slice(at, at + PIECE_BYTES));
        await Filesystem.appendFile({ path, data, directory });
      }
      await Share.share({ title: name, files: [uri] });
    } catch (err) {
      const isCancelled = isShareCancel(err);
      // Nobody got the file. Not certain on Android: an app that opens in front
      // of this one counts as cancelled too, and may still be reading.
      if (!isCancelled || !/Android/.test(navigator.userAgent)) {
        await Filesystem.rmdir({ path: folder, directory, recursive: true }).catch(
          () => {}
        );
      }
      if (!isCancelled) throw err;
      return false;
    }
    return true;
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  return true;
}
