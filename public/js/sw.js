// Service worker: cache-first for vendored libs, stale-while-revalidate for
// app CSS/JS, and network-only for dynamic/authenticated routes & /manifest.json.
const CACHE = 'studio-os-v3';
const STATIC = ['/vendor/pico.min.css', '/vendor/htmx.min.js', '/css/custom.css', '/js/theme.js'];
const SWR_PREFIXES = ['/css/', '/js/'];
const BYPASS_PREFIXES = ['/admin', '/me', '/setup', '/staff', '/instructor', '/webhooks', '/manifest.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(STATIC)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (BYPASS_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(p + '/'))) {
    return;
  }

  if (SWR_PREFIXES.some((p) => url.pathname.startsWith(p))) {
    event.respondWith(
      caches.open(CACHE).then((cache) =>
        cache.match(event.request).then((cached) => {
          const networkFetch = fetch(event.request).then((res) => {
            if (res && res.ok) cache.put(event.request, res.clone());
            return res;
          });
          if (cached) {
            networkFetch.catch(() => {});
            return cached;
          }
          return networkFetch;
        })
      )
    );
    return;
  }

  if (STATIC.includes(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((hit) => hit || fetch(event.request))
    );
  }
});
