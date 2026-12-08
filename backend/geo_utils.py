import asyncio
import inspect
import math
import re
import time
from typing import Any, Callable

import aiohttp
import numpy as np
from pyproj import CRS, Transformer
from scipy.spatial import cKDTree
from shapely import force_2d
from shapely.geometry import LineString, Point, Polygon, box, mapping, shape
from shapely.ops import polygonize, transform, unary_union
from shapely.strtree import STRtree

LINE_BUFFER_METERS = 35.0  # Corridor radius on each side of a LineString

OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.osm.ch/api/interpreter",
]

HIGHWAY_WEIGHTS = {
    "motorway": 0.55,
    "trunk": 0.55,
    "primary": 0.60,
    "secondary": 0.65,
    "tertiary": 0.75,
    "motorway_link": 0.75,
    "trunk_link": 0.75,
    "primary_link": 0.80,
    "secondary_link": 0.85,
    "tertiary_link": 0.90,
    "unclassified": 0.90,
    "residential": 1.00,
    "living_street": 1.05,
    "road": 1.00,
    "service": 1.35,
}

SECTOR_RE = re.compile(r"\bsec(?:tor)?[\s._-]*(\d+[a-z]?)\b", re.IGNORECASE)
BLOCK_PREFIX_RE = re.compile(
    r"^\s*block[\s_-]*([a-z]{1,2})[\s_-]?(\d+[a-z]?)\b", re.IGNORECASE
)
BLOCK_SUFFIX_RE = re.compile(
    r"^\s*([a-z]{1,2})[\s_-]?(\d+[a-z]?)[\s_-]+block\b", re.IGNORECASE
)
BLOCK_SINGLE_RE = re.compile(r"^\s*block[\s_-]*([a-z])\s*$", re.IGNORECASE)
BARE_BLOCK_RE = re.compile(r"^\s*([a-z])[\s-]?(\d{1,2}[a-z]?)\s*$", re.IGNORECASE)
POCKET_RE = re.compile(r"\bpocket[\s_-]*([a-z0-9]+)\b", re.IGNORECASE)
POSTAL_RE = re.compile(r"^\d{5,6}$")
LATIN_RE = re.compile(r"[A-Za-z]")
ROUTE_CODE_RE = re.compile(
    r"^(?:ah|nh|sh|mdr|odr|ne)[\s._-]*\d+[a-z]{0,2}$",
    re.IGNORECASE,
)

ROAD_SUFFIX_RE = re.compile(
    r"\b(rd|road|marg|lane|ln|st|street|ave|avenue|hwy|highway|expy|expressway|path|way|chowk|flyover|ring|bypass|circle|nh[\s-]?\d+|sh[\s-]?\d+)\b$",
    re.IGNORECASE,
)

# Apartment / POI noise words we avoid treating as macro locality names
NOISE_PLACE_WORDS = (
    "mig flats",
    "lig flats",
    "hig flats",
    "dda flats",
    "sfs flats",
    "flats",
    "cghs",
    "apartments",
    "apartment",
    "hostel",
    "college",
    "school",
    "university",
    "hospital",
    "temple",
    "mandir",
    "masjid",
    "gurudwara",
    "church",
    "substation",
    "metro station",
    "parking",
    "tower",
    "commercial area",
    "market",
)

GENERIC_ADMIN_WORDS = (
    "tahsil",
    "tehsil",
    "taluka",
    "taluk",
    "district",
    "division",
    "sub-division",
    "subdivision",
    "municipal",
    "corporation",
    "metropolitan",
    "cantonment",
    "national capital",
    "zone",
)

GENERIC_CITY_NAMES = {
    "gurugram",
    "gurgaon",
    "new delhi",
    "delhi",
    "south west delhi",
    "west delhi",
    "south delhi",
    "south east delhi",
    "north delhi",
    "north west delhi",
    "north east delhi",
    "east delhi",
    "central delhi",
    "shahdara",
    "noida",
    "greater noida",
    "faridabad",
    "ghaziabad",
    "haryana",
    "uttar pradesh",
    "rajasthan",
    "india",
    "ncr",
    "unnamed",
    "unnamed road",
    "unknown",
    "unknown road",
}

# Delhi NCR revenue tehsils/sub-divisions that Google/Nominatim frequently stamp
# onto neighboring planned sub-cities (e.g., Najafgarh onto Dwarka, Dadri onto Noida).
NCR_TEHSIL_FALLBACK_BLOCKLIST = {
    "najafgarh",
    "kapashera",
    "badshahpur",
    "dadri",
    "ballabgarh",
    "sohna",
    "farrukhnagar",
    "loni",
    "modinagar",
    "muradnagar",
    "kanjhawala",
    "alipur",
    "seelampur",
    "seemapuri",
    "kotwali",
}


def is_route_code(name: str) -> bool:
    return bool(ROUTE_CODE_RE.match((name or "").strip()))


def _is_generic_admin_name(name: str, extra_blocked: set[str] | None = None) -> bool:
    clean = re.sub(r"\s+", " ", (name or "").strip())
    if not clean or POSTAL_RE.match(clean):
        return True
    if SECTOR_RE.search(clean):
        return False
    low = clean.lower()
    if low in GENERIC_CITY_NAMES:
        return True
    if extra_blocked and low in extra_blocked:
        return True
    if any(w in low for w in GENERIC_ADMIN_WORDS):
        return True
    return False


def _is_noise_place(name: str) -> bool:
    low = (name or "").lower()
    return any(w in low for w in NOISE_PLACE_WORDS)


def _pick_osm_name(tags: dict[str, Any]) -> str:
    """Prefers OSM's primary 'name' tag (matching the OSM map verbatim) when Latin-script."""
    primary = (tags.get("name") or "").strip()
    en = (tags.get("name:en") or "").strip()
    if primary and LATIN_RE.search(primary):
        return primary
    return en or primary


def _is_wgs84_bounds(geom) -> bool:
    minx, miny, maxx, maxy = geom.bounds
    return (
        -180.0 <= minx <= 180.0
        and -180.0 <= maxx <= 180.0
        and -90.0 <= miny <= 90.0
        and -90.0 <= maxy <= 90.0
    )


def _buffer_meters_wgs84(geom, buffer_m: float):
    """Buffers a WGS84 LineString/Point accurately in meters via a local AEQD projection."""
    c = geom.centroid
    aeqd = CRS.from_proj4(
        f"+proj=aeqd +lat_0={c.y} +lon_0={c.x} +units=m +datum=WGS84"
    )
    wgs84 = CRS.from_epsg(4326)
    to_m = Transformer.from_crs(wgs84, aeqd, always_xy=True).transform
    to_deg = Transformer.from_crs(aeqd, wgs84, always_xy=True).transform
    return transform(to_deg, transform(to_m, geom).buffer(buffer_m))


