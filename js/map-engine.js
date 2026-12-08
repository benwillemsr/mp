/**
 * KaingoMapEngine — Zero-dependency 60fps Web Mercator Slippy Map Engine
 * Built for iOS Safari, Android Chrome, and Windows Desktop.
 * Supports 512px Retina PDF tiles, parent-tile fallback, Satellite underlay,
 * Night Drive filter, Reserve boundary overlay, and live GPS canvas rendering.
 */
(function (global) {
  "use strict";

  const TILE_LOGICAL = 256;
  const MAX_LAT = 85.05112878;
  const EARTH_R = 6378137;

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function latLonToWorld(lat, lon, zoom) {
    const clampedLat = clamp(lat, -MAX_LAT, MAX_LAT);
    const sinLat = Math.sin((clampedLat * Math.PI) / 180);
    const scale = TILE_LOGICAL * Math.pow(2, zoom);
    const x = ((lon + 180) / 360) * scale;
    const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
    return { x, y };
  }

  function worldToLatLon(x, y, zoom) {
    const scale = TILE_LOGICAL * Math.pow(2, zoom);
    const lon = (x / scale) * 360 - 180;
    const n = Math.PI - (2 * Math.PI * y) / scale;
    const lat = (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
    return { lat, lon };
  }

  function metersPerPixel(lat, zoom) {
    return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * EARTH_R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function bearingDegrees(lat1, lon1, lat2, lon2) {
    const toRad = Math.PI / 180;
    const y = Math.sin((lon2 - lon1) * toRad) * Math.cos(lat2 * toRad);
    const x =
      Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) -
      Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos((lon2 - lon1) * toRad);
    return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  }

  function pointInPolygon(lat, lon, ring) {
    if (!ring || ring.length < 3) return false;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const yi = ring[i][0], xi = ring[i][1];
      const yj = ring[j][0], xj = ring[j][1];
      const intersect = ((yi > lat) !== (yj > lat)) &&
        (lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-12) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  class KaingoMapEngine {
    constructor(viewportEl, canvasEl, meta, callbacks = {}) {
      this.viewport = viewportEl;
      this.canvas = canvasEl;
      this.ctx = canvasEl.getContext("2d", { alpha: false });
      this.meta = meta;
      this.callbacks = callbacks;

      this.minZoom = 10.5;
      this.maxZoom = 17.5;
      this.tileMinZoom = meta.minZoom || 11;
      this.tileMaxZoom = meta.maxZoom || 15;

      // Build fast Set of valid PDF tiles so we never request empty tiles
      this.tileSet = new Set();
      if (meta.tiles) {
        for (const [z, list] of Object.entries(meta.tiles)) {
          for (const xy of list) {
            this.tileSet.add(`${z}/${xy}`);
          }
        }
      }

      this.centerLat = meta.center[0];
      this.centerLon = meta.center[1];
      this.zoom = 12.2;

      this.style = "paper"; // 'paper' | 'night' | 'satellite'
      this.showBoundary = false;
      this.showTracks = true;

      // Live GPS & Tracks state
      this.gps = null; // { lat, lon, accuracy, heading, speed, timestamp }
      this.tracks = []; // Saved tracks: [{ id, color, visible, segments: [[{lat,lon},...]] }]
      this.activeTrack = null; // In-progress recording track
      this.selectedTrackId = null;

      // Tile image caches
      this.pdfCache = new Map();
      this.satCache = new Map();
      this.maxCacheEntries = 420;

      // Viewport metrics
      this.width = 0;
      this.height = 0;
      this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);

      // Animation / inertia / gestures
      this.anim = null;
      this.velocity = { vx: 0, vy: 0 };
      this.lastMoveTime = 0;
      this.pointers = new Map();
      this.dragStart = null;
      this.pinchState = null;
      this.longPressTimer = null;
      this.longPressTriggered = false;
      this.lastTapTime = 0;
      this.lastTapPos = null;
      this.needsRender = true;
      this.gpsPulsePhase = 0;

      this._resize();
      this._bindEvents();
      this._startLoop();
    }

    _resize() {
      const rect = this.viewport.getBoundingClientRect();
      this.width = Math.max(1, rect.width);
      this.height = Math.max(1, rect.height);
      this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      this.canvas.width = Math.round(this.width * this.dpr);
      this.canvas.height = Math.round(this.height * this.dpr);
      this.requestRender();
      this._notifyView();
    }

    _bindEvents() {
      window.addEventListener("resize", () => this._resize());
      if (window.visualViewport) {
        window.visualViewport.addEventListener("resize", () => this._resize());
      }

      const vp = this.viewport;

      // Pointer Events handle mouse, touch, and pen uniformly on iOS 13+, Android, Windows
      vp.addEventListener("pointerdown", (e) => this._onPointerDown(e));
      vp.addEventListener("pointermove", (e) => this._onPointerMove(e));
      vp.addEventListener("pointerup", (e) => this._onPointerUp(e));
      vp.addEventListener("pointercancel", (e) => this._onPointerUp(e));

      // Prevent default context menu on desktop; use right-click as drop-pin shortcut
      vp.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const rect = vp.getBoundingClientRect();
        const ll = this.screenToLatLon(e.clientX - rect.left, e.clientY - rect.top);
        if (this.callbacks.onLongPress) {
          this.callbacks.onLongPress(ll.lat, ll.lon);
        }
      });

      // Mouse wheel zoom-to-cursor (Windows / Mac / Trackpad)
      vp.addEventListener("wheel", (e) => {
        e.preventDefault();
        this.stopAnimation();
        const rect = vp.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        const delta = -e.deltaY * (e.deltaMode === 1 ? 0.04 : 0.0022);
        const clampedDelta = clamp(delta, -0.8, 0.8);
        this.zoomAtScreenPoint(this.zoom + clampedDelta, sx, sy);
        if (this.callbacks.onUserInteract) this.callbacks.onUserInteract();
      }, { passive: false });

      // Keyboard navigation for Windows desktop accessibility
      vp.addEventListener("keydown", (e) => {
        if (e.target !== vp) return;
        const panStep = 80;
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          this.zoomBy(0.75);
        } else if (e.key === "-" || e.key === "_") {
          e.preventDefault();
          this.zoomBy(-0.75);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          this.panBy(0, panStep);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          this.panBy(0, -panStep);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          this.panBy(panStep, 0);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          this.panBy(-panStep, 0);
        }
      });
    }

    _clearLongPress() {
      if (this.longPressTimer) {
        clearTimeout(this.longPressTimer);
        this.longPressTimer = null;
      }
    }

    _onPointerDown(e) {
      if (e.button === 2) return; // handled by contextmenu
      // Ignore clicks starting on interactive DOM marker buttons
      if (e.target && e.target.closest && e.target.closest(".map-pin-el, .landmark-pill")) {
        return;
      }
      this.stopAnimation();
      this.velocity = { vx: 0, vy: 0 };

      try {
        this.viewport.setPointerCapture(e.pointerId);
      } catch (_) {}

      const rect = this.viewport.getBoundingClientRect();
      const pt = { x: e.clientX - rect.left, y: e.clientY - rect.top, t: performance.now() };
      this.pointers.set(e.pointerId, pt);

      if (this.pointers.size === 1) {
        this.dragStart = {
          x: pt.x,
          y: pt.y,
          lastX: pt.x,
          lastY: pt.y,
          moved: false,
          t: pt.t,
        };
        this.longPressTriggered = false;
        this._clearLongPress();
        this.longPressTimer = setTimeout(() => {
          if (this.pointers.size === 1 && this.dragStart && !this.dragStart.moved) {
            this.longPressTriggered = true;
            const ll = this.screenToLatLon(this.dragStart.x, this.dragStart.y);
            if (navigator.vibrate) {
              try { navigator.vibrate(25); } catch (_) {}
            }
            if (this.callbacks.onLongPress) {
              this.callbacks.onLongPress(ll.lat, ll.lon);
            }
          }
        }, 520);
      } else if (this.pointers.size === 2) {
        this._clearLongPress();
        const [p1, p2] = Array.from(this.pointers.values());
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        this.pinchState = {
          dist: Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1,
          zoom: this.zoom,
          midX,
          midY,
          anchor: this.screenToLatLon(midX, midY),
        };
        this.dragStart = null;
      }
    }

    _onPointerMove(e) {
      if (!this.pointers.has(e.pointerId)) return;
      const rect = this.viewport.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const now = performance.now();
      this.pointers.set(e.pointerId, { x, y, t: now });

      if (this.pointers.size === 1 && this.dragStart) {
        const totalDist = Math.hypot(x - this.dragStart.x, y - this.dragStart.y);
        if (totalDist > 7) {
          this.dragStart.moved = true;
          this._clearLongPress();
          this.viewport.classList.add("is-dragging");
          if (this.callbacks.onUserInteract) this.callbacks.onUserInteract();
        }
        if (this.dragStart.moved) {
          const dx = x - this.dragStart.lastX;
          const dy = y - this.dragStart.lastY;
          const dt = Math.max(8, now - this.lastMoveTime);
          this.velocity.vx = 0.65 * this.velocity.vx + 0.35 * (dx / dt) * 16;
          this.velocity.vy = 0.65 * this.velocity.vy + 0.35 * (dy / dt) * 16;
          this.lastMoveTime = now;
          this.panBy(dx, dy);
        }
        this.dragStart.lastX = x;
        this.dragStart.lastY = y;
      } else if (this.pointers.size === 2 && this.pinchState) {
        const [p1, p2] = Array.from(this.pointers.values());
        const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y) || 1;
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const newZoom = clamp(
          this.pinchState.zoom + Math.log2(dist / this.pinchState.dist),
          this.minZoom,
          this.maxZoom
        );
        // Keep the original anchor lat/lon pinned to the current pinch midpoint
        this.zoom = newZoom;
        const aw = latLonToWorld(this.pinchState.anchor.lat, this.pinchState.anchor.lon, this.zoom);
        const cx = aw.x - (midX - this.width / 2);
        const cy = aw.y - (midY - this.height / 2);
        const c = worldToLatLon(cx, cy, this.zoom);
        this.centerLat = c.lat;
        this.centerLon = c.lon;
        this._clampToReserveArea();
        this.requestRender();
        this._notifyView();
        if (this.callbacks.onUserInteract) this.callbacks.onUserInteract();
      }
    }

    _onPointerUp(e) {
      this._clearLongPress();
      const wasSingle = this.pointers.size === 1;
      const ds = this.dragStart;
      this.pointers.delete(e.pointerId);
      this.viewport.classList.remove("is-dragging");

      if (this.pointers.size < 2) {
        this.pinchState = null;
      }
      if (this.pointers.size === 1) {
        // Transition smoothly back from 2-finger pinch to 1-finger drag
        const rem = Array.from(this.pointers.values())[0];
        this.dragStart = {
          x: rem.x, y: rem.y, lastX: rem.x, lastY: rem.y, moved: true, t: performance.now()
        };
        return;
      }

      this.dragStart = null;
      if (wasSingle && ds && !this.longPressTriggered) {
        if (!ds.moved) {
          const now = performance.now();
          const isDoubleTap =
            this.lastTapPos &&
            now - this.lastTapTime < 300 &&
            Math.hypot(ds.x - this.lastTapPos.x, ds.y - this.lastTapPos.y) < 32;

          if (isDoubleTap) {
            this.lastTapTime = 0;
            this.lastTapPos = null;
            const ll = this.screenToLatLon(ds.x, ds.y);
            this.flyTo(ll.lat, ll.lon, clamp(this.zoom + 1.2, this.minZoom, this.maxZoom), 260);
          } else {
            this.lastTapTime = now;
            this.lastTapPos = { x: ds.x, y: ds.y };
            const ll = this.screenToLatLon(ds.x, ds.y);
            if (this.callbacks.onTap) {
              this.callbacks.onTap(ll.lat, ll.lon, ds.x, ds.y);
            }
          }
        } else if (performance.now() - this.lastMoveTime < 80) {
          // Apply gentle inertia coast
          if (Math.hypot(this.velocity.vx, this.velocity.vy) > 1.5) {
            this.anim = { type: "inertia" };
          }
        }
      }
    }

    _clampToReserveArea() {
      // Allow generous panning margin around Kaingo Reserve (~25km padding) so GPS outside reserve still works
      const b = this.meta.bounds;
      const padLat = 0.35;
      const padLon = 0.40;
      this.centerLat = clamp(this.centerLat, b.south - padLat, b.north + padLat);
      this.centerLon = clamp(this.centerLon, b.west - padLon, b.east + padLon);
    }

    latLonToScreen(lat, lon) {
      const cw = latLonToWorld(this.centerLat, this.centerLon, this.zoom);
      const pw = latLonToWorld(lat, lon, this.zoom);
      return {
        x: this.width / 2 + (pw.x - cw.x),
        y: this.height / 2 + (pw.y - cw.y),
      };
    }

    screenToLatLon(sx, sy) {
      const cw = latLonToWorld(this.centerLat, this.centerLon, this.zoom);
      return worldToLatLon(cw.x + (sx - this.width / 2), cw.y + (sy - this.height / 2), this.zoom);
    }

    panBy(dx, dy) {
      const cw = latLonToWorld(this.centerLat, this.centerLon, this.zoom);
      const next = worldToLatLon(cw.x - dx, cw.y - dy, this.zoom);
      this.centerLat = next.lat;
      this.centerLon = next.lon;
      this._clampToReserveArea();
      this.requestRender();
      this._notifyView();
    }

    zoomAtScreenPoint(newZoom, sx, sy) {
      const targetZoom = clamp(newZoom, this.minZoom, this.maxZoom);
      if (Math.abs(targetZoom - this.zoom) < 1e-4) return;
      const anchor = this.screenToLatLon(sx, sy);
      this.zoom = targetZoom;
      const aw = latLonToWorld(anchor.lat, anchor.lon, this.zoom);
      const cx = aw.x - (sx - this.width / 2);
      const cy = aw.y - (sy - this.height / 2);
      const c = worldToLatLon(cx, cy, this.zoom);
      this.centerLat = c.lat;
      this.centerLon = c.lon;
      this._clampToReserveArea();
      this.requestRender();
      this._notifyView();
    }

    zoomBy(delta) {
      this.flyTo(this.centerLat, this.centerLon, clamp(this.zoom + delta, this.minZoom, this.maxZoom), 220);
    }

    stopAnimation() {
      this.anim = null;
    }

    flyTo(lat, lon, targetZoom = null, duration = 420) {
      const endZoom = targetZoom == null ? this.zoom : clamp(targetZoom, this.minZoom, this.maxZoom);
      this.anim = {
        type: "fly",
        startTime: performance.now(),
        duration,
        startLat: this.centerLat,
        startLon: this.centerLon,
        startZoom: this.zoom,
        endLat: lat,
        endLon: lon,
        endZoom,
      };
      this.requestRender();
    }

    fitBounds(bounds, padPx = 36, animate = true) {
      const pad = Math.min(padPx, this.width * 0.12, this.height * 0.12);
      const availW = Math.max(100, this.width - pad * 2);
      const availH = Math.max(100, this.height - pad * 2);
      const w0 = latLonToWorld(bounds.north, bounds.west, 0);
      const w1 = latLonToWorld(bounds.south, bounds.east, 0);
      const spanX = Math.max(1e-6, Math.abs(w1.x - w0.x));
      const spanY = Math.max(1e-6, Math.abs(w1.y - w0.y));
      const zx = Math.log2(availW / spanX);
      const zy = Math.log2(availH / spanY);
      const z = clamp(Math.min(zx, zy), this.minZoom, this.maxZoom);
      const midLat = (bounds.north + bounds.south) / 2;
      const midLon = (bounds.west + bounds.east) / 2;
      if (animate) {
        this.flyTo(midLat, midLon, z, 420);
      } else {
        this.centerLat = midLat;
        this.centerLon = midLon;
        this.zoom = z;
        this.requestRender();
        this._notifyView();
      }
    }

    setStyle(style) {
      this.style = style;
      document.body.setAttribute("data-theme", style);
      this.requestRender();
    }

    setShowBoundary(flag) {
      this.showBoundary = !!flag;
      this.requestRender();
    }

    setGps(gpsData) {
      this.gps = gpsData;
      this.requestRender();
    }

    setTracks(tracks, selectedTrackId = null) {
      this.tracks = Array.isArray(tracks) ? tracks : [];
      this.selectedTrackId = selectedTrackId;
      this.requestRender();
    }

    setActiveTrack(track) {
      this.activeTrack = track || null;
      this.requestRender();
    }

    setShowTracks(flag) {
      this.showTracks = !!flag;
      this.requestRender();
    }

    fitPoints(points, padPx = 56, animate = true) {
      if (!points || points.length === 0) return;
      let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity;
      for (const p of points) {
        const lat = Array.isArray(p) ? p[0] : p.lat;
        const lon = Array.isArray(p) ? p[1] : p.lon;
        if (lat < south) south = lat;
        if (lat > north) north = lat;
        if (lon < west) west = lon;
        if (lon > east) east = lon;
      }
      if (Math.abs(north - south) < 0.0004 && Math.abs(east - west) < 0.0004) {
        this.flyTo((north + south) / 2, (east + west) / 2, Math.max(this.zoom, 15.4), animate ? 420 : 0);
        return;
      }
      this.fitBounds({ south, north, west, east }, padPx, animate);
    }

    requestRender() {
      this.needsRender = true;
    }

    _notifyView() {
      if (this.callbacks.onViewChange) {
        this.callbacks.onViewChange({
          lat: this.centerLat,
          lon: this.centerLon,
          zoom: this.zoom,
          mpp: metersPerPixel(this.centerLat, this.zoom),
        });
      }
    }

    _getTile(cache, key, url) {
      const existing = cache.get(key);
      if (existing) {
        existing.lastUsed = performance.now();
        return existing;
      }
      const entry = { img: new Image(), loaded: false, error: false, lastUsed: performance.now() };
      if (url.startsWith("http")) {
        entry.img.crossOrigin = "anonymous";
      }
      entry.img.onload = () => {
        entry.loaded = true;
        this.requestRender();
      };
      entry.img.onerror = () => {
        entry.error = true;
      };
      entry.img.src = url;
      cache.set(key, entry);

      // Evict oldest tiles if cache grows too large
      if (cache.size > this.maxCacheEntries) {
        let oldestKey = null;
        let oldestTime = Infinity;
        for (const [k, v] of cache.entries()) {
          if (v.lastUsed < oldestTime) {
            oldestTime = v.lastUsed;
            oldestKey = k;
          }
        }
        if (oldestKey) cache.delete(oldestKey);
      }
      return entry;
    }

    _findAncestorTile(cache, z, x, y, minZ) {
      let cz = z - 1;
      let cx = x >> 1;
      let cy = y >> 1;
      while (cz >= minZ) {
        const entry = cache.get(`${cz}/${cx}/${cy}`);
        if (entry && entry.loaded) {
          const factor = 1 << (z - cz);
          const subX = x - cx * factor;
          const subY = y - cy * factor;
          return { img: entry.img, factor, subX, subY };
        }
        cz--;
        cx >>= 1;
        cy >>= 1;
      }
      return null;
    }

    _drawTileLayer(ctx, mode) {
      const isSat = mode === "satellite";
      const cache = isSat ? this.satCache : this.pdfCache;
      const minZ = isSat ? 10 : this.tileMinZoom;
      const maxZ = isSat ? 17 : this.tileMaxZoom;
      const targetZ = clamp(Math.round(this.zoom), minZ, maxZ);

      const scaleFactor = Math.pow(2, this.zoom - targetZ);
      const drawTileSize = TILE_LOGICAL * scaleFactor;
      const cw = latLonToWorld(this.centerLat, this.centerLon, targetZ);

      const halfW = this.width / (2 * scaleFactor);
      const halfH = this.height / (2 * scaleFactor);

      const minTx = Math.floor((cw.x - halfW) / TILE_LOGICAL);
      const maxTx = Math.floor((cw.x + halfW) / TILE_LOGICAL);
      const minTy = Math.floor((cw.y - halfH) / TILE_LOGICAL);
      const maxTy = Math.floor((cw.y + halfH) / TILE_LOGICAL);
      const maxCoord = (1 << targetZ) - 1;

      for (let tx = minTx; tx <= maxTx; tx++) {
        if (tx < 0 || tx > maxCoord) continue;
        for (let ty = minTy; ty <= maxTy; ty++) {
          if (ty < 0 || ty > maxCoord) continue;
          const key = `${targetZ}/${tx}/${ty}`;

          if (!isSat && !this.tileSet.has(key)) {
            continue; // Skip blank tiles outside PDF footprint cleanly
          }

          const url = isSat
            ? `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${targetZ}/${ty}/${tx}`
            : `./tiles/${targetZ}/${tx}/${ty}.png`;

          const entry = this._getTile(cache, key, url);
          const dx = this.width / 2 + (tx * TILE_LOGICAL - cw.x) * scaleFactor;
          const dy = this.height / 2 + (ty * TILE_LOGICAL - cw.y) * scaleFactor;

          if (entry.loaded) {
            ctx.drawImage(entry.img, dx, dy, drawTileSize + 0.5, drawTileSize + 0.5);
          } else {
            const anc = this._findAncestorTile(cache, targetZ, tx, ty, minZ);
            if (anc) {
              const sw = anc.img.width / anc.factor;
              const sh = anc.img.height / anc.factor;
              ctx.drawImage(
                anc.img,
                anc.subX * sw,
                anc.subY * sh,
                sw,
                sh,
                dx,
                dy,
                drawTileSize + 0.5,
                drawTileSize + 0.5
              );
            }
          }
        }
      }
    }

    _drawBoundary(ctx) {
      const ring = this.meta.boundary;
      if (!ring || ring.length < 3) return;
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < ring.length; i++) {
        const pt = this.latLonToScreen(ring[i][0], ring[i][1]);
        if (i === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      }
      ctx.closePath();
      ctx.fillStyle = this.style === "satellite" ? "rgba(229, 161, 36, 0.08)" : "rgba(27, 59, 43, 0.06)";
      ctx.fill();
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = this.style === "satellite" ? "#F5C451" : "#1B3B2B";
      ctx.setLineDash([8, 5]);
      ctx.stroke();
      ctx.restore();
    }

    _drawTrackSegments(ctx, segments, color, lineWidth, isSelected, isLive) {
      if (!segments || segments.length === 0) return;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Draw crisp casing outline first for sunlight & satellite readability
      ctx.beginPath();
      let firstPt = null;
      let lastPt = null;
      for (const seg of segments) {
        if (!seg || seg.length === 0) continue;
        for (let i = 0; i < seg.length; i++) {
          const pt = this.latLonToScreen(seg[i].lat, seg[i].lon);
          if (!firstPt) firstPt = pt;
          lastPt = pt;
          if (i === 0) ctx.moveTo(pt.x, pt.y);
          else ctx.lineTo(pt.x, pt.y);
        }
      }

      const casingColor = this.style === "night" ? "rgba(18, 26, 22, 0.9)" : "rgba(255, 255, 255, 0.92)";
      ctx.strokeStyle = casingColor;
      ctx.lineWidth = lineWidth + 3.2;
      ctx.stroke();

      ctx.strokeStyle = color || "#DC2626";
      ctx.lineWidth = lineWidth;
      ctx.stroke();

      // Start & end markers for selected or live tracks
      if (firstPt && (isSelected || isLive)) {
        ctx.beginPath();
        ctx.arc(firstPt.x, firstPt.y, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = "#16A34A";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#FFFFFF";
        ctx.stroke();
      }
      if (lastPt && isSelected && !isLive) {
        ctx.beginPath();
        ctx.arc(lastPt.x, lastPt.y, 5.5, 0, Math.PI * 2);
        ctx.fillStyle = color || "#DC2626";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#FFFFFF";
        ctx.stroke();
      }

      ctx.restore();
    }

    _drawTracks(ctx) {
      if (this.showTracks && this.tracks.length > 0) {
        // Draw non-selected tracks first, then selected track on top
        for (const trk of this.tracks) {
          if (trk.visible === false || trk.id === this.selectedTrackId) continue;
          this._drawTrackSegments(ctx, trk.segments, trk.color || "#2563EB", 3.4, false, false);
        }
        if (this.selectedTrackId) {
          const sel = this.tracks.find((t) => t.id === this.selectedTrackId);
          if (sel && sel.visible !== false) {
            this._drawTrackSegments(ctx, sel.segments, sel.color || "#2563EB", 5.0, true, false);
          }
        }
      }

      if (this.activeTrack && this.activeTrack.segments) {
        this._drawTrackSegments(ctx, this.activeTrack.segments, this.activeTrack.color || "#DC2626", 4.6, true, true);
      }
    }

    _drawGps(ctx) {
      if (!this.gps) return;
      const pt = this.latLonToScreen(this.gps.lat, this.gps.lon);
      // Skip if wildly offscreen
      if (pt.x < -300 || pt.x > this.width + 300 || pt.y < -300 || pt.y > this.height + 300) return;

      const mpp = metersPerPixel(this.gps.lat, this.zoom);
      const accRadius = clamp((this.gps.accuracy || 10) / mpp, 14, 180);

      ctx.save();

      // Accuracy halo
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, accRadius, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(37, 99, 235, 0.14)";
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = "rgba(37, 99, 235, 0.42)";
      ctx.stroke();

      // Heading cone if available
      if (typeof this.gps.heading === "number" && !Number.isNaN(this.gps.heading)) {
        const rad = ((this.gps.heading - 90) * Math.PI) / 180;
        const spread = 0.42;
        const coneLen = 36;
        const grad = ctx.createRadialGradient(pt.x, pt.y, 4, pt.x, pt.y, coneLen);
        grad.addColorStop(0, "rgba(37, 99, 235, 0.55)");
        grad.addColorStop(1, "rgba(37, 99, 235, 0.0)");
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y);
        ctx.arc(pt.x, pt.y, coneLen, rad - spread, rad + spread);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();
      }

      // Soft pulsing outer ring
      const pulse = 1 + 0.45 * Math.sin(this.gpsPulsePhase);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 11 * pulse, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(37, 99, 235, 0.22)";
      ctx.fill();

      // Core GPS puck
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 8, 0, Math.PI * 2);
      ctx.fillStyle = "#FFFFFF";
      ctx.shadowColor = "rgba(0,0,0,0.3)";
      ctx.shadowBlur = 5;
      ctx.fill();
      ctx.shadowBlur = 0;

      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = "#2563EB";
      ctx.fill();

      ctx.restore();
    }

    _render() {
      const ctx = this.ctx;
      ctx.save();
      ctx.scale(this.dpr, this.dpr);

      // Background
      if (this.style === "night") {
        ctx.fillStyle = "#121A16";
      } else if (this.style === "satellite") {
        ctx.fillStyle = "#16211B";
      } else {
        ctx.fillStyle = "#FAF8F2";
      }
      ctx.fillRect(0, 0, this.width, this.height);

      // Optional Satellite underlay (online)
      if (this.style === "satellite") {
        this._drawTileLayer(ctx, "satellite");
      }

      // Georeferenced PDF Map layer
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      if (this.style === "night") {
        ctx.filter = "invert(0.92) hue-rotate(180deg) brightness(1.06)";
      } else if (this.style === "satellite") {
        ctx.filter = "drop-shadow(0 0 1.2px rgba(255,255,255,0.85))";
      }
      this._drawTileLayer(ctx, "pdf");
      ctx.restore();

      if (this.showBoundary) {
        this._drawBoundary(ctx);
      }

      this._drawTracks(ctx);
      this._drawGps(ctx);
      ctx.restore();
    }

    _startLoop() {
      const tick = (now) => {
        if (this.anim) {
          if (this.anim.type === "fly") {
            const t = clamp((now - this.anim.startTime) / this.anim.duration, 0, 1);
            // Smooth ease-out cubic
            const ease = 1 - Math.pow(1 - t, 3);
            this.centerLat = this.anim.startLat + (this.anim.endLat - this.anim.startLat) * ease;
            this.centerLon = this.anim.startLon + (this.anim.endLon - this.anim.startLon) * ease;
            this.zoom = this.anim.startZoom + (this.anim.endZoom - this.anim.startZoom) * ease;
            this._clampToReserveArea();
            this.needsRender = true;
            this._notifyView();
            if (t >= 1) this.anim = null;
          } else if (this.anim.type === "inertia") {
            this.velocity.vx *= 0.92;
            this.velocity.vy *= 0.92;
            if (Math.hypot(this.velocity.vx, this.velocity.vy) < 0.35) {
              this.anim = null;
            } else {
              this.panBy(this.velocity.vx, this.velocity.vy);
            }
          }
        }

        if (this.gps) {
          this.gpsPulsePhase += 0.06;
          this.needsRender = true;
        }

        if (this.needsRender) {
          this.needsRender = false;
          this._render();
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    }
  }

  global.KaingoMapEngine = KaingoMapEngine;
  global.KaingoGeo = {
    haversineMeters,
    bearingDegrees,
    pointInPolygon,
    metersPerPixel,
  };
})(window);
