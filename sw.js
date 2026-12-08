/**
 * Kaingo Reserve Map — Offline-First Service Worker
 * Precaches the complete app shell, searchable places index, and overview tiles (Z11-Z13)
 * with HTTP-cache-bypassing `cache: "reload"` on install so map rebuilds always propagate cleanly.
 */
const APP_CACHE = "kaingo-shell-v6";
const TILE_CACHE = "kaingo-tiles-v3";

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
      await Promise.all(
        SHELL_ASSETS.map(async (url) => {
          const resp = await fetch(new Request(url, { cache: "reload" }));
          if (resp && resp.ok) {
            await shellCache.put(url, resp);
          }
        })
      );

      // Warm overview tiles (Z11..Z13) bypassing stale HTTP cache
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
            overviewUrls.map(async (u) => {
              const hit = await tileCache.match(u);
              if (hit) return;
              try {
                const resp = await fetch(new Request(u, { cache: "reload" }));
                if (resp && resp.ok) await tileCache.put(u, resp);
              } catch (_) {}
            })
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
        const resp = await fetch(req, { cache: "no-cache" });
        if (resp && resp.ok) {
          cache.put(req, resp.clone());
        }
        return resp;
      })
    );
    return;
  }

  // Navigation requests: network-first (no-cache) with immediate offline fallback
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req, { cache: "no-cache" })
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

  // Data JSON files: network-first (no-cache) when online so map updates propagate immediately, with offline cache fallback
  if (url.pathname.includes("/data/")) {
    event.respondWith(
      caches.open(APP_CACHE).then(async (cache) => {
        try {
          const resp = await fetch(req, { cache: "no-cache" });
          if (resp && resp.ok) {
            cache.put(req, resp.clone());
            return resp;
          }
        } catch (_) {}
        return cache.match(req);
      })
    );
    return;
  }

  // App Shell assets: Cache-first with background revalidation (no-cache)
  event.respondWith(
    caches.open(APP_CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      const fetchPromise = fetch(req, { cache: "no-cache" })
        .then((resp) => {
          if (resp && resp.ok) cache.put(req, resp.clone());
          return resp;
        })
        .catch(() => cached);
      return cached || fetchPromise;
    })
  );
});