def _sanitize_geojson_geom(geom: dict[str, Any], skipped_counter: list[int]) -> list:
    """Safely converts a GeoJSON geometry dict into valid 2D Shapely geometry object(s)."""
    if not isinstance(geom, dict):
        return []
    gtype = geom.get("type")
    coords = geom.get("coordinates")

    if gtype == "GeometryCollection":
        out = []
        for sub in geom.get("geometries") or []:
            out.extend(_sanitize_geojson_geom(sub, skipped_counter))
        return out

    if not coords:
        return []

    try:
        if gtype == "LineString":
            if len(coords) < 2:
                skipped_counter[0] += 1
                return []
            return [force_2d(LineString([c[:2] for c in coords]))]

        if gtype == "MultiLineString":
            out = []
            for line in coords:
                if line and len(line) >= 2:
                    out.append(force_2d(LineString([c[:2] for c in line])))
                else:
                    skipped_counter[0] += 1
            return out

        if gtype == "Polygon":
            cleaned_rings = []
            for ring in coords:
                if ring and len(ring) >= 3:
                    pts = [c[:2] for c in ring]
                    if pts[0] != pts[-1]:
                        pts.append(pts[0])
                    if len(pts) >= 4:
                        cleaned_rings.append(pts)
            if not cleaned_rings:
                skipped_counter[0] += 1
                return []
            poly = force_2d(Polygon(cleaned_rings[0], cleaned_rings[1:]))
            if not poly.is_valid:
                poly = poly.buffer(0)
            return [poly] if not poly.is_empty else []

        if gtype == "MultiPolygon":
            out = []
            for poly_coords in coords:
                out.extend(
                    _sanitize_geojson_geom(
                        {"type": "Polygon", "coordinates": poly_coords},
                        skipped_counter,
                    )
                )
            return out

        g = force_2d(shape(geom))
        return [g] if not g.is_empty else []
    except Exception:
        skipped_counter[0] += 1
        return []


def parse_geojson_polygon(
    geojson_data: dict[str, Any], line_buffer_m: float = LINE_BUFFER_METERS
):
    """Extracts Polygon/LineString geometries in WGS84, sanitizing malformed features and auto-buffering lines."""
    gtype = geojson_data.get("type")
    raw_geoms = []
    skipped_malformed = [0]

    if gtype == "FeatureCollection":
        for feat in geojson_data.get("features") or []:
            geom = feat.get("geometry") if isinstance(feat, dict) else None
            if geom:
                raw_geoms.extend(_sanitize_geojson_geom(geom, skipped_malformed))
    elif gtype == "Feature":
        geom = geojson_data.get("geometry")
        if geom:
            raw_geoms.extend(_sanitize_geojson_geom(geom, skipped_malformed))
    elif gtype in (
        "Polygon",
        "MultiPolygon",
        "LineString",
        "MultiLineString",
        "Point",
        "MultiPoint",
        "GeometryCollection",
    ):
        raw_geoms.extend(_sanitize_geojson_geom(geojson_data, skipped_malformed))
    else:
        raise ValueError(f"Unsupported GeoJSON type: {gtype}")

    if skipped_malformed[0]:
        print(
            f"[SCAN] Skipped {skipped_malformed[0]} degenerate/malformed geometry segment(s).",
            flush=True,
        )

    if not raw_geoms:
        raise ValueError("No valid geometries found in GeoJSON.")

    crs_name = (geojson_data.get("crs") or {}).get("properties", {}).get("name")
    transformer = None
    if crs_name:
        src_crs = CRS.from_user_input(crs_name)
        dst_crs = CRS.from_epsg(4326)
        if not src_crs.equals(dst_crs):
            transformer = Transformer.from_crs(src_crs, dst_crs, always_xy=True)

    valid_geoms = []
    skipped_bounds = []
    buffered_count = 0

    for g in raw_geoms:
        if g.is_empty:
            continue
        if not _is_wgs84_bounds(g):
            if transformer is not None:
                g = transform(transformer.transform, g)
            if not _is_wgs84_bounds(g):
                skipped_bounds.append(g.bounds)
                continue

        if g.geom_type in ("LineString", "MultiLineString", "Point", "MultiPoint"):
            g = _buffer_meters_wgs84(g, line_buffer_m)
            buffered_count += 1
        elif not g.is_valid:
            g = g.buffer(0)

        if not g.is_empty:
            valid_geoms.append(g)

    if buffered_count:
        print(
            f"[SCAN] Buffered {buffered_count} line/point feature(s) by {line_buffer_m}m into search corridor.",
            flush=True,
        )

    if skipped_bounds:
        print(
            f"[SCAN] Skipped {len(skipped_bounds)} non-WGS84 feature(s).",
            flush=True,
        )

    if not valid_geoms:
        b = skipped_bounds[0] if skipped_bounds else (0, 0, 0, 0)
        raise ValueError(
            f"No valid WGS84 features found. Bounds ({b[0]:.1f}, {b[1]:.1f}) to ({b[2]:.1f}, {b[3]:.1f}) "
            f"are projected meters and no CRS header was found. Re-export as EPSG:4326 (WGS84)."
        )

    merged = unary_union(valid_geoms)
    if merged.is_empty:
        raise ValueError("GeoJSON geometry is empty.")

    wgs84_geojson = {
        "type": "Feature",
        "properties": {},
        "geometry": mapping(merged),
    }
    return merged, wgs84_geojson


def latlon_to_tile(lat: float, lon: float, zoom: int = 17) -> tuple[int, int]:
    n = 2**zoom
    x = int((lon + 180.0) / 360.0 * n)
    lat_rad = math.radians(lat)
    y = int((1.0 - math.asinh(math.tan(lat_rad)) / math.pi) / 2.0 * n)
    return x, y


def tile_to_lonlat(x: int, y: int, zoom: int = 17) -> tuple[float, float]:
    n = 2**zoom
    lon = x / n * 360.0 - 180.0
    lat_rad = math.atan(math.sinh(math.pi * (1.0 - 2.0 * y / n)))
    lat = math.degrees(lat_rad)
    return lon, lat


def tiles_for_polygon(polygon, zoom: int = 17) -> list[tuple[int, int]]:
    """Returns only zoom-17 tiles that actually intersect the polygon."""
    minx, miny, maxx, maxy = polygon.bounds
    x1, y1 = latlon_to_tile(maxy, minx, zoom)
    x2, y2 = latlon_to_tile(miny, maxx, zoom)

    tiles = []
    for tx in range(min(x1, x2), max(x1, x2) + 1):
        for ty in range(min(y1, y2), max(y1, y2) + 1):
            west, north = tile_to_lonlat(tx, ty, zoom)
            east, south = tile_to_lonlat(tx + 1, ty + 1, zoom)
            if polygon.intersects(box(west, south, east, north)):
                tiles.append((tx, ty))
    return tiles


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = (
        math.sin(dphi / 2.0) ** 2
        + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2.0) ** 2
    )
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def slugify_street(name: str) -> str:
    """
    Preserves 'sector-4' hyphen format in folder & file names:
      'Dwarka Sector-4 Rd'                      -> 'dwarka_sector-4_rd'
      'Dwarka Sector-12 Central Rd'             -> 'dwarka_sector-12_central_rd'
      'Dwarka Sector-4 Desh Bandhu Gupta Marg'  -> 'dwarka_sector-4_desh_bandhu_gupta_marg'
      'Janakpuri C2 Service Rd'                 -> 'janakpuri_c2_service_rd'
    """
    s = re.sub(r"[^a-z0-9]+", "_", (name or "").lower()).strip("_")
    s = re.sub(r"\bsec(?:tor)?_(\d+[a-z]?)\b", r"sector-\1", s)
    return s or "unnamed_road"


