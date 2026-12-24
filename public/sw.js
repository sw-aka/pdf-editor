/**
 * Offline-mode service worker (web build only — never registered by the
 * Capacitor apps). Registered / unregistered by `src/lib/offline.ts`; see
 * its docstring for the full design.
 *
 * Strategy:
 *  - Navigations: cache-first ("stale-while-revalidate"). The cached page
 *    shell ("/") is served instantly — offline, or on a slow connection —
 *    and a background update then downloads the current deploy: fetch the
 *    fresh HTML, and if it changed, download every asset it references
 *    BEFORE atomically swapping the cached shell. The cache therefore
 *    never holds an HTML whose scripts are missing; the user sees the new
 *    version on their next refresh. Old hashed assets are left in the
 *    cache (they may still be referenced by lazy chunks until the client
 *    re-syncs; a handful of stale entries is cheaper than a broken app).
 *  - Cacheable assets (see `isCacheablePath`): cache-first. `/_next/static/`
 *    files are content-hashed, so a cache hit is always current in
 *    production (dev-server chunks can go stale mid-session — acceptable,
 *    offline mode is a production feature). The few non-hashed files are
 *    refreshed in the background after being served from cache.
 *  - Everything else (cross-origin, non-GET, dev HMR streams) is not
 *    intercepted at all.
 *
 * A "PRECACHE" message (sent when the user enables offline mode, and on
 * later online visits) bulk-downloads the given URLs into the cache.
 */

// Bump the suffix when the caching logic changes shape; `offline.ts`
// deletes every cache starting with "pdf-editor-offline" on disable.
const CACHE_NAME = "pdf-editor-offline-v1";

/** Vendored pdf.js files. The version is in the path, so they never change. */
const PDFJS_PATH = /^\/pdfjs-\d[\w.-]*\//;

/**
 * Same-origin paths this worker is allowed to cache. Deliberately narrow:
 * caching an unknown streaming endpoint (e.g. the dev server's HMR event
 * stream) would hang on reading its infinite body.
 */
function isCacheablePath(pathname) {
  return (
    pathname === "/" ||
    pathname === "/icon.svg" ||
    pathname === "/license.txt" ||
    pathname === "/third-party-notices.txt" ||
    PDFJS_PATH.test(pathname) ||
    // Where pdf.js lived until December 2026. The first visit after that
    // update still runs the old cached page, which needs the old cached file.
    pathname === "/pdf.worker.min.mjs" ||
    pathname.startsWith("/_next/static/")
  );
}

/**
 * Holds the page HTML whose files were all downloaded. A shell without it
 * (stored by an older worker, or by "PRECACHE") is checked on the next load.
 */
const COMPLETE_KEY = "/?complete";

self.addEventListener("install", (event) => {
  // Take over from any previous worker version immediately, but complete the
  // cached app first: an older worker may have stored a new page without the
  // files this version needs. The old worker keeps serving meanwhile, and
  // offline we take over with what is there.
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        if (await cache.match("/")) await updateAppInBackground(cache);
      })
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  // Control already-open pages without waiting for a reload.
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "PRECACHE") {
    const reply = event.ports[0];
    event.waitUntil(
      precache(event.data.urls)
        .then(async (ok) => {
          // A new version may have gone live after this page was loaded; the
          // stored shell then needs files the page doesn't know about.
          if (ok) await updateAppInBackground(await caches.open(CACHE_NAME));
          return ok;
        })
        .then((ok) => reply && reply.postMessage({ ok }))
        .catch(() => reply && reply.postMessage({ ok: false }))
    );
  }
});

/**
 * Fetch every URL into the cache. The page shell and the pdf.js files are
 * required (offline mode is broken without them); hashed assets may fail
 * individually — a stale resource-timing entry can 404 right after a
 * deploy, and the rest of the cache is still useful.
 */
async function precache(urls) {
  const cache = await caches.open(CACHE_NAME);
  const isRequired = (url) => url === "/" || PDFJS_PATH.test(url);
  const results = await Promise.all(
    urls.map(async (url) => {
      try {
        // An existing shell is only ever replaced by `updateApp`, which
        // first downloads the assets the new HTML needs.
        if (url === "/" && (await cache.match("/"))) return true;
        // Versioned files never change: once stored, don't fetch them again.
        if (PDFJS_PATH.test(url) && (await cache.match(url))) return true;
        const res = await fetch(url, { cache: "no-cache" });
        if (!res.ok) return !isRequired(url);
        await cache.put(url, res);
        return true;
      } catch {
        return !isRequired(url);
      }
    })
  );
  return results.every(Boolean);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Only the app itself gets the cached shell. Other pages opened in a tab
  // (the licence texts) must reach their own file below.
  if (request.mode === "navigate" && url.pathname === "/") {
    event.respondWith(handleNavigation(event, request));
    return;
  }
  if (isCacheablePath(url.pathname)) {
    event.respondWith(handleAsset(event, request));
  }
});

