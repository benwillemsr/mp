"""
Build all offline PWA assets from Kaingo_Roads_and_Points.pdf:
  1. Reprojected EPSG:3857 512x512 Retina PNG tiles (Z11..Z15) -> tiles/{z}/{x}/{y}.png
  2. Georeferenced searchable places/points/roads/rivers index -> data/places.json
     with exact `pointType` and `enhancedLandmark` flags for the 10 approved point types:
     Bridge, Camp, Gate, Lodge, Rest Area, View Point, Workshop, Pan, Dam, Waterhole
  3. Map metadata, bounds, boundary polygon, and tile manifest -> data/map-meta.json
  4. Cross-platform PWA icons (iOS, Android, Windows) -> icons/*.png
"""
import json
import math
import re
import time
import zlib
from pathlib import Path

import numpy as np
from osgeo import gdal, ogr, osr
from PIL import Image, ImageDraw

gdal.UseExceptions()
ogr.UseExceptions()

ROOT = Path(__file__).resolve().parent.parent
PDF_PATH = ROOT / "Kaingo_Roads_and_Points.pdf"
TILES_DIR = ROOT / "tiles"
DATA_DIR = ROOT / "data"
ICONS_DIR = ROOT / "icons"

ORIGIN_SHIFT = 20037508.342789244
TILE_SIZE = 512  # 512px tiles rendered into 256 CSS px = 2x Retina sharpness
MIN_ZOOM = 11
MAX_ZOOM = 15    # 512px @ Z15 = 2.39 m/px (equivalent to 256px @ Z16)

# Exact glyph-to-PointFeature mapping from Kaingo_Roads_and_Points.pdf Legend (OC14 / OC5)
POINT_GLYPHS = {
    ("ESRIEnvironmental&Icons", "ú"): "Bridge",
    ("ESRICartography", ";"): "Camp",
    ("ArialRoundedMTBold", "G"): "Gate",
    ("ESRIUSForestry1", "="): "Lodge",
    ("ESRIUSForestry1", "5"): "Rest Area",
    ("ESRIUSForestry1", "["): "View Point",
    ("ArialRoundedMTBold", "W"): "Workshop",
    ("Arial-Black", "P"): "Pan",
    ("Arial-Black", "D"): "Dam",
    ("Arial-Black", "W"): "Waterhole",
    ("ArialRoundedMTBold", "S"): "Stores",
}

ENHANCED_LANDMARK_TYPES = {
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
}

POINT_TYPE_TO_CATEGORY = {
    "Bridge": "facility",
    "Gate": "facility",
    "Workshop": "facility",
    "Stores": "facility",
    "Camp": "lodge",
    "Lodge": "lodge",
    "Rest Area": "lookout",
    "View Point": "lookout",
    "Pan": "water",
    "Dam": "water",
    "Waterhole": "water",
}


def categorize_non_point(name: str, source_oc: str) -> str:
    if source_oc == "OC9":
        return "river"
    if source_oc == "OC12":
        return "road"
    n = name.lower()
    if any(k in n for k in ["rivier", "river", "stroom", "bulspruit", "poer se loop"]):
        if not any(w in n for w in ["pad", "paadjie", "road", "huis", "lodge", "valley", "view"]):
            return "river"
    if any(k in n for k in ["plains", "vlakte", "peninsula"]):
        if "beton" not in n:
            return "plains"
    if any(k in n for k in ["lodge", "camp", "cottage", "huis", "house"]):
        if "plains" not in n and "sirkel" not in n and "road" not in n:
            return "lodge"
    if any(k in n for k in ["gate", "hangar", "vliegveld", "workshop", "werkswinkel", "school", "stalle", "boma", "tanks", "quarry", "reenmeter", "bridge", "brug", "causeway"]):
        if "sirkel" not in n and "house" not in n:
            return "facility"
    if any(k in n for k in ["lookout", "view", "rest", "beach", "pride rock", "gorge", "kloof", "panorama", "uitsig", "toring", "plato", "botanical"]):
        if "road" not in n and "pad" not in n:
            return "lookout"
    if any(k in n for k in ["dam", "pan", "vlei", "krip", "waterhole", "crossing", "pools"]):
        if "road" not in n and "link" not in n:
            return "water"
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