def normalize_road_name(road: str) -> str:
    """Standardizes trailing road suffixes & sector formatting without mangling 'Road Number 202'."""
    clean = re.sub(r"\s+", " ", (road or "").strip())
    if not clean:
        return ""
    clean = SECTOR_RE.sub(lambda m: f"Sector-{m.group(1).upper()}", clean)
    clean = re.sub(r"\bRoad$", "Rd", clean, flags=re.IGNORECASE)
    clean = re.sub(r"\bExpressway$", "Expy", clean, flags=re.IGNORECASE)
    clean = re.sub(r"\bHighway$", "Hwy", clean, flags=re.IGNORECASE)
    clean = re.sub(r"\s+", " ", clean).strip(" ,-_")
    return clean


def _normalize_block_token(text: str) -> str | None:
    """Extracts clean block code like 'Block C2' / 'C-2 Block' / 'C2' -> 'C2'."""
    t = re.sub(r"\s+", " ", (text or "").strip())
    for pat in (BLOCK_PREFIX_RE, BLOCK_SUFFIX_RE, BARE_BLOCK_RE):
        m = pat.match(t)
        if m:
            return f"{m.group(1).upper()}{m.group(2).upper()}"
    m_single = BLOCK_SINGLE_RE.match(t)
    if m_single:
        return f"Block {m_single.group(1).upper()}"
    return None


def _split_macro_micro_label(raw: str) -> tuple[str, str]:
    """
    Splits a single label into (macro_suburb, micro_sector_or_block).
    Examples:
      'Dwarka Sector 13 MIG Flats' -> ('Dwarka', 'Sector-13')
      'Commercial Area, Sec 4'     -> ('', 'Sector-4')
      'Sector 12'                  -> ('', 'Sector-12')
      'Block C2'                   -> ('', 'C2')
      'Janakpuri'                  -> ('Janakpuri', '')
    """
    clean = re.sub(r"\s+", " ", (raw or "").strip(" ,-_"))
    if not clean or POSTAL_RE.match(clean):
        return "", ""

    m_sec = SECTOR_RE.search(clean)
    if m_sec:
        sec_str = f"Sector-{m_sec.group(1).upper()}"
        before = clean[: m_sec.start()].strip(" ,-_")
        after = clean[m_sec.end() :].strip(" ,-_")
        macro = ""
        for cand in (before, after):
            if (
                cand
                and not _is_generic_admin_name(cand)
                and not _is_noise_place(cand)
                and not ROAD_SUFFIX_RE.search(cand)
                and not POCKET_RE.search(cand)
                and len(cand.split()) <= 3
            ):
                macro = cand
                break
        return macro, sec_str

    blk = _normalize_block_token(clean)
    if blk:
        return "", blk

    if _is_generic_admin_name(clean) or _is_noise_place(clean):
        return "", ""

    return clean, ""


def combine_area_parts(macro: str, micro: str) -> str:
    """Combines macro locality + micro sector/block cleanly without repetition."""
    m_clean = re.sub(r"\s+", " ", (macro or "").strip(" ,-_"))
    u_clean = re.sub(r"\s+", " ", (micro or "").strip(" ,-_"))

    if m_clean and _is_generic_admin_name(m_clean):
        m_clean = ""
    if u_clean and _is_generic_admin_name(u_clean):
        u_clean = ""

    if not m_clean:
        return u_clean
    if not u_clean:
        return m_clean

    m_low = m_clean.lower()
    u_low = u_clean.lower()
    if m_low == u_low or m_low in u_low:
        return u_clean
    if u_low in m_low:
        return m_clean
    return f"{m_clean} {u_clean}"


def format_sector_road_name(area_name: str) -> str:
    """Normalizes a standalone area/sector label into a road name (e.g. 'Dwarka Sector-4' -> 'Dwarka Sector-4 Rd')."""
    clean = re.sub(r"\s+", " ", (area_name or "").strip())
    if not clean:
        return "Unnamed Rd"

    clean = SECTOR_RE.sub(lambda m: f"Sector-{m.group(1).upper()}", clean)
    clean = re.sub(r"\bRoad$", "Rd", clean, flags=re.IGNORECASE)

    if ROAD_SUFFIX_RE.search(clean):
        return clean
    return f"{clean} Rd"


def compose_area_road_name(area: str, road: str, macro: str = "") -> str:
    """
    Produces Area-first naming across Delhi NCR:
      ('Dwarka Sector-4', 'Sector-4 Rd')               -> 'Dwarka Sector-4 Rd'
      ('Dwarka Sector-4', 'Desh Bandhu Gupta Marg')    -> 'Dwarka Sector-4 Desh Bandhu Gupta Marg'
      ('Dwarka Sector-12', 'Central Rd')               -> 'Dwarka Sector-12 Central Rd'
      ('Dwarka Sector-13', 'Service Rd')               -> 'Dwarka Sector-13 Service Rd'
      ('Janakpuri C2', 'Service Rd')                   -> 'Janakpuri C2 Service Rd'
    """
    area_clean = re.sub(r"\s+", " ", (area or "").strip(" ,-_"))
    road_clean = normalize_road_name(road)

    if not area_clean and not road_clean:
        return "Unnamed Rd"
    if not area_clean:
        return road_clean
    if not road_clean:
        return format_sector_road_name(area_clean)

    area_low = area_clean.lower()
    road_low = road_clean.lower()

    if road_low.startswith(area_low):
        return road_clean

    road_core = ROAD_SUFFIX_RE.sub("", road_clean).strip(" ,-_").lower()
    if road_core and (
        road_core == area_low
        or road_core in area_low.split()
        or road_core in area_low
    ):
        return format_sector_road_name(area_clean)

    if macro:
        macro_low = macro.strip().lower()
        if (
            macro_low
            and area_low.startswith(macro_low)
            and road_low.startswith(macro_low + " ")
        ):
            trimmed_road = road_clean[len(macro.strip()) :].strip(" ,-_")
            trimmed_core = ROAD_SUFFIX_RE.sub("", trimmed_road).strip(" ,-_")
            if trimmed_core:
                return f"{area_clean} {trimmed_road}"
            return format_sector_road_name(area_clean)

    return f"{area_clean} {road_clean}"


def _extract_label_text(item: Any) -> str:
    if hasattr(item, "name") and hasattr(item.name, "value") and item.name.value:
        return str(item.name.value).strip()
    if hasattr(item, "value") and item.value:
        return str(item.value).strip()
    return str(item).strip()


