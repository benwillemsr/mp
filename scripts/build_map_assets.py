"""
Build all offline PWA assets from Kaingo_Roads_Georef.pdf:
  1. Reprojected EPSG:3857 512x512 Retina PNG tiles (Z11..Z15) -> tiles/{z}/{x}/{y}.png
  2. Georeferenced searchable places/roads/rivers index -> data/places.json
  3. Map metadata, bounds, boundary polygon, and tile manifest -> data/map-meta.json
  4. Cross-platform PWA icons (iOS, Android, Windows) -> icons/*.png
"""
import json
import math
import os
import re
import time
import zlib
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr, osr
from PIL import Image, ImageDraw, ImageFont

gdal.UseExceptions()
ogr.UseExceptions()

ROOT = Path(__file__).resolve().parent.parent
PDF_PATH = ROOT / "Kaingo_Roads_Georef.pdf"
TILES_DIR = ROOT / "tiles"
DATA_DIR = ROOT / "data"
ICONS_DIR = ROOT / "icons"

ORIGIN_SHIFT = 20037508.342789244
TILE_SIZE = 512  # 512px tiles rendered into 256 CSS px = 2x Retina sharpness
MIN_ZOOM = 11
MAX_ZOOM = 15    # 512px @ Z15 = 2.39 m/px (equivalent to 256px @ Z16)


def categorize_place(name: str, source_oc: str) -> str:
    if source_oc == "OC7":
        return "river"
    n = name.lower()
    if any(k in n for k in ["rivier", "river", "stroom", "bulspruit", "poer se loop"]):
        if "pad" not in n and "paadjie" not in n and "road" not in n and "huis" not in n and "lodge" not in n:
            return "river"
    if any(k in n for k in ["lodge", "huis", "house", "gate", "hangar", "vliegveld", "workshop", "werkswinkel", "school", "stalle", "teehuis", "boma", "tanks", "quarry", "reenmeter"]):
        if "plains" not in n and "sirkel" not in n:
            return "lodge"
    if any(k in n for k in ["lookout", "beach", "pride rock", "gorge", "kloof", "panorama", "uitsig", "toring", "plato", "botanical"]):
        if "road" not in n and "pad" not in n:
            return "lookout"
    if any(k in n for k in ["dam", "pan", "vlei", "krip", "causeway", "crossing", "brug"]):
        if "road" not in n and "link" not in n and "huis" not in n:
            return "water"
    if any(k in n for k in ["plains", "vlakte", "peninsula"]):
        if "beton" not in n:
            return "plains"
    return "road"


def unescape_pdf_str(s: str) -> str:
    out, i = [], 0
    while i < len(s):
        if s[i] == "\\" and i + 1 < len(s):
            nxt = s[i + 1]
            if nxt in "()\\":
                out.append(nxt); i += 2
            elif nxt == "n":
                out.append("\n"); i += 2
            elif nxt == "r":
                out.append("\r"); i += 2
            elif nxt == "t":
                out.append("\t"); i += 2
            elif nxt in "01234567":
                m_oct = re.match(r"[0-7]{1,3}", s[i + 1:i + 4])
                out.append(chr(int(m_oct.group(0), 8)))
                i += 1 + len(m_oct.group(0))
            else:
                out.append(nxt); i += 2
        else:
            out.append(s[i]); i += 1
    return "".join(out)


