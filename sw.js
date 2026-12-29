/**
 * rod-space - Minimalist Service Worker
 * Redline: ONLY caches same-origin static UI shell assets.
 * Strictly bypasses ALL cross-origin API requests (e.g., api.github.com) and non-GET requests.
 */

const CACHE_NAME = 'rod-space-shell-v1';

const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './app/app-styles.css',
  './app/app-ui.js',
  './app/onboarding-pairing.js',
  './app/space-manager.js',
  './rod-core/rod-telemetry.js',
  './rod-core/rod-crypto.js',
  './rod-core/rod-storage-idb.js',
  './rod-core/rod-sync-engine.js',
  './rod-core/drivers/driver-github.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // 1. Never intercept non-GET requests
  if (request.method !== 'GET') return;

  // 2. Strictly bypass ALL cross-origin requests (e.g., api.github.com, cloud storage)
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 3. Same-origin static shell: Network-first with offline cache fallback
  event.respondWith(
    fetch(request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {});
        }
        return networkResponse;
      })
      .catch(() =>
        caches.match(request).then((cached) => {
          if (cached) return cached;
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('Offline', { status: 503, statusText: 'Offline' });
        })
      )
  );
});