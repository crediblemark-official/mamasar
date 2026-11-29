// Mamasar Progressive Web App (PWA) Service Worker
const CACHE_NAME = 'mamasar-pwa-v3';
const MAX_RUNTIME_CACHE_ENTRIES = 80;
const NAVIGATE_TIMEOUT_MS = 600;

async function trimRuntimeCache(cacheName) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  if (keys.length <= MAX_RUNTIME_CACHE_ENTRIES) return;
  const excess = keys.length - MAX_RUNTIME_CACHE_ENTRIES;
  for (let i = 0; i < excess; i++) {
    if (!STATIC_PRECACHE.includes(new URL(keys[i].url).pathname)) {
      await cache.delete(keys[i]);
    }
  }
}

const STATIC_PRECACHE = [
  '/',
  '/?source=pwa',
  '/offline.html',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
];

// 1. Install Event: Cache Core App Shell
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_PRECACHE))
      .then(() => self.skipWaiting())
  );
});

// 2. Activate Event: Clean up outdated caches, enable navigation preload & claim clients immediately
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.enable();
        } catch (_) {}
      }
      const cacheNames = await caches.keys();
      await Promise.all(
        cacheNames.map((name) => {
          if (name !== CACHE_NAME) {
            return caches.delete(name);
          }
        })
      );
      await self.clients.claim();
    })()
  );
});

// 3. Fetch Event Strategy:
// - Non-GET requests: Network only
// - API calls (/api/*): Network only
// - HTML Page Navigation: Network-First (with Navigation Preload) -> Cache -> offline.html fallback
// - Static Assets (images, css, js, fonts): Stale-While-Revalidate
self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Only handle HTTP/HTTPS GET requests
  if (request.method !== 'GET') return;
  if (!request.url.startsWith('http')) return;

  const url = new URL(request.url);

  // Skip dynamic API and authenticated private routes from caching (Use preload or direct network)
  if (
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/uploads/') ||
    url.pathname.startsWith('/dashboard') ||
    url.pathname.startsWith('/admin') ||
    url.pathname.startsWith('/login') ||
    url.pathname.startsWith('/masuk') ||
    url.pathname.startsWith('/buka-toko') ||
    url.pathname.startsWith('/daftar-kader') ||
    url.pathname.startsWith('/daftar-petugas')
  ) {
    if (request.mode === 'navigate') {
      event.respondWith(
        (async () => {
          try {
            const preload = await event.preloadResponse;
            if (preload) return preload;
          } catch (_) {}
          return fetch(request);
        })()
      );
    }
    return;
  }

  // Strategy A: HTML Page Navigations
  // Network-First with fast timeout fallback to cache so PWA splash screen dismisses quickly
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME);
        const cachedResponse =
          (await cache.match(request)) ||
          (url.pathname === '/' ? await cache.match('/') : null);

        const networkPromise = (async () => {
          let preload = null;
          try {
            preload = await event.preloadResponse;
          } catch (_) {}

          const networkResponse = preload || (await fetch(request));
          if (networkResponse && networkResponse.status === 200) {
            const responseClone = networkResponse.clone();
            cache.put(request, responseClone).then(() => trimRuntimeCache(CACHE_NAME));
          }
          return networkResponse;
        })();

        if (cachedResponse) {
          event.waitUntil(networkPromise.catch(() => {}));
          const timeoutPromise = new Promise((resolve) =>
            setTimeout(() => resolve(null), NAVIGATE_TIMEOUT_MS)
          );
          try {
            const fastNetwork = await Promise.race([networkPromise, timeoutPromise]);
            if (fastNetwork) return fastNetwork;
          } catch (_) {}
          return cachedResponse;
        }

        try {
          return await networkPromise;
        } catch (_) {
          const offlinePage = await cache.match('/offline.html');
          return (
            offlinePage ||
            new Response('Sedang offline', {
              status: 503,
              headers: { 'Content-Type': 'text/plain' },
            })
          );
        }
      })()
    );
    return;
  }

  // Strategy B: Static Assets
  // - Content-hashed /_astro/ bundles: Cache-First (immutable, avoids redundant re-fetch)
  // - Other assets (images, css, js, fonts): Stale-While-Revalidate with bounded cache
  const isImmutableBundle = url.origin === self.location.origin && url.pathname.includes('/_astro/');
  const isStaticAsset =
    isImmutableBundle ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css') ||
    url.pathname.endsWith('.svg') ||
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.jpg') ||
    url.pathname.endsWith('.webp') ||
    url.pathname.endsWith('.woff2') ||
    url.pathname.endsWith('.ico');

  if (isImmutableBundle) {
    event.respondWith(
      caches.match(request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;
        return fetch(request).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const responseClone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(request, responseClone).then(() => trimRuntimeCache(CACHE_NAME));
            });
          }
          return networkResponse;
        });
      })
    );
    return;
  }

  if (isStaticAsset) {
    event.respondWith(
      caches.match(request).then((cachedResponse) => {
        const fetchPromise = fetch(request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              const responseClone = networkResponse.clone();
              caches.open(CACHE_NAME).then((cache) => {
                cache.put(request, responseClone).then(() => trimRuntimeCache(CACHE_NAME));
              });
            }
            return networkResponse;
          })
          .catch(() => cachedResponse);

        return cachedResponse || fetchPromise;
      })
    );
  }
});
