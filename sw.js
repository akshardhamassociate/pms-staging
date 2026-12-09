// Service worker: caches the app shell so the app opens fast and works offline (spec 11 and 12.8).
// Classic script (not a module) for the widest browser support. It lives at the app root, so its scope is the app's
// base path (/pms/ or /pms-staging/). Both apps share one origin, so every cache name and route is tied to the scope.
//
// Deploy: APP_VERSION here must equal core/version.js (a unit test checks it). A new version installs in the
// background and waits; the app's Refresh button sends 'skipWaiting' to switch over.
/* global self, caches, fetch, Request, Response */

const APP_VERSION = '1.2.0';
const CACHE_PREFIX = 'pms-shell-';

// The app shell. A unit test fails if a module, stylesheet or icon is missing here or a listed file does not exist.
const PRECACHE = [
  './',
  'app.js',
  'core/auth.js',
  'core/boot.js',
  'core/connection.js',
  'core/drive.js',
  'core/env.js',
  'core/errors.js',
  'core/firebase.js',
  'core/router.js',
  'core/serviceWorker.js',
  'core/version.js',
  'data/comments.js',
  'data/feeds.js',
  'data/inputs.js',
  'data/items.js',
  'data/send.js',
  'data/workflow.js',
  'domain/docPreview.js',
  'domain/format.js',
  'domain/notify.js',
  'domain/stages.js',
  'domain/validate.js',
  'ui/bottomSheet.js',
  'ui/checklist.js',
  'ui/comments.js',
  'ui/docPreview.js',
  'ui/driveUpload.js',
  'ui/dom.js',
  'ui/empty.js',
  'ui/motion.js',
  'ui/nav.js',
  'ui/reviewSheet.js',
  'ui/sentTo.js',
  'ui/skeleton.js',
  'ui/timeline.js',
  'ui/toast.js',
  'ui/track.js',
  'views/accountError.js',
  'views/activity.js',
  'views/authShell.js',
  'views/inputs.js',
  'views/internal/inputs.js',
  'views/internal/itemEditor.js',
  'views/internal/items.js',
  'views/internal/send.js',
  'views/internal/shared.js',
  'views/item.js',
  'views/labels.js',
  'views/noAccess.js',
  'views/overview.js',
  'views/placeholder.js',
  'views/reviewActions.js',
  'views/setup.js',
  'views/signin.js',
  'views/work.js',
  'styles/tokens.css',
  'styles/base.css',
  'styles/components.css',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
];

// Third-party files the app cannot start without: the Firebase SDK of index.html's import map and the icons CSS.
// Precached at install (CORS, best effort: a CDN hiccup must not block a new version), so the app opens offline from
// the second visit. A unit test checks this list against index.html. The Google Fonts CSS stays runtime (below).
const PRECACHE_CDN = [
  'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js',
  'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js',
  'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js',
  'https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3.55.0/dist/tabler-icons.min.css',
];

// Versioned third-party files (the version is in the URL): cache-first, cached the first time they are used.
const CACHE_FIRST_PREFIXES = [
  'https://www.gstatic.com/firebasejs/13.4.0/',
  'https://cdn.jsdelivr.net/npm/@tabler/icons-webfont@3.55.0/',
  'https://fonts.gstatic.com/',
];
const FONTS_CSS = { origin: 'https://fonts.googleapis.com', pathname: '/css2' };

const scope = () => self.registration.scope;
const shellUrl = () => new URL('./', scope()).href;

/** This app's cache for this version, e.g. pms-shell-1.0.0/pms/ */
function cacheName(scopeUrl = scope()) {
  return CACHE_PREFIX + APP_VERSION + new URL(scopeUrl).pathname;
}

/** True for an older version's cache of this same app (never another app's cache on the shared origin). */
function isOldCache(key, scopeUrl = scope()) {
  const m = /^pms-shell-(\d+\.\d+\.\d+)(\/.*)$/.exec(key);
  return !!m && m[2] === new URL(scopeUrl).pathname && key !== cacheName(scopeUrl);
}

/**
 * How a request is handled: 'network-first' | 'cache-first' | 'stale-while-revalidate' | 'none'.
 * 'none' means the request is not intercepted at all (Firestore, Auth, other hosts, non-GET, the other app).
 */
function strategyFor(url, method, mode, scopeUrl) {
  if (method !== 'GET') return 'none';
  let u;
  let s;
  try {
    u = new URL(url);
    s = new URL(scopeUrl);
  } catch {
    return 'none';
  }
  if (u.origin === s.origin) {
    if (!u.pathname.startsWith(s.pathname)) return 'none';
    if (mode === 'navigate' || u.pathname === s.pathname || u.pathname === `${s.pathname}index.html`) return 'network-first';
    return 'cache-first';
  }
  if (CACHE_FIRST_PREFIXES.some((p) => u.href.startsWith(p))) return 'cache-first';
  if (u.origin === FONTS_CSS.origin && u.pathname === FONTS_CSS.pathname) return 'stale-while-revalidate';
  return 'none';
}

// Only real successes are kept: same-origin or CORS responses with a 2xx status (never opaque or error responses).
const keepable = (res) => !!res && res.ok === true && (res.type === 'basic' || res.type === 'cors');

function keep(event, cache, request, res) {
  if (!keepable(res)) return;
  const saving = cache.put(request, res.clone()).catch(() => {});
  try { event.waitUntil(saving); } catch { /* the event already ended; the put still runs */ }
}

async function networkFirst(request) {
  try {
    return await fetch(request);
  } catch (err) {
    const cache = await caches.open(cacheName());
    const shell = await cache.match(shellUrl());
    if (shell) return shell;
    throw err;
  }
}

async function cacheFirst(event, request) {
  const cache = await caches.open(cacheName());
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  keep(event, cache, request, res);
  return res;
}

async function staleWhileRevalidate(event, request) {
  const cache = await caches.open(cacheName());
  const hit = await cache.match(request);
  const network = fetch(request)
    .then((res) => { keep(event, cache, request, res); return res; })
    .catch(() => null);
  if (hit) {
    try { event.waitUntil(network); } catch { /* ignore */ }
    return hit;
  }
  return (await network) || Response.error();
}

self.addEventListener('install', (event) => {
  // No skipWaiting here: the new version waits until the user taps Refresh (or every tab is closed).
  event.waitUntil(caches.open(cacheName()).then((cache) => Promise.all([
    cache.addAll(PRECACHE.map((path) => new Request(new URL(path, scope()).href, { cache: 'reload' }))),
    // Versioned URLs, so the browser's HTTP cache may answer. A failure leaves them to the runtime cache-first route.
    cache.addAll(PRECACHE_CDN.map((url) => new Request(url, { mode: 'cors', credentials: 'omit' }))).catch(() => {}),
  ])));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => isOldCache(key)).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const strategy = strategyFor(request.url, request.method, request.mode, scope());
  if (strategy === 'none') return;
  if (strategy === 'network-first') event.respondWith(networkFirst(request));
  else if (strategy === 'cache-first') event.respondWith(cacheFirst(event, request));
  else event.respondWith(staleWhileRevalidate(event, request));
});