def parse_font_widths(raw: bytes):
    font_objs = {}
    m_res = re.search(rb"/Font\s+(\d+)\s+0\s+R", raw)
    if m_res:
        fdict_oid = m_res.group(1)
        mf = re.search(rb"\b" + fdict_oid + rb"\s+0\s+obj\s*<<(.*?)>>\s*endobj", raw, re.S)
        if mf:
            for fn, oid in re.findall(rb"/([^\s/]+)\s+(\d+)\s+0\s+R", mf.group(1)):
                font_objs[fn.decode("latin1")] = int(oid)

    widths = {}
    for fn, oid in font_objs.items():
        mo = re.search(rb"\b" + str(oid).encode() + rb"\s+0\s+obj\s*<<(.*?)>>\s*endobj", raw, re.S)
        if not mo:
            continue
        body = mo.group(1)
        mw = re.search(rb"/Widths\s*\[(.*?)\]", body, re.S)
        mfc = re.search(rb"/FirstChar\s+(\d+)", body)
        if mw and mfc:
            widths[fn] = (int(mfc.group(1)), [int(x) for x in mw.group(1).split()])
    return widths


def extract_places_and_boundary():
    print(f"Extracting georeferenced points, labels, and boundary from {PDF_PATH.name}...")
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
    font_widths = parse_font_widths(raw)

    def char_width_em(font: str, ch: str) -> float:
        if font in font_widths:
            fc, ws = font_widths[font]
            idx = ord(ch) - fc
            if 0 <= idx < len(ws):
                return ws[idx] / 1000.0
        return 0.55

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

    token_re = re.compile(r"([\d.eE+-]+)\s+([\d.eE+-]+)\s+Td|\(((?:\\.|[^\\)])*)\)\s*Tj|<([0-9A-Fa-f]+)>\s*Tj")

    def parse_bt(bt_body: str):
        fnt = re.search(r"/([^\s]+)\s+[\d.]+\s+Tf", bt_body)
        font = fnt.group(1) if fnt else "?"
        tm = re.search(
            r"([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+([\d.eE+-]+)\s+Tm",
            bt_body,
        )
        if not tm:
            return None
        a, b, c, d, e, f = [float(tm.group(k)) for k in range(1, 7)]
        scale = math.hypot(a, b) or 1.0
        tx, ty = 0.0, 0.0
        chars = []
        for mt in token_re.finditer(bt_body):
            if mt.group(1) is not None:
                tx += float(mt.group(1))
                ty += float(mt.group(2))
            elif mt.group(3) is not None:
                s = unescape_pdf_str(mt.group(3))
                chars.append((s, a * tx + c * ty + e, b * tx + d * ty + f))
            else:
                chars.append(("HEX:" + mt.group(4), a * tx + c * ty + e, b * tx + d * ty + f))
        if not chars:
            return None
        txt = "".join(ch[0] for ch in chars)
        mx = sum(ch[1] for ch in chars) / len(chars)
        my = sum(ch[2] for ch in chars) / len(chars)
        last_w = sum(char_width_em(font, ch) for ch in txt) * scale
        ux, uy = a / scale, b / scale
        return {
            "font": font,
            "text": txt,
            "x": mx,
            "y": my,
            "sx": e,
            "sy": f,
            "ex": e + ux * last_w,
            "ey": f + uy * last_w,
            "scale": scale,
        }

    def join_bts(bts):
        if len(bts) > 2 and sum(len(x["text"]) for x in bts) / len(bts) < 1.8:
            out = [bts[0]["text"]]
            for i in range(1, len(bts)):
                prev, cur = bts[i - 1], bts[i]
                gap = math.hypot(cur["sx"] - prev["ex"], cur["sy"] - prev["ey"])
                if gap > 0.24 * prev["scale"]:
                    out.append(" ")
                out.append(cur["text"])
            raw_name = re.sub(r"\s+", " ", "".join(out)).strip()
        else:
            raw_name = re.sub(r"\s+", " ", " ".join(x["text"].strip() for x in bts)).strip()
        # Clean up any rare single-letter split caused by tight ArcMap curve kerning
        fixes = {
            "W oodstock River Road": "Woodstock River Road",
            "R iver Lodge Plains West": "River Lodge Plains West",
            "Tambotie Gate (Main  Entrance)": "Tambotie Gate (Main Entrance)",
        }
        return fixes.get(raw_name, raw_name)

    def extract_oc_labels(oc_name: str):
        blk = get_oc_block(oc_name)
        out = []
        for grp in blk.split("W* n")[1:]:
            bts = [parse_bt(mb.group(1)) for mb in re.finditer(r"BT(.*?)ET", grp, re.S)]
            bts = [x for x in bts if x and x["text"].strip()]
            if not bts:
                continue
            name = join_bts(bts)
            mx = sum(x["x"] for x in bts) / len(bts)
            my = sum(x["y"] for x in bts) / len(bts)
            out.append({"oc": oc_name, "name": name, "x": mx, "y": my})
        return out

    # 1. Extract all 76 point feature symbols from OC5 (Kaingo_points)
    oc5_pts = []
    for mb in re.finditer(r"BT(.*?)ET", get_oc_block("OC5"), re.S):
        bt = parse_bt(mb.group(1))
        if bt and (bt["font"], bt["text"]) in POINT_GLYPHS:
            oc5_pts.append({"pointType": POINT_GLYPHS[(bt["font"], bt["text"])], "x": bt["x"], "y": bt["y"]})

    # 2. Extract annotations from all text layers
    oc6 = extract_oc_labels("OC6")    # <Default> (curved roads + Marula Gate / Dinkweng Gate)
    oc7 = extract_oc_labels("OC7")    # Kaingo_points_Anno
    oc8 = extract_oc_labels("OC8")    # KaingoRoads Anno 5
    oc9 = extract_oc_labels("OC9")    # River Anno 2
    oc10 = extract_oc_labels("OC10")  # KaingoRoads Anno 6
    oc12 = extract_oc_labels("OC12")  # Provincial road (R517)

    # Match each OC5 point symbol to its nearest label in OC7 (and OC6 Gate / OC8 Lookout if clearly matching)
    pairs = []
    for pi, p in enumerate(oc5_pts):
        for ai, a in enumerate(oc7):
            d = math.hypot(p["x"] - a["x"], p["y"] - a["y"])
            if d <= 48.0:
                pairs.append((d, pi, "OC7", ai, a))
        for ai, a in enumerate(oc6):
            d = math.hypot(p["x"] - a["x"], p["y"] - a["y"])
            if d <= 32.0 and ("gate" in a["name"].lower() or "pan" in a["name"].lower()):
                pairs.append((d + 8.0, pi, "OC6", ai, a))
        for ai, a in enumerate(oc8):
            d = math.hypot(p["x"] - a["x"], p["y"] - a["y"])
            if d <= 30.0 and any(k in a["name"].lower() for k in ["lookout", "workshop", "werkswinkel", "gate"]):
                pairs.append((d + 12.0, pi, "OC8", ai, a))

    pairs.sort(key=lambda t: t[0])
    p_matched = {}
    used_lbl = set()
    for _, pi, oc_tag, ai, a in pairs:
        if pi in p_matched or (oc_tag, ai) in used_lbl:
            continue
        p_matched[pi] = (a["name"], oc_tag, ai)
        used_lbl.add((oc_tag, ai))

    # Build final places list:
    # First add all 76 exact OC5 point features (using exact point symbol coords!)
    places = []
    seen_point_keys = set()
    unlabeled_counters = {}
    enhanced_count = 0

    for pi, p in enumerate(oc5_pts):
        ptype = p["pointType"]
        if pi in p_matched:
            name = p_matched[pi][0]
        else:
            # Clean fallback name for the few unlabeled Workshop / Waterhole / Stores icons
            unlabeled_counters[ptype] = unlabeled_counters.get(ptype, 0) + 1
            c = unlabeled_counters[ptype]
            name = f"{ptype} #{c}" if c > 1 else ptype

        lat, lon = pdf_to_wgs84(p["x"], p["y"])
        is_enhanced = ptype in ENHANCED_LANDMARK_TYPES
        if is_enhanced:
            enhanced_count += 1

        places.append({
            "id": f"pt{pi + 1}",
            "name": name,
            "category": POINT_TYPE_TO_CATEGORY.get(ptype, "facility"),
            "pointType": ptype,
            "enhancedLandmark": is_enhanced,
            "lat": lat,
            "lon": lon,
            "center": [lat, lon],
            "points": [[lat, lon]],
        })
        seen_point_keys.add(name.lower())

    # Add Dinkweng Gate from OC6 if not already represented in OC5 points
    for ai, a in enumerate(oc6):
        if ("OC6", ai) not in used_lbl and "dinkweng gate" in a["name"].lower():
            lat, lon = pdf_to_wgs84(a["x"], a["y"])
            places.append({
                "id": "pt_dinkweng_gate",
                "name": a["name"],
                "category": "facility",
                "pointType": "Gate",
                "enhancedLandmark": True,
                "lat": lat,
                "lon": lon,
                "center": [lat, lon],
                "points": [[lat, lon]],
            })
            enhanced_count += 1
            seen_point_keys.add(a["name"].lower())
            used_lbl.add(("OC6", ai))

    # Collect all remaining searchable non-point labels (roads, rivers, plains, remaining OC7 plains, R517)
    grouped = {}
    for oc_tag, lst in [("OC7", oc7), ("OC6", oc6), ("OC8", oc8), ("OC9", oc9), ("OC10", oc10), ("OC12", oc12)]:
        for ai, a in enumerate(lst):
            if (oc_tag, ai) in used_lbl:
                continue
            name = a["name"]
            if not name or len(name) < 2:
                continue
            key = name.lower()
            # Skip road/duplicate annotations whose exact name is already a point feature within 150m
            lat, lon = pdf_to_wgs84(a["x"], a["y"])
            if key in seen_point_keys:
                near_pt = any(
                    pl["name"].lower() == key and math.hypot((lat - pl["lat"]) * 111320, (lon - pl["lon"]) * 101600) < 300
                    for pl in places
                )
                if near_pt:
                    continue

            cat = categorize_non_point(name, oc_tag)
            if key not in grouped:
                grouped[key] = {"name": name, "category": cat, "points": [[lat, lon]]}
            else:
                if not any(math.hypot((lat - elat) * 111320, (lon - elon) * 101600) < 80 for elat, elon in grouped[key]["points"]):
                    grouped[key]["points"].append([lat, lon])

    for idx, item in enumerate(sorted(grouped.values(), key=lambda x: x["name"].lower()), start=1):
        pts_list = item["points"]
        avg_lat = round(sum(pt[0] for pt in pts_list) / len(pts_list), 6)
        avg_lon = round(sum(pt[1] for pt in pts_list) / len(pts_list), 6)
        places.append({
            "id": f"r{idx}",
            "name": item["name"],
            "category": item["category"],
            "pointType": None,
            "enhancedLandmark": False,
            "lat": pts_list[0][0],
            "lon": pts_list[0][1],
            "center": [avg_lat, avg_lon],
            "points": pts_list,
        })

    places.sort(key=lambda x: x["name"].lower())

    # Extract Reserve Boundary polygon in WGS84 from OGR
    vds = ogr.Open(str(PDF_PATH))
    blyr = vds.GetLayerByName("Layers_Kaingo_Game_Reserve_Boundary")
    boundary_coords = []
    for feat in blyr:
        geom = feat.GetGeometryRef()
        geom.Transform(ct)
        if geom.GetGeometryName() == "LINESTRING":
            boundary_coords = [[round(geom.GetY(i), 6), round(geom.GetX(i), 6)] for i in range(geom.GetPointCount())]
        elif geom.GetGeometryName() == "MULTILINESTRING":
            g0 = geom.GetGeometryRef(0)
            boundary_coords = [[round(g0.GetY(i), 6), round(g0.GetX(i), 6)] for i in range(g0.GetPointCount())]
    vds = None

    print(f"  Extracted {len(places)} total searchable places ({enhanced_count} enhanced landmarks across 10 approved types)")
    print(f"  Extracted reserve boundary with {len(boundary_coords)} vertices")
    return places, boundary_coords