def extract_street_info(pano) -> tuple[str | None, str]:
    """
    Returns (known_road_name, fallback_city_name) from Google Street View metadata.
    Checks all street_names and prefers descriptive road/flyover names over bare route codes (AH1, NH 44, etc.).
    """
    candidates: list[str] = []

    street_names = getattr(pano, "street_names", None)
    if street_names:
        for item in street_names:
            val = _extract_label_text(item)
            if val and not _is_generic_admin_name(val):
                candidates.append(normalize_road_name(val))

    street_name = getattr(pano, "street_name", None)
    if street_name:
        val = _extract_label_text(street_name)
        if val and not _is_generic_admin_name(val):
            candidates.append(normalize_road_name(val))

    if candidates:
        descriptive = [c for c in candidates if not is_route_code(c)]
        chosen = descriptive[0] if descriptive else candidates[0]
        return chosen, ""

    fallback_city = ""
    address = getattr(pano, "address", None)
    if address:
        addr_items = address if isinstance(address, list) else [address]
        for item in addr_items:
            val = _extract_label_text(item)
            if val and not fallback_city:
                fallback_city = val.split(",")[0].strip()

    return None, fallback_city


def extract_google_area_parts(pano, road_name: str = "") -> tuple[str, str]:
    """
    Fallback area extraction from Google's pano.address.
    Filters out Delhi NCR tehsil/sub-division names (e.g. Najafgarh, Dadri, Badshahpur)
    so they never hijack planned sub-cities like Dwarka, Noida, or Gurugram.
    """
    address = getattr(pano, "address", None)
    if not address:
        return "", ""

    road_low = normalize_road_name(road_name).lower()
    raw_parts: list[str] = []
    addr_items = address if isinstance(address, list) else [address]
    for item in addr_items:
        val = _extract_label_text(item)
        for p in str(val).split(","):
            p_clean = re.sub(r"\s+", " ", p.strip())
            if p_clean:
                raw_parts.append(p_clean)

    macro = ""
    micro = ""
    for part in raw_parts:
        part_norm = normalize_road_name(part).lower()
        if road_low and (part_norm == road_low or part.lower() == road_low):
            continue
        if ROAD_SUFFIX_RE.search(part) and not SECTOR_RE.search(part):
            continue

        p_macro, p_micro = _split_macro_micro_label(part)
        if p_micro and not micro:
            micro = p_micro
        if p_macro and p_macro.lower() not in NCR_TEHSIL_FALLBACK_BLOCKLIST:
            if not macro:
                macro = p_macro
            elif p_macro.lower() != macro.lower() and not micro:
                micro = macro
                macro = p_macro

    return macro, micro


def _build_osm_polygon(el: dict[str, Any], m_per_lat: float, m_per_lon: float):
    """Builds a metric Shapely Polygon/MultiPolygon from an Overpass way or relation with geom."""
    etype = el.get("type")
    if etype == "way":
        geom_pts = el.get("geometry") or []
        if len(geom_pts) < 4:
            return None
        pts = [
            (float(p["lon"]) * m_per_lon, float(p["lat"]) * m_per_lat)
            for p in geom_pts
        ]
        if math.hypot(pts[0][0] - pts[-1][0], pts[0][1] - pts[-1][1]) > 20.0:
            return None
        if pts[0] != pts[-1]:
            pts.append(pts[0])
        try:
            poly = Polygon(pts)
            if not poly.is_valid:
                poly = poly.buffer(0)
            return poly if not poly.is_empty and poly.area > 100.0 else None
        except Exception:
            return None

    if etype == "relation":
        outer_lines = []
        for mem in el.get("members") or []:
            if mem.get("type") != "way":
                continue
            role = (mem.get("role") or "").strip().lower()
            if role not in ("", "outer"):
                continue
            geom_pts = mem.get("geometry") or []
            if len(geom_pts) < 2:
                continue
            pts = [
                (float(p["lon"]) * m_per_lon, float(p["lat"]) * m_per_lat)
                for p in geom_pts
            ]
            outer_lines.append(LineString(pts))
        if not outer_lines:
            return None
        try:
            polys = list(polygonize(outer_lines))
            if not polys:
                return None
            merged = unary_union(polys)
            if not merged.is_valid:
                merged = merged.buffer(0)
            return merged if not merged.is_empty and merged.area > 100.0 else None
        except Exception:
            return None

    return None


def _element_centroid_latlon(el: dict[str, Any]) -> tuple[float, float] | None:
    if "lat" in el and "lon" in el:
        return float(el["lat"]), float(el["lon"])
    if "center" in el:
        return float(el["center"]["lat"]), float(el["center"]["lon"])
    if "bounds" in el:
        b = el["bounds"]
        return (
            (float(b["minlat"]) + float(b["maxlat"])) * 0.5,
            (float(b["minlon"]) + float(b["maxlon"])) * 0.5,
        )
    geom = el.get("geometry") or []
    if geom:
        return (
            sum(float(p["lat"]) for p in geom) / len(geom),
            sum(float(p["lon"]) for p in geom) / len(geom),
        )
    return None


def _match_polygons(
    polys: list[Any],
    meta: list[tuple[str, float]],
    pids: list[str],
    coords_map: dict[str, tuple[float, float]],
    m_per_lat: float,
    m_per_lon: float,
    edge_tol_m: float = 120.0,
) -> dict[str, str]:
    """
    True Point-in-Polygon matching with boundary-road edge tolerance.
    Strictly containing polygons (smallest area first) always beat nearby polygons.
    """
    if not polys or not pids:
        return {}

    tree = STRtree(polys)
    q_pts: list[Point] = []
    q_boxes = []
    for pid in pids:
        lat, lon = coords_map[pid]
        x, y = lon * m_per_lon, lat * m_per_lat
        q_pts.append(Point(x, y))
        q_boxes.append(box(x - edge_tol_m, y - edge_tol_m, x + edge_tol_m, y + edge_tol_m))

    pairs = tree.query(q_boxes, predicate="intersects")
    best: dict[int, tuple[int, float, str]] = {}
    if pairs.size > 0:
        for qi, pi in zip(pairs[0].tolist(), pairs[1].tolist()):
            poly = polys[pi]
            pt = q_pts[qi]
            label, area_m2 = meta[pi]
            if poly.covers(pt):
                rank0, rank1 = 0, area_m2
            else:
                d = pt.distance(poly)
                if d > edge_tol_m:
                    continue
                rank0, rank1 = 1, d
            prev = best.get(qi)
            if prev is None or (rank0, rank1) < (prev[0], prev[1]):
                best[qi] = (rank0, rank1, label)

    return {pids[qi]: label for qi, (_, _, label) in best.items()}


