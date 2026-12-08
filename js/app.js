/**
 * Kaingo Reserve Map PWA — Application Controller
 * Searchable PDF map features, live GPS telemetry, labeled custom pins,
 * GeoJSON/GPX export & import, offline tile downloader, and cross-platform PWA install.
 */
(function () {
  "use strict";

  const TILE_CACHE_NAME = "kaingo-tiles-v3";
  const STORAGE_KEY_PINS = "kaingo_pins_v1";
  const STORAGE_KEY_TRACKS = "kaingo_tracks_v1";
  const STORAGE_KEY_TRACK_DRAFT = "kaingo_active_track_draft_v1";
  const STORAGE_KEY_PREFS = "kaingo_prefs_v1";

  const ENHANCED_LANDMARK_TYPES = new Set([
    "Bridge",
    "Camp",
    "Gate",
    "Lodge",
    "Rest Area",
    "View Point",
    "Workshop",
    "Pan",
    "Dam",
    "Waterhole",
  ]);

  const CATEGORY_META = {
    road: { label: "Road", color: "#DC2626" },
    lodge: { label: "Lodge / Camp", color: "#B45309" },
    facility: { label: "Gate / Bridge / Workshop", color: "#334155" },
    water: { label: "Dam / Pan / Waterhole", color: "#0284C7" },
    lookout: { label: "View Point / Rest Area", color: "#7C3AED" },
    plains: { label: "Plains / Area", color: "#15803D" },
    river: { label: "River", color: "#0A93FC" },
    pin: { label: "Saved Pin", color: "#E5A124" },
    track: { label: "GPS Track", color: "#2563EB" },
  };

  const PIN_CAT_LABELS = {
    sighting: "Wildlife Sighting",
    poi: "Point of Interest",
    camp: "Camp / Lodge",
    water: "Water / Dam",
    gate: "Gate / Fence",
    hazard: "Road / Maintenance",
  };

  /* ---------- IndexedDB + localStorage Resilient Store (Pins & Tracks) ---------- */
  const DataStore = {
    dbPromise: null,
    openDB() {
      if (this.dbPromise) return this.dbPromise;
      this.dbPromise = new Promise((resolve) => {
        if (!("indexedDB" in window)) return resolve(null);
        let settled = false;
        const finish = (val) => {
          if (!settled) {
            settled = true;
            resolve(val);
          }
        };
        // Safety fallback so a blocked DB upgrade in another tab never hangs app init
        const timer = setTimeout(() => finish(null), 1500);
        try {
          const req = indexedDB.open("kaingo_map_db", 2);
          req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains("pins")) {
              db.createObjectStore("pins", { keyPath: "id" });
            }
            if (!db.objectStoreNames.contains("tracks")) {
              db.createObjectStore("tracks", { keyPath: "id" });
            }
          };
          req.onblocked = () => {
            clearTimeout(timer);
            finish(null);
          };
          req.onsuccess = () => {
            clearTimeout(timer);
            const db = req.result;
            db.onversionchange = () => {
              db.close();
              this.dbPromise = null;
            };
            finish(db);
          };
          req.onerror = () => {
            clearTimeout(timer);
            finish(null);
          };
        } catch (_) {
          clearTimeout(timer);
          finish(null);
        }
      });
      return this.dbPromise;
    },

    async loadAll(storeName, localKey) {
      const db = await this.openDB();
      if (db && db.objectStoreNames.contains(storeName)) {
        const items = await new Promise((resolve) => {
          try {
            const tx = db.transaction(storeName, "readonly");
            const req = tx.objectStore(storeName).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => resolve(null);
          } catch (_) {
            resolve(null);
          }
        });
        if (Array.isArray(items) && items.length > 0) {
          this._mirrorLocal(localKey, items);
          return items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
      }
      try {
        const raw = localStorage.getItem(localKey);
        const parsed = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) {
          return parsed.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
      } catch (_) {}
      return [];
    },

    async save(storeName, localKey, item, allList) {
      const db = await this.openDB();
      if (db && db.objectStoreNames.contains(storeName)) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(storeName, "readwrite");
            tx.objectStore(storeName).put(item);
            tx.oncomplete = resolve;
            tx.onerror = resolve;
          } catch (_) {
            resolve();
          }
        });
      }
      this._mirrorLocal(localKey, allList);
    },

    async remove(storeName, localKey, id, allList) {
      const db = await this.openDB();
      if (db && db.objectStoreNames.contains(storeName)) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(storeName, "readwrite");
            tx.objectStore(storeName).delete(id);
            tx.oncomplete = resolve;
            tx.onerror = resolve;
          } catch (_) {
            resolve();
          }
        });
      }
      this._mirrorLocal(localKey, allList);
    },

    _mirrorLocal(key, list) {
      try {
        localStorage.setItem(key, JSON.stringify(list));
      } catch (_) {}
    },
  };

  const PinStore = {
    loadAll: () => DataStore.loadAll("pins", STORAGE_KEY_PINS),
    save: (pin) => DataStore.save("pins", STORAGE_KEY_PINS, pin, state.pins),
    remove: (id) => DataStore.remove("pins", STORAGE_KEY_PINS, id, state.pins),
  };

  const TrackStore = {
    loadAll: () => DataStore.loadAll("tracks", STORAGE_KEY_TRACKS),
    save: (track) => DataStore.save("tracks", STORAGE_KEY_TRACKS, track, state.tracks),
    remove: (id) => DataStore.remove("tracks", STORAGE_KEY_TRACKS, id, state.tracks),
  };

  /* ---------- App State ---------- */
  const state = {
    meta: null,
    places: [],
    pins: [],
    tracks: [],
    map: null,
    selectedCategory: "all",
    searchQuery: "",
    activeTarget: null, // { type: 'place'|'pin'|'track', item, pointIndex }
    dropMode: false,
    gpsMode: "off", // 'off' | 'tracking' | 'following'
    gpsWatchId: null,
    gpsData: null,
    compassHeading: null,
    recording: null, // { status:'recording'|'paused', id, color, startedAt, elapsedMs, lastTick, distanceM, pointCount, segments:[[]] }
    recordingTimer: null,
    wakeLock: null,
    keepAwake: false,
    showPins: true,
    showTracks: true,
    showLabels: false,
    deferredInstallPrompt: null,
    downloadingOffline: false,
    domPinNodes: new Map(),
    domLandmarkNodes: new Map(),
    domTargetNodes: [],
  };

  /* ---------- DOM References ---------- */
  const $ = (id) => document.getElementById(id);
  const el = {
    viewport: $("map-viewport"),
    canvas: $("map-canvas"),
    markers: $("map-markers"),
    dropCrosshair: $("drop-crosshair"),
    searchInput: $("search-input"),
    btnSearchClear: $("btn-search-clear"),
    searchPanel: $("search-panel"),
    searchChips: $("search-chips"),
    searchResults: $("search-results"),
    btnMenu: $("btn-menu"),
    btnTracksDrawer: $("btn-tracks-drawer"),
    trackCountBadge: $("track-count-badge"),
    btnPinsDrawer: $("btn-pins-drawer"),
    pinCountBadge: $("pin-count-badge"),
    gpsHud: $("gps-hud"),
    gpsDotLive: $("gps-dot-live"),
    gpsHudPrimary: $("gps-hud-primary"),
    gpsHudSub: $("gps-hud-sub"),
    btnPinGps: $("btn-pin-gps"),
    trackRecBar: $("track-rec-bar"),
    recDot: $("rec-dot"),
    recStatusLabel: $("rec-status-label"),
    wakePill: $("wake-pill"),
    btnRecPause: $("btn-rec-pause"),
    btnRecSave: $("btn-rec-save"),
    btnRecDiscard: $("btn-rec-discard"),
    recDist: $("rec-dist"),
    recDur: $("rec-dur"),
    recSpd: $("rec-spd"),
    recPts: $("rec-pts"),
    dropBanner: $("drop-banner"),
    dropBannerCoords: $("drop-banner-coords"),
    btnDropCancel: $("btn-drop-cancel"),
    btnDropConfirm: $("btn-drop-confirm"),
    btnZoomIn: $("btn-zoom-in"),
    btnZoomOut: $("btn-zoom-out"),
    btnFitReserve: $("btn-fit-reserve"),
    btnRecordTrack: $("btn-record-track"),
    btnDropMode: $("btn-drop-mode"),
    btnGps: $("btn-gps"),
    scaleBarLine: $("scale-bar-line"),
    scaleBarLabel: $("scale-bar-label"),
    coordsPill: $("coords-pill"),
    centerCoords: $("center-coords"),
    detailCard: $("detail-card"),
    detailBadge: $("detail-badge"),
    detailTitle: $("detail-title"),
    detailNotes: $("detail-notes"),
    detailMeta: $("detail-meta"),
    detailActions: $("detail-actions"),
    btnDetailClose: $("btn-detail-close"),
    drawerBackdrop: $("drawer-backdrop"),
    menuDrawer: $("menu-drawer"),
    btnMenuClose: $("btn-menu-close"),
    pinsDrawer: $("pins-drawer"),
    btnPinsClose: $("btn-pins-close"),
    pinsDrawerCount: $("pins-drawer-count"),
    btnDrawerNewPin: $("btn-drawer-new-pin"),
    pinsList: $("pins-list"),
    tracksDrawer: $("tracks-drawer"),
    btnTracksClose: $("btn-tracks-close"),
    tracksDrawerCount: $("tracks-drawer-count"),
    btnDrawerStartTrack: $("btn-drawer-start-track"),
    tracksList: $("tracks-list"),
    styleSelector: $("style-selector"),
    togglePins: $("toggle-pins"),
    toggleTracks: $("toggle-tracks"),
    toggleBoundary: $("toggle-boundary"),
    toggleLabels: $("toggle-labels"),
    toggleWakelock: $("toggle-wakelock"),
    wakelockHint: $("wakelock-hint"),
    netStatusDot: $("net-status-dot"),
    offlineStatusText: $("offline-status-text"),
    offlineProgressTrack: $("offline-progress-track"),
    offlineProgressFill: $("offline-progress-fill"),
    btnDownloadOffline: $("btn-download-offline"),
    btnInstallPwa: $("btn-install-pwa"),
    iosInstallGuide: $("ios-install-guide"),
    installHint: $("install-hint"),
    btnExportGeojson: $("btn-export-geojson"),
    btnExportGpx: $("btn-export-gpx"),
    btnImportPins: $("btn-import-pins"),
    fileImportPins: $("file-import-pins"),
    pinModal: $("pin-modal"),
    pinModalTitle: $("pin-modal-title"),
    btnModalClose: $("btn-modal-close"),
    pinForm: $("pin-form"),
    pinId: $("pin-id"),
    pinLabel: $("pin-label"),
    pinCategory: $("pin-category"),
    pinColorPicker: $("pin-color-picker"),
    pinNotes: $("pin-notes"),
    pinLat: $("pin-lat"),
    pinLon: $("pin-lon"),
    btnPinDelete: $("btn-pin-delete"),
    btnPinCancel: $("btn-pin-cancel"),
    trackModal: $("track-modal"),
    trackModalTitle: $("track-modal-title"),
    btnTrackModalClose: $("btn-track-modal-close"),
    trackForm: $("track-form"),
    trackId: $("track-id"),
    trackModalStats: $("track-modal-stats"),
    trackName: $("track-name"),
    trackColorPicker: $("track-color-picker"),
    trackNotes: $("track-notes"),
    btnTrackDelete: $("btn-track-delete"),
    btnTrackCancel: $("btn-track-cancel"),
    toastContainer: $("toast-container"),
  };

  /* ---------- Utilities ---------- */
  function toast(msg, duration = 2600) {
    const node = document.createElement("div");
    node.className = "toast";
    node.textContent = msg;
    el.toastContainer.appendChild(node);
    setTimeout(() => {
      node.style.opacity = "0";
      node.style.transition = "opacity 0.25s ease";
      setTimeout(() => node.remove(), 260);
    }, duration);
  }

  function formatCoords(lat, lon) {
    return `${lat.toFixed(5)}°, ${lon.toFixed(5)}°`;
  }

  function formatDistance(meters) {
    if (meters < 1000) return `${Math.round(meters)} m`;
    if (meters < 10000) return `${(meters / 1000).toFixed(2)} km`;
    return `${(meters / 1000).toFixed(1)} km`;
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(totalSec / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    const pad = (v) => String(v).padStart(2, "0");
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function flattenTrackPoints(segments) {
    const out = [];
    if (!Array.isArray(segments)) return out;
    for (const seg of segments) {
      if (Array.isArray(seg)) {
        for (const pt of seg) out.push(pt);
      }
    }
    return out;
  }

  function computeTrackStats(segments, elapsedMs = 0) {
    let dist = 0;
    let pts = 0;
    let tMin = Infinity;
    let tMax = -Infinity;
    for (const seg of segments || []) {
      if (!Array.isArray(seg)) continue;
      pts += seg.length;
      for (let i = 0; i < seg.length; i++) {
        if (seg[i].t) {
          if (seg[i].t < tMin) tMin = seg[i].t;
          if (seg[i].t > tMax) tMax = seg[i].t;
        }
        if (i > 0) {
          dist += KaingoGeo.haversineMeters(seg[i - 1].lat, seg[i - 1].lon, seg[i].lat, seg[i].lon);
        }
      }
    }
    const dur = elapsedMs > 0 ? elapsedMs : (tMax > tMin ? tMax - tMin : 0);
    const avgKmh = dur > 5000 ? (dist / 1000) / (dur / 3600000) : 0;
    return { distanceM: dist, pointCount: pts, durationMs: dur, avgKmh };
  }

  function compassDir(deg) {
    const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    return dirs[Math.round(deg / 45) % 8];
  }

  function uid(prefix = "pin") {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function copyText(text, label = "Copied") {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast(label),
        () => fallbackCopy(text, label)
      );
    } else {
      fallbackCopy(text, label);
    }
  }

  function fallbackCopy(text, label) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
      toast(label);
    } catch (_) {
      toast("Unable to copy");
    }
    ta.remove();
  }

  function savePrefs() {
    try {
      localStorage.setItem(
        STORAGE_KEY_PREFS,
        JSON.stringify({
          style: state.map ? state.map.style : "paper",
          showPins: state.showPins,
          showTracks: state.showTracks,
          showBoundary: state.map ? state.map.showBoundary : false,
          showLabels: state.showLabels,
          keepAwake: state.keepAwake,
        })
      );
    } catch (_) {}
  }

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PREFS);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  /* ---------- Scale Bar & View Sync ---------- */
  function updateScaleBar(mpp) {
    const targetPx = 74;
    const rawMeters = mpp * targetPx;
    const steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
    let nice = steps[0];
    for (const s of steps) {
      if (s <= rawMeters * 1.25) nice = s;
    }
    const px = Math.max(28, Math.min(110, Math.round(nice / mpp)));
    el.scaleBarLine.style.width = `${px}px`;
    el.scaleBarLabel.textContent = nice >= 1000 ? `${nice / 1000} km` : `${nice} m`;
  }

  function onMapViewChange(view) {
    updateScaleBar(view.mpp);
    el.centerCoords.textContent = formatCoords(view.lat, view.lon);
    if (state.dropMode) {
      el.dropBannerCoords.textContent = formatCoords(view.lat, view.lon);
    }
    positionAllOverlays();
  }

  /* ---------- Marker & Overlay Positioning ---------- */
  function createPinSvg(color) {
    return `<svg class="map-pin-svg" viewBox="0 0 36 46" fill="none">
      <path d="M18 2C9.716 2 3 8.716 3 17c0 10.6 15 26 15 26s15-15.4 15-26C33 8.716 26.284 2 18 2z" fill="${escapeHtml(color)}" stroke="#FFFFFF" stroke-width="2.5"/>
      <circle cx="18" cy="17" r="5.5" fill="#FFFFFF"/>
    </svg>`;
  }

  function rebuildPinElements() {
    for (const node of state.domPinNodes.values()) node.remove();
    state.domPinNodes.clear();

    if (state.showPins) {
      for (const pin of state.pins) {
        const div = document.createElement("div");
        div.className = "map-pin-el";
        if (state.activeTarget && state.activeTarget.type === "pin" && state.activeTarget.item.id === pin.id) {
          div.classList.add("selected");
        }
        div.innerHTML = `<span class="map-pin-label">${escapeHtml(pin.label)}</span>${createPinSvg(pin.color || "#E5A124")}`;
        div.addEventListener("click", (e) => {
          e.stopPropagation();
          selectPin(pin, false);
        });
        el.markers.appendChild(div);
        state.domPinNodes.set(pin.id, div);
      }
    }

    // Update badge & saved pins drawer
    const count = state.pins.length;
    el.pinCountBadge.textContent = String(count);
    el.pinCountBadge.classList.toggle("hidden", count === 0);
    el.pinsDrawerCount.textContent = `${count} labeled ${count === 1 ? "pin" : "pins"}`;
    renderPinsDrawerList();
    positionAllOverlays();
  }

  function rebuildLandmarkOverlay() {
    for (const node of state.domLandmarkNodes.values()) node.remove();
    state.domLandmarkNodes.clear();

    if (!state.showLabels) return;
    // Strictly show ONLY the 10 approved point feature types:
    // Bridge, Camp, Gate, Lodge, Rest Area, View Point, Workshop, Pan, Dam, Waterhole
    for (const p of state.places) {
      if (!p.enhancedLandmark || !ENHANCED_LANDMARK_TYPES.has(p.pointType)) continue;
      const div = document.createElement("button");
      div.type = "button";
      div.className = "landmark-pill";
      div.dataset.cat = p.category;
      div.dataset.ptype = p.pointType;
      div.textContent = p.name;
      div.title = `${p.name} (${p.pointType})`;
      div.addEventListener("click", (e) => {
        e.stopPropagation();
        selectPlace(p, 0, true);
      });
      el.markers.appendChild(div);
      state.domLandmarkNodes.set(p.id, div);
    }
    positionAllOverlays();
  }

  function rebuildSearchTarget() {
    for (const node of state.domTargetNodes) node.remove();
    state.domTargetNodes = [];
    if (!state.activeTarget || state.activeTarget.type !== "place") return;
    const pts = state.activeTarget.item.points || [[state.activeTarget.item.lat, state.activeTarget.item.lon]];
    pts.forEach((pt, idx) => {
      const div = document.createElement("div");
      div.className = "search-target-el";
      div.dataset.lat = pt[0];
      div.dataset.lon = pt[1];
      if (idx === state.activeTarget.pointIndex) {
        div.innerHTML = `<div class="search-target-ring"></div><div class="search-target-core"></div>`;
      } else {
        div.innerHTML = `<div class="search-target-core" style="opacity:0.65;width:9px;height:9px;"></div>`;
      }
      el.markers.appendChild(div);
      state.domTargetNodes.push(div);
    });
    positionAllOverlays();
  }

  function positionAllOverlays() {
    if (!state.map) return;
    const m = state.map;
    const margin = 80;

    // Custom Pins
    for (const pin of state.pins) {
      const node = state.domPinNodes.get(pin.id);
      if (!node) continue;
      const pt = m.latLonToScreen(pin.lat, pin.lon);
      const visible = pt.x >= -margin && pt.x <= m.width + margin && pt.y >= -margin && pt.y <= m.height + margin;
      if (!visible) {
        node.style.display = "none";
      } else {
        node.style.display = "flex";
        node.style.transform = `translate3d(${pt.x}px, ${pt.y}px, 0) translate(-50%, -100%)`;
      }
    }

    // Enhanced Landmark Pills (strictly Bridge, Camp, Gate, Lodge, Rest Area, View Point, Workshop, Pan, Dam, Waterhole)
    if (state.showLabels) {
      const majorTypes = new Set(["Lodge", "Camp", "Gate"]);
      const zoomOk = m.zoom >= 12.6;
      for (const p of state.places) {
        const node = state.domLandmarkNodes.get(p.id);
        if (!node) continue;
        if (!zoomOk && !majorTypes.has(p.pointType)) {
          node.style.display = "none";
          continue;
        }
        const pt = m.latLonToScreen(p.lat, p.lon);
        const visible = pt.x >= -margin && pt.x <= m.width + margin && pt.y >= -margin && pt.y <= m.height + margin;
        if (!visible) {
          node.style.display = "none";
        } else {
          node.style.display = "block";
          node.style.transform = `translate3d(${pt.x}px, ${pt.y}px, 0) translate(-50%, -50%)`;
        }
      }
    }

    // Search Target Rings
    for (const node of state.domTargetNodes) {
      const pt = m.latLonToScreen(Number(node.dataset.lat), Number(node.dataset.lon));
      node.style.transform = `translate3d(${pt.x}px, ${pt.y}px, 0) translate(-50%, -50%)`;
    }
  }

  /* ---------- Searchable Map Index ---------- */
  function openSearchPanel() {
    el.searchPanel.classList.remove("hidden");
    renderSearchResults();
  }

  function closeSearchPanel() {
    el.searchPanel.classList.add("hidden");
  }

  function scoreMatch(haystack, query) {
    if (!query) return 1;
    const h = haystack.toLowerCase();
    const q = query.toLowerCase();
    if (h === q) return 100;
    if (h.startsWith(q)) return 85;
    if (h.includes(" " + q) || h.includes("-" + q)) return 70;
    if (h.includes(q)) return 55;
    // Multi-word token match
    const tokens = q.split(/\s+/).filter(Boolean);
    if (tokens.length > 1 && tokens.every((t) => h.includes(t))) return 45;
    return 0;
  }

  function renderSearchResults() {
    const q = state.searchQuery.trim();
    const cat = state.selectedCategory;
    const matches = [];

    // 1. Saved Pins
    if (cat === "all" || cat === "pin") {
      for (const pin of state.pins) {
        const sName = scoreMatch(pin.label, q);
        const sNote = pin.notes ? scoreMatch(pin.notes, q) * 0.6 : 0;
        const score = Math.max(sName, sNote);
        if (score > 0) {
          matches.push({
            type: "pin",
            item: pin,
            name: pin.label,
            sub: PIN_CAT_LABELS[pin.category] || "Saved Pin",
            color: pin.color || "#E5A124",
            lat: pin.lat,
            lon: pin.lon,
            score: score + (q ? 10 : 5),
          });
        }
      }
    }

    // 2. Saved GPS Tracks
    if (cat === "all" || cat === "track") {
      for (const trk of state.tracks) {
        const sName = scoreMatch(trk.name, q);
        const sNote = trk.notes ? scoreMatch(trk.notes, q) * 0.6 : 0;
        const score = Math.max(sName, sNote);
        if (score > 0) {
          const pts = flattenTrackPoints(trk.segments);
          const anchor = pts[0] || { lat: state.meta.center[0], lon: state.meta.center[1] };
          matches.push({
            type: "track",
            item: trk,
            name: trk.name,
            sub: `GPS Track · ${formatDistance(trk.distanceM || 0)} · ${formatDuration(trk.durationMs || 0)}`,
            color: trk.color || "#2563EB",
            lat: anchor.lat,
            lon: anchor.lon,
            score: score + (q ? 8 : 4),
          });
        }
      }
    }

    // 3. Georeferenced PDF Places (Points, Roads, Lodges, Dams/Pans/Waterholes, View Points, Plains, Rivers)
    if (cat !== "pin" && cat !== "track") {
      for (const p of state.places) {
        if (cat !== "all" && p.category !== cat) continue;
        const sName = scoreMatch(p.name, q);
        const sType = p.pointType ? scoreMatch(p.pointType, q) * 0.7 : 0;
        const score = Math.max(sName, sType);
        if (score > 0) {
          const meta = CATEGORY_META[p.category] || CATEGORY_META.road;
          const labelTxt = p.pointType || meta.label;
          matches.push({
            type: "place",
            item: p,
            name: p.name,
            sub: p.points && p.points.length > 1 ? `${labelTxt} · ${p.points.length} map markers` : labelTxt,
            color: meta.color,
            lat: p.lat,
            lon: p.lon,
            score: score + (p.enhancedLandmark ? 3 : 0),
          });
        }
      }
    }

    // Sort by relevance, then distance (if GPS active), then alphabetically
    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (state.gpsData) {
        const da = KaingoGeo.haversineMeters(state.gpsData.lat, state.gpsData.lon, a.lat, a.lon);
        const db = KaingoGeo.haversineMeters(state.gpsData.lat, state.gpsData.lon, b.lat, b.lon);
        if (Math.abs(da - db) > 50) return da - db;
      }
      return a.name.localeCompare(b.name);
    });

    const slice = matches.slice(0, 60);
    if (slice.length === 0) {
      el.searchResults.innerHTML = `<div class="search-empty">No map features or pins match "${escapeHtml(q)}".</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const m of slice) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-item";
      let distHtml = "";
      if (state.gpsData) {
        const d = KaingoGeo.haversineMeters(state.gpsData.lat, state.gpsData.lon, m.lat, m.lon);
        distHtml = `<span class="search-item-dist">${formatDistance(d)}</span>`;
      }
      btn.innerHTML = `
        <span class="search-item-dot" style="background:${escapeHtml(m.color)}"></span>
        <div class="search-item-body">
          <div class="search-item-name">${escapeHtml(m.name)}</div>
          <div class="search-item-meta">${escapeHtml(m.sub)}</div>
        </div>
        ${distHtml}
      `;
      btn.addEventListener("click", () => {
        closeSearchPanel();
        el.searchInput.blur();
        if (m.type === "pin") {
          selectPin(m.item, true);
        } else if (m.type === "track") {
          selectTrack(m.item, true);
        } else {
          selectPlace(m.item, 0, true);
        }
      });
      frag.appendChild(btn);
    }
    el.searchResults.innerHTML = "";
    el.searchResults.appendChild(frag);
  }

  /* ---------- Selection & Detail Card ---------- */
  function syncBottomSheetState() {
    const active =
      state.dropMode ||
      !el.detailCard.classList.contains("hidden") ||
      !el.trackRecBar.classList.contains("hidden");
    document.body.classList.toggle("has-bottom-sheet", active);
  }

  function clearSelection() {
    state.activeTarget = null;
    el.detailCard.classList.add("hidden");
    if (state.map) state.map.setTracks(state.tracks, null);
    syncBottomSheetState();
    rebuildSearchTarget();
    for (const node of state.domPinNodes.values()) node.classList.remove("selected");
  }

  function selectPlace(place, pointIndex = 0, fly = true) {
    exitDropMode();
    const pts = place.points && place.points.length ? place.points : [[place.lat, place.lon]];
    const idx = pointIndex % pts.length;
    const [lat, lon] = pts[idx];

    state.activeTarget = { type: "place", item: place, pointIndex: idx };
    for (const node of state.domPinNodes.values()) node.classList.remove("selected");

    if (fly) {
      state.map.flyTo(lat, lon, Math.max(state.map.zoom, 15.1), 460);
    }
    rebuildSearchTarget();

    const meta = CATEGORY_META[place.category] || CATEGORY_META.road;
    el.detailBadge.textContent = place.pointType || meta.label;
    el.detailTitle.textContent = place.name;
    el.detailNotes.classList.add("hidden");

    const metaParts = [`<span>${formatCoords(lat, lon)}</span>`];
    if (state.gpsData) {
      const dist = KaingoGeo.haversineMeters(state.gpsData.lat, state.gpsData.lon, lat, lon);
      const brg = KaingoGeo.bearingDegrees(state.gpsData.lat, state.gpsData.lon, lat, lon);
      metaParts.push(`<span>${formatDistance(dist)} ${compassDir(brg)} from GPS</span>`);
    }
    if (pts.length > 1) {
      metaParts.push(`<span>Marker ${idx + 1} of ${pts.length}</span>`);
    }
    el.detailMeta.innerHTML = metaParts.join("");

    el.detailActions.innerHTML = "";
    if (pts.length > 1) {
      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.className = "btn btn-secondary btn-sm";
      nextBtn.textContent = "Next Section →";
      nextBtn.addEventListener("click", () => selectPlace(place, idx + 1, true));
      el.detailActions.appendChild(nextBtn);
    }

    const pinBtn = document.createElement("button");
    pinBtn.type = "button";
    pinBtn.className = "btn btn-primary btn-sm";
    pinBtn.textContent = "+ Drop Pin Here";
    pinBtn.addEventListener("click", () => openPinModal({ lat, lon, label: place.name }));
    el.detailActions.appendChild(pinBtn);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-secondary btn-sm";
    copyBtn.textContent = "Copy Coords";
    copyBtn.addEventListener("click", () => copyText(`${lat.toFixed(6)}, ${lon.toFixed(6)}`, "Coordinates copied"));
    el.detailActions.appendChild(copyBtn);

    el.detailCard.classList.remove("hidden");
    syncBottomSheetState();
  }

  function selectPin(pin, fly = true) {
    exitDropMode();
    state.activeTarget = { type: "pin", item: pin, pointIndex: 0 };
    rebuildSearchTarget();
    for (const [id, node] of state.domPinNodes.entries()) {
      node.classList.toggle("selected", id === pin.id);
    }

    if (fly) {
      state.map.flyTo(pin.lat, pin.lon, Math.max(state.map.zoom, 15.2), 450);
    }

    el.detailBadge.textContent = PIN_CAT_LABELS[pin.category] || "Saved Pin";
    el.detailTitle.textContent = pin.label;
    if (pin.notes && pin.notes.trim()) {
      el.detailNotes.textContent = pin.notes;
      el.detailNotes.classList.remove("hidden");
    } else {
      el.detailNotes.classList.add("hidden");
    }

    const metaParts = [`<span>${formatCoords(pin.lat, pin.lon)}</span>`];
    if (state.gpsData) {
      const dist = KaingoGeo.haversineMeters(state.gpsData.lat, state.gpsData.lon, pin.lat, pin.lon);
      const brg = KaingoGeo.bearingDegrees(state.gpsData.lat, state.gpsData.lon, pin.lat, pin.lon);
      metaParts.push(`<span>${formatDistance(dist)} ${compassDir(brg)}</span>`);
    }
    if (pin.updatedAt) {
      metaParts.push(`<span>${new Date(pin.updatedAt).toLocaleDateString()}</span>`);
    }
    el.detailMeta.innerHTML = metaParts.join("");

    el.detailActions.innerHTML = "";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-primary btn-sm";
    editBtn.textContent = "Edit Label";
    editBtn.addEventListener("click", () => openPinModal(pin));
    el.detailActions.appendChild(editBtn);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn btn-secondary btn-sm";
    copyBtn.textContent = "Copy Coords";
    copyBtn.addEventListener("click", () => copyText(`${pin.lat.toFixed(6)}, ${pin.lon.toFixed(6)}`, "Coordinates copied"));
    el.detailActions.appendChild(copyBtn);

    const navBtn = document.createElement("a");
    navBtn.className = "btn btn-secondary btn-sm";
    navBtn.style.textDecoration = "none";
    navBtn.textContent = "External Maps";
    navBtn.href = `https://maps.google.com/?q=${pin.lat.toFixed(6)},${pin.lon.toFixed(6)}`;
    navBtn.target = "_blank";
    navBtn.rel = "noopener";
    el.detailActions.appendChild(navBtn);

    el.detailCard.classList.remove("hidden");
    syncBottomSheetState();
  }

  function selectTrack(track, fly = true) {
    exitDropMode();
    state.activeTarget = { type: "track", item: track, pointIndex: 0 };
    rebuildSearchTarget();
    for (const node of state.domPinNodes.values()) node.classList.remove("selected");

    if (track.visible === false) {
      track.visible = true;
      TrackStore.save(track);
      renderTracksDrawerList();
    }
    if (!state.showTracks) {
      state.showTracks = true;
      el.toggleTracks.checked = true;
      state.map.setShowTracks(true);
      savePrefs();
    }
    state.map.setTracks(state.tracks, track.id);

    const pts = flattenTrackPoints(track.segments);
    if (fly && pts.length > 0) {
      state.map.fitPoints(pts, 64, true);
    }

    const stats = computeTrackStats(track.segments, track.durationMs);
    el.detailBadge.textContent = "GPS Track";
    el.detailTitle.textContent = track.name;
    if (track.notes && track.notes.trim()) {
      el.detailNotes.textContent = track.notes;
      el.detailNotes.classList.remove("hidden");
    } else {
      el.detailNotes.classList.add("hidden");
    }

    const metaParts = [
      `<span>${formatDistance(stats.distanceM)}</span>`,
      `<span>${formatDuration(stats.durationMs)}</span>`,
      `<span>${stats.pointCount} pts</span>`,
    ];
    if (stats.avgKmh > 0.5) {
      metaParts.push(`<span>Avg ${stats.avgKmh.toFixed(1)} km/h</span>`);
    }
    if (track.startedAt) {
      metaParts.push(`<span>${new Date(track.startedAt).toLocaleDateString()}</span>`);
    }
    el.detailMeta.innerHTML = metaParts.join("");

    el.detailActions.innerHTML = "";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "btn btn-primary btn-sm";
    editBtn.textContent = "Edit Track";
    editBtn.addEventListener("click", () => openTrackModal(track, false));
    el.detailActions.appendChild(editBtn);

    const gpxBtn = document.createElement("button");
    gpxBtn.type = "button";
    gpxBtn.className = "btn btn-secondary btn-sm";
    gpxBtn.textContent = "Export GPX";
    gpxBtn.addEventListener("click", () => exportGPX([track], []));
    el.detailActions.appendChild(gpxBtn);

    const gjBtn = document.createElement("button");
    gjBtn.type = "button";
    gjBtn.className = "btn btn-secondary btn-sm";
    gjBtn.textContent = "GeoJSON";
    gjBtn.addEventListener("click", () => exportGeoJSON([track], []));
    el.detailActions.appendChild(gjBtn);

    el.detailCard.classList.remove("hidden");
    syncBottomSheetState();
  }

  /* ---------- Screen Wake Lock Manager ---------- */
  function updateWakeLockUi() {
    const active = Boolean(state.wakeLock && !state.wakeLock.released);
    el.wakePill.classList.toggle("hidden", !active);
    if (!("wakeLock" in navigator)) {
      el.wakelockHint.textContent = "Screen Wake Lock is not supported on this browser; keep screen unlocked while recording.";
    } else if (active) {
      el.wakelockHint.textContent = "Screen Wake Lock is ACTIVE — display will stay awake for continuous GPS tracking.";
    } else {
      el.wakelockHint.textContent = "Automatically activates while recording a GPS track so mobile GPS does not pause.";
    }
  }

  async function syncWakeLock() {
    const needed = state.keepAwake || (state.recording && state.recording.status === "recording");
    if (!("wakeLock" in navigator)) {
      updateWakeLockUi();
      return;
    }

    if (needed) {
      if (!state.wakeLock || state.wakeLock.released) {
        try {
          const lock = await navigator.wakeLock.request("screen");
          state.wakeLock = lock;
          lock.addEventListener("release", () => {
            if (state.wakeLock === lock) state.wakeLock = null;
            updateWakeLockUi();
          });
        } catch (_) {
          // Silently ignore if document is hidden or battery saver blocks it
        }
      }
    } else if (state.wakeLock) {
      try {
        await state.wakeLock.release();
      } catch (_) {}
      state.wakeLock = null;
    }
    updateWakeLockUi();
  }

  /* ---------- GPS Track Recording Engine ---------- */
  function saveRecordingDraft() {
    try {
      if (state.recording) {
        localStorage.setItem(STORAGE_KEY_TRACK_DRAFT, JSON.stringify(state.recording));
      } else {
        localStorage.removeItem(STORAGE_KEY_TRACK_DRAFT);
      }
    } catch (_) {}
  }

  function updateTrackBadgeAndDrawer() {
    const count = state.tracks.length;
    const isRec = Boolean(state.recording);
    el.trackCountBadge.textContent = isRec ? "●" : String(count);
    el.trackCountBadge.classList.toggle("hidden", count === 0 && !isRec);
    el.trackCountBadge.classList.toggle("recording", isRec);
    el.tracksDrawerCount.textContent = `${count} saved ${count === 1 ? "track" : "tracks"}`;
    el.btnDrawerStartTrack.textContent = isRec ? "View Active Recording" : "● Start GPS Track";
    renderTracksDrawerList();
  }

  function updateRecordingHud() {
    const rec = state.recording;
    if (!rec) {
      el.trackRecBar.classList.add("hidden");
      el.btnRecordTrack.classList.remove("recording", "paused");
      el.btnRecordTrack.title = "Record GPS Track";
      syncBottomSheetState();
      updateTrackBadgeAndDrawer();
      return;
    }

    const isPaused = rec.status === "paused";
    const nowElapsed = isPaused ? rec.elapsedMs : rec.elapsedMs + (Date.now() - rec.lastTick);

    el.trackRecBar.classList.remove("hidden");
    el.recDot.classList.toggle("paused", isPaused);
    el.recStatusLabel.textContent = isPaused ? "Track Paused" : "Recording Track";
    el.btnRecPause.textContent = isPaused ? "Resume" : "Pause";
    el.btnRecordTrack.classList.toggle("recording", !isPaused);
    el.btnRecordTrack.classList.toggle("paused", isPaused);
    el.btnRecordTrack.title = isPaused ? "Track Paused (tap to resume)" : "Recording GPS Track (tap to pause)";

    el.recDist.textContent = formatDistance(rec.distanceM || 0);
    el.recDur.textContent = formatDuration(nowElapsed);
    const spdKmh = state.gpsData && state.gpsData.speed > 0.5 ? Math.round(state.gpsData.speed * 3.6) : 0;
    el.recSpd.textContent = `${spdKmh} km/h`;
    el.recPts.textContent = String(rec.pointCount || 0);

    syncBottomSheetState();
    updateTrackBadgeAndDrawer();
  }

  function startRecordingTimer() {
    stopRecordingTimer();
    state.recordingTimer = setInterval(() => {
      if (state.recording && state.recording.status === "recording") {
        updateRecordingHud();
      }
    }, 1000);
  }

  function stopRecordingTimer() {
    if (state.recordingTimer) {
      clearInterval(state.recordingTimer);
      state.recordingTimer = null;
    }
  }

  function appendGpsPointToRecording(lat, lon, accuracy, speed, timestamp) {
    const rec = state.recording;
    if (!rec || rec.status !== "recording") return;

    // Filter poor GPS fixes so parked/weak signal does not draw zig-zags
    const maxAcc = rec.pointCount === 0 ? 85 : 45;
    if (typeof accuracy === "number" && accuracy > maxAcc) return;

    if (!rec.segments.length) rec.segments.push([]);
    const seg = rec.segments[rec.segments.length - 1];
    const last = seg.length > 0 ? seg[seg.length - 1] : null;

    let stepDist = 0;
    if (last) {
      stepDist = KaingoGeo.haversineMeters(last.lat, last.lon, lat, lon);
      const minMove = speed && speed > 1.5 ? 4 : 6;
      if (stepDist < minMove) return;
      // Guard against impossible GPS teleport spikes (> 400m in 1s)
      const dtSec = Math.max(1, ((timestamp || Date.now()) - (last.t || 0)) / 1000);
      if (stepDist / dtSec > 70) return;
    }

    seg.push({
      lat: Number(lat.toFixed(6)),
      lon: Number(lon.toFixed(6)),
      t: timestamp || Date.now(),
      acc: Math.round(accuracy || 0),
    });
    rec.distanceM += stepDist;
    rec.pointCount += 1;
    state.map.setActiveTrack(rec);
    saveRecordingDraft();
    updateRecordingHud();
  }

  function startTrackRecording() {
    if (state.recording) {
      if (state.recording.status === "paused") togglePauseTrack();
      return;
    }
    clearSelection();
    exitDropMode();
    closeDrawers();
    closeSearchPanel();

    state.recording = {
      status: "recording",
      id: uid("trk"),
      color: "#DC2626",
      startedAt: Date.now(),
      elapsedMs: 0,
      lastTick: Date.now(),
      distanceM: 0,
      pointCount: 0,
      segments: [[]],
    };

    if (state.gpsMode === "off") {
      startGps();
    } else if (state.gpsData) {
      appendGpsPointToRecording(
        state.gpsData.lat,
        state.gpsData.lon,
        state.gpsData.accuracy,
        state.gpsData.speed,
        state.gpsData.timestamp
      );
    }

    state.map.setActiveTrack(state.recording);
    startRecordingTimer();
    saveRecordingDraft();
    updateRecordingHud();
    syncWakeLock();
    toast("GPS track recording started (Screen Wake Lock active)");
  }

  function togglePauseTrack() {
    const rec = state.recording;
    if (!rec) return;
    if (rec.status === "recording") {
      rec.elapsedMs += Date.now() - rec.lastTick;
      rec.status = "paused";
      stopRecordingTimer();
      toast("Track recording paused");
    } else {
      rec.status = "recording";
      rec.lastTick = Date.now();
      // Start fresh segment so paused gaps do not draw a straight line
      if (rec.segments.length === 0 || rec.segments[rec.segments.length - 1].length > 0) {
        rec.segments.push([]);
      }
      if (state.gpsMode === "off") startGps();
      startRecordingTimer();
      toast("Track recording resumed");
    }
    saveRecordingDraft();
    updateRecordingHud();
    syncWakeLock();
  }

  function discardActiveTrack() {
    if (!state.recording) return;
    if (state.recording.pointCount > 0 && !confirm("Discard current GPS track recording?")) return;
    stopRecordingTimer();
    state.recording = null;
    state.map.setActiveTrack(null);
    saveRecordingDraft();
    updateRecordingHud();
    syncWakeLock();
    toast("Track recording discarded");
  }

  function setActiveTrackColor(color) {
    const swatches = el.trackColorPicker.querySelectorAll(".color-swatch");
    let matched = false;
    swatches.forEach((sw) => {
      const isMatch = sw.dataset.color.toLowerCase() === (color || "").toLowerCase();
      sw.classList.toggle("active", isMatch);
      if (isMatch) matched = true;
    });
    if (!matched && swatches[0]) swatches[0].classList.add("active");
  }

  function getSelectedTrackColor() {
    const act = el.trackColorPicker.querySelector(".color-swatch.active");
    return act ? act.dataset.color : "#DC2626";
  }

  function openTrackModal(trackObj, isSavingActive) {
    let target = trackObj;
    if (isSavingActive) {
      if (!state.recording) return;
      if (state.recording.status === "recording") {
        state.recording.elapsedMs += Date.now() - state.recording.lastTick;
        state.recording.status = "paused";
        stopRecordingTimer();
        updateRecordingHud();
      }
      target = state.recording;
    }

    const stats = computeTrackStats(target.segments, isSavingActive ? target.elapsedMs : target.durationMs);
    const defaultName = `Kaingo Track ${new Date(target.startedAt || Date.now()).toLocaleString(undefined, {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    })}`;

    el.trackModal.dataset.mode = isSavingActive ? "save-active" : "edit";
    el.trackModalTitle.textContent = isSavingActive ? "Save GPS Track" : "Edit GPS Track";
    el.trackId.value = isSavingActive ? "" : target.id;
    el.trackName.value = target.name || defaultName;
    el.trackNotes.value = target.notes || "";
    setActiveTrackColor(target.color || "#DC2626");
    el.btnTrackDelete.classList.toggle("hidden", isSavingActive);

    el.trackModalStats.innerHTML = `
      <span>Distance: <b>${formatDistance(stats.distanceM)}</b></span>
      <span>Duration: <b>${formatDuration(stats.durationMs)}</b></span>
      <span>Points: <b>${stats.pointCount}</b></span>
    `;
    el.trackModal.classList.remove("hidden");
    setTimeout(() => el.trackName.select(), 40);
  }

  function closeTrackModal() {
    el.trackModal.classList.add("hidden");
  }

  async function saveTrackFromForm(e) {
    e.preventDefault();
    const name = el.trackName.value.trim();
    if (!name) {
      toast("Please enter a track name");
      return;
    }

    const mode = el.trackModal.dataset.mode;
    const now = Date.now();
    const color = getSelectedTrackColor();
    const notes = el.trackNotes.value.trim();

    if (mode === "save-active") {
      const rec = state.recording;
      if (!rec) {
        closeTrackModal();
        return;
      }
      const cleanSegments = rec.segments.filter((s) => s && s.length > 0);
      if (cleanSegments.length === 0) {
        toast("No GPS points recorded yet — move outdoors for a GPS fix");
        return;
      }
      const stats = computeTrackStats(cleanSegments, rec.elapsedMs);
      const track = {
        id: rec.id || uid("trk"),
        name,
        color,
        notes,
        visible: true,
        startedAt: rec.startedAt,
        endedAt: now,
        durationMs: stats.durationMs,
        distanceM: stats.distanceM,
        pointCount: stats.pointCount,
        segments: cleanSegments,
        updatedAt: now,
      };
      state.tracks.unshift(track);
      await TrackStore.save(track);

      stopRecordingTimer();
      state.recording = null;
      state.map.setActiveTrack(null);
      saveRecordingDraft();
      closeTrackModal();
      updateRecordingHud();
      syncWakeLock();

      state.map.setTracks(state.tracks, track.id);
      selectTrack(track, true);
      toast(`Saved track "${track.name}"`);
    } else {
      const id = el.trackId.value;
      const existing = state.tracks.find((t) => t.id === id);
      if (!existing) {
        closeTrackModal();
        return;
      }
      const updated = { ...existing, name, color, notes, updatedAt: now };
      state.tracks = state.tracks.map((t) => (t.id === id ? updated : t));
      await TrackStore.save(updated);
      closeTrackModal();
      updateTrackBadgeAndDrawer();
      selectTrack(updated, false);
      toast(`Updated track "${updated.name}"`);
    }
  }

  async function deleteActiveModalTrack() {
    const id = el.trackId.value;
    if (!id) return;
    const target = state.tracks.find((t) => t.id === id);
    if (!target) return;
    if (!confirm(`Delete GPS track "${target.name}"?`)) return;
    state.tracks = state.tracks.filter((t) => t.id !== id);
    await TrackStore.remove(id);
    closeTrackModal();
    clearSelection();
    updateTrackBadgeAndDrawer();
    toast(`Deleted track "${target.name}"`);
  }

  function renderTracksDrawerList() {
    if (state.tracks.length === 0) {
      el.tracksList.innerHTML = `
        <div class="pins-empty">
          <strong>No recorded GPS tracks yet</strong><br/>
          Tap <b>● Start GPS Track</b> (or the red record button on the map) to record your drive or patrol with Screen Wake Lock.
        </div>
      `;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const trk of state.tracks) {
      const card = document.createElement("div");
      card.className = "pin-list-card";
      const dateStr = trk.startedAt ? new Date(trk.startedAt).toLocaleDateString() : "";
      card.innerHTML = `
        <span class="pin-list-dot" style="background:${escapeHtml(trk.color || "#2563EB")}"></span>
        <div class="pin-list-body">
          <div class="pin-list-title">${escapeHtml(trk.name)}</div>
          <div class="pin-list-sub">${formatDistance(trk.distanceM || 0)} · ${formatDuration(trk.durationMs || 0)} · ${trk.pointCount || 0} pts</div>
          <div class="pin-list-coords">${escapeHtml(dateStr)}${trk.notes ? " · " + escapeHtml(trk.notes.slice(0, 36)) : ""}</div>
        </div>
        <input type="checkbox" class="track-vis-toggle" ${trk.visible === false ? "" : "checked"} title="Show track on map" aria-label="Show track on map" />
      `;
      const chk = card.querySelector(".track-vis-toggle");
      chk.addEventListener("click", (e) => e.stopPropagation());
      chk.addEventListener("change", async () => {
        trk.visible = chk.checked;
        await TrackStore.save(trk);
        state.map.setTracks(state.tracks, state.activeTarget?.type === "track" ? state.activeTarget.item.id : null);
      });
      card.addEventListener("click", () => {
        closeDrawers();
        selectTrack(trk, true);
      });
      frag.appendChild(card);
    }
    el.tracksList.innerHTML = "";
    el.tracksList.appendChild(frag);
  }

  /* ---------- Drop Pin Mode & Pin Editor Modal ---------- */
  function enterDropMode() {
    clearSelection();
    closeDrawers();
    closeSearchPanel();
    state.dropMode = true;
    el.viewport.classList.add("is-drop-mode");
    el.dropCrosshair.classList.remove("hidden");
    el.dropBanner.classList.remove("hidden");
    el.btnDropMode.classList.add("active");
    el.dropBannerCoords.textContent = formatCoords(state.map.centerLat, state.map.centerLon);
    syncBottomSheetState();
  }

  function exitDropMode() {
    if (!state.dropMode) return;
    state.dropMode = false;
    el.viewport.classList.remove("is-drop-mode");
    el.dropCrosshair.classList.add("hidden");
    el.dropBanner.classList.add("hidden");
    el.btnDropMode.classList.remove("active");
    syncBottomSheetState();
  }

  function setActiveColorSwatch(color) {
    const swatches = el.pinColorPicker.querySelectorAll(".color-swatch");
    let matched = false;
    swatches.forEach((sw) => {
      const isMatch = sw.dataset.color.toLowerCase() === (color || "").toLowerCase();
      sw.classList.toggle("active", isMatch);
      if (isMatch) matched = true;
    });
    if (!matched && swatches[0]) swatches[0].classList.add("active");
  }

  function getSelectedColorSwatch() {
    const act = el.pinColorPicker.querySelector(".color-swatch.active");
    return act ? act.dataset.color : "#E5A124";
  }

  function openPinModal(data = {}) {
    exitDropMode();
    const isEdit = Boolean(data.id);
    el.pinModalTitle.textContent = isEdit ? "Edit Labeled Pin" : "Label New Pin";
    el.pinId.value = isEdit ? data.id : "";
    el.pinLabel.value = data.label || "";
    el.pinCategory.value = data.category || "sighting";
    el.pinNotes.value = data.notes || "";
    el.pinLat.value = (data.lat != null ? data.lat : state.map.centerLat).toFixed(6);
    el.pinLon.value = (data.lon != null ? data.lon : state.map.centerLon).toFixed(6);
    setActiveColorSwatch(data.color || "#E5A124");
    el.btnPinDelete.classList.toggle("hidden", !isEdit);
    el.pinModal.classList.remove("hidden");
    setTimeout(() => el.pinLabel.focus(), 40);
  }

  function closePinModal() {
    el.pinModal.classList.add("hidden");
  }

  async function savePinFromForm(e) {
    e.preventDefault();
    const label = el.pinLabel.value.trim();
    const lat = parseFloat(el.pinLat.value);
    const lon = parseFloat(el.pinLon.value);
    if (!label || Number.isNaN(lat) || Number.isNaN(lon)) {
      toast("Please enter a valid label and coordinates");
      return;
    }

    const existingId = el.pinId.value;
    const now = Date.now();
    const existing = existingId ? state.pins.find((p) => p.id === existingId) : null;

    const pin = {
      id: existingId || uid(),
      label,
      category: el.pinCategory.value,
      color: getSelectedColorSwatch(),
      notes: el.pinNotes.value.trim(),
      lat: Number(lat.toFixed(6)),
      lon: Number(lon.toFixed(6)),
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };

    if (existing) {
      state.pins = state.pins.map((p) => (p.id === pin.id ? pin : p));
    } else {
      state.pins.unshift(pin);
    }

    if (!state.showPins) {
      state.showPins = true;
      el.togglePins.checked = true;
      savePrefs();
    }

    await PinStore.save(pin);
    closePinModal();
    rebuildPinElements();
    selectPin(pin, true);
    toast(existing ? `Updated "${pin.label}"` : `Pinned "${pin.label}"`);
  }

  async function deleteActiveModalPin() {
    const id = el.pinId.value;
    if (!id) return;
    const target = state.pins.find((p) => p.id === id);
    if (!target) return;
    if (!confirm(`Delete pin "${target.label}"?`)) return;
    state.pins = state.pins.filter((p) => p.id !== id);
    await PinStore.remove(id);
    closePinModal();
    clearSelection();
    rebuildPinElements();
    toast(`Deleted "${target.label}"`);
  }

  function renderPinsDrawerList() {
    if (state.pins.length === 0) {
      el.pinsList.innerHTML = `
        <div class="pins-empty">
          <strong>No labeled pins yet</strong><br/>
          Tap <b>+ Drop New Pin</b>, use the pin button on the map, or long-press anywhere on Kaingo Reserve to mark wildlife sightings, gates, or notes.
        </div>
      `;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const pin of state.pins) {
      const card = document.createElement("div");
      card.className = "pin-list-card";
      const catLabel = PIN_CAT_LABELS[pin.category] || "Pin";
      card.innerHTML = `
        <span class="pin-list-dot" style="background:${escapeHtml(pin.color || "#E5A124")}"></span>
        <div class="pin-list-body">
          <div class="pin-list-title">${escapeHtml(pin.label)}</div>
          <div class="pin-list-sub">${escapeHtml(catLabel)}${pin.notes ? " · " + escapeHtml(pin.notes.slice(0, 48)) : ""}</div>
          <div class="pin-list-coords">${formatCoords(pin.lat, pin.lon)}</div>
        </div>
      `;
      card.addEventListener("click", () => {
        closeDrawers();
        selectPin(pin, true);
      });
      frag.appendChild(card);
    }
    el.pinsList.innerHTML = "";
    el.pinsList.appendChild(frag);
  }

  /* ---------- Live GPS Tracking ---------- */
  function updateGpsUi() {
    el.btnGps.classList.toggle("tracking", state.gpsMode === "tracking");
    el.btnGps.classList.toggle("following", state.gpsMode === "following");

    if (state.gpsMode === "off") {
      el.gpsHud.classList.add("hidden");
      return;
    }

    el.gpsHud.classList.remove("hidden");
    if (!state.gpsData) {
      el.gpsDotLive.className = "gps-dot-live acquiring";
      el.gpsHudPrimary.textContent = "Acquiring GPS…";
      el.gpsHudSub.textContent = "Keep device outdoors for fast lock";
      return;
    }

    const g = state.gpsData;
    el.gpsDotLive.className = "gps-dot-live";
    const accStr = g.accuracy ? `±${Math.round(g.accuracy)}m` : "";
    const spdStr = g.speed && g.speed > 0.7 ? ` · ${(g.speed * 3.6).toFixed(0)} km/h` : "";
    el.gpsHudPrimary.textContent = `${g.lat.toFixed(5)}°, ${g.lon.toFixed(5)}°`;

    const inside = KaingoGeo.pointInPolygon(g.lat, g.lon, state.meta.boundary);
    if (inside) {
      el.gpsHudSub.textContent = `Inside Kaingo Reserve · ${accStr}${spdStr}`;
    } else {
      const dist = KaingoGeo.haversineMeters(g.lat, g.lon, state.meta.center[0], state.meta.center[1]);
      const brg = KaingoGeo.bearingDegrees(g.lat, g.lon, state.meta.center[0], state.meta.center[1]);
      el.gpsHudSub.textContent = `${formatDistance(dist)} to Reserve (${compassDir(brg)}) · ${accStr}`;
    }
  }

  function startGps() {
    if (!("geolocation" in navigator)) {
      toast("GPS geolocation is not supported on this browser");
      return;
    }
    if (!window.isSecureContext && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
      toast("GPS requires HTTPS on mobile browsers", 4000);
    }

    state.gpsMode = "following";
    updateGpsUi();

    // Request compass heading on iOS 13+ if available (must happen in user gesture)
    if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
      DeviceOrientationEvent.requestPermission().then((res) => {
        if (res === "granted") bindCompass();
      }).catch(() => {});
    } else {
      bindCompass();
    }

    let firstFix = true;
    state.gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const c = pos.coords;
        const heading =
          typeof c.heading === "number" && !Number.isNaN(c.heading) && c.speed > 0.6
            ? c.heading
            : state.compassHeading;

        state.gpsData = {
          lat: c.latitude,
          lon: c.longitude,
          accuracy: c.accuracy,
          speed: c.speed,
          heading,
          timestamp: pos.timestamp,
        };
        state.map.setGps(state.gpsData);
        updateGpsUi();

        if (state.recording && state.recording.status === "recording") {
          appendGpsPointToRecording(c.latitude, c.longitude, c.accuracy, c.speed, pos.timestamp);
        }

        if (state.gpsMode === "following") {
          const inside = KaingoGeo.pointInPolygon(c.latitude, c.longitude, state.meta.boundary);
          const nearReserve =
            inside || KaingoGeo.haversineMeters(c.latitude, c.longitude, state.meta.center[0], state.meta.center[1]) < 35000;

          if (nearReserve) {
            state.map.flyTo(c.latitude, c.longitude, firstFix ? Math.max(state.map.zoom, 14.8) : state.map.zoom, firstFix ? 500 : 280);
          } else if (firstFix) {
            toast("GPS locked outside Kaingo Reserve — showing distance in HUD", 3500);
          }
        }
        firstFix = false;
      },
      (err) => {
        el.gpsDotLive.className = "gps-dot-live error";
        const msgs = {
          1: "Location permission denied — enable GPS in browser settings",
          2: "GPS signal unavailable — move outdoors",
          3: "GPS fix timed out — retrying…",
        };
        el.gpsHudPrimary.textContent = "GPS Unavailable";
        el.gpsHudSub.textContent = msgs[err.code] || err.message;
        toast(msgs[err.code] || "GPS error", 3400);
        if (err.code === 1) stopGps();
      },
      {
        enableHighAccuracy: true,
        maximumAge: 2000,
        timeout: 15000,
      }
    );
  }

  function stopGps() {
    if (state.gpsWatchId !== null) {
      navigator.geolocation.clearWatch(state.gpsWatchId);
      state.gpsWatchId = null;
    }
    state.gpsMode = "off";
    state.gpsData = null;
    state.map.setGps(null);
    updateGpsUi();
  }

  let compassBound = false;
  function bindCompass() {
    if (compassBound) return;
    compassBound = true;
    const handler = (ev) => {
      let h = null;
      if (typeof ev.webkitCompassHeading === "number") {
        h = ev.webkitCompassHeading;
      } else if (ev.absolute && typeof ev.alpha === "number") {
        h = (360 - ev.alpha) % 360;
      }
      if (h !== null && !Number.isNaN(h)) {
        state.compassHeading = h;
        if (state.gpsData && !(state.gpsData.speed > 0.6)) {
          state.gpsData.heading = h;
          state.map.setGps(state.gpsData);
        }
      }
    };
    window.addEventListener("deviceorientationabsolute", handler, true);
    window.addEventListener("deviceorientation", handler, true);
  }

  function onGpsButtonClick() {
    if (state.gpsMode === "off") {
      startGps();
      toast("Live GPS tracking enabled");
    } else if (state.gpsMode === "tracking") {
      state.gpsMode = "following";
      updateGpsUi();
      if (state.gpsData) {
        const near = KaingoGeo.haversineMeters(
          state.gpsData.lat, state.gpsData.lon, state.meta.center[0], state.meta.center[1]
        ) < 35000;
        if (near) {
          state.map.flyTo(state.gpsData.lat, state.gpsData.lon, Math.max(state.map.zoom, 14.8), 420);
        } else {
          toast("Your GPS is outside Kaingo Reserve bounds");
        }
      }
    } else {
      if (state.recording && state.recording.status === "recording") {
        toast("Pause or save the active GPS track before turning GPS off");
        return;
      }
      stopGps();
      toast("Live GPS turned off");
    }
  }

  /* ---------- Export / Import GeoJSON & GPX ---------- */
  function downloadBlob(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function exportGeoJSON(tracksOverride = null, pinsOverride = null) {
    const pinsToExport = pinsOverride !== null ? pinsOverride : state.pins;
    const tracksToExport = tracksOverride !== null ? tracksOverride : state.tracks;
    if (pinsToExport.length === 0 && tracksToExport.length === 0) {
      toast("No pins or tracks to export yet");
      return;
    }

    const features = [];
    for (const p of pinsToExport) {
      features.push({
        type: "Feature",
        geometry: { type: "Point", coordinates: [p.lon, p.lat] },
        properties: {
          featureType: "pin",
          id: p.id,
          label: p.label,
          category: p.category,
          color: p.color,
          notes: p.notes || "",
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        },
      });
    }
    for (const t of tracksToExport) {
      const segs = (t.segments || []).filter((s) => s && s.length > 0);
      if (segs.length === 0) continue;
      const geom =
        segs.length === 1
          ? { type: "LineString", coordinates: segs[0].map((pt) => [pt.lon, pt.lat]) }
          : { type: "MultiLineString", coordinates: segs.map((s) => s.map((pt) => [pt.lon, pt.lat])) };
      features.push({
        type: "Feature",
        geometry: geom,
        properties: {
          featureType: "track",
          id: t.id,
          name: t.name,
          color: t.color,
          notes: t.notes || "",
          distanceM: Math.round(t.distanceM || 0),
          durationMs: t.durationMs || 0,
          startedAt: t.startedAt,
          endedAt: t.endedAt,
        },
      });
    }

    const fc = { type: "FeatureCollection", name: "Kaingo_Reserve_Data", features };
    const slug = tracksOverride && tracksOverride.length === 1 && pinsToExport.length === 0
      ? tracksOverride[0].name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32)
      : `kaingo-data-${new Date().toISOString().slice(0, 10)}`;
    downloadBlob(JSON.stringify(fc, null, 2), `${slug}.geojson`, "application/geo+json");
    toast(`Exported ${pinsToExport.length} pins & ${tracksToExport.length} tracks as GeoJSON`);
  }

  function exportGPX(tracksOverride = null, pinsOverride = null) {
    const pinsToExport = pinsOverride !== null ? pinsOverride : state.pins;
    const tracksToExport = tracksOverride !== null ? tracksOverride : state.tracks;
    if (pinsToExport.length === 0 && tracksToExport.length === 0) {
      toast("No pins or tracks to export yet");
      return;
    }

    const wpts = pinsToExport
      .map(
        (p) => `  <wpt lat="${p.lat.toFixed(6)}" lon="${p.lon.toFixed(6)}">
    <name>${escapeHtml(p.label)}</name>
    <type>${escapeHtml(PIN_CAT_LABELS[p.category] || p.category)}</type>${
      p.notes ? `\n    <desc>${escapeHtml(p.notes)}</desc>` : ""
    }
  </wpt>`
      )
      .join("\n");

    const trks = tracksToExport
      .map((t) => {
        const segXml = (t.segments || [])
          .filter((s) => s && s.length > 0)
          .map((seg) => {
            const ptsXml = seg
              .map((pt) => {
                const timeTag = pt.t ? `<time>${new Date(pt.t).toISOString()}</time>` : "";
                return `      <trkpt lat="${pt.lat.toFixed(6)}" lon="${pt.lon.toFixed(6)}">${timeTag}</trkpt>`;
              })
              .join("\n");
            return `    <trkseg>\n${ptsXml}\n    </trkseg>`;
          })
          .join("\n");
        return `  <trk>
    <name>${escapeHtml(t.name)}</name>${t.notes ? `\n    <desc>${escapeHtml(t.notes)}</desc>` : ""}
${segXml}
  </trk>`;
      })
      .join("\n");

    const body = [wpts, trks].filter(Boolean).join("\n");
    const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Kaingo Reserve Map PWA" xmlns="http://www.topografix.com/GPX/1/1">
${body}
</gpx>`;
    const slug = tracksOverride && tracksOverride.length === 1 && pinsToExport.length === 0
      ? tracksOverride[0].name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32)
      : `kaingo-data-${new Date().toISOString().slice(0, 10)}`;
    downloadBlob(gpx, `${slug}.gpx`, "application/gpx+xml");
    toast(`Exported ${pinsToExport.length} pins & ${tracksToExport.length} tracks as GPX`);
  }

  async function importPinsFile(file) {
    if (!file) return;
    const text = await file.text();
    const importedPins = [];
    const importedTracks = [];

    if (file.name.toLowerCase().endsWith(".gpx") || text.trim().startsWith("<")) {
      const doc = new DOMParser().parseFromString(text, "application/xml");
      doc.querySelectorAll("wpt").forEach((w) => {
        const lat = parseFloat(w.getAttribute("lat"));
        const lon = parseFloat(w.getAttribute("lon"));
        const name = (w.querySelector("name")?.textContent || "Imported Pin").trim();
        const desc = (w.querySelector("desc")?.textContent || "").trim();
        if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
          importedPins.push({
            id: uid("pin"),
            label: name,
            category: "poi",
            color: "#E5A124",
            notes: desc,
            lat: Number(lat.toFixed(6)),
            lon: Number(lon.toFixed(6)),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          });
        }
      });

      doc.querySelectorAll("trk").forEach((trkEl) => {
        const name = (trkEl.querySelector("name")?.textContent || "Imported Track").trim();
        const desc = (trkEl.querySelector("desc")?.textContent || "").trim();
        const segments = [];
        trkEl.querySelectorAll("trkseg").forEach((segEl) => {
          const pts = [];
          segEl.querySelectorAll("trkpt").forEach((ptEl) => {
            const lat = parseFloat(ptEl.getAttribute("lat"));
            const lon = parseFloat(ptEl.getAttribute("lon"));
            const timeTxt = ptEl.querySelector("time")?.textContent;
            const t = timeTxt ? Date.parse(timeTxt) || Date.now() : Date.now();
            if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
              pts.push({ lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)), t });
            }
          });
          if (pts.length > 0) segments.push(pts);
        });
        if (segments.length > 0) {
          const stats = computeTrackStats(segments, 0);
          importedTracks.push({
            id: uid("trk"),
            name,
            color: "#2563EB",
            notes: desc,
            visible: true,
            startedAt: segments[0][0].t || Date.now(),
            endedAt: Date.now(),
            durationMs: stats.durationMs,
            distanceM: stats.distanceM,
            pointCount: stats.pointCount,
            segments,
            updatedAt: Date.now(),
          });
        }
      });
    } else {
      const json = JSON.parse(text);
      const feats = json.features || (Array.isArray(json) ? json : []);
      for (const f of feats) {
        if (!f.geometry) continue;
        const props = f.properties || {};
        if (f.geometry.type === "Point" && Array.isArray(f.geometry.coordinates)) {
          const [lon, lat] = f.geometry.coordinates;
          importedPins.push({
            id: props.id || uid("pin"),
            label: props.label || props.name || "Imported Pin",
            category: props.category || "poi",
            color: props.color || "#E5A124",
            notes: props.notes || props.description || "",
            lat: Number(Number(lat).toFixed(6)),
            lon: Number(Number(lon).toFixed(6)),
            createdAt: props.createdAt || Date.now(),
            updatedAt: Date.now(),
          });
        } else if (f.geometry.type === "LineString" || f.geometry.type === "MultiLineString") {
          const rawSegs = f.geometry.type === "LineString" ? [f.geometry.coordinates] : f.geometry.coordinates;
          const segments = rawSegs
            .map((s) =>
              (s || [])
                .filter((c) => Array.isArray(c) && c.length >= 2)
                .map((c) => ({ lat: Number(Number(c[1]).toFixed(6)), lon: Number(Number(c[0]).toFixed(6)), t: Date.now() }))
            )
            .filter((s) => s.length > 0);
          if (segments.length > 0) {
            const stats = computeTrackStats(segments, props.durationMs || 0);
            importedTracks.push({
              id: props.id || uid("trk"),
              name: props.name || props.label || "Imported Track",
              color: props.color || "#2563EB",
              notes: props.notes || props.description || "",
              visible: true,
              startedAt: props.startedAt || Date.now(),
              endedAt: props.endedAt || Date.now(),
              durationMs: stats.durationMs,
              distanceM: stats.distanceM,
              pointCount: stats.pointCount,
              segments,
              updatedAt: Date.now(),
            });
          }
        }
      }
    }

    if (importedPins.length === 0 && importedTracks.length === 0) {
      toast("No valid pins or tracks found in file");
      return;
    }

    for (const p of importedPins) {
      const idx = state.pins.findIndex((x) => x.id === p.id);
      if (idx >= 0) state.pins[idx] = p;
      else state.pins.unshift(p);
      await PinStore.save(p);
    }
    for (const t of importedTracks) {
      const idx = state.tracks.findIndex((x) => x.id === t.id);
      if (idx >= 0) state.tracks[idx] = t;
      else state.tracks.unshift(t);
      await TrackStore.save(t);
    }

    rebuildPinElements();
    state.map.setTracks(state.tracks, null);
    updateTrackBadgeAndDrawer();
    toast(`Imported ${importedPins.length} pins & ${importedTracks.length} tracks`);
  }

  /* ---------- Offline Cache & Service Worker ---------- */
  async function updateOfflineStatus() {
    const online = navigator.onLine;
    el.netStatusDot.classList.toggle("offline", !online);

    const totalTiles = state.meta ? state.meta.tileCount : 0;
    if (!("caches" in window)) {
      el.offlineStatusText.textContent = online ? "Online (Cache API unavailable)" : "Offline";
      return;
    }

    try {
      const cache = await caches.open(TILE_CACHE_NAME);
      const keys = await cache.keys();
      const cached = keys.length;
      if (totalTiles > 0 && cached >= totalTiles) {
        el.offlineStatusText.textContent = `${online ? "Online" : "Offline"} · All ${totalTiles} HD tiles saved`;
        el.btnDownloadOffline.textContent = "Full HD Map Ready Offline ✓";
      } else {
        el.offlineStatusText.textContent = `${online ? "Online" : "Offline"} · ${cached} / ${totalTiles} tiles cached`;
        el.btnDownloadOffline.textContent = `Download Full HD Map (${(state.meta.tileBytes / (1024 * 1024)).toFixed(1)} MB)`;
      }
    } catch (_) {
      el.offlineStatusText.textContent = online ? "Online" : "Offline mode";
    }
  }

  async function downloadAllTilesOffline() {
    if (state.downloadingOffline || !state.meta) return;
    if (!("caches" in window)) {
      toast("Offline cache requires HTTPS or localhost");
      return;
    }

    state.downloadingOffline = true;
    el.btnDownloadOffline.disabled = true;
    el.offlineProgressTrack.classList.remove("hidden");
    el.offlineProgressFill.style.width = "0%";

    const urls = [];
    for (const [z, list] of Object.entries(state.meta.tiles)) {
      for (const xy of list) {
        urls.push(`./tiles/${z}/${xy}.png`);
      }
    }

    const cache = await caches.open(TILE_CACHE_NAME);
    let done = 0;
    let failed = 0;
    const concurrency = 8;

    async function worker(queue) {
      while (queue.length > 0) {
        const url = queue.shift();
        try {
          const hit = await cache.match(url);
          if (!hit) {
            const resp = await fetch(url);
            if (resp.ok) await cache.put(url, resp.clone());
            else failed++;
          }
        } catch (_) {
          failed++;
        }
        done++;
        if (done % 6 === 0 || done === urls.length) {
          const pct = Math.round((done / urls.length) * 100);
          el.offlineProgressFill.style.width = `${pct}%`;
          el.offlineStatusText.textContent = `Caching map… ${done} / ${urls.length} (${pct}%)`;
        }
      }
    }

    const queue = urls.slice();
    await Promise.all(Array.from({ length: concurrency }, () => worker(queue)));

    state.downloadingOffline = false;
    el.btnDownloadOffline.disabled = false;
    await updateOfflineStatus();
    if (failed === 0) {
      toast("Entire Kaingo HD map cached for offline use!");
    } else {
      toast(`Cached ${urls.length - failed}/${urls.length} tiles (${failed} failed)`);
    }
  }

  function setupPwaInstall() {
    const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
    const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;

    if (isStandalone) {
      el.installHint.textContent = "Installed and running in standalone app mode.";
      return;
    }

    if (isIos) {
      el.iosInstallGuide.classList.remove("hidden");
    }

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      el.btnInstallPwa.classList.remove("hidden");
    });

    el.btnInstallPwa.addEventListener("click", async () => {
      if (!state.deferredInstallPrompt) return;
      state.deferredInstallPrompt.prompt();
      const choice = await state.deferredInstallPrompt.userChoice;
      if (choice.outcome === "accepted") {
        toast("Kaingo Map installed!");
        el.btnInstallPwa.classList.add("hidden");
      }
      state.deferredInstallPrompt = null;
    });

    window.addEventListener("appinstalled", () => {
      el.btnInstallPwa.classList.add("hidden");
      el.installHint.textContent = "App installed on your device.";
    });
  }

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").then(
        () => updateOfflineStatus(),
        () => {}
      );
    }
  }

  /* ---------- Drawers ---------- */
  function openDrawer(drawerEl) {
    closeSearchPanel();
    el.menuDrawer.classList.add("hidden");
    el.pinsDrawer.classList.add("hidden");
    el.tracksDrawer.classList.add("hidden");
    el.drawerBackdrop.classList.remove("hidden");
    drawerEl.classList.remove("hidden");
  }

  function closeDrawers() {
    el.drawerBackdrop.classList.add("hidden");
    el.menuDrawer.classList.add("hidden");
    el.pinsDrawer.classList.add("hidden");
    el.tracksDrawer.classList.add("hidden");
  }

  /* ---------- Event Wiring ---------- */
  function bindUiEvents() {
    // Search input & chips
    el.searchInput.addEventListener("focus", () => openSearchPanel());
    el.searchInput.addEventListener("input", () => {
      state.searchQuery = el.searchInput.value;
      el.btnSearchClear.classList.toggle("hidden", !state.searchQuery);
      openSearchPanel();
    });
    el.searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeSearchPanel();
        el.searchInput.blur();
      } else if (e.key === "Enter") {
        const first = el.searchResults.querySelector(".search-item");
        if (first) first.click();
      }
    });
    el.btnSearchClear.addEventListener("click", () => {
      el.searchInput.value = "";
      state.searchQuery = "";
      el.btnSearchClear.classList.add("hidden");
      renderSearchResults();
      el.searchInput.focus();
    });

    el.searchChips.addEventListener("click", (e) => {
      const chip = e.target.closest(".chip");
      if (!chip) return;
      state.selectedCategory = chip.dataset.cat;
      el.searchChips.querySelectorAll(".chip").forEach((c) => c.classList.toggle("active", c === chip));
      renderSearchResults();
    });

    // Drawers
    el.btnMenu.addEventListener("click", () => {
      updateOfflineStatus();
      openDrawer(el.menuDrawer);
    });
    el.btnMenuClose.addEventListener("click", closeDrawers);
    el.btnPinsDrawer.addEventListener("click", () => openDrawer(el.pinsDrawer));
    el.btnPinsClose.addEventListener("click", closeDrawers);
    el.btnTracksDrawer.addEventListener("click", () => openDrawer(el.tracksDrawer));
    el.btnTracksClose.addEventListener("click", closeDrawers);
    el.drawerBackdrop.addEventListener("click", closeDrawers);

    // Track Recording Controls
    el.btnRecordTrack.addEventListener("click", () => {
      if (!state.recording) startTrackRecording();
      else togglePauseTrack();
    });
    el.btnDrawerStartTrack.addEventListener("click", () => {
      closeDrawers();
      if (!state.recording) startTrackRecording();
    });
    el.btnRecPause.addEventListener("click", togglePauseTrack);
    el.btnRecSave.addEventListener("click", () => openTrackModal(state.recording, true));
    el.btnRecDiscard.addEventListener("click", discardActiveTrack);

    // Track Modal
    el.trackForm.addEventListener("submit", saveTrackFromForm);
    el.btnTrackModalClose.addEventListener("click", closeTrackModal);
    el.btnTrackCancel.addEventListener("click", closeTrackModal);
    el.btnTrackDelete.addEventListener("click", deleteActiveModalTrack);
    el.trackModal.addEventListener("click", (e) => {
      if (e.target === el.trackModal) closeTrackModal();
    });
    el.trackColorPicker.addEventListener("click", (e) => {
      const sw = e.target.closest(".color-swatch");
      if (!sw) return;
      setActiveTrackColor(sw.dataset.color);
    });

    // Map Controls
    el.btnZoomIn.addEventListener("click", () => state.map.zoomBy(0.9));
    el.btnZoomOut.addEventListener("click", () => state.map.zoomBy(-0.9));
    el.btnFitReserve.addEventListener("click", () => state.map.fitBounds(state.meta.bounds, 28, true));
    el.btnGps.addEventListener("click", onGpsButtonClick);
    el.btnPinGps.addEventListener("click", () => {
      if (state.gpsData) {
        openPinModal({ lat: state.gpsData.lat, lon: state.gpsData.lon });
      } else {
        toast("Waiting for GPS lock…");
      }
    });

    // Drop Pin Mode
    el.btnDropMode.addEventListener("click", () => {
      if (state.dropMode) exitDropMode();
      else enterDropMode();
    });
    el.btnDrawerNewPin.addEventListener("click", enterDropMode);
    el.btnDropCancel.addEventListener("click", exitDropMode);
    el.btnDropConfirm.addEventListener("click", () => {
      openPinModal({ lat: state.map.centerLat, lon: state.map.centerLon });
    });

    // Coords copy pill
    el.coordsPill.addEventListener("click", () => {
      copyText(`${state.map.centerLat.toFixed(6)}, ${state.map.centerLon.toFixed(6)}`, "Map center coordinates copied");
    });

    // Detail Card
    el.btnDetailClose.addEventListener("click", clearSelection);

    // Pin Modal
    el.pinForm.addEventListener("submit", savePinFromForm);
    el.btnModalClose.addEventListener("click", closePinModal);
    el.btnPinCancel.addEventListener("click", closePinModal);
    el.btnPinDelete.addEventListener("click", deleteActiveModalPin);
    el.pinModal.addEventListener("click", (e) => {
      if (e.target === el.pinModal) closePinModal();
    });
    el.pinColorPicker.addEventListener("click", (e) => {
      const sw = e.target.closest(".color-swatch");
      if (!sw) return;
      setActiveColorSwatch(sw.dataset.color);
    });

    // Menu Style & Overlays
    el.styleSelector.addEventListener("click", (e) => {
      const btn = e.target.closest(".seg-btn");
      if (!btn) return;
      const style = btn.dataset.style;
      el.styleSelector.querySelectorAll(".seg-btn").forEach((b) => b.classList.toggle("active", b === btn));
      state.map.setStyle(style);
      if (style === "satellite" && !state.showLabels) {
        // Automatically enable crisp landmark pills on satellite for instant readability
        state.showLabels = true;
        el.toggleLabels.checked = true;
        rebuildLandmarkOverlay();
      }
      savePrefs();
    });

    el.togglePins.addEventListener("change", () => {
      state.showPins = el.togglePins.checked;
      rebuildPinElements();
      savePrefs();
    });

    el.toggleTracks.addEventListener("change", () => {
      state.showTracks = el.toggleTracks.checked;
      state.map.setShowTracks(state.showTracks);
      savePrefs();
    });

    el.toggleBoundary.addEventListener("change", () => {
      state.map.setShowBoundary(el.toggleBoundary.checked);
      savePrefs();
    });

    el.toggleLabels.addEventListener("change", () => {
      state.showLabels = el.toggleLabels.checked;
      rebuildLandmarkOverlay();
      savePrefs();
    });

    el.toggleWakelock.addEventListener("change", () => {
      state.keepAwake = el.toggleWakelock.checked;
      savePrefs();
      syncWakeLock();
      toast(state.keepAwake ? "Screen Wake Lock enabled" : "Screen Wake Lock set to auto (during tracks)");
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        syncWakeLock();
      }
    });

    // Offline & Export/Import
    el.btnDownloadOffline.addEventListener("click", downloadAllTilesOffline);
    el.btnExportGeojson.addEventListener("click", () => exportGeoJSON());
    el.btnExportGpx.addEventListener("click", () => exportGPX());
    el.btnImportPins.addEventListener("click", () => el.fileImportPins.click());
    el.fileImportPins.addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (file) importPinsFile(file);
      e.target.value = "";
    });

    window.addEventListener("online", updateOfflineStatus);
    window.addEventListener("offline", updateOfflineStatus);
  }

  /* ---------- Bootstrap ---------- */
  async function init() {
    try {
      const [metaResp, placesResp, savedPins, savedTracks] = await Promise.all([
        fetch("./data/map-meta.json", { cache: "no-cache" }),
        fetch("./data/places.json", { cache: "no-cache" }),
        PinStore.loadAll(),
        TrackStore.loadAll(),
      ]);
      state.meta = await metaResp.json();
      state.places = await placesResp.json();
      state.pins = savedPins;
      state.tracks = savedTracks;

      state.map = new KaingoMapEngine(el.viewport, el.canvas, state.meta, {
        onViewChange: onMapViewChange,
        onUserInteract: () => {
          if (state.gpsMode === "following") {
            state.gpsMode = "tracking";
            updateGpsUi();
          }
        },
        onTap: (lat, lon) => {
          closeSearchPanel();
          if (state.dropMode) {
            state.map.flyTo(lat, lon, state.map.zoom, 180);
          }
        },
        onLongPress: (lat, lon) => {
          openPinModal({ lat, lon });
        },
      });

      // Restore user preferences
      const prefs = loadPrefs();
      if (prefs.style) {
        state.map.setStyle(prefs.style);
        el.styleSelector.querySelectorAll(".seg-btn").forEach((b) =>
          b.classList.toggle("active", b.dataset.style === prefs.style)
        );
      }
      if (typeof prefs.showPins === "boolean") {
        state.showPins = prefs.showPins;
        el.togglePins.checked = state.showPins;
      }
      if (typeof prefs.showTracks === "boolean") {
        state.showTracks = prefs.showTracks;
        el.toggleTracks.checked = state.showTracks;
        state.map.setShowTracks(state.showTracks);
      }
      if (typeof prefs.showBoundary === "boolean") {
        state.map.setShowBoundary(prefs.showBoundary);
        el.toggleBoundary.checked = prefs.showBoundary;
      }
      if (typeof prefs.showLabels === "boolean") {
        state.showLabels = prefs.showLabels;
        el.toggleLabels.checked = state.showLabels;
      }
      if (typeof prefs.keepAwake === "boolean") {
        state.keepAwake = prefs.keepAwake;
        el.toggleWakelock.checked = state.keepAwake;
      }

      // Fit Kaingo Reserve cleanly on initial load
      state.map.fitBounds(state.meta.bounds, 24, false);
      state.map.setTracks(state.tracks, null);

      bindUiEvents();
      rebuildPinElements();
      updateTrackBadgeAndDrawer();
      rebuildLandmarkOverlay();
      setupPwaInstall();
      registerServiceWorker();
      updateOfflineStatus();
      syncWakeLock();

      // Recover any unfinished GPS track draft after an accidental browser reload
      try {
        const draftRaw = localStorage.getItem(STORAGE_KEY_TRACK_DRAFT);
        if (draftRaw) {
          const draft = JSON.parse(draftRaw);
          if (draft && draft.pointCount > 0) {
            draft.status = "paused";
            state.recording = draft;
            state.map.setActiveTrack(draft);
            updateRecordingHud();
            toast("Recovered unfinished GPS track — Resume or Save", 4000);
          }
        }
      } catch (_) {}

      // Handle PWA manifest shortcuts
      if (location.hash === "#search") {
        el.searchInput.focus();
      } else if (location.hash === "#drop-pin") {
        enterDropMode();
      } else if (location.hash === "#record-track") {
        startTrackRecording();
      }
    } catch (err) {
      console.error("Failed to initialize Kaingo Map:", err);
      toast("Error loading map data — serve via HTTP/HTTPS", 6000);
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