def extract_places_and_boundary():
    print("Extracting georeferenced labels and reserve boundary...")
    ds = gdal.Open(str(PDF_PATH))
    gt = ds.GetGeoTransform()
    w_px, h_px = ds.RasterXSize, ds.RasterYSize

    srs_src = osr.SpatialReference()
    srs_src.ImportFromWkt(ds.GetProjection())
    srs_src.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    srs_wgs84 = osr.SpatialReference()
    srs_wgs84.ImportFromEPSG(4326)
    srs_wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    ct = osr.CoordinateTransformation(srs_src, srs_wgs84)
    ds = None

    raw = PDF_PATH.read_bytes()
    mb = re.search(rb"/MediaBox\s*\[\s*([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)\s*\]", raw)
    media_w = float(mb.group(3))
    media_h = float(mb.group(4))

    def pdf_to_wgs84(x_pdf: float, y_pdf: float):
        col = x_pdf * (w_px / media_w)
        row = (media_h - y_pdf) * (h_px / media_h)
        easting = gt[0] + col * gt[1] + row * gt[2]
        northing = gt[3] + col * gt[4] + row * gt[5]
        lon, lat, _ = ct.TransformPoint(easting, northing)
        return round(lat, 6), round(lon, 6)

    m_stream = re.search(rb"1\s+0\s+obj\s*<<(.*?)>>\s*stream\r?\n(.*?)\r?\nendstream", raw, re.S)
    dec = zlib.decompress(m_stream.group(2)).decode("latin1")

    def get_oc_block(oc_name: str) -> str:
        start = dec.find(f"/OC /{oc_name} BDC")
        if start == -1:
            return ""
        depth = 0
        for t in re.finditer(r"(/OC\s+/\w+\s+BDC|\bEMC\b)", dec[start:]):
            if t.group(0).endswith("BDC"):
                depth += 1
            else:
                depth -= 1
                if depth == 0:
                    return dec[start:start + t.end()]
        return dec[start:]

    token_re = re.compile(r"([\d.eE+-]+)\s+([\d.eE+-]+)\s+Td|\(((?:\\.|[^\\)])*)\)\s*Tj")

    def parse_bt(bt_body: str):
        tm = re.search(
            r"([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+Tm",
            bt_body,
        )
        if not tm:
            return None
        a, b, c, d, e, f = [float(tm.group(k)) for k in range(1, 7)]
        scale = math.hypot(a, b)
        tx, ty = 0.0, 0.0
        chars = []
        for m_tok in token_re.finditer(bt_body):
            if m_tok.group(1) is not None:
                tx += float(m_tok.group(1))
                ty += float(m_tok.group(2))
            else:
                s = unescape_pdf_str(m_tok.group(3))
                px = a * tx + c * ty + e
                py = b * tx + d * ty + f
                chars.append((s, px, py))
        if not chars:
            return None
        text = "".join(ch[0] for ch in chars)
        mx = sum(ch[1] for ch in chars) / len(chars)
        my = sum(ch[2] for ch in chars) / len(chars)
        return {"text": text, "x": mx, "y": my, "e": e, "f": f, "scale": scale}

    raw_places = []

    # OC4: curved road labels placed char-by-char
    oc4_overrides = {
        "WitfonteinPlains": "Witfontein Plains",
    }
    for grp in get_oc_block("OC4").split("W* n")[1:]:
        bts = [parse_bt(m.group(1)) for m in re.finditer(r"BT(.*?)ET", grp, re.S)]
        bts = [x for x in bts if x and x["text"].strip()]
        if not bts:
            continue
        name = "".join(x["text"] for x in bts).strip()
        name = oc4_overrides.get(name, name)
        mx = sum(x["x"] for x in bts) / len(bts)
        my = sum(x["y"] for x in bts) / len(bts)
        lat, lon = pdf_to_wgs84(mx, my)
        raw_places.append({"name": name, "lat": lat, "lon": lon, "category": categorize_place(name, "OC4"), "source": "OC4"})

    # OC5: standard annotations (1 or 2 lines per clip group)
    for grp in get_oc_block("OC5").split("W* n")[1:]:
        bts = [parse_bt(m.group(1)) for m in re.finditer(r"BT(.*?)ET", grp, re.S)]
        bts = [x for x in bts if x and x["text"].strip()]
        if not bts:
            continue
        name = " ".join(x["text"].strip() for x in bts)
        mx = sum(x["x"] for x in bts) / len(bts)
        my = sum(x["y"] for x in bts) / len(bts)
        lat, lon = pdf_to_wgs84(mx, my)
        raw_places.append({"name": name, "lat": lat, "lon": lon, "category": categorize_place(name, "OC5"), "source": "OC5"})

    # OC7: river labels (each BT is a river label)
    for m_bt in re.finditer(r"BT(.*?)ET", get_oc_block("OC7"), re.S):
        bt = parse_bt(m_bt.group(1))
        if not bt or not bt["text"].strip():
            continue
        name = bt["text"].strip()
        lat, lon = pdf_to_wgs84(bt["x"], bt["y"])
        raw_places.append({"name": name, "lat": lat, "lon": lon, "category": "river", "source": "OC7"})

    # Group duplicates cleanly so long roads with multiple labels keep all points
    # while still showing a clean primary entry in search
    grouped = {}
    for p in raw_places:
        key = p["name"].lower()
        if key not in grouped:
            grouped[key] = {
                "name": p["name"],
                "category": p["category"],
                "points": [[p["lat"], p["lon"]]],
            }
        else:
            # Avoid near-duplicate labels within ~80m
            exists = False
            for elat, elon in grouped[key]["points"]:
                if math.hypot((p["lat"] - elat) * 111320, (p["lon"] - elon) * 101600) < 80:
                    exists = True
                    break
            if not exists:
                grouped[key]["points"].append([p["lat"], p["lon"]])

    places = []
    for idx, item in enumerate(sorted(grouped.values(), key=lambda x: x["name"].lower()), start=1):
        pts = item["points"]
        # Use first point as primary focus (for roads with multiple labels, also store all points)
        avg_lat = round(sum(pt[0] for pt in pts) / len(pts), 6)
        avg_lon = round(sum(pt[1] for pt in pts) / len(pts), 6)
        places.append({
            "id": f"p{idx}",
            "name": item["name"],
            "category": item["category"],
            "lat": pts[0][0],
            "lon": pts[0][1],
            "center": [avg_lat, avg_lon],
            "points": pts,
        })

    # Extract Reserve Boundary polygon in WGS84 from OGR
    vds = ogr.Open(str(PDF_PATH))
    blyr = vds.GetLayerByName("Layers_Kaingo_Game_Reserve_Boundary")
    boundary_coords = []
    for feat in blyr:
        geom = feat.GetGeometryRef()
        geom.Transform(ct)
        # LineString or MultiLineString
        if geom.GetGeometryName() == "LINESTRING":
            boundary_coords = [[round(geom.GetY(i), 6), round(geom.GetX(i), 6)] for i in range(geom.GetPointCount())]
        elif geom.GetGeometryName() == "MULTILINESTRING":
            g0 = geom.GetGeometryRef(0)
            boundary_coords = [[round(g0.GetY(i), 6), round(g0.GetX(i), 6)] for i in range(g0.GetPointCount())]
    vds = None

    print(f"  Extracted {len(raw_places)} raw labels -> {len(places)} unique searchable places")
    print(f"  Extracted reserve boundary with {len(boundary_coords)} vertices")
    return places, boundary_coords


