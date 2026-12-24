/**
 * Web-only "offline mode" — store the whole app on the device.
 *
 * The editor is 100% client-side, but its heavy libraries (pdf.js, pdf-lib,
 * mammoth, html2canvas) are code-split and only fetched when first used, so
 * a user who loses connectivity mid-session — or reopens the site while
 * offline — would hit missing chunks. Offline mode fixes that:
 *
 *  1. Register the service worker at `public/sw.js`.
 *  2. Warm every lazy chunk (trigger all the dynamic imports) so the full
 *     app has actually been fetched by the browser at least once.
 *  3. Send the worker the list of same-origin assets this session loaded
 *     (from the Performance resource timing buffer) plus the page shell and
 *     the vendored pdf.js files; the SW stores them in Cache Storage.
 *
 * From then on the SW serves the page and its assets from the cache first and
 * downloads new versions in the background. The site keeps working with no
 * connection at all, including a cold visit.
 *
 * Turning offline mode OFF unregisters the worker and deletes the caches.
 * Keeping the cached files without the worker would be pointless: Cache
 * Storage is only consulted by a service worker, so once the worker is gone
 * the site needs the network again regardless.
 *
 * Invariants:
 *  - Web only. The Capacitor apps bundle their assets natively and must not
 *    register a service worker — the UI entry point (`OfflineMode.tsx`) is
 *    compile-time gated out of the native build.
 *  - Browser-only APIs throughout — call only from client components /
 *    handlers.
 *  - `enableOfflineMode` is strict (any missing chunk rejects, the toggle
 *    shows the error); `syncOfflineCache` is best-effort (it runs on every
 *    load while enabled, including offline loads, and must never throw).
 */

import { loadPdfjs, PDFJS_ASSET_PATHS } from "./pdfjs";

/** localStorage key remembering that the user turned offline mode on. */
export const OFFLINE_MODE_STORAGE_KEY = "pdf-editor:offline-mode";

/**
 * Cache Storage bucket prefix. `public/sw.js` owns the versioned name; the
 * prefix is shared so `disableOfflineMode` can delete every generation.
 */
export const OFFLINE_CACHE_PREFIX = "pdf-editor-offline";

/** True when this browser can support offline mode (SW + Cache Storage). */
export function isOfflineModeSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "caches" in window
  );
}

/** True when the user has offline mode turned on (persisted per device). */
export function isOfflineModeEnabled(): boolean {
  try {
    return localStorage.getItem(OFFLINE_MODE_STORAGE_KEY) === "1";
  } catch {
    return false; // storage blocked (private mode / permissions)
  }
}

/**
 * Build the deduplicated list of URLs to precache from the raw resource
 * timing entry names. Pure — unit-tested in `offline.test.ts`.
 *
 * Only `/_next/static/` assets are taken from the timing buffer: everything
 * the production app loads lives there (chunks, CSS, self-hosted fonts),
 * and the filter keeps dev-server noise (HMR event streams — caching a
 * streaming response would hang the precache) out of the cache. The page
 * shell, the app icon, the licence texts, and the vendored pdf.js files are
 * always included.
 */
export function collectPrecacheUrls(
  resourceUrls: string[],
  origin: string
): string[] {
  const urls = new Set<string>([
    "/",
    "/icon.svg",
    "/license.txt",
    "/third-party-notices.txt",
    ...PDFJS_ASSET_PATHS,
  ]);
  for (const raw of resourceUrls) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue; // not an absolute URL (shouldn't happen for timing entries)
    }
    if (parsed.origin !== origin) continue;
    if (!parsed.pathname.startsWith("/_next/static/")) continue;
    urls.add(parsed.pathname + parsed.search);
  }
  return [...urls];
}

/**
 * Trigger every dynamic import in the app so all code-split chunks are
 * fetched (and therefore present in the resource timing buffer for
 * `collectPrecacheUrls`). Must list every lazy library the app can load;
 * a missing entry means that feature breaks offline.
 */
async function warmLazyChunks(): Promise<void> {
  await Promise.all([
    loadPdfjs(),
    import("@cantoo/pdf-lib"),
    import("html2canvas"),
    import("mammoth/mammoth.browser"),
  ]);
}

/** Ask the active service worker to fetch + cache `urls`; resolves when done. */
async function precacheLoadedAssets(): Promise<void> {
  const registration = await navigator.serviceWorker.ready;
  const worker = registration.active;
  if (!worker) throw new Error("The service worker failed to activate.");
  const urls = collectPrecacheUrls(
    performance.getEntriesByType("resource").map((entry) => entry.name),
    window.location.origin
  );
  await new Promise<void>((resolve, reject) => {
    // Guard against a wedged worker so the toggle can't spin forever.
    const timer = setTimeout(
      () => reject(new Error("Timed out downloading the app files.")),
      60_000
    );
    const channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      if (event.data?.ok) resolve();
      else reject(new Error("Some app files failed to download."));
    };
    worker.postMessage({ type: "PRECACHE", urls }, [channel.port2]);
  });
}

/**
 * Turn offline mode on: register the SW, download the whole app into Cache
 * Storage, and persist the choice. Rejects (with a user-presentable Error)
 * if anything failed — the caller must not report success in that case.
 */
export async function enableOfflineMode(): Promise<void> {
  await navigator.serviceWorker.register("/sw.js");
  await warmLazyChunks();
  await precacheLoadedAssets();
  localStorage.setItem(OFFLINE_MODE_STORAGE_KEY, "1");
  // Best-effort: ask the browser not to evict the cache under storage
  // pressure. Denial is fine — the cache just becomes evictable.
  try {
    await navigator.storage?.persist?.();
  } catch {
    /* ignore */
  }
}

/**
 * Re-sync the cache on page load while offline mode is enabled, so a new
 * deploy's chunks are re-downloaded on the next online visit. Silently a
 * no-op when unsupported, disabled, or offline (the existing cache keeps
 * serving).
 */
export async function syncOfflineCache(): Promise<void> {
  if (!isOfflineModeSupported() || !isOfflineModeEnabled()) return;
  try {
    await navigator.serviceWorker.register("/sw.js");
    await warmLazyChunks();
    await precacheLoadedAssets();
  } catch {
    // Offline or transient failure — never surface; the cache still works.
  }
}

/**
 * Turn offline mode off: forget the choice, unregister the worker, and
 * delete the cached copy of the app. See the module docstring for why the
 * cache is deleted rather than kept.
 */
export async function disableOfflineMode(): Promise<void> {
  localStorage.removeItem(OFFLINE_MODE_STORAGE_KEY);
  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(registrations.map((r) => r.unregister()));
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((key) => key.startsWith(OFFLINE_CACHE_PREFIX))
      .map((key) => caches.delete(key))
  );
}