def _match_roads_pass(
    tree: STRtree,
    road_geoms: list[LineString],
    road_meta: list[tuple[str, float]],
    pids: list[str],
    coords_map: dict[str, tuple[float, float]],
    m_per_lat: float,
    m_per_lon: float,
    max_dist_m: float,
) -> dict[str, str]:
    if not road_geoms or not pids:
        return {}

    q_pts: list[Point] = []
    q_boxes = []
    for pid in pids:
        lat, lon = coords_map[pid]
        x, y = lon * m_per_lon, lat * m_per_lat
        q_pts.append(Point(x, y))
        q_boxes.append(box(x - max_dist_m, y - max_dist_m, x + max_dist_m, y + max_dist_m))

    pairs = tree.query(q_boxes, predicate="intersects")
    best: dict[int, tuple[float, str]] = {}
    if pairs.size > 0:
        for qi, ri in zip(pairs[0].tolist(), pairs[1].tolist()):
            d = q_pts[qi].distance(road_geoms[ri])
            if d > max_dist_m:
                continue
            rname, weight = road_meta[ri]
            score = max(d, 1.5) * weight
            prev = best.get(qi)
            if prev is None or score < prev[0]:
                best[qi] = (score, rname)

    return {pids[qi]: name for qi, (_, name) in best.items()}


def _query_weighted_kdtree(
    tree: cKDTree,
    meta: list[tuple[str, float]],
    pids: list[str],
    coords_map: dict[str, tuple[float, float]],
    m_per_lat: float,
    m_per_lon: float,
    max_dist_m: float,
) -> dict[str, str]:
    if not pids or not meta:
        return {}
    q_arr = np.array(
        [(coords_map[pid][0] * m_per_lat, coords_map[pid][1] * m_per_lon) for pid in pids],
        dtype=np.float64,
    )
    k = min(8, len(meta))
    dists, idxs = tree.query(q_arr, k=k, distance_upper_bound=max_dist_m)
    dists = np.atleast_2d(dists)
    idxs = np.atleast_2d(idxs)
    if dists.shape[0] != len(pids):
        dists = dists.T
        idxs = idxs.T

    n_items = len(meta)
    out: dict[str, str] = {}
    for row_i, pid in enumerate(pids):
        best_name = None
        best_score = float("inf")
        for col_j in range(k):
            idx = int(idxs[row_i, col_j])
            if idx >= n_items:
                continue
            d = float(dists[row_i, col_j])
            if not math.isfinite(d):
                continue
            name, weight = meta[idx]
            score = max(d, 25.0) * weight
            if score < best_score:
                best_score = score
                best_name = name
        if best_name:
            out[pid] = best_name
    return out


async def _emit_area_progress(
    progress_cb: Callable[[dict[str, Any]], Any] | None,
    payload: dict[str, Any],
):
    if not progress_cb:
        return
    res = progress_cb(payload)
    if inspect.isawaitable(res):
        await res


async def _reverse_geocode_photon_area(
    lat: float,
    lon: float,
    session: aiohttp.ClientSession,
) -> tuple[str, str]:
    """Fast reverse geocode via Photon returning (macro_suburb, micro_sector_or_block)."""
    headers = {"User-Agent": "SV360Collector/1.0 (local-tool)"}
    try:
        async with session.get(
            "https://photon.komoot.io/reverse",
            params={"lat": f"{lat:.6f}", "lon": f"{lon:.6f}", "limit": 8},
            headers=headers,
            timeout=aiohttp.ClientTimeout(total=8),
        ) as resp:
            if resp.status != 200:
                return "", ""
            payload = await resp.json()
            features = payload.get("features") or []

            macro = ""
            micro = ""

            for feat in features:
                props = feat.get("properties") or {}
                blocked = {
                    (props.get(k) or "").strip().lower()
                    for k in ("city", "county", "state", "country")
                    if props.get(k)
                }

                if not macro:
                    for key in ("suburb", "locality"):
                        val = (props.get(key) or "").strip()
                        if val and not _is_generic_admin_name(val, blocked):
                            m_part, u_part = _split_macro_micro_label(val)
                            if (
                                m_part
                                and m_part.lower() not in NCR_TEHSIL_FALLBACK_BLOCKLIST
                                and not macro
                            ):
                                macro = m_part
                            if u_part and not micro:
                                micro = u_part

                if not micro:
                    for key in ("neighbourhood", "locality", "suburb", "name"):
                        val = (props.get(key) or "").strip()
                        if not val or _is_generic_admin_name(val, blocked):
                            continue
                        m_part, u_part = _split_macro_micro_label(val)
                        if u_part and not micro:
                            micro = u_part
                        if (
                            m_part
                            and m_part.lower() not in NCR_TEHSIL_FALLBACK_BLOCKLIST
                            and not macro
                            and key != "name"
                        ):
                            macro = m_part

                if macro and micro:
                    break

            return macro, micro
    except Exception:
        return "", ""