def render_tiles():
    print("Rendering 300 DPI georeferenced PDF to Web Mercator tiles...")
    t0 = time.time()
    pdf_ds = gdal.OpenEx(
        str(PDF_PATH),
        gdal.OF_RASTER,
        open_options=["DPI=300", "LAYERS_OFF=Other_2,Layers.Other"],
    )
    warped = gdal.Warp(
        "",
        pdf_ds,
        format="MEM",
        dstSRS="EPSG:3857",
        resampleAlg="lanczos",
        dstAlpha=True,
    )
    print(f"  Warped 300 DPI PDF in {time.time() - t0:.1f}s -> {warped.RasterXSize}x{warped.RasterYSize}")

    # Read RGBA array once into memory (14071x10052x4 = ~565MB, plenty fast!)
    r = warped.GetRasterBand(1).ReadAsArray()
    g = warped.GetRasterBand(2).ReadAsArray()
    b = warped.GetRasterBand(3).ReadAsArray()
    a = warped.GetRasterBand(4).ReadAsArray()
    gt = warped.GetGeoTransform()
    w_src, h_src = warped.RasterXSize, warped.RasterYSize
    warped = None
    pdf_ds = None

    # Convert pure/near-white background to smooth alpha transparency so the map
    # works cleanly on paper mode, night mode, AND overlaid on satellite imagery!
    # Keep dark/colored lines and text 100% opaque; feather near-white pixels (240..255)
    min_c = np.minimum(np.minimum(r, g), b)
    # Distance from white: 255 - min_c. If min_c == 255 (pure white), alpha = 0.
    # For anti-aliased edges (min_c in 220..254), preserve smooth alpha while darkening rgb slightly
    # so they composite identically onto white AND cleanly onto dark/satellite!
    white_mask = (r > 246) & (g > 246) & (b > 246)
    alpha_out = a.copy()
    alpha_out[white_mask] = 0
    # Smooth transition for very light anti-aliased pixels (min_c between 220 and 246)
    aa_mask = (~white_mask) & (min_c > 220) & (a > 0)
    if np.any(aa_mask):
        # Strength: 1.0 at min_c=220, 0.0 at min_c=246
        strength = np.clip((246.0 - min_c[aa_mask].astype(np.float32)) / 26.0, 0.0, 1.0)
        alpha_out[aa_mask] = (alpha_out[aa_mask].astype(np.float32) * strength).astype(np.uint8)

    rgba_full = np.dstack([r, g, b, alpha_out])
    del r, g, b, a, min_c, white_mask, alpha_out
    full_img = Image.fromarray(rgba_full, mode="RGBA")
    del rgba_full

    xmin = gt[0]
    ymax = gt[3]
    px_w = gt[1]
    px_h = -gt[5]  # positive
    xmax = xmin + w_src * px_w
    ymin = ymax - h_src * px_h

    # Clean old tiles
    if TILES_DIR.exists():
        for p in sorted(TILES_DIR.rglob("*"), reverse=True):
            if p.is_file():
                p.unlink()
            elif p.is_dir():
                p.rmdir()

    tile_manifest = {}
    total_tiles = 0
    total_bytes = 0

    for z in range(MIN_ZOOM, MAX_ZOOM + 1):
        zt0 = time.time()
        n = 2 ** z
        # Standard Web Mercator XYZ tile coordinate system (256-px logical grid)
        tile_m = (2 * ORIGIN_SHIFT) / n
        tx_min = int((xmin + ORIGIN_SHIFT) / tile_m)
        tx_max = int((xmax + ORIGIN_SHIFT) / tile_m)
        ty_min = int((ORIGIN_SHIFT - ymax) / tile_m)
        ty_max = int((ORIGIN_SHIFT - ymin) / tile_m)

        z_tiles = []
        for tx in range(tx_min, tx_max + 1):
            t_xmin = -ORIGIN_SHIFT + tx * tile_m
            t_xmax = t_xmin + tile_m
            for ty in range(ty_min, ty_max + 1):
                t_ymax = ORIGIN_SHIFT - ty * tile_m
                t_ymin = t_ymax - tile_m

                # Intersect tile bounds with source image bounds
                ix0 = max(t_xmin, xmin)
                ix1 = min(t_xmax, xmax)
                iy0 = max(t_ymin, ymin)
                iy1 = min(t_ymax, ymax)
                if ix1 <= ix0 or iy1 <= iy0:
                    continue

                # Source pixel box
                sx0 = (ix0 - xmin) / px_w
                sx1 = (ix1 - xmin) / px_w
                sy0 = (ymax - iy1) / px_h
                sy1 = (ymax - iy0) / px_h

                # Destination pixel box inside 512x512 tile
                dx0 = int(round((ix0 - t_xmin) / tile_m * TILE_SIZE))
                dx1 = int(round((ix1 - t_xmin) / tile_m * TILE_SIZE))
                dy0 = int(round((t_ymax - iy1) / tile_m * TILE_SIZE))
                dy1 = int(round((t_ymax - iy0) / tile_m * TILE_SIZE))
                dw = dx1 - dx0
                dh = dy1 - dy0
                if dw <= 0 or dh <= 0:
                    continue

                # Crop and high-quality resample
                crop_box = (
                    max(0, int(math.floor(sx0))),
                    max(0, int(math.floor(sy0))),
                    min(w_src, int(math.ceil(sx1))),
                    min(h_src, int(math.ceil(sy1))),
                )
                sub = full_img.crop(crop_box)
                # Quick empty check on alpha channel before resizing
                alpha_extrema = sub.getchannel("A").getextrema()
                if alpha_extrema[1] < 8:
                    continue

                # Exact fractional crop/resize via transform(EXTENT) for sub-pixel alignment!
                rel_box = (
                    sx0 - crop_box[0],
                    sy0 - crop_box[1],
                    sx1 - crop_box[0],
                    sy1 - crop_box[1],
                )
                resized = sub.resize((dw, dh), resample=Image.Resampling.LANCZOS, box=rel_box)
                if resized.getchannel("A").getextrema()[1] < 8:
                    continue

                tile = Image.new("RGBA", (TILE_SIZE, TILE_SIZE), (0, 0, 0, 0))
                tile.paste(resized, (dx0, dy0))

                # Quantize to 64-color RGBA palette (FASTOCTREE) for ultra-tiny crisp PNGs!
                # Map has only 5 primary colors (red, orange, green, blue, black) + anti-aliasing
                tile_q = tile.quantize(colors=64, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)

                out_dir = TILES_DIR / str(z) / str(tx)
                out_dir.mkdir(parents=True, exist_ok=True)
                out_file = out_dir / f"{ty}.png"
                tile_q.save(out_file, format="PNG", optimize=True)
                sz = out_file.stat().st_size
                total_bytes += sz
                total_tiles += 1
                z_tiles.append(f"{tx}/{ty}")

        tile_manifest[str(z)] = z_tiles
        print(f"  Z{z}: {len(z_tiles)} non-empty tiles generated in {time.time() - zt0:.1f}s")

    # Convert 3857 bounds to WGS84 for map-meta.json
    srs_3857 = osr.SpatialReference()
    srs_3857.ImportFromEPSG(3857)
    srs_3857.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    srs_4326 = osr.SpatialReference()
    srs_4326.ImportFromEPSG(4326)
    srs_4326.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    ct_4326 = osr.CoordinateTransformation(srs_3857, srs_4326)
    w_lon, s_lat, _ = ct_4326.TransformPoint(xmin, ymin)
    e_lon, n_lat, _ = ct_4326.TransformPoint(xmax, ymax)

    print(f"Total tiles: {total_tiles}, Total size: {total_bytes / (1024 * 1024):.2f} MB")
    return {
        "bounds": {
            "south": round(s_lat, 6),
            "west": round(w_lon, 6),
            "north": round(n_lat, 6),
            "east": round(e_lon, 6),
        },
        "center": [round((s_lat + n_lat) / 2, 6), round((w_lon + e_lon) / 2, 6)],
        "minZoom": MIN_ZOOM,
        "maxZoom": MAX_ZOOM,
        "tileSize": TILE_SIZE,
        "tiles": tile_manifest,
        "tileCount": total_tiles,
        "tileBytes": total_bytes,
    }