def render_tiles():
    print(f"Rendering 300 DPI {PDF_PATH.name} to Web Mercator tiles...")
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

    r = warped.GetRasterBand(1).ReadAsArray()
    g = warped.GetRasterBand(2).ReadAsArray()
    b = warped.GetRasterBand(3).ReadAsArray()
    a = warped.GetRasterBand(4).ReadAsArray()
    gt = warped.GetGeoTransform()
    w_src, h_src = warped.RasterXSize, warped.RasterYSize
    warped = None
    pdf_ds = None

    min_c = np.minimum(np.minimum(r, g), b)
    white_mask = (r > 246) & (g > 246) & (b > 246)
    alpha_out = a.copy()
    alpha_out[white_mask] = 0
    aa_mask = (~white_mask) & (min_c > 220) & (a > 0)
    if np.any(aa_mask):
        strength = np.clip((246.0 - min_c[aa_mask].astype(np.float32)) / 26.0, 0.0, 1.0)
        alpha_out[aa_mask] = (alpha_out[aa_mask].astype(np.float32) * strength).astype(np.uint8)

    rgba_full = np.dstack([r, g, b, alpha_out])
    del r, g, b, a, min_c, white_mask, alpha_out
    full_img = Image.fromarray(rgba_full, mode="RGBA")
    del rgba_full

    xmin = gt[0]
    ymax = gt[3]
    px_w = gt[1]
    px_h = -gt[5]
    xmax = xmin + w_src * px_w
    ymin = ymax - h_src * px_h

    if TILES_DIR.exists():
        for p in sorted(TILES_DIR.rglob("*.png"), reverse=True):
            try:
                p.unlink()
            except OSError:
                pass

    tile_manifest = {}
    total_tiles = 0
    total_bytes = 0

    for z in range(MIN_ZOOM, MAX_ZOOM + 1):
        zt0 = time.time()
        n = 2 ** z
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

                ix0 = max(t_xmin, xmin)
                ix1 = min(t_xmax, xmax)
                iy0 = max(t_ymin, ymin)
                iy1 = min(t_ymax, ymax)
                if ix1 <= ix0 or iy1 <= iy0:
                    continue

                sx0 = (ix0 - xmin) / px_w
                sx1 = (ix1 - xmin) / px_w
                sy0 = (ymax - iy1) / px_h
                sy1 = (ymax - iy0) / px_h

                dx0 = int(round((ix0 - t_xmin) / tile_m * TILE_SIZE))
                dx1 = int(round((ix1 - t_xmin) / tile_m * TILE_SIZE))
                dy0 = int(round((t_ymax - iy1) / tile_m * TILE_SIZE))
                dy1 = int(round((t_ymax - iy0) / tile_m * TILE_SIZE))
                dw = dx1 - dx0
                dh = dy1 - dy0
                if dw <= 0 or dh <= 0:
                    continue

                crop_box = (
                    max(0, int(math.floor(sx0))),
                    max(0, int(math.floor(sy0))),
                    min(w_src, int(math.ceil(sx1))),
                    min(h_src, int(math.ceil(sy1))),
                )
                sub = full_img.crop(crop_box)
                if sub.getchannel("A").getextrema()[1] < 8:
                    continue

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

                # 96-color palette preserves all road/river/point icon colors crisply
                tile_q = tile.quantize(colors=96, method=Image.Quantize.FASTOCTREE, dither=Image.Dither.NONE)

                out_dir = TILES_DIR / str(z) / str(tx)
                out_dir.mkdir(parents=True, exist_ok=True)
                out_file = out_dir / f"{ty}.png"
                tile_q.save(out_file, format="PNG", optimize=True)
                total_bytes += out_file.stat().st_size
                total_tiles += 1
                z_tiles.append(f"{tx}/{ty}")

        tile_manifest[str(z)] = z_tiles
        print(f"  Z{z}: {len(z_tiles)} non-empty tiles generated in {time.time() - zt0:.1f}s")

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
        s = size * 2
        img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)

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

        pad = int(s * (0.20 if maskable else 0.14))
        cx, cy = s // 2, s // 2
        r_ring = int((s - 2 * pad) * 0.44)

        overlay = Image.new("RGBA", (s, s), (0, 0, 0, 0))
        od = ImageDraw.Draw(overlay)
        for k, alpha in [(1.04, 48), (0.76, 65)]:
            rr = int(r_ring * k)
            od.ellipse([cx - rr, cy - rr, cx + rr, cy + rr], outline=(214, 179, 114, alpha), width=max(2, s // 140))

        od.line([(cx - r_ring, cy + int(r_ring * 0.22)), (cx + int(r_ring * 0.15), cy - int(r_ring * 0.12)), (cx + r_ring, cy - int(r_ring * 0.25))],
                fill=(232, 93, 53, 215), width=max(4, s // 42), joint="curve")
        od.line([(cx - int(r_ring * 0.72), cy - int(r_ring * 0.42)), (cx + int(r_ring * 0.08), cy + int(r_ring * 0.15)), (cx + int(r_ring * 0.75), cy + int(r_ring * 0.48))],
                fill=(56, 163, 241, 205), width=max(4, s // 48), joint="curve")

        pin_r = int(r_ring * 0.36)
        pin_cy = cy - int(r_ring * 0.18)
        pin_tip_y = cy + int(r_ring * 0.56)

        sh_y = pin_tip_y + int(s * 0.018)
        od.ellipse([cx - int(pin_r * 0.65), sh_y - int(pin_r * 0.2), cx + int(pin_r * 0.65), sh_y + int(pin_r * 0.2)],
                   fill=(0, 0, 0, 95))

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

        inner_r = int(pin_r * 0.42)
        od.ellipse([cx - inner_r, pin_cy - inner_r, cx + inner_r, pin_cy + inner_r], fill=(22, 48, 35, 255))

        img = Image.alpha_composite(img, overlay)

        if not maskable:
            mask = Image.new("L", (s, s), 0)
            md = ImageDraw.Draw(mask)
            rad = int(s * 0.22)
            md.rounded_rectangle([0, 0, s - 1, s - 1], radius=rad, fill=255)
            img.putalpha(mask)

        return img.resize((size, size), resample=Image.Resampling.LANCZOS)

    make_icon(32, maskable=False).save(ICONS_DIR / "favicon-32.png")
    make_icon(180, maskable=True).save(ICONS_DIR / "apple-touch-icon.png")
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
    meta["enhancedLandmarkCount"] = sum(1 for p in places if p.get("enhancedLandmark"))
    meta["enhancedLandmarkTypes"] = sorted(ENHANCED_LANDMARK_TYPES)

    (DATA_DIR / "places.json").write_text(json.dumps(places, separators=(",", ":")), encoding="utf-8")
    (DATA_DIR / "map-meta.json").write_text(json.dumps(meta, separators=(",", ":")), encoding="utf-8")
    print("Build complete!")


if __name__ == "__main__":
    main()