async def _reverse_geocode_nominatim_area(
    lat: float,
    lon: float,
    session: aiohttp.ClientSession,
    nominatim_lock: asyncio.Lock,
) -> tuple[str, str]:
    """Throttled Nominatim lookup returning (macro_suburb, micro_sector_or_block)."""
    headers = {"User-Agent": "SV360Collector/1.0 (local-tool)"}
    async with nominatim_lock:
        try:
            async with session.get(
                "https://nominatim.openstreetmap.org/reverse",
                params={
                    "format": "jsonv2",
                    "lat": f"{lat:.6f}",
                    "lon": f"{lon:.6f}",
                    "zoom": 16,
                    "addressdetails": 1,
                    "accept-language": "en",
                },
                headers=headers,
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                await asyncio.sleep(1.05)
                if resp.status != 200:
                    return "", ""
                payload = await resp.json()

                addr = payload.get("address") or {}
                blocked = {
                    (addr.get(k) or "").strip().lower()
                    for k in ("city", "town", "county", "state_district", "state", "country")
                    if addr.get(k)
                }

                macro = ""
                micro = ""

                for key in ("suburb", "village"):
                    val = (addr.get(key) or "").strip()
                    if val and not _is_generic_admin_name(val, blocked):
                        m_part, u_part = _split_macro_micro_label(val)
                        if (
                            m_part
                            and m_part.lower() not in NCR_TEHSIL_FALLBACK_BLOCKLIST
                            and not macro
                        ):
                            macro = m_part
                        if u_part and not micro:
                            micro = u_part

                for key in (
                    "neighbourhood",
                    "quarter",
                    "residential",
                    "locality",
                    "hamlet",
                    "commercial",
                    "industrial",
                    "retail",
                ):
                    val = (addr.get(key) or "").strip()
                    if val and not _is_generic_admin_name(val, blocked):
                        m_part, u_part = _split_macro_micro_label(val)
                        if u_part and not micro:
                            micro = u_part
                        elif (
                            m_part
                            and m_part.lower() not in NCR_TEHSIL_FALLBACK_BLOCKLIST
                            and not micro
                            and m_part.lower() != macro.lower()
                        ):
                            micro = m_part

                if not micro:
                    display = payload.get("display_name") or ""
                    m_sec = SECTOR_RE.search(display)
                    if m_sec:
                        micro = f"Sector-{m_sec.group(1).upper()}"

                return macro, micro
        except Exception:
            await asyncio.sleep(1.05)
    return "", ""


async def resolve_osm_roads_and_areas_async(
    coords_map: dict[str, tuple[float, float]],
    session: aiohttp.ClientSession,
    google_area_parts: dict[str, tuple[str, str]] | None = None,
    progress_cb: Callable[[dict[str, Any]], Any] | None = None,
) -> tuple[dict[str, str], dict[str, str], dict[str, tuple[str, str]]]:
    """
    Single-query Overpass engine (with automatic lightweight centroid fallback) for all of Delhi NCR.
    Returns:
      - close_roads:   OSM named roads directly under panos (<= 22m)
      - nearby_roads:  OSM named roads near unnamed parallel service lanes (<= 55m)
      - area_parts:    (macro_suburb, micro_sector_or_block) via Point-in-Polygon + cKDTree + fallbacks
    """
    if not coords_map:
        return {}, {}, {}

    pids = list(coords_map.keys())
    total_panos = len(pids)
    lats = [coords_map[pid][0] for pid in pids]
    lons = [coords_map[pid][1] for pid in pids]

    lat_span = max(lats) - min(lats)
    lon_span = max(lons) - min(lons)
    is_large_city = max(lat_span, lon_span) > 0.10  # > ~11 km wide

    pad_r = 0.0018  # ~200m around roads
    sr, wr, nr, er = min(lats) - pad_r, min(lons) - pad_r, max(lats) + pad_r, max(lons) + pad_r

    pad_a = 0.010  # ~1.1km around areas
    sa, wa, na, ea = min(lats) - pad_a, min(lons) - pad_a, max(lats) + pad_a, max(lons) + pad_a

    overpass_timeout = 25
    landuse_clause = (
        ""
        if is_large_city
        else f'wr["landuse"~"^(residential|commercial|industrial|institutional|retail)$"]["name"]({sa},{wa},{na},{ea});'
    )

    def _build_query(area_mode: str) -> str:
        return f"""
        [out:json][timeout:{overpass_timeout}];
        way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|road|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]["name"]({sr},{wr},{nr},{er});
        out tags geom;
        (
          nwr["place"~"^(suburb|neighbourhood|quarter|locality|residential|village|hamlet)$"]["name"]({sa},{wa},{na},{ea});
          nwr["boundary"]["name"~"sector|sec|block|pocket|phase",i]({sa},{wa},{na},{ea});
          relation["boundary"="administrative"]["admin_level"~"^(9|10|11)$"]["name"]({sa},{wa},{na},{ea});
          {landuse_clause}
        );
        out tags {area_mode};
        """

    modes_to_try = ["center"] if is_large_city else ["geom", "center"]
    data = None
    headers = {"User-Agent": "SV360Collector/1.0 (local-tool)"}
    total_eps = len(OVERPASS_ENDPOINTS)

    async def _osm_heartbeat(ep_idx: int, start_t: float, area_mode: str):
        try:
            while True:
                elapsed = time.monotonic() - start_t
                est_left = max(1, int(round(overpass_timeout - elapsed)))
                mode_lbl = "sector polygons" if area_mode == "geom" else "area centroids"
                await _emit_area_progress(
                    progress_cb,
                    {
                        "phase": "streets",
                        "label": f"Matching OSM roads & {mode_lbl} (mirror {ep_idx}/{total_eps})...",
                        "percent": 93,
                        "current": 0,
                        "total": total_panos,
                        "eta_seconds": est_left,
                        "speed": None,
                    },
                )
                await asyncio.sleep(1.0)
        except asyncio.CancelledError:
            pass

    for area_mode in modes_to_try:
        query = _build_query(area_mode)
        for ep_idx, endpoint in enumerate(OVERPASS_ENDPOINTS, start=1):
            ep_start = time.monotonic()
            hb_task = asyncio.create_task(_osm_heartbeat(ep_idx, ep_start, area_mode))
            try:
                async with session.post(
                    endpoint,
                    data={"data": query},
                    headers=headers,
                    timeout=aiohttp.ClientTimeout(total=overpass_timeout + 5),
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json()
                        print(
                            f"[SCAN] Overpass combined ({area_mode}) OK ({endpoint}): "
                            f"{len(data.get('elements', []))} features.",
                            flush=True,
                        )
                        break
                    else:
                        print(
                            f"[SCAN] Overpass ({area_mode}) {endpoint} returned HTTP {resp.status}",
                            flush=True,
                        )
            except Exception as exc:
                print(
                    f"[SCAN] Overpass ({area_mode}) {endpoint} failed: {type(exc).__name__}: {exc}",
                    flush=True,
                )
            finally:
                hb_task.cancel()
        if data is not None:
            break

    ref_lat = sum(lats) / len(lats)
    m_per_lat = 111320.0
    m_per_lon = 111320.0 * math.cos(math.radians(ref_lat))

    road_geoms: list[LineString] = []
    road_meta: list[tuple[str, float]] = []

    macro_polys: list[Any] = []
    macro_poly_meta: list[tuple[str, float]] = []
    micro_polys: list[Any] = []
    micro_poly_meta: list[tuple[str, float]] = []

    macro_pts: list[tuple[float, float]] = []
    macro_pt_meta: list[tuple[str, float]] = []
    micro_pts: list[tuple[float, float]] = []
    micro_pt_meta: list[tuple[str, float]] = []

    if data and data.get("elements"):
        for el in data["elements"]:
            tags = el.get("tags") or {}
            raw_name = _pick_osm_name(tags)
            if not raw_name or _is_generic_admin_name(raw_name):
                continue

            # 1) Named vehicular road geometry
            if el.get("type") == "way" and "highway" in tags:
                geom_pts = el.get("geometry") or []
                if len(geom_pts) >= 2:
                    pts = [
                        (float(p["lon"]) * m_per_lon, float(p["lat"]) * m_per_lat)
                        for p in geom_pts
                    ]
                    line = LineString(pts)
                    if not line.is_empty:
                        hw = (tags.get("highway") or "road").strip().lower()
                        norm_rname = normalize_road_name(raw_name)
                        weight = HIGHWAY_WEIGHTS.get(hw, 1.0)
                        if is_route_code(norm_rname):
                            weight *= 3.0
                        road_geoms.append(line)
                        road_meta.append((norm_rname, weight))
                continue

            # 2) Area / locality / sector polygons & nodes
            place_tag = (tags.get("place") or "").lower()
            is_boundary = "boundary" in tags
            is_landuse = "landuse" in tags and not place_tag and not is_boundary
            is_noisy = _is_noise_place(raw_name)

            m_part, u_part = _split_macro_micro_label(raw_name)
            poly = _build_osm_polygon(el, m_per_lat, m_per_lon)
            centroid = _element_centroid_latlon(el)

            # Macro locality (e.g., Dwarka, Janakpuri, Punjabi Bagh, Rohini, Vasant Kunj)
            if m_part and not _is_generic_admin_name(m_part):
                is_strong_macro = place_tag in ("suburb", "quarter") or (
                    is_boundary and not u_part and not is_noisy
                )
                if poly is not None and poly.area <= 120_000_000.0:
                    if is_strong_macro or (u_part and not is_noisy) or (place_tag == "village" and not is_noisy):
                        macro_polys.append(poly)
                        macro_poly_meta.append((m_part, poly.area))
                if centroid is not None:
                    if place_tag == "suburb":
                        macro_pts.append(centroid)
                        macro_pt_meta.append((m_part, 0.65))
                    elif u_part and not is_noisy:
                        macro_pts.append(centroid)
                        macro_pt_meta.append((m_part, 0.85))
                    elif place_tag in ("quarter", "village") and not is_noisy:
                        macro_pts.append(centroid)
                        macro_pt_meta.append((m_part, 1.05))
                    elif u_part and is_noisy:
                        macro_pts.append(centroid)
                        macro_pt_meta.append((m_part, 1.25))

            # Micro sector / block / pocket / neighbourhood (e.g., Sector-4, Sector-12, C2)
            if u_part:
                if poly is not None and poly.area <= 20_000_000.0:
                    micro_polys.append(poly)
                    area_rank = poly.area if not is_noisy else poly.area + 10_000_000.0
                    micro_poly_meta.append((u_part, area_rank))
                if centroid is not None:
                    weight = 0.60 if not is_noisy else 1.15
                    if is_landuse:
                        weight += 0.20
                    micro_pts.append(centroid)
                    micro_pt_meta.append((u_part, weight))
            elif m_part and not is_noisy and place_tag in ("neighbourhood", "residential", "locality", "hamlet"):
                if poly is not None and poly.area <= 12_000_000.0:
                    micro_polys.append(poly)
                    micro_poly_meta.append((m_part, poly.area))
                if centroid is not None:
                    micro_pts.append(centroid)
                    micro_pt_meta.append((m_part, 0.95))

    # --- Road matching (Pass 1: direct <= 22m; Pass 2: parallel service lane <= 55m) ---
    close_roads: dict[str, str] = {}
    nearby_roads: dict[str, str] = {}
    if road_geoms:
        road_tree = STRtree(road_geoms)
        close_roads = _match_roads_pass(
            road_tree, road_geoms, road_meta, pids, coords_map, m_per_lat, m_per_lon, 22.0
        )
        unmatched_pids = [pid for pid in pids if pid not in close_roads]
        if unmatched_pids:
            nearby_roads = _match_roads_pass(
                road_tree, road_geoms, road_meta, unmatched_pids, coords_map, m_per_lat, m_per_lon, 55.0
            )
        print(
            f"[SCAN] OSM roads matched {len(close_roads)} direct (<=22m) + {len(nearby_roads)} nearby (<=55m) / {total_panos} panos.",
            flush=True,
        )

    # --- Area matching (OSM Polygons FIRST -> OSM Nodes -> Google fallback -> Photon/Nominatim) ---
    macro_map: dict[str, str] = {pid: "" for pid in pids}
    micro_map: dict[str, str] = {pid: "" for pid in pids}

    if macro_polys:
        hits = _match_polygons(
            macro_polys, macro_poly_meta, pids, coords_map, m_per_lat, m_per_lon, edge_tol_m=150.0
        )
        for pid, val in hits.items():
            macro_map[pid] = val

    if micro_polys:
        hits = _match_polygons(
            micro_polys, micro_poly_meta, pids, coords_map, m_per_lat, m_per_lon, edge_tol_m=120.0
        )
        for pid, val in hits.items():
            micro_map[pid] = val

    poly_macro_cnt = sum(1 for v in macro_map.values() if v)
    poly_micro_cnt = sum(1 for v in micro_map.values() if v)
    print(
        f"[SCAN] OSM polygons: {len(macro_polys)} macro ({poly_macro_cnt} hits), "
        f"{len(micro_polys)} micro ({poly_micro_cnt} hits).",
        flush=True,
    )

    # Fill missing macro/micro from OSM point nodes (cKDTree)
    macro_tree = None
    micro_tree = None
    if macro_pts:
        macro_tree = cKDTree(
            np.array([(la * m_per_lat, lo * m_per_lon) for la, lo in macro_pts], dtype=np.float64)
        )
        missing_macro = [pid for pid in pids if not macro_map[pid]]
        if missing_macro:
            hits = _query_weighted_kdtree(
                macro_tree, macro_pt_meta, missing_macro, coords_map, m_per_lat, m_per_lon, 2500.0
            )
            for pid, val in hits.items():
                macro_map[pid] = val

    if micro_pts:
        micro_tree = cKDTree(
            np.array([(la * m_per_lat, lo * m_per_lon) for la, lo in micro_pts], dtype=np.float64)
        )
        missing_micro = [pid for pid in pids if not micro_map[pid]]
        if missing_micro:
            hits = _query_weighted_kdtree(
                micro_tree, micro_pt_meta, missing_micro, coords_map, m_per_lat, m_per_lon, 1200.0
            )
            for pid, val in hits.items():
                micro_map[pid] = val

    # Fill remaining gaps from filtered Google pano.address (tehsils already filtered out)
    g_parts = google_area_parts or {}
    for pid in pids:
        gm, gu = g_parts.get(pid, ("", ""))
        if not macro_map[pid] and gm:
            macro_map[pid] = gm
        if not micro_map[pid] and gu:
            micro_map[pid] = gu

    await _emit_area_progress(
        progress_cb,
        {
            "phase": "streets",
            "label": f"Resolved areas & roads for {total_panos:,} panos",
            "percent": 96,
            "current": total_panos,
            "total": total_panos,
            "eta_seconds": 2,
            "speed": None,
        },
    )

    # Tier 2: Photon reverse-geocoding only for panos still missing BOTH macro & micro
    unresolved = [pid for pid in pids if not macro_map[pid] and not micro_map[pid]]
    if unresolved:
        grid_cells: dict[tuple[int, int], list[tuple[str, float, float]]] = {}
        for pid in unresolved:
            lat, lon = coords_map[pid]
            key = (round(lat / 0.005), round(lon / 0.005))
            grid_cells.setdefault(key, []).append((pid, lat, lon))

        total_cells = len(grid_cells)
        print(
            f"[SCAN] Photon area lookup for {total_cells} zone(s) ({len(unresolved)} panos)...",
            flush=True,
        )
        sem = asyncio.Semaphore(8)
        photon_start = time.monotonic()
        deadline = photon_start + 20.0
        last_emit = 0.0
        done_cells = 0
        still_missing_cells: list[list[tuple[str, float, float]]] = []

        async def resolve_photon_cell(items: list[tuple[str, float, float]]):
            nonlocal done_cells, last_emit
            if time.monotonic() > deadline:
                still_missing_cells.append(items)
                done_cells += 1
                return
            clat = sum(x[1] for x in items) / len(items)
            clon = sum(x[2] for x in items) / len(items)
            async with sem:
                m_val, u_val = await _reverse_geocode_photon_area(clat, clon, session)
            if m_val or u_val:
                for pid, _, _ in items:
                    if m_val and not macro_map[pid]:
                        macro_map[pid] = m_val
                    if u_val and not micro_map[pid]:
                        micro_map[pid] = u_val
            else:
                still_missing_cells.append(items)

            done_cells += 1
            now = time.monotonic()
            if (now - last_emit) >= 0.35 or done_cells == total_cells:
                last_emit = now
                elapsed = now - photon_start
                rate = (done_cells / elapsed) if elapsed >= 0.4 else None
                rem_budget = max(0.0, deadline - now)
                est_left = (
                    min((total_cells - done_cells) / rate, rem_budget)
                    if rate and rate > 0
                    else rem_budget
                )
                await _emit_area_progress(
                    progress_cb,
                    {
                        "phase": "streets",
                        "label": f"Resolving areas via Photon ({done_cells}/{total_cells} zones)",
                        "percent": 97 + round(1 * done_cells / max(1, total_cells)),
                        "current": done_cells,
                        "total": total_cells,
                        "eta_seconds": max(0, int(round(est_left))),
                        "speed": None,
                    },
                )

        await asyncio.gather(*(resolve_photon_cell(items) for items in grid_cells.values()))

        # Tier 3: Capped Nominatim fallback (max 20 zones / 25s)
        if still_missing_cells:
            to_query = sorted(still_missing_cells, key=len, reverse=True)[:20]
            total_nom = len(to_query)
            nom_lock = asyncio.Lock()
            nom_start = time.monotonic()
            nom_deadline = nom_start + 25.0

            for idx, items in enumerate(to_query, start=1):
                if time.monotonic() > nom_deadline:
                    break
                clat = sum(x[1] for x in items) / len(items)
                clon = sum(x[2] for x in items) / len(items)
                m_val, u_val = await _reverse_geocode_nominatim_area(
                    clat, clon, session, nom_lock
                )
                if m_val or u_val:
                    for pid, _, _ in items:
                        if m_val and not macro_map[pid]:
                            macro_map[pid] = m_val
                        if u_val and not micro_map[pid]:
                            micro_map[pid] = u_val

                now = time.monotonic()
                avg_s = (now - nom_start) / idx
                rem_left = min((total_nom - idx) * avg_s, max(0.0, nom_deadline - now))
                await _emit_area_progress(
                    progress_cb,
                    {
                        "phase": "streets",
                        "label": f"Resolving remaining areas ({idx}/{total_nom} zones)",
                        "percent": 98 + round(1 * idx / max(1, total_nom)),
                        "current": idx,
                        "total": total_nom,
                        "eta_seconds": max(0, int(round(rem_left))),
                        "speed": None,
                    },
                )

    # Tier 3.5: Wider 5 km OSM snap using already-built trees (instant, zero API calls)
    still_empty = [pid for pid in pids if not macro_map[pid] and not micro_map[pid]]
    if still_empty:
        if micro_tree is not None:
            hits = _query_weighted_kdtree(
                micro_tree, micro_pt_meta, still_empty, coords_map, m_per_lat, m_per_lon, 5000.0
            )
            for pid, val in hits.items():
                micro_map[pid] = val
        still_empty = [pid for pid in pids if not macro_map[pid] and not micro_map[pid]]
        if still_empty and macro_tree is not None:
            hits = _query_weighted_kdtree(
                macro_tree, macro_pt_meta, still_empty, coords_map, m_per_lat, m_per_lon, 5000.0
            )
            for pid, val in hits.items():
                macro_map[pid] = val

    area_parts = {pid: (macro_map[pid], micro_map[pid]) for pid in pids}
    return close_roads, nearby_roads, area_parts


def snap_to_nearest_known_names(
    unresolved_coords: dict[str, tuple[float, float]],
    known_entries: list[tuple[float, float, str]],
    max_dist_m: float = 3000.0,
) -> dict[str, str]:
    """Last-resort local spatial snap to the nearest already-resolved panorama in the same scan."""
    if not unresolved_coords or not known_entries:
        return {}

    ref_lat = sum(x[0] for x in known_entries) / len(known_entries)
    m_per_lat = 111320.0
    m_per_lon = 111320.0 * math.cos(math.radians(ref_lat))

    k_arr = np.array(
        [(lat * m_per_lat, lon * m_per_lon) for lat, lon, _ in known_entries],
        dtype=np.float64,
    )
    tree = cKDTree(k_arr)

    pids = list(unresolved_coords.keys())
    q_arr = np.array(
        [(unresolved_coords[pid][0] * m_per_lat, unresolved_coords[pid][1] * m_per_lon) for pid in pids],
        dtype=np.float64,
    )

    dists, idxs = tree.query(q_arr, k=1, distance_upper_bound=max_dist_m)
    dists = np.atleast_1d(dists)
    idxs = np.atleast_1d(idxs)

    snapped: dict[str, str] = {}
    n_known = len(known_entries)
    for pid, d, idx in zip(pids, dists, idxs):
        idx_i = int(idx)
        if idx_i < n_known and math.isfinite(float(d)):
            snapped[pid] = known_entries[idx_i][2]

    return snapped


def format_capture_date(date_obj) -> tuple[str, int | None]:
    if not date_obj:
        return "", None
    year = getattr(date_obj, "year", None)
    month = getattr(date_obj, "month", None)
    if year and month:
        return f"{year:04d}-{month:02d}", int(year)
    if year:
        return f"{year:04d}", int(year)
    return str(date_obj), None


def extract_pano_ids_from_text(raw_text: str) -> list[str]:
    """Parses Google Maps Street View URLs (!1s<id> / panoid=<id>) or bare panorama IDs."""
    found = []
    seen = set()

    for line in raw_text.splitlines():
        line = line.strip()
        if not line:
            continue

        m = re.search(r"!1s([A-Za-z0-9_-]{20,64})", line)
        if not m:
            m = re.search(r"[?&]panoid=([A-Za-z0-9_-]{20,64})", line)
        if m:
            pid = m.group(1)
        elif re.fullmatch(r"[A-Za-z0-9_-]{20,64}", line):
            pid = line
        else:
            continue

        if pid not in seen:
            seen.add(pid)
            found.append(pid)

    return found


def chain_and_thin_street(panos: list[dict], min_spacing_m: float = 0.0) -> list[dict]:
    """Orders panoramas sequentially from one end of a street to the other, with optional spacing."""
    if len(panos) <= 1:
        return list(panos)

    avg_lat = sum(p["lat"] for p in panos) / len(panos)
    avg_lon = sum(p["lon"] for p in panos) / len(panos)

    remaining = list(panos)
    start_idx = max(
        range(len(remaining)),
        key=lambda i: (remaining[i]["lat"] - avg_lat) ** 2
        + (remaining[i]["lon"] - avg_lon) ** 2,
    )
    ordered = [remaining.pop(start_idx)]

    while remaining:
        curr = ordered[-1]
        nearest_idx = min(
            range(len(remaining)),
            key=lambda i: (remaining[i]["lat"] - curr["lat"]) ** 2
            + (remaining[i]["lon"] - curr["lon"]) ** 2,
        )
        ordered.append(remaining.pop(nearest_idx))

    if min_spacing_m <= 0:
        return ordered

    thinned = [ordered[0]]
    for cand in ordered[1:]:
        last = thinned[-1]
        if haversine_m(last["lat"], last["lon"], cand["lat"], cand["lon"]) >= min_spacing_m:
            thinned.append(cand)
    return thinned