def build_icons():
    print("Generating cross-platform PWA icons...")
    ICONS_DIR.mkdir(parents=True, exist_ok=True)

    def make_icon(size: int, maskable: bool = False) -> Image.Image:
        # Render at 2x and downsample for ultra-crisp anti-aliased edges
        s = size * 2
        img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)

        # Rich bushveld olive-forest gradient background
        bg_top = (28, 58, 43)
        bg_bot = (17, 38, 28)
        for y in range(s):
            t = y / max(1, s - 1)
            col = (
                int(bg_top[0] * (1 - t) + bg_bot[0] * t),
                int(bg_top[1] * (1 - t) + bg_bot[1] * t),
                int(bg_top[2] * (1 - t) + bg_bot[2] * t),
                255,
            )
            d.line([(0, y), (s, y)], fill=col)

        if not maskable:
            # Rounded squircle mask for favicon / standard display
            mask = Image.new("L", (s, s), 0)
            md = ImageDraw.Draw(mask)
            rad = int(s * 0.22)
            md.rounded_rectangle([0, 0, s - 1, s - 1], radius=rad, fill=255)
            img.putalpha(mask)

        # Safe zone padding
        pad = int(s * (0.20 if maskable else 0.14))
        cx, cy = s // 2, s // 2
        r_ring = int((s - 2 * pad) * 0.44)

        # Subtle topographic rings (alpha-composited cleanly)
        overlay = Image.new("RGBA", (s, s), (0, 0, 0, 0))
        od = ImageDraw.Draw(overlay)
        for k, alpha in [(1.04, 48), (0.76, 65)]:
            rr = int(r_ring * k)
            od.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], outline=(214, 179, 114, alpha), width=max(2, s // 140))

        # Stylized compass / map road cross
        od.line([(cx - r_ring, cy + int(r_ring * 0.22)), (cx + int(r_ring * 0.15), cy - int(r_ring * 0.12)), (cx + r_ring, cy - int(r_ring * 0.25))],
                fill=(232, 93, 53, 215), width=max(4, s // 42), joint="curve")
        od.line([(cx - int(r_ring * 0.72), cy - int(r_ring * 0.42)), (cx + int(r_ring * 0.08), cy + int(r_ring * 0.15)), (cx + int(r_ring * 0.75), cy + int(r_ring * 0.48))],
                fill=(56, 163, 241, 205), width=max(4, s // 48), joint="curve")

        # Prominent golden-amber map pin in center
        pin_r = int(r_ring * 0.36)
        pin_cy = cy - int(r_ring * 0.18)
        pin_tip_y = cy + int(r_ring * 0.56)

        # Pin drop shadow (translucent)
        sh_y = pin_tip_y + int(s * 0.018)
        od.ellipse([cx - int(pin_r * 0.65), sh_y - int(pin_r * 0.2), cx + int(pin_r * 0.65), sh_y + int(pin_r * 0.2)],
                   fill=(0, 0, 0, 95))

        # Pin body (teardrop)
        pin_col = (242, 184, 75, 255)
        pin_stroke = (255, 246, 224, 255)
        od.polygon(
            [
                (cx - int(pin_r * 0.88), pin_cy + int(pin_r * 0.36)),
                (cx, pin_tip_y),
                (cx + int(pin_r * 0.88), pin_cy + int(pin_r * 0.36)),
            ],
            fill=pin_col,
        )
        od.ellipse([cx - pin_r, pin_cy - pin_r, cx + pin_r, pin_cy + pin_r], fill=pin_col, outline=pin_stroke, width=max(2, s // 96))

        # Inner dark forest hole
        inner_r = int(pin_r * 0.42)
        od.ellipse([cx - inner_r, pin_cy - inner_r, cx + inner_r, pin_cy + inner_r], fill=(22, 48, 35, 255))

        img = Image.alpha_composite(img, overlay)

        if not maskable:
            # Re-apply rounded squircle alpha cleanly
            mask = Image.new("L", (s, s), 0)
            md = ImageDraw.Draw(mask)
            rad = int(s * 0.22)
            md.rounded_rectangle([0, 0, s - 1, s - 1], radius=rad, fill=255)
            img.putalpha(mask)

        return img.resize((size, size), resample=Image.Resampling.LANCZOS)

    make_icon(32, maskable=False).save(ICONS_DIR / "favicon-32.png")
    make_icon(180, maskable=True).save(ICONS_DIR / "apple-touch-icon.png")  # iOS prefers opaque square
    make_icon(192, maskable=False).save(ICONS_DIR / "icon-192.png")
    make_icon(512, maskable=False).save(ICONS_DIR / "icon-512.png")
    make_icon(512, maskable=True).save(ICONS_DIR / "icon-maskable-512.png")
    print("  Saved 5 PWA icon assets in icons/")


def main():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    places, boundary = extract_places_and_boundary()
    meta = render_tiles()
    meta["boundary"] = boundary
    meta["sourcePdf"] = PDF_PATH.name
    meta["placeCount"] = len(places)

    (DATA_DIR / "places.json").write_text(json.dumps(places, separators=(",", ":")), encoding="utf-8")
    (DATA_DIR / "map-meta.json").write_text(json.dumps(meta, separators=(",", ":")), encoding="utf-8")
    build_icons()
    print("Build complete!")


if __name__ == "__main__":
    main()
