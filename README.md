# Kaingo Reserve Map PWA

An offline-first Progressive Web App (PWA) for **iOS**, **Android**, and **Windows** built directly from the georeferenced PDF `Kaingo_Roads_and_Points.pdf` (WGS27 → WGS84 / Web Mercator).

## Features

- **Georeferenced PDF Map (`Kaingo_Roads_and_Points.pdf`)**: Rendered at 300 DPI into crisp 512×512 Retina map tiles with exact sub-meter georeferencing (roads, provincial/district roads, rivers, reserve boundary, and point features), plus **PDF Map**, **Night Drive**, and **Satellite Overlay** modes.
- **Searchable Map & Enhanced Landmarks**: Instant search and category filtering across all roads, rivers, plains, and reserve point features (`Bridge`, `Camp`, `Gate`, `Lodge`, `Rest Area`, `View Point`, `Workshop`, `Pan`, `Dam`, `Waterhole`) extracted directly from the PDF, plus your custom pins and tracks.
- **Live GPS Tracking & Track Recording**:
  - Real-time GPS tracking (`navigator.geolocation.watchPosition`) with accuracy radius halo, compass/movement heading cone, follow mode, speed readout, and automatic *Inside Kaingo Reserve* / distance-to-reserve status.
  - One-tap **GPS Track Recording** with live breadcrumb trail, distance/duration/speed/point telemetry, pause/resume (multi-segment), jitter filtering, automatic crash-recovery drafts, saved tracks library, and **GPX / GeoJSON** export & import for QGIS / Garmin / Avenza.
  - **Screen Wake Lock** automatically keeps the display awake while recording (with a manual *Keep Screen Awake* toggle in the menu) so mobile browsers don't pause GPS mid-drive.
- **Labeled Custom Pins**:
  - Drop pins via the **Drop Pin** crosshair button, **long-pressing** anywhere on the map (or **right-clicking** on Windows), **Pin My GPS**, or tapping **+ Drop Pin Here** on any searched road/landmark.
  - Customize labels, categories, pin colors, field notes, and exact coordinates.
  - Stored offline in IndexedDB + `localStorage`, with **GeoJSON** and **GPX** export/import for sharing or opening in QGIS / Garmin / Avenza.
- **100% Offline Ready**: Service Worker caches the app shell + overview tiles automatically, and includes a one-tap **Download Full HD Map (2.8 MB)** button inside the menu for full offline bush use.

---

## Running Locally (Windows)

Browsers require HTTP/HTTPS (not `file://`) for Service Workers, map data loading, and PWA installation. You can test locally using the bundled QGIS Python (or any static server):

```powershell
& "C:\Program Files\QGIS 3.44.8\apps\Python312\python.exe" -m http.server 8080
```

Then open `http://localhost:8080` in Edge or Chrome.

> **Important for iOS & Android GPS/Install:** Mobile browsers require **HTTPS** for live GPS geolocation and Service Worker PWA installation. `http://localhost` works on Windows, while phones need an HTTPS host.

---

## Deploying & Installing on iOS, Android, and Windows

Because this app is 100% static (HTML, CSS, JS, JSON, PNG tiles — no backend required), you can host the entire folder for free on **Netlify Drop**, **Cloudflare Pages**, **GitHub Pages**, or **Vercel** (all provide automatic HTTPS):

1. Upload/deploy this folder (`index.html`, `manifest.webmanifest`, `sw.js`, `css/`, `js/`, `data/`, `icons/`, `tiles/`).
2. Open the HTTPS URL on your device:
   - **iOS (iPhone / iPad)**: Open in **Safari** → tap the **Share** button → **Add to Home Screen** → open the new app icon → open the Menu (☰) → tap **Download Full HD Map**.
   - **Android**: Open in **Chrome** → tap **Install App** in the menu (or Chrome's install banner) → tap **Download Full HD Map**.
   - **Windows**: Open in **Edge** or **Chrome** → click the **Install** icon in the address bar (or **Install Kaingo Map App** in the menu) → tap **Download Full HD Map**.

---

## Rebuilding Map Assets from an Updated PDF

If you ever update `Kaingo_Roads_Georef.pdf`, regenerate all tiles and searchable features with QGIS Python:

```powershell
$env:PATH = "C:\Program Files\QGIS 3.44.8\bin;C:\Program Files\QGIS 3.44.8\apps\Python312;" + $env:PATH
$env:GDAL_DATA = "C:\Program Files\QGIS 3.44.8\share\gdal"
$env:PROJ_LIB = "C:\Program Files\QGIS 3.44.8\share\proj"
$env:PYTHONPATH = "C:\Program Files\QGIS 3.44.8\apps\Python312\Lib\site-packages"
& "C:\Program Files\QGIS 3.44.8\apps\Python312\python.exe" scripts\build_map_assets.py
```