/**
 * Cache-first for page loads. The app is a single route ("/"), served from
 * the bare "/" key: query strings and hash variants all resolve to the same
 * shell. Serving from cache makes the
 * load instant offline AND on slow networks; the background update keeps
 * the shell from going permanently stale (see `updateAppInBackground`).
 * Before the shell has been precached (worker just installed, offline
 * mode still enabling) navigations simply pass through to the network.
 */
async function handleNavigation(event, request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match("/");
  if (cached) {
    event.waitUntil(updateAppInBackground(cache).catch(() => {}));
    return cached;
  }
  return fetch(request);
}

/**
 * Extract every same-origin `/_next/static/` asset URL referenced by the
 * page HTML (scripts, stylesheets, preloads, fonts). `&amp;` is the only
 * HTML entity that can appear inside these URLs.
 */
function extractStaticAssetPaths(html) {
  const matches = html.match(/\/_next\/static\/[^"'\s\\)>]+/g) || [];
  return [...new Set(matches.map((m) => m.replace(/&amp;/g, "&")))];
}

/**
 * Files a script can load later, which the HTML doesn't mention: lazy chunks
 * (the editor itself, pdf-lib, ...), named "static/chunks/<name>", and the
 * list of pdf.js files. (The digit keeps out "node_modules/pdfjs-dist/...",
 * a module name in the same scripts. One wrong path blocks every update.)
 */
function extractLazyPaths(script) {
  const chunks =
    script.match(/static\/chunks\/[\w./~-]+\.(?:js|css)(?=["'`])/g) || [];
  const pdfjs = script.match(/\/pdfjs-\d[\w.-]*\/[\w./-]*\w(?=["'`])/g) || [];
  return [...new Set([...chunks.map((m) => `/_next/${m}`), ...pdfjs])];
}

/** Deduplicates concurrent background updates (e.g. rapid reloads). */
let appUpdateInFlight = null;

function updateAppInBackground(cache) {
  if (!appUpdateInFlight) {
    appUpdateInFlight = updateApp(cache).finally(() => {
      appUpdateInFlight = null;
    });
  }
  return appUpdateInFlight;
}

/**
 * Download the current deploy and swap it into the cache — fresh HTML
 * first, then every asset it references, directly or through another
 * script, and only then the shell itself.
 * The swap is skipped entirely if anything fails (offline, mid-deploy
 * 404s), so the cached app always stays internally consistent: either the
 * complete old version or the complete new one, never a mix.
 */
async function updateApp(cache) {
  const res = await fetch("/", { cache: "no-cache" });
  if (!res.ok) return;
  const html = await res.text();

  // Up to date only if the stored page is this version and is known to be
  // complete. An older worker may have replaced the page but not the note.
  const stored = await Promise.all(
    ["/", COMPLETE_KEY].map(async (key) => (await cache.match(key))?.text())
  );
  if (stored.every((text) => text === html)) return;

  const seen = new Set();
  const download = async (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    // Hashed or versioned paths: already cached means already current.
    let asset = await cache.match(path);
    if (!asset) {
      asset = await fetch(path, { cache: "no-cache" });
      if (!asset.ok) throw new Error(`${path}: HTTP ${asset.status}`);
      await cache.put(path, asset.clone());
    }
    if (/\.js(?:\?|$)/.test(path)) {
      await Promise.all(extractLazyPaths(await asset.text()).map(download));
    }
  };
  await Promise.all(extractStaticAssetPaths(html).map(download));

  await cache.put(
    "/",
    new Response(html, { status: res.status, headers: res.headers })
  );
  await cache.put(COMPLETE_KEY, new Response(html));
}

/** Cache-first for static assets; see the module docstring. */
async function handleAsset(event, request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) {
    // Unversioned files (icon, licence texts) can change between deploys:
    // refresh them in the background for next time.
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/_next/static/") && !PDFJS_PATH.test(pathname)) {
      event.waitUntil(
        fetch(request)
          .then(async (res) => {
            if (res.ok) await cache.put(request, res);
          })
          .catch(() => {})
      );
    }
    return cached;
  }
  const res = await fetch(request);
  if (res.ok) await cache.put(request, res.clone());
  return res;
}
