/**
 * T6 phone service worker: cache the app shell so the PWA opens instantly, and show
 * the owner a notification when an escalation arrives.
 *
 * Two kinds of message reach this worker, and they are deliberately different:
 *
 * - a **push** from the host (Web Push, RFC 8291) carries the tool name and the
 *   agent's reason, encrypted end to end to this device. It is what reaches a locked
 *   screen without any other app installed.
 * - the app shell's cache-first fetch keeps the page working over a flaky network.
 *
 * All ntfy traffic is another origin and is left entirely to the browser.
 */

/**
 * Bumping this name is what makes an installed copy pick up a new shell: the worker is
 * cache-first, so a changed `app.js` is invisible until the cache name changes and the
 * old caches are deleted on activate.
 */
const CACHE = 'dsh-ra-phone-v8';
// Versioned the same way the page references them: a cache lookup is keyed by the
// full URL, so a bumped query is what lets a stale worker miss its own cache and
// fetch the new module instead of serving the old one forever.
const SHELL = ['./', './index.html', './app.js?v=8', './crypto.js?v=8', './urls.js?v=8', './manifest.webmanifest', './icon.svg'];
/** Where a notification goes when the payload does not say. */
const DEFAULT_URL = './';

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

/**
 * A push must call `showNotification`, or the browser revokes the subscription for
 * misbehaving. The payload is already decrypted by the browser at this point.
 */
self.addEventListener('push', (event) => {
  /** @type {{ title?: string, body?: string, requestId?: string, url?: string }} */
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    // A push that is not JSON still deserves a notification; keep it generic.
    payload = {};
  }

  const title = typeof payload.title === 'string' && payload.title.length > 0
    ? payload.title
    : 'DSH approval requested';
  const body = typeof payload.body === 'string' && payload.body.length > 0
    ? payload.body
    : 'A sandbox escalation is waiting for your decision.';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: './icon.svg',
      badge: './icon.svg',
      // One notification per request: a redelivered push replaces, never stacks.
      tag: payload.requestId ? `dsh-approval-${payload.requestId}` : 'dsh-approval',
      // Keep it on screen until the owner deals with it.
      requireInteraction: true,
      data: { url: payload.url || DEFAULT_URL, requestId: payload.requestId },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || DEFAULT_URL, self.location.origin).href;

  event.waitUntil(
    (async () => {
      // Prefer an already-open approver: focus it instead of opening a second tab.
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        if (client.url.startsWith(self.location.origin)) {
          await client.focus();
          if (typeof client.navigate === 'function') await client.navigate(target);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
