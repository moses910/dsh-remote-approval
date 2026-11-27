/**
 * T6 phone service worker: cache the app shell so the PWA opens instantly and
 * works over flaky mobile networks. It deliberately only handles same-origin GETs;
 * all ntfy traffic (another origin) is left entirely to the browser.
 */

const CACHE = 'dsh-ra-phone-v1';
const SHELL = ['./', './index.html', './app.js', './crypto.js', './urls.js', './manifest.webmanifest', './icon.svg'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Cache-first for the shell; a cache miss falls back to the network.
  event.respondWith(
    caches.match(request).then((cached) => cached ?? fetch(request)),
  );
});
