import asyncio
import json
import math
import tempfile
import uuid
from collections import OrderedDict, defaultdict
from pathlib import Path
from typing import Any, Awaitable, Callable

import aiohttp
from shapely.geometry import (
    GeometryCollection,
    LineString,
    MultiLineString,
    MultiPolygon,
    Point,
    Polygon,
    box,
    mapping,
)
from shapely.ops import polygonize, unary_union
from shapely.prepared import prep

from geo_utils import chain_and_thin_street, parse_geojson_polygon

OSM_MAP_API = "https://api.openstreetmap.org/api/0.6/map.json"

OVERPASS_MIRRORS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://z.overpass-api.de/api/interpreter",
]

HEADERS = {
    "User-Agent": "SV360-Collector/2.1 (https://github.com/CipherCl0ud/sv360-collector)",
    "Accept": "application/json",
}

MAX_SEGMENT_GAP_M = 180.0
PREVIEW_FEATURE_CAP = 100000
MAX_ONLINE_INITIAL_TILES = 120

GREEN_LEISURE = {
    "park",
    "garden",
    "playground",
    "pitch",
    "sports_centre",
    "nature_reserve",
}
GREEN_NATURAL = {"water", "wood", "wetland"}
GREEN_LANDUSE = {"forest", "grass", "recreation_ground", "meadow", "reservoir"}
POI_RAILWAY = {"station", "subway_entrance", "halt"}

TAG_WHITELIST = (
    "name",
    "highway",
    "building",
    "building:levels",
    "height",
    "lanes",
    "oneway",
    "surface",
    "maxspeed",
    "ref",
    "leisure",
    "natural",
    "landuse",
    "amenity",
    "public_transport",
    "railway",
)

# Disk-backed cache for full-detail GeoJSON downloads (prevents browser RAM spikes)
_EXPORT_DIR = Path(tempfile.gettempdir()) / "sv360_vector_exports"
_EXPORT_DIR.mkdir(parents=True, exist_ok=True)
_VECTOR_EXPORTS: OrderedDict[str, Path] = OrderedDict()
_MAX_STORED_EXPORTS = 12

# Tile-level cache so re-running or toggling layers on the same area is instant
_TILE_CACHE: OrderedDict[str, list[dict[str, Any]]] = OrderedDict()
_TILE_CACHE_MAX = 250


def get_vector_export_path(extract_id: str) -> Path | None:
    p = _VECTOR_EXPORTS.get(extract_id)
    if p and p.is_file():
        return p
    return None


def _store_export_geojson(geojson_obj: dict[str, Any]) -> tuple[str, float]:
    extract_id = uuid.uuid4().hex[:10]
    out_path = _EXPORT_DIR / f"sv360_vectors_{extract_id}.geojson"
    raw = json.dumps(geojson_obj, separators=(",", ":")).encode("utf-8")
    out_path.write_bytes(raw)
    _VECTOR_EXPORTS[extract_id] = out_path
    while len(_VECTOR_EXPORTS) > _MAX_STORED_EXPORTS:
        _, old_path = _VECTOR_EXPORTS.popitem(last=False)
        try:
            old_path.unlink(missing_ok=True)
        except OSError:
            pass
    return extract_id, round(len(raw) / (1024 * 1024), 2)


