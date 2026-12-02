// Wickline service worker: caches the app shell so "Add to Home screen" opens
// a standalone app that still loads offline. Live data is NEVER cached: /api/*
// goes to the network only, and cross-origin fetches (exchanges, Yahoo) are
// left alone. Navigation is network-first (fresh shell when online, cached
// shell when offline); static assets are cache-first.
//
// Bump CACHE when the shell files change, or the new worker will keep serving
// the old shell until the browser notices the worker file itself changed.

const CACHE = 'wickline-shell-v1';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'favicon.svg',
  'css/style.css',
  'css/community.css',
  'css/options.css',
  'js/first-paint.js',
  'js/app.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  // Live data and anything off-site: network only, never cached.
  if (url.pathname.startsWith('/api/') || url.origin !== self.location.origin) return;
  if (e.request.mode === 'navigate') {
    // Fresh shell when online; cached shell when offline.
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
          return res;
        })
        .catch(() => caches.match(e.request).then((r) => r || caches.match('index.html'))),
    );
    return;
  }
  // Static assets: cache first, populate on the way through.
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    })),
  );
});
