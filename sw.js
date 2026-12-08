/**
 * Kaingo Reserve Map — Offline-First Service Worker
 * Precaches the complete app shell, searchable places index, and overview tiles (Z11-Z13),
 * and caches HD tiles (Z14-Z15) into kaingo-tiles-v1 on demand or via the Offline button.
 */
const APP_CACHE = "kaingo-shell-v2";
const TILE_CACHE = "kaingo-tiles-v1";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./css/styles.css",
  "./js/map-engine.js",
  "./js/app.js",
  "./data/map-meta.json",
  "./data/places.json",
  "./icons/favicon-32.png",
  "./icons/apple-touch-icon.png",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const shellCache = await caches.open(APP_CACHE);
      await shellCache.addAll(SHELL_ASSETS);

      // Warm overview tiles (Z11..Z13 = 44 tiny tiles) so reserve works offline immediately
      try {
        const metaResp = await shellCache.match("./data/map-meta.json");
        if (metaResp) {
          const meta = await metaResp.json();
          const tileCache = await caches.open(TILE_CACHE);
          const overviewUrls = [];
          for (const z of ["11", "12", "13"]) {
            for (const xy of meta.tiles[z] || []) {
              overviewUrls.push(`./tiles/${z}/${xy}.png`);
            }
          }
          await Promise.all(
            overviewUrls.map((u) =>
              tileCache.match(u).then((hit) => (hit ? null : tileCache.add(u).catch(() => null)))
            )
          );
        }
      } catch (_) {}

      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== APP_CACHE && k !== TILE_CACHE)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);

  // Only intercept same-origin requests; let external satellite tiles go straight to network
  if (url.origin !== self.location.origin) {
    return;
  }

  // Local georeferenced PDF tiles: Cache-first (instant offline)
  if (url.pathname.includes("/tiles/")) {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const resp = await fetch(req);
        if (resp && resp.ok) {
          cache.put(req, resp.clone());
        }
        return resp;
      })
    );
    return;
  }

  // Navigation requests: serve cached index.html cleanly if offline
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp && resp.ok) {
            caches.open(APP_CACHE).then((c) => c.put("./index.html", resp.clone()));
          }
          return resp;
        })
        .catch(() => caches.match("./index.html"))
    );
    return;
  }

  // App Shell & Data assets: Cache-first with background refresh
  event.respondWith(
    caches.open(APP_CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      const fetchPromise = fetch(req)
        .then((resp) => {
          if (resp && resp.ok) cache.put(req, resp.clone());
          return resp;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
