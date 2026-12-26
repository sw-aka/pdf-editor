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
 *    version on their next refresh. The files of the version before stay in
 *    the cache, because the page just served still loads some of them later.
 *    Older ones are deleted (see `removeOldFiles`).
 *  - Cacheable assets (see `isCacheablePath`): cache-first. `/_next/static/`
 *    files are content-hashed, so a cache hit is always current in
 *    production (dev-server chunks can go stale mid-session — acceptable,
 *    offline mode is a production feature). The few non-hashed files are
 *    refreshed in the background after being served from cache.
 *  - Everything else (cross-origin, non-GET, dev HMR streams) is not
 *    intercepted at all.
 *
 * A "PRECACHE" message (sent when the user enables offline mode, and on
 * later online visits) bulk-downloads the given URLs into the cache. It is
 * the only thing that creates the cache: without one, the worker passes
 * every request on to the network.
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
 * Says for which page HTML every file was downloaded, and which files those
 * are: `{ html, files }`. A shell without it (stored by an older worker) is
 * checked on the next load.
 */
const COMPLETE_KEY = "/?complete";

self.addEventListener("install", (event) => {
  // Take over from any previous worker version immediately, but complete the
  // cached app first: an older worker may have stored a new page without the
  // files this version needs. The old worker keeps serving meanwhile, and
  // offline we take over with what is there.
  event.waitUntil(
    caches
      .has(CACHE_NAME)
      .then(async (exists) => {
        if (!exists) return;
        const cache = await caches.open(CACHE_NAME);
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

/** Told after every downloaded file, so a slow download isn't given up. */
const progressListeners = new Set();
const reportProgress = () => progressListeners.forEach((tell) => tell());

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "PRECACHE") {
    const reply = event.ports[0];
    const answer = (message) => reply && reply.postMessage(message);
    // Pages from before this option take any message for the final answer.
    const tell = () => answer({ progress: true });
    if (event.data.progress) progressListeners.add(tell);
    event.waitUntil(
      precache(event.data.urls)
        .then(
          () => answer({ ok: true }),
          (error) => answer({ ok: false, storageFull: isStorageFull(error) })
        )
        .finally(() => progressListeners.delete(tell))
    );
  }
});

const isStorageFull = (error) => error?.name === "QuotaExceededError";

/**
 * Whether `res` really is the file asked for. A host or proxy may answer
 * with a page of its own instead of an error (a login, a block notice, an
 * `index.html` for unknown paths). Stored under a name that never changes,
 * that page would break the app for good.
 */
function isAppFile(res) {
  const type = res.headers.get("content-type") || "";
  return res.status === 200 && !res.redirected && !/^text\/html/i.test(type);
}

/**
 * Fetch every URL into the cache, then complete the app. The pdf.js files are
 * required (offline mode is broken without them); hashed assets may fail
 * individually: a stale resource-timing entry can 404 right after a deploy.
 * `updateApp` then stores the page itself with every file it needs. A new
 * version may have gone live after the page that sent `urls` was loaded.
 */
async function precache(urls) {
  // Only here is the cache created. Turning offline mode off deletes it, but
  // this worker goes on serving the open tabs and must not bring it back.
  const cache = await caches.open(CACHE_NAME);
  let failure = null;
  await Promise.all(
    urls.map(async (url) => {
      if (url === "/") return;
      try {
        // Versioned files never change: once stored, don't fetch them again.
        if (PDFJS_PATH.test(url) && (await cache.match(url))) return;
        const res = await fetch(url, { cache: "no-cache" });
        if (!isAppFile(res)) throw new Error(`${url}: HTTP ${res.status}`);
        await cache.put(url, res);
        reportProgress();
      } catch (error) {
        if (PDFJS_PATH.test(url) || isStorageFull(error)) failure ??= error;
      }
    })
  );
  if (failure) throw failure;
  await updateAppInBackground(cache);
  // That may have been an update still running for a cache deleted meanwhile
  // (offline mode turned off and on again).
  if (!(await cache.match("/"))) await updateApp(cache);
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
 * Look `request` up in the stored app. Finds nothing while offline mode is
 * off (see `precache`), or if the browser can't read its storage: the site
 * must still open from the network then.
 */
async function findStored(request) {
  try {
    if (!(await caches.has(CACHE_NAME))) return {};
    const cache = await caches.open(CACHE_NAME);
    return { cache, response: await cache.match(request) };
  } catch {
    return {};
  }
}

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
  const { cache, response: cached } = await findStored("/");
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
 * (the editor itself, pdf-lib, ...), named "static/chunks/<name>", or on
 * Vercel "static/immutable/chunks/<name>", and the list of pdf.js files. (The
 * digit keeps out "node_modules/pdfjs-dist/...", a module name in the same
 * scripts. One wrong path blocks every update.)
 */
function extractLazyPaths(script) {
  const chunks =
    script.match(
      /static\/(?:[\w-]+\/)?chunks\/[\w./~-]+\.(?:js|css)(?=["'`])/g
    ) || [];
  const pdfjs = script.match(/\/pdfjs-\d[\w.-]*\/[\w./-]*\w(?=["'`])/g) || [];
  return [...new Set([...chunks.map((m) => `/_next/${m}`), ...pdfjs])];
}

/**
 * Font files the stylesheet at `path` loads once a text needs their
 * characters. The addresses are relative to it: its folder differs by host.
 */
function extractFontPaths(css, path) {
  const base = new URL(path, self.location.origin);
  const fonts = css.matchAll(/url\(["']?(\.\.\/media\/[\w.~-]+)/g);
  return [...new Set([...fonts].map((m) => new URL(m[1], base).pathname))];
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
 * script or stylesheet, and only then the shell itself.
 * The swap is skipped entirely if anything fails (offline, mid-deploy
 * 404s), so the cached app always stays internally consistent: either the
 * complete old version or the complete new one, never a mix.
 */
async function updateApp(cache) {
  const res = await fetch("/", { cache: "no-cache" });
  if (!res.ok) throw new Error(`/: HTTP ${res.status}`);
  const html = await res.text();
  const files = extractStaticAssetPaths(html);
  // Somebody else's page (see `isAppFile`) must not replace the app.
  if (res.redirected || !files.some((path) => /\.js(?:\?|$)/.test(path))) {
    throw new Error("/: not the app");
  }

  // Up to date only if the stored page is this version and is known to be
  // complete. An older worker may have replaced the page but not the note.
  const [page, note] = await Promise.all(
    ["/", COMPLETE_KEY].map(async (key) => (await cache.match(key))?.text())
  );
  const complete = readNote(note);
  if (page === html && complete?.html === html) return;

  const isOnlyTab = await hasOneTabAtMost();
  const seen = new Set();
  const download = async (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    // Hashed or versioned paths: already cached means already current.
    let asset = await cache.match(path);
    // An older worker also stored somebody else's page under this name.
    if (!asset || !isAppFile(asset)) {
      asset = await fetch(path, { cache: "no-cache" });
      if (!isAppFile(asset)) throw new Error(`${path}: HTTP ${asset.status}`);
      await cache.put(path, asset.clone());
      reportProgress();
    }
    if (/\.js(?:\?|$)/.test(path)) {
      await Promise.all(extractLazyPaths(await asset.text()).map(download));
    } else if (/\.css(?:\?|$)/.test(path)) {
      await Promise.all(extractFontPaths(await asset.text(), path).map(download));
    }
  };
  await Promise.all(files.map(download));

  await cache.put(
    "/",
    new Response(html, { status: res.status, headers: res.headers })
  );
  const now = [...seen];
  await cache.put(
    COMPLETE_KEY,
    new Response(JSON.stringify({ html, files: now }))
  );
  // Known only if the page replaced just now had a note of its own.
  if (complete && complete.html === page && isOnlyTab && (await hasOneTabAtMost())) {
    await removeOldFiles(cache, [...now, ...complete.files]).catch(() => {});
  }
}

async function hasOneTabAtMost() {
  const tabs = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  return tabs.length <= 1;
}

/** Reads the note at `COMPLETE_KEY`; an older worker stored only the HTML. */
function readNote(text) {
  try {
    const note = JSON.parse(text);
    return Array.isArray(note.files) ? note : null;
  } catch {
    return null;
  }
}

/**
 * Delete the files of versions before the last one, which would add up with
 * every deploy. Not if a second tab was open during the update: one of them may
 * run an older version and need a file it has not loaded yet. The next deploy
 * tries again.
 */
async function removeOldFiles(cache, keep) {
  const needed = new Set(keep.map((path) => path.split("?")[0]));
  for (const request of await cache.keys()) {
    const { pathname } = new URL(request.url);
    const versioned =
      pathname.startsWith("/_next/static/") ||
      PDFJS_PATH.test(pathname) ||
      pathname === "/pdf.worker.min.mjs";
    if (versioned && !needed.has(pathname)) await cache.delete(request);
  }
}

/** Cache-first for static assets; see the module docstring. */
async function handleAsset(event, request) {
  const { cache, response: cached } = await findStored(request);
  if (cached) {
    // Unversioned files (icon, licence texts) can change between deploys:
    // refresh them in the background for next time.
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/_next/static/") && !PDFJS_PATH.test(pathname)) {
      event.waitUntil(
        fetch(request)
          .then(async (res) => {
            if (isAppFile(res)) await cache.put(request, res);
          })
          .catch(() => {})
      );
    }
    return cached;
  }
  let res;
  try {
    res = await fetch(request);
  } catch (error) {
    // Some hosts add the deploy to the address ("?dpl="). A script the update
    // found by its name alone is stored without that. The name is a hash of
    // the content, so it is the same file.
    const stored = await cache?.match(request, { ignoreSearch: true });
    if (stored) return stored;
    throw error;
  }
  if (cache && isAppFile(res)) {
    // A full disk must not keep the page from getting its file.
    event.waitUntil(cache.put(request, res.clone()).catch(() => {}));
  }
  return res;
}