def _build_preview_subset(
    features: list[dict[str, Any]], cap: int = PREVIEW_FEATURE_CAP
) -> tuple[list[dict[str, Any]], bool]:
    """Keeps Leaflet smooth on 100k+ feature districts by evenly sampling large layers."""
    if len(features) <= cap:
        return features, False

    by_layer: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for f in features:
        by_layer[f["properties"].get("layer", "other")].append(f)

    # Give roads priority so the district skeleton always looks crisp on the map
    preview: list[dict[str, Any]] = []
    roads = by_layer.pop("roads", [])
    road_budget = min(len(roads), int(cap * 0.45))
    if roads:
        step = max(1, len(roads) // max(1, road_budget))
        preview.extend(roads[::step][:road_budget])

    remaining_budget = max(500, cap - len(preview))
    other_total = sum(len(v) for v in by_layer.values())
    if other_total > 0:
        for items in by_layer.values():
            share = max(1, int(remaining_budget * (len(items) / other_total)))
            step = max(1, len(items) // max(1, share))
            preview.extend(items[::step][:share])

    return preview[:cap], True


def _haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def _chain_to_segments(ordered: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    if not ordered:
        return []
    segments: list[list[dict[str, Any]]] = [[ordered[0]]]
    for prev, curr in zip(ordered, ordered[1:]):
        if _haversine_m(prev["lat"], prev["lon"], curr["lat"], curr["lon"]) > MAX_SEGMENT_GAP_M:
            segments.append([curr])
        else:
            segments[-1].append(curr)
    return [seg for seg in segments if len(seg) >= 2]


def build_panos_geojson(
    panos_meta: list[dict[str, Any]],
    boundary_geojson: dict[str, Any] | None = None,
    downloaded_items: list[dict[str, Any]] | None = None,
    selected_streets: set[str] | None = None,
    include_points: bool = True,
    include_lines: bool = True,
    include_boundary: bool = True,
    only_downloaded: bool = False,
) -> dict[str, Any]:
    dl_by_id: dict[str, dict[str, Any]] = {}
    if downloaded_items:
        for item in downloaded_items:
            pid = item.get("Panorama_Id")
            if pid:
                dl_by_id[pid] = item

    filtered: list[dict[str, Any]] = []
    for meta in panos_meta:
        if selected_streets is not None and meta["street_slug"] not in selected_streets:
            continue
        if only_downloaded and meta["id"] not in dl_by_id:
            continue
        filtered.append(meta)

    features: list[dict[str, Any]] = []
    point_count = 0
    line_count = 0

    if include_boundary and boundary_geojson:
        b_type = boundary_geojson.get("type")
        if b_type == "FeatureCollection":
            for feat in boundary_geojson.get("features", []):
                if feat.get("geometry"):
                    features.append(
                        {
                            "type": "Feature",
                            "geometry": feat["geometry"],
                            "properties": {
                                **(feat.get("properties") or {}),
                                "feature_type": "scan_boundary",
                            },
                        }
                    )
        elif b_type == "Feature" and boundary_geojson.get("geometry"):
            features.append(
                {
                    "type": "Feature",
                    "geometry": boundary_geojson["geometry"],
                    "properties": {
                        **(boundary_geojson.get("properties") or {}),
                        "feature_type": "scan_boundary",
                    },
                }
            )
        elif b_type:
            features.append(
                {
                    "type": "Feature",
                    "geometry": boundary_geojson,
                    "properties": {"feature_type": "scan_boundary"},
                }
            )

    if include_lines:
        by_street: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for meta in filtered:
            by_street[meta["street_slug"]].append(meta)

        for slug in sorted(by_street.keys()):
            items = by_street[slug]
            if len(items) < 2:
                continue
            ordered = chain_and_thin_street(items, min_spacing_m=0.0)
            segments = _chain_to_segments(ordered)
            if not segments:
                continue

            total_len_m = 0.0
            coord_lines = []
            for seg in segments:
                coords = [[p["lon"], p["lat"]] for p in seg]
                coord_lines.append(coords)
                for a, b in zip(seg, seg[1:]):
                    total_len_m += _haversine_m(a["lat"], a["lon"], b["lat"], b["lon"])

            geom = (
                {"type": "LineString", "coordinates": coord_lines[0]}
                if len(coord_lines) == 1
                else {"type": "MultiLineString", "coordinates": coord_lines}
            )

            features.append(
                {
                    "type": "Feature",
                    "geometry": geom,
                    "properties": {
                        "feature_type": "street_line",
                        "street_raw": ordered[0]["street_raw"],
                        "street_slug": slug,
                        "pano_count": len(ordered),
                        "segment_count": len(coord_lines),
                        "length_m": round(total_len_m, 1),
                    },
                }
            )
            line_count += 1

    if include_points:
        for meta in filtered:
            dl = dl_by_id.get(meta["id"])
            features.append(
                {
                    "type": "Feature",
                    "geometry": {
                        "type": "Point",
                        "coordinates": [meta["lon"], meta["lat"]],
                    },
                    "properties": {
                        "feature_type": "panorama_point",
                        "panorama_id": meta["id"],
                        "street_raw": meta["street_raw"],
                        "street_slug": meta["street_slug"],
                        "compass_n": meta["compass_n"],
                        "date": meta["date"],
                        "year": meta["year"],
                        "elevation_m": meta["elevation_m"],
                        "copyright": meta["copyright"],
                        "downloaded": dl is not None,
                        "image_name": dl.get("Image_Name") if dl else None,
                        "image_path": dl.get("Image_Path") if dl else None,
                        "resolution": dl.get("resolution") if dl else None,
                        "file_size_mb": dl.get("file_size_mb") if dl else None,
                    },
                }
            )
            point_count += 1

    return {
        "geojson": {"type": "FeatureCollection", "features": features},
        "counts": {
            "points": point_count,
            "lines": line_count,
            "total_features": len(features),
        },
    }


def _coords_from_geom(geom_list: list[dict[str, Any]]) -> list[tuple[float, float]]:
    return [
        (float(pt["lon"]), float(pt["lat"]))
        for pt in geom_list
        if "lon" in pt and "lat" in pt
    ]


def _extract_lines(geom):
    if isinstance(geom, (LineString, MultiLineString)):
        return geom
    if isinstance(geom, GeometryCollection):
        lines = [g for g in geom.geoms if isinstance(g, (LineString, MultiLineString))]
        return unary_union(lines) if lines else None
    return None


def _extract_polygons(geom):
    if isinstance(geom, (Polygon, MultiPolygon)):
        return geom
    if isinstance(geom, GeometryCollection):
        polys = [g for g in geom.geoms if isinstance(g, (Polygon, MultiPolygon))]
        return unary_union(polys) if polys else None
    return None


def _polygon_from_relation(
    el: dict[str, Any],
    way_coords: dict[int, list[tuple[float, float]]],
):
    outer_lines = []
    inner_lines = []
    for member in el.get("members", []):
        if member.get("type") != "way":
            continue
        coords = (
            _coords_from_geom(member["geometry"])
            if member.get("geometry")
            else way_coords.get(member.get("ref"), [])
        )
        if len(coords) < 2:
            continue
        line = LineString(coords)
        if member.get("role") == "inner":
            inner_lines.append(line)
        else:
            outer_lines.append(line)

    outers = list(polygonize(outer_lines))
    if not outers:
        return None
    geom = unary_union(outers).buffer(0)
    inners = list(polygonize(inner_lines))
    if inners:
        geom = geom.difference(unary_union(inners).buffer(0))
    return geom if not geom.is_empty else None


def _classify_layer(
    el_type: str,
    tags: dict[str, str],
    requested: set[str],
) -> str | None:
    if not tags:
        return None
    if el_type == "way" and "roads" in requested and "highway" in tags:
        return "roads"
    if el_type in ("way", "relation") and "buildings" in requested and "building" in tags:
        return "buildings"
    if el_type in ("way", "relation") and "green_water" in requested:
        if (
            tags.get("leisure") in GREEN_LEISURE
            or tags.get("natural") in GREEN_NATURAL
            or tags.get("landuse") in GREEN_LANDUSE
        ):
            return "green_water"
    if el_type == "node" and "pois" in requested:
        if (
            "amenity" in tags
            or "public_transport" in tags
            or tags.get("railway") in POI_RAILWAY
        ):
            return "pois"
    return None


def _build_props(el_type: str, el_id: int, layer: str, tags: dict[str, str]) -> dict[str, Any]:
    props: dict[str, Any] = {
        "osm_id": f"{el_type}/{el_id}",
        "layer": layer,
    }
    for key in TAG_WHITELIST:
        if key in tags:
            props[key] = tags[key]
    return props


def _build_overpass_tile_query(
    tile_bbox: tuple[float, float, float, float],
    layers: set[str],
) -> str:
    min_lon, min_lat, max_lon, max_lat = tile_bbox
    b = f"{min_lat:.6f},{min_lon:.6f},{max_lat:.6f},{max_lon:.6f}"
    clauses: list[str] = []
    if "roads" in layers:
        clauses.append(f'way["highway"]({b});')
    if "buildings" in layers:
        clauses.append(f'way["building"]({b});')
    if "green_water" in layers:
        clauses.append(
            f'way["leisure"~"^(park|garden|playground|pitch|sports_centre|nature_reserve)$"]({b});'
        )
        clauses.append(f'way["natural"~"^(water|wood|wetland)$"]({b});')
        clauses.append(
            f'way["landuse"~"^(forest|grass|recreation_ground|meadow|reservoir)$"]({b});'
        )
    if "pois" in layers:
        clauses.append(f'node["amenity"]({b});')
        clauses.append(f'node["public_transport"]({b});')
        clauses.append(f'node["railway"~"^(station|subway_entrance|halt)$"]({b});')
    body = "\n  ".join(clauses)
    return f"[out:json][timeout:35];\n(\n  {body}\n);\nout tags geom;"


def _generate_intersecting_tiles(
    polygon: Polygon | MultiPolygon,
    step_deg: float,
) -> list[tuple[float, float, float, float]]:
    min_lon, min_lat, max_lon, max_lat = polygon.bounds
    if (max_lon - min_lon) <= step_deg and (max_lat - min_lat) <= step_deg:
        return [(min_lon, min_lat, max_lon, max_lat)]

    prepared = prep(polygon)
    tiles: list[tuple[float, float, float, float]] = []
    lat = min_lat
    while lat < max_lat - 1e-9:
        next_lat = min(max_lat, lat + step_deg)
        lon = min_lon
        while lon < max_lon - 1e-9:
            next_lon = min(max_lon, lon + step_deg)
            if prepared.intersects(box(lon, lat, next_lon, next_lat)):
                tiles.append((lon, lat, next_lon, next_lat))
            lon = next_lon
        lat = next_lat
    return tiles


async def _fetch_tile_overpass(
    session: aiohttp.ClientSession,
    tile_bbox: tuple[float, float, float, float],
    requested: set[str],
) -> list[dict[str, Any]] | None:
    query = _build_overpass_tile_query(tile_bbox, requested)
    timeout = aiohttp.ClientTimeout(total=40, connect=10)
    for mirror in OVERPASS_MIRRORS:
        try:
            async with session.post(
                mirror, data={"data": query}, headers=HEADERS, timeout=timeout
            ) as resp:
                if resp.status != 200:
                    continue
                text = (await resp.text()).lstrip()
                if not text.startswith("{"):
                    continue
                payload = json.loads(text)
                if isinstance(payload.get("elements"), list):
                    return payload["elements"]
        except Exception:
            continue
        await asyncio.sleep(0.3)
    return None


async def _fetch_tile_adaptive(
    session: aiohttp.ClientSession,
    tile_bbox: tuple[float, float, float, float],
    polygon: Polygon | MultiPolygon,
    prepared_poly,
    requested: set[str],
    sem: asyncio.Semaphore,
    depth: int = 0,
) -> list[dict[str, Any]]:
    """
    Fetches a tile via OSM 0.6 map API. If dense urban area exceeds OSM's 50k node limit,
    automatically subdivides into 4 quadtree sub-tiles (up to depth 3).
    """
    min_lon, min_lat, max_lon, max_lat = tile_bbox
    cache_key = f"{min_lon:.5f},{min_lat:.5f},{max_lon:.5f},{max_lat:.5f}"
    if cache_key in _TILE_CACHE:
        _TILE_CACHE.move_to_end(cache_key)
        return _TILE_CACHE[cache_key]

    url = f"{OSM_MAP_API}?bbox={min_lon:.6f},{min_lat:.6f},{max_lon:.6f},{max_lat:.6f}"
    timeout = aiohttp.ClientTimeout(total=30, connect=10)

    status = 0
    body_text = ""
    elements: list[dict[str, Any]] | None = None

    async with sem:
        for attempt in range(3):
            try:
                async with session.get(url, headers=HEADERS, timeout=timeout) as resp:
                    status = resp.status
                    if status == 200:
                        payload = await resp.json(content_type=None)
                        if isinstance(payload.get("elements"), list):
                            elements = payload["elements"]
                            break
                    elif status == 400:
                        body_text = (await resp.text())[:200]
                        break  # Too many nodes -> quadtree subdivide immediately
                    elif status in (429, 502, 503, 504):
                        await asyncio.sleep(1.0 * (attempt + 1))
                        continue
                    else:
                        body_text = (await resp.text())[:200]
                        break
            except Exception as exc:
                body_text = str(exc)
                await asyncio.sleep(0.8 * (attempt + 1))
        # Polite pacing for OSM public API
        await asyncio.sleep(0.15)

    if elements is not None:
        _TILE_CACHE[cache_key] = elements
        while len(_TILE_CACHE) > _TILE_CACHE_MAX:
            _TILE_CACHE.popitem(last=False)
        return elements

    # Dense urban tile (>50k nodes) -> split into 4 sub-tiles
    if status == 400 and depth < 3 and (max_lon - min_lon) > 0.002:
        mid_lon = (min_lon + max_lon) / 2.0
        mid_lat = (min_lat + max_lat) / 2.0
        quads = [
            (min_lon, min_lat, mid_lon, mid_lat),
            (mid_lon, min_lat, max_lon, mid_lat),
            (min_lon, mid_lat, mid_lon, max_lat),
            (mid_lon, mid_lat, max_lon, max_lat),
        ]
        merged: list[dict[str, Any]] = []
        for q in quads:
            if prepared_poly.intersects(box(*q)):
                sub_els = await _fetch_tile_adaptive(
                    session, q, polygon, prepared_poly, requested, sem, depth + 1
                )
                merged.extend(sub_els)
        return merged

    # Fallback to Overpass for this single tile if OSM 0.6 throttled
    ov = await _fetch_tile_overpass(session, tile_bbox, requested)
    if ov is not None:
        return ov

    raise RuntimeError(
        f"Tile {cache_key} failed (OSM HTTP {status}: {body_text or 'throttled'})."
    )


def _elements_to_features(
    elements_by_key: dict[tuple[str, int], dict[str, Any]],
    node_coords: dict[int, tuple[float, float]],
    way_coords: dict[int, list[tuple[float, float]]],
    polygon: Polygon | MultiPolygon,
    requested: set[str],
    clip_to_boundary: bool,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    prepared = prep(polygon)
    features: list[dict[str, Any]] = []
    counts = {k: 0 for k in ("roads", "buildings", "green_water", "pois")}

    for (el_type, el_id), el in elements_by_key.items():
        tags = el.get("tags") or {}
        layer = _classify_layer(el_type, tags, requested)
        if not layer:
            continue

        geom = None

        if el_type == "node" and layer == "pois":
            pt_xy = node_coords.get(el_id)
            if pt_xy:
                pt = Point(pt_xy)
                if prepared.contains(pt):
                    geom = pt

        elif el_type == "way":
            coords = way_coords.get(el_id, [])
            if layer == "roads" and len(coords) >= 2:
                line = LineString(coords)
                if prepared.contains(line):
                    geom = line
                elif prepared.intersects(line):
                    geom = _extract_lines(line.intersection(polygon)) if clip_to_boundary else line
            elif layer in ("buildings", "green_water") and len(coords) >= 4:
                if coords[0] != coords[-1]:
                    coords = [*coords, coords[0]]
                poly = Polygon(coords).buffer(0)
                if not poly.is_empty:
                    if prepared.contains(poly):
                        geom = poly
                    elif prepared.intersects(poly):
                        if clip_to_boundary and layer == "green_water":
                            geom = _extract_polygons(poly.intersection(polygon))
                        elif clip_to_boundary and layer == "buildings":
                            geom = (
                                poly
                                if prepared.contains(poly.centroid)
                                else _extract_polygons(poly.intersection(polygon))
                            )
                        else:
                            geom = poly

        elif el_type == "relation" and layer in ("buildings", "green_water"):
            rel_poly = _polygon_from_relation(el, way_coords)
            if rel_poly is not None:
                if prepared.contains(rel_poly):
                    geom = rel_poly
                elif prepared.intersects(rel_poly):
                    geom = (
                        _extract_polygons(rel_poly.intersection(polygon))
                        if clip_to_boundary
                        else rel_poly
                    )

        if geom is None or geom.is_empty:
            continue

        features.append(
            {
                "type": "Feature",
                "geometry": mapping(geom),
                "properties": _build_props(el_type, el_id, layer, tags),
            }
        )
        counts[layer] += 1

    return features, counts


def _extract_from_pbf_sync(
    pbf_path: str,
    polygon: Polygon | MultiPolygon,
    requested: set[str],
    clip_to_boundary: bool,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    """
    Ultra-fast offline extractor for full districts, cities, or states using a local
    Geofabrik .osm.pbf file via pyosmium (C++ libosmium).
    """
    try:
        import osmium
    except ImportError as exc:
        raise ValueError(
            "Local .osm.pbf turbo mode requires 'osmium'. Install it in backend .venv with: pip install osmium"
        ) from exc

    path = Path(pbf_path.strip().strip('"'))
    if not path.is_file():
        raise ValueError(f"Local .osm.pbf file not found: {path}")

    min_lon, min_lat, max_lon, max_lat = polygon.bounds
    prepared = prep(polygon)
    features: list[dict[str, Any]] = []
    counts = {k: 0 for k in ("roads", "buildings", "green_water", "pois")}

    class _DistrictHandler(osmium.SimpleHandler):
        def node(self, n):
            if "pois" not in requested or len(n.tags) == 0:
                return
            if not n.location.valid():
                return
            lon, lat = n.location.lon, n.location.lat
            if not (min_lon <= lon <= max_lon and min_lat <= lat <= max_lat):
                return
            tags = {t.k: t.v for t in n.tags}
            layer = _classify_layer("node", tags, requested)
            if not layer:
                return
            pt = Point(lon, lat)
            if not prepared.contains(pt):
                return
            features.append(
                {
                    "type": "Feature",
                    "geometry": mapping(pt),
                    "properties": _build_props("node", n.id, layer, tags),
                }
            )
            counts[layer] += 1

        def way(self, w):
            if len(w.tags) == 0:
                return
            tags = {t.k: t.v for t in w.tags}
            layer = _classify_layer("way", tags, requested)
            if not layer:
                return

            coords: list[tuple[float, float]] = []
            in_bbox = False
            for n in w.nodes:
                if n.location.valid():
                    lon, lat = n.location.lon, n.location.lat
                    coords.append((lon, lat))
                    if min_lon <= lon <= max_lon and min_lat <= lat <= max_lat:
                        in_bbox = True

            if not in_bbox:
                return

            geom = None
            if layer == "roads" and len(coords) >= 2:
                line = LineString(coords)
                if prepared.contains(line):
                    geom = line
                elif prepared.intersects(line):
                    geom = _extract_lines(line.intersection(polygon)) if clip_to_boundary else line
            elif layer in ("buildings", "green_water") and len(coords) >= 4:
                if coords[0] != coords[-1]:
                    coords.append(coords[0])
                poly = Polygon(coords).buffer(0)
                if not poly.is_empty:
                    if prepared.contains(poly):
                        geom = poly
                    elif prepared.intersects(poly):
                        if clip_to_boundary and layer == "green_water":
                            geom = _extract_polygons(poly.intersection(polygon))
                        elif clip_to_boundary and layer == "buildings":
                            geom = (
                                poly
                                if prepared.contains(poly.centroid)
                                else _extract_polygons(poly.intersection(polygon))
                            )
                        else:
                            geom = poly

            if geom is None or geom.is_empty:
                return

            features.append(
                {
                    "type": "Feature",
                    "geometry": mapping(geom),
                    "properties": _build_props("way", w.id, layer, tags),
                }
            )
            counts[layer] += 1

    handler = _DistrictHandler()
    handler.apply_file(str(path), locations=True, idx="flex_mem")
    return features, counts


async def extract_osm_vectors_async(
    geojson_data: dict[str, Any],
    layers: list[str],
    clip_to_boundary: bool = True,
    pbf_path: str | None = None,
    progress_cb: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> dict[str, Any]:
    """
    District/sub-city scale OSM vector extractor.
    - If `pbf_path` is provided: parses local Geofabrik .osm.pbf at C++ speed (no size limit).
    - Otherwise: adaptive quadtree tiled extraction across OSM 0.6 API with live progress.
    """
    requested = {l.strip().lower() for l in layers if l.strip()}
    valid_layers = {"roads", "buildings", "green_water", "pois"}
    requested &= valid_layers
    if not requested:
        raise ValueError(
            "Select at least one OSM layer (roads, buildings, green_water, pois)."
        )

    polygon, wgs84_geojson = parse_geojson_polygon(geojson_data)
    min_lon, min_lat, max_lon, max_lat = polygon.bounds
    span_lon = max_lon - min_lon
    span_lat = max_lat - min_lat

    async def emit(label: str, percent: int, extra: dict[str, Any] | None = None):
        if progress_cb:
            await progress_cb({"label": label, "percent": percent, **(extra or {})})

    # Path A: Local .osm.pbf (handles entire districts, NCR, or whole states in seconds)
    if pbf_path and pbf_path.strip():
        await emit("Scanning local .osm.pbf extract (C++ libosmium)...", 20)
        features, counts = await asyncio.to_thread(
            _extract_from_pbf_sync,
            pbf_path,
            polygon,
            requested,
            clip_to_boundary,
        )
        source_used = "local_pbf"
    else:
        # Path B: Adaptive tiled live extraction (covers sub-cities & urban districts up to ~400 sq km)
        if span_lon > 0.8 or span_lat > 0.8:
            raise ValueError(
                "Polygon exceeds live API span (> ~85 km). Switch to Local .osm.pbf Turbo Mode to scan entire states/mega-districts with zero limits."
            )

        # Pick smart tile step (~1.8 km for neighborhoods/sub-cities, ~2.5 km for full districts)
        bbox_area_deg2 = span_lon * span_lat
        step_deg = 0.016 if bbox_area_deg2 <= 0.02 else 0.022
        tiles = _generate_intersecting_tiles(polygon, step_deg=step_deg)

        if len(tiles) > MAX_ONLINE_INITIAL_TILES:
            raise ValueError(
                f"Area requires {len(tiles)} live tiles (online cap: {MAX_ONLINE_INITIAL_TILES} tiles ≈ 400–550 km²). "
                "For giant districts, switch to Local .osm.pbf Turbo Mode (takes ~5 seconds with zero limits)."
            )

        await emit(f"Tiled boundary into {len(tiles)} cell(s). Fetching OSM data...", 5)

        prepared = prep(polygon)
        sem = asyncio.Semaphore(3)
        elements_by_key: dict[tuple[str, int], dict[str, Any]] = {}
        node_coords: dict[int, tuple[float, float]] = {}
        way_coords: dict[int, list[tuple[float, float]]] = {}

        completed = 0
        failed_tiles = 0
        start_t = asyncio.get_running_loop().time()

        async with aiohttp.ClientSession() as session:
            async def worker(tile_bbox):
                nonlocal completed, failed_tiles
                try:
                    els = await _fetch_tile_adaptive(
                        session, tile_bbox, polygon, prepared, requested, sem
                    )
                    for el in els:
                        et = el.get("type")
                        eid = el.get("id")
                        if not et or eid is None:
                            continue
                        if et == "node" and "lon" in el and "lat" in el:
                            node_coords[eid] = (float(el["lon"]), float(el["lat"]))
                        elements_by_key[(et, eid)] = el
                except Exception:
                    failed_tiles += 1
                finally:
                    completed += 1
                    elapsed = max(0.1, asyncio.get_running_loop().time() - start_t)
                    rate = completed / elapsed
                    eta = int((len(tiles) - completed) / rate) if rate > 0 else None
                    pct = 5 + int((completed / max(1, len(tiles))) * 78)
                    await emit(
                        f"Fetched tile {completed}/{len(tiles)}"
                        + (f" ({failed_tiles} skipped)" if failed_tiles else ""),
                        pct,
                        {"eta_seconds": eta, "tiles_done": completed, "tiles_total": len(tiles)},
                    )

            await asyncio.gather(*(worker(t) for t in tiles))

        if not elements_by_key:
            raise RuntimeError(
                "All online tiles failed or were rate-limited by OSM servers. Retry in a moment or use Local .osm.pbf Turbo Mode."
            )

        await emit("Stitching ways, deduplicating & clipping to boundary...", 88)

        for (et, eid), el in elements_by_key.items():
            if et == "way":
                if el.get("geometry"):
                    way_coords[eid] = _coords_from_geom(el["geometry"])
                elif el.get("nodes"):
                    way_coords[eid] = [
                        node_coords[nid] for nid in el["nodes"] if nid in node_coords
                    ]

        features, counts = await asyncio.to_thread(
            _elements_to_features,
            elements_by_key,
            node_coords,
            way_coords,
            polygon,
            requested,
            clip_to_boundary,
        )
        source_used = f"osm_tiled ({len(tiles)} tiles)"

    await emit("Saving full-detail GeoJSON export...", 96)

    full_fc = {"type": "FeatureCollection", "features": features}
    extract_id, file_size_mb = await asyncio.to_thread(_store_export_geojson, full_fc)
    preview_features, preview_truncated = _build_preview_subset(features)

    return {
        "extract_id": extract_id,
        "file_size_mb": file_size_mb,
        "geojson": {"type": "FeatureCollection", "features": preview_features},
        "preview_count": len(preview_features),
        "preview_truncated": preview_truncated,
        "counts": counts,
        "total": len(features),
        "boundary": wgs84_geojson,
        "source": source_used,
    }