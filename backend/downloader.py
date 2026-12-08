import asyncio
import csv
import inspect
import math
import os
import time
import uuid
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable

import aiohttp
from PIL import Image
from shapely.geometry import Point
from streetlevel import streetview

from geo_utils import (
    SECTOR_RE,
    chain_and_thin_street,
    combine_area_parts,
    compose_area_road_name,
    extract_google_area_parts,
    extract_pano_ids_from_text,
    extract_street_info,
    format_capture_date,
    format_sector_road_name,
    is_route_code,
    parse_geojson_polygon,
    resolve_osm_roads_and_areas_async,
    slugify_street,
    snap_to_nearest_known_names,
    tiles_for_polygon,
)

CSV_COLUMNS = [
    "Image_Name",
    "Panorama_Id",
    "GeoLocation",
    "GeoLocation_Latitude",
    "GeoLocation_Longitude",
    "Compass_N",
    "Image_Path",
]

CSV_FLUSH_EVERY_N = 200
CSV_FLUSH_EVERY_SEC = 20.0


@dataclass
class ScanSession:
    scan_id: str
    geojson: dict[str, Any] | None
    panos_raw: dict[str, Any]
    panos_meta: list[dict[str, Any]]
    streets: list[dict[str, Any]]


@dataclass
class DownloadJob:
    job_id: str
    output_dir: str
    csv_path: str
    status: str = "running"
    total: int = 0
    completed: int = 0
    failed: int = 0
    skipped: int = 0
    cancelled: bool = False
    error_message: str = ""
    items: list[dict[str, Any]] = field(default_factory=list)
    allowed_paths: set[str] = field(default_factory=set)
    subscribers: list[asyncio.Queue] = field(default_factory=list)

    def broadcast(self, event_type: str, payload: dict[str, Any]):
        msg = {"type": event_type, "data": payload}
        for q in list(self.subscribers):
            q.put_nowait(msg)


SCAN_CACHE: dict[str, ScanSession] = {}
JOBS: dict[str, DownloadJob] = {}


def _pano_to_meta(pano, street_raw: str) -> dict[str, Any]:
    street_slug = slugify_street(street_raw)
    date_str, year = format_capture_date(getattr(pano, "date", None))

    heading_rad = getattr(pano, "heading", None)
    compass_deg = (
        f"{round(math.degrees(heading_rad)) % 360}°"
        if heading_rad is not None
        else ""
    )

    elevation = getattr(pano, "elevation", None)
    elevation_m = round(float(elevation), 1) if elevation is not None else None

    return {
        "id": pano.id,
        "lat": round(float(pano.lat), 6),
        "lon": round(float(pano.lon), 6),
        "compass_n": compass_deg,
        "street_raw": street_raw,
        "street_slug": street_slug,
        "date": date_str,
        "year": year,
        "elevation_m": elevation_m,
        "copyright": getattr(pano, "copyright_message", "") or "Google",
    }


async def _resolve_street_names_async(
    panos: list[Any],
    session: aiohttp.ClientSession,
    progress_cb: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, str]:
    """
    Delhi NCR Area-first naming pipeline:
      1. Single Overpass query fetches BOTH named OSM roads and true locality/sector polygons.
      2. Road priority: prefers descriptive road/flyover names (OSM <=22m -> Google -> OSM <=55m)
         over bare route codes like AH1 / NH 44.
      3. Area priority: OSM polygons (macro suburb + micro Sector-X/block) -> OSM nodes -> filtered Google address -> Photon/Nominatim.
      4. Composes '<Locality> <Sector-X> <Road>' (e.g. 'Dwarka Sector-4 Rd', 'Punjabi Bagh Club Flyover').
    """
    if not panos:
        return {}

    all_coords = {p.id: (float(p.lat), float(p.lon)) for p in panos}

    google_roads: dict[str, str] = {}
    google_area_parts: dict[str, tuple[str, str]] = {}
    fallback_cities: dict[str, str] = {}

    for p in panos:
        g_road, fallback_city = extract_street_info(p)
        google_roads[p.id] = g_road or ""
        fallback_cities[p.id] = fallback_city
        google_area_parts[p.id] = extract_google_area_parts(p, road_name=g_road or "")

    close_roads, nearby_roads, area_parts_map = await resolve_osm_roads_and_areas_async(
        all_coords,
        session,
        google_area_parts=google_area_parts,
        progress_cb=progress_cb,
    )

    resolved: dict[str, str] = {}
    known_entries: list[tuple[float, float, str]] = []
    still_unresolved: dict[str, tuple[float, float]] = {}

    for p in panos:
        lat, lon = all_coords[p.id]

        osm_close = close_roads.get(p.id) or ""
        g_road = google_roads.get(p.id) or ""
        osm_near = nearby_roads.get(p.id) or ""

        road_candidates = [r for r in (osm_close, g_road, osm_near) if r]
        descriptive_roads = [r for r in road_candidates if not is_route_code(r)]
        road = (
            descriptive_roads[0]
            if descriptive_roads
            else (road_candidates[0] if road_candidates else "")
        )

        macro, micro = area_parts_map.get(p.id, ("", ""))

        if not micro and road:
            m_sec = SECTOR_RE.search(road)
            if m_sec:
                micro = f"Sector-{m_sec.group(1).upper()}"

        area = combine_area_parts(macro, micro)

        if area or road:
            final_name = compose_area_road_name(area, road, macro=macro)
            resolved[p.id] = final_name
            known_entries.append((lat, lon, final_name))
        else:
            still_unresolved[p.id] = (lat, lon)

    if still_unresolved and known_entries:
        snapped = snap_to_nearest_known_names(
            still_unresolved, known_entries, max_dist_m=3000.0
        )
        for pid, nearest_name in snapped.items():
            resolved[pid] = nearest_name
            still_unresolved.pop(pid, None)
        if snapped:
            print(
                f"[SCAN] Snapped {len(snapped)} remaining unnamed pano(s) to nearest area/road.",
                flush=True,
            )

    for pid in still_unresolved:
        city = fallback_cities.get(pid) or "Unnamed"
        resolved[pid] = format_sector_road_name(city)

    return resolved


def _build_scan_session(
    panos: list[Any],
    geojson_data: dict[str, Any] | None,
    street_names_map: dict[str, str],
) -> ScanSession:
    scan_id = str(uuid.uuid4())[:8]
    panos_raw = {}
    panos_meta = []
    street_counts: dict[str, dict[str, Any]] = {}

    for p in panos:
        street_raw = street_names_map.get(p.id, "Unnamed Rd")
        meta = _pano_to_meta(p, street_raw)
        panos_raw[p.id] = p
        panos_meta.append(meta)

        slug = meta["street_slug"]
        if slug not in street_counts:
            street_counts[slug] = {
                "slug": slug,
                "name": meta["street_raw"],
                "count": 0,
            }
        street_counts[slug]["count"] += 1

    streets = sorted(street_counts.values(), key=lambda s: (-s["count"], s["slug"]))
    session = ScanSession(
        scan_id=scan_id,
        geojson=geojson_data,
        panos_raw=panos_raw,
        panos_meta=panos_meta,
        streets=streets,
    )
    SCAN_CACHE[scan_id] = session
    return session


def rename_scan_street(
    scan_id: str,
    old_slug: str,
    new_name: str,
) -> dict[str, Any]:
    """Renames a street in SCAN_CACHE (merging counts automatically if the target slug already exists)."""
    scan = SCAN_CACHE.get(scan_id)
    if not scan:
        raise KeyError("Scan session not found. Please scan the area again.")

    cleaned_name = " ".join((new_name or "").strip().split())
    if not cleaned_name:
        raise ValueError("Street name cannot be empty.")

    new_slug = slugify_street(cleaned_name)
    updated_count = 0

    for meta in scan.panos_meta:
        if meta["street_slug"] == old_slug:
            meta["street_raw"] = cleaned_name
            meta["street_slug"] = new_slug
            updated_count += 1

    if updated_count == 0:
        raise KeyError(f"Street '{old_slug}' not found in scan session.")

    if new_slug != old_slug:
        for meta in scan.panos_meta:
            if meta["street_slug"] == new_slug:
                meta["street_raw"] = cleaned_name

    street_counts: dict[str, dict[str, Any]] = {}
    for meta in scan.panos_meta:
        slug = meta["street_slug"]
        if slug not in street_counts:
            street_counts[slug] = {
                "slug": slug,
                "name": meta["street_raw"],
                "count": 0,
            }
        street_counts[slug]["count"] += 1

    scan.streets = sorted(
        street_counts.values(), key=lambda s: (-s["count"], s["slug"])
    )

    return {
        "scan_id": scan.scan_id,
        "old_slug": old_slug,
        "new_slug": new_slug,
        "new_name": cleaned_name,
        "streets": scan.streets,
        "panos": scan.panos_meta,
    }


async def _emit_progress(
    progress_cb: Callable[[dict[str, Any]], Any] | None,
    payload: dict[str, Any],
):
    if not progress_cb:
        return
    res = progress_cb(payload)
    if inspect.isawaitable(res):
        await res


async def scan_geojson_area(
    geojson_data: dict[str, Any],
    official_only: bool = True,
    max_concurrency: int = 25,
    progress_cb: Callable[[dict[str, Any]], Any] | None = None,
) -> ScanSession:
    await _emit_progress(
        progress_cb,
        {
            "phase": "parsing",
            "label": "Parsing GeoJSON geometry...",
            "percent": 2,
            "current": 0,
            "total": 0,
            "eta_seconds": None,
            "speed": None,
        },
    )

    polygon, wgs84_geojson = parse_geojson_polygon(geojson_data)
    tiles = tiles_for_polygon(polygon, zoom=17)
    total_tiles = len(tiles)
    print(f"[SCAN] Polygon covers {total_tiles} zoom-17 tiles.", flush=True)

    if total_tiles > 2500:
        raise ValueError(
            f"Area is too large ({total_tiles} zoom-17 tiles). Please test with a smaller polygon (< 2500 tiles)."
        )

    await _emit_progress(
        progress_cb,
        {
            "phase": "tiles",
            "label": f"Scanning coverage tiles (0 / {total_tiles:,})",
            "percent": 5,
            "current": 0,
            "total": total_tiles,
            "eta_seconds": None,
            "speed": None,
        },
    )

    sem = asyncio.Semaphore(max_concurrency)
    timeout = aiohttp.ClientTimeout(total=30)

    async with aiohttp.ClientSession(timeout=timeout) as session:
        # Phase 1: Coverage tiles (5% -> 15%)
        tiles_done = 0
        tiles_start = time.monotonic()
        last_tile_emit = tiles_start

        async def fetch_tile(tx: int, ty: int):
            nonlocal tiles_done, last_tile_emit
            async with sem:
                try:
                    res = await streetview.get_coverage_tile_async(tx, ty, session)
                except Exception:
                    res = []

            tiles_done += 1
            now = time.monotonic()
            if (now - last_tile_emit) >= 0.25 or tiles_done == total_tiles:
                last_tile_emit = now
                elapsed = now - tiles_start
                tile_eta = (
                    max(0, int(round((total_tiles - tiles_done) / (tiles_done / elapsed))))
                    if elapsed >= 0.6 and tiles_done > 0
                    else None
                )
                pct = 5 + round(10 * tiles_done / max(1, total_tiles))
                await _emit_progress(
                    progress_cb,
                    {
                        "phase": "tiles",
                        "label": f"Scanning coverage tiles ({tiles_done:,} / {total_tiles:,})",
                        "percent": pct,
                        "current": tiles_done,
                        "total": total_tiles,
                        "eta_seconds": tile_eta,
                        "speed": None,
                    },
                )
            return res

        tile_batches = await asyncio.gather(*(fetch_tile(x, y) for x, y in tiles))

        discovered_ids = {}
        for batch in tile_batches:
            if not batch:
                continue
            for p in batch:
                if p.id not in discovered_ids and polygon.contains(Point(p.lon, p.lat)):
                    discovered_ids[p.id] = p

        total_found = len(discovered_ids)
        print(
            f"[SCAN] Found {total_found} panoramas inside polygon. Fetching metadata...",
            flush=True,
        )

        # Phase 2: Panorama metadata (15% -> 90%)
        await _emit_progress(
            progress_cb,
            {
                "phase": "metadata",
                "label": f"Fetching metadata (0 / {total_found:,})",
                "percent": 15,
                "current": 0,
                "total": total_found,
                "eta_seconds": None,
                "speed": None,
            },
        )

        done_count = 0
        meta_start = time.monotonic()
        last_meta_emit = meta_start
        rate_window: deque[tuple[float, int]] = deque([(meta_start, 0)], maxlen=24)

        async def fetch_meta(pid: str):
            nonlocal done_count, last_meta_emit
            async with sem:
                try:
                    res = await streetview.find_panorama_by_id_async(pid, session)
                except Exception:
                    res = None

            done_count += 1
            if done_count % 100 == 0 or done_count == total_found:
                print(f"[SCAN] Metadata {done_count}/{total_found}", flush=True)

            now = time.monotonic()
            if (now - last_meta_emit) >= 0.25 or done_count == total_found:
                last_meta_emit = now
                rate_window.append((now, done_count))

                dt = now - rate_window[0][0]
                dd = done_count - rate_window[0][1]
                speed = round(dd / dt, 1) if dt >= 0.8 and dd > 0 else None
                eta_sec = (
                    max(0, int(round((total_found - done_count) / speed)))
                    if speed and speed > 0
                    else None
                )
                pct = 15 + round(75 * done_count / max(1, total_found))

                await _emit_progress(
                    progress_cb,
                    {
                        "phase": "metadata",
                        "label": f"Fetching metadata ({done_count:,} / {total_found:,})",
                        "percent": pct,
                        "current": done_count,
                        "total": total_found,
                        "eta_seconds": eta_sec,
                        "speed": speed,
                    },
                )
            return res

        full_panos = (
            await asyncio.gather(*(fetch_meta(pid) for pid in discovered_ids))
            if total_found > 0
            else []
        )

        valid = [
            p
            for p in full_panos
            if p is not None
            and (not official_only or not getattr(p, "is_third_party", False))
        ]

        # Phase 3: Combined OSM roads + sector polygons (90% -> 99%)
        await _emit_progress(
            progress_cb,
            {
                "phase": "streets",
                "label": f"Resolving locality, sector & road names ({len(valid):,} panos)...",
                "percent": 91,
                "current": 0,
                "total": len(valid),
                "eta_seconds": 6,
                "speed": None,
            },
        )
        street_names_map = await _resolve_street_names_async(
            valid, session, progress_cb=progress_cb
        )

    await _emit_progress(
        progress_cb,
        {
            "phase": "done",
            "label": f"Finalizing street list ({len(valid):,} panoramas)...",
            "percent": 99,
            "current": len(valid),
            "total": len(valid),
            "eta_seconds": 1,
            "speed": None,
        },
    )
    scan_session = _build_scan_session(valid, wgs84_geojson, street_names_map)
    await _emit_progress(
        progress_cb,
        {
            "phase": "done",
            "label": f"Scan complete ({len(valid):,} panoramas)",
            "percent": 100,
            "current": len(valid),
            "total": len(valid),
            "eta_seconds": 0,
            "speed": None,
        },
    )
    print(f"[SCAN] Done. {len(valid)} valid panoramas ready.", flush=True)
    return scan_session


async def scan_batch_urls(
    raw_text: str,
    official_only: bool = False,
    max_concurrency: int = 10,
) -> ScanSession:
    pano_ids = extract_pano_ids_from_text(raw_text)
    if not pano_ids:
        raise ValueError("No valid Google Street View URLs or Panorama IDs found.")

    sem = asyncio.Semaphore(max_concurrency)
    timeout = aiohttp.ClientTimeout(total=30)

    async with aiohttp.ClientSession(timeout=timeout) as session:
        async def fetch_meta(pid: str):
            async with sem:
                try:
                    return await streetview.find_panorama_by_id_async(pid, session)
                except Exception:
                    return None

        full_panos = await asyncio.gather(*(fetch_meta(pid) for pid in pano_ids))

        valid = [
            p
            for p in full_panos
            if p is not None
            and (not official_only or not getattr(p, "is_third_party", False))
        ]
        street_names_map = await _resolve_street_names_async(valid, session)

    return _build_scan_session(valid, None, street_names_map)


def _write_csv(csv_path: Path, rows: list[dict[str, Any] | None]):
    """Atomically writes completed CSV rows via a temp file to prevent corruption or partial reads."""
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    completed_rows = [r for r in rows if r is not None]
    tmp_path = csv_path.with_suffix(".csv.tmp")
    with tmp_path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_COLUMNS)
        writer.writeheader()
        writer.writerows(completed_rows)
    os.replace(tmp_path, csv_path)


def _inspect_image(path: Path) -> tuple[int, int, float]:
    """Reads JPEG dimensions and file size off the event loop."""
    with Image.open(path) as im:
        width, height = im.size
    size_mb = round(path.stat().st_size / (1024 * 1024), 2)
    return width, height, size_mb


def start_download_job(
    scan_id: str,
    output_dir: str,
    selected_streets: list[str] | None,
    zoom: int = 4,
    min_spacing_m: float = 0.0,
    min_year: int | None = None,
    concurrency: int = 4,
) -> DownloadJob:
    scan = SCAN_CACHE.get(scan_id)
    if not scan:
        raise KeyError("Scan session not found. Please scan the area again.")

    base_path = Path(output_dir).expanduser()
    csv_path = base_path / "streetview_metadata.csv"

    allowed_streets = set(selected_streets) if selected_streets else None
    by_street: dict[str, list[dict[str, Any]]] = defaultdict(list)

    for meta in scan.panos_meta:
        if allowed_streets is not None and meta["street_slug"] not in allowed_streets:
            continue
        if min_year and (meta["year"] is None or meta["year"] < min_year):
            continue
        by_street[meta["street_slug"]].append(meta)

    plan: list[dict[str, Any]] = []
    for slug in sorted(by_street.keys()):
        ordered = chain_and_thin_street(by_street[slug], min_spacing_m=min_spacing_m)
        pad = max(2, len(str(len(ordered))))
        street_dir = base_path / slug

        for idx, meta in enumerate(ordered, start=1):
            img_name = f"{slug}_{idx:0{pad}d}.jpg"
            img_path = street_dir / img_name
            plan.append(
                {
                    "seq_idx": len(plan),
                    "meta": meta,
                    "pano_obj": scan.panos_raw[meta["id"]],
                    "img_name": img_name,
                    "img_path": img_path,
                }
            )

    job_id = str(uuid.uuid4())[:8]
    job = DownloadJob(
        job_id=job_id,
        output_dir=str(base_path),
        csv_path=str(csv_path),
        total=len(plan),
    )
    JOBS[job_id] = job

    asyncio.create_task(_execute_job(job, plan, zoom, concurrency))
    return job


async def _execute_job(
    job: DownloadJob,
    plan: list[dict[str, Any]],
    zoom: int,
    concurrency: int,
):
    if not plan:
        job.status = "completed"
        job.broadcast("completed", _job_summary(job))
        return

    worker_count = max(1, min(concurrency, 20))
    planned_csv_rows: list[dict[str, Any] | None] = [None] * len(plan)
    state_lock = asyncio.Lock()
    csv_write_lock = asyncio.Lock()
    dirty_rows = 0
    last_csv_flush = time.monotonic()

    # Pre-create street directories once up front
    for d in {t["img_path"].parent for t in plan}:
        d.mkdir(parents=True, exist_ok=True)

    queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    for task in plan:
        queue.put_nowait(task)

    connector = aiohttp.TCPConnector(
        limit=max(64, worker_count * 12),
        limit_per_host=0,
        ttl_dns_cache=300,
    )
    timeout = aiohttp.ClientTimeout(total=120)

    async def flush_csv_snapshot(snapshot: list[dict[str, Any]]):
        async with csv_write_lock:
            try:
                await asyncio.to_thread(_write_csv, Path(job.csv_path), snapshot)
            except OSError as exc:
                print(f"[CSV] Deferred flush skipped ({exc}); will retry.", flush=True)

    try:
        async with aiohttp.ClientSession(connector=connector, timeout=timeout) as session:
            async def process_one(task: dict[str, Any]):
                nonlocal dirty_rows, last_csv_flush
                if job.cancelled:
                    return

                img_path: Path = task["img_path"]
                meta = task["meta"]
                pano_obj = task["pano_obj"]

                try:
                    was_skipped = img_path.exists() and img_path.stat().st_size > 0
                    if not was_skipped:
                        await streetview.download_panorama_async(
                            pano_obj, str(img_path), session, zoom=zoom
                        )

                    width, height, size_mb = await asyncio.to_thread(_inspect_image, img_path)

                    csv_row = {
                        "Image_Name": task["img_name"],
                        "Panorama_Id": meta["id"],
                        "GeoLocation": f"{meta['lat']:.6f}, {meta['lon']:.6f}",
                        "GeoLocation_Latitude": meta["lat"],
                        "GeoLocation_Longitude": meta["lon"],
                        "Compass_N": meta["compass_n"],
                        "Image_Path": str(img_path),
                    }

                    item_info = {
                        **csv_row,
                        "street_raw": meta["street_raw"],
                        "street_slug": meta["street_slug"],
                        "date_taken": meta["date"],
                        "elevation_m": meta["elevation_m"],
                        "copyright": meta["copyright"],
                        "resolution": f"{width}×{height}",
                        "file_size_mb": size_mb,
                        "downloaded_at": datetime.now().strftime("%Y-%m-%d %I:%M:%S %p"),
                        "skipped": was_skipped,
                    }

                    csv_snapshot = None
                    async with state_lock:
                        if was_skipped:
                            job.skipped += 1
                        planned_csv_rows[task["seq_idx"]] = csv_row
                        job.items.append(item_info)
                        job.allowed_paths.add(str(img_path.resolve()))
                        job.completed += 1
                        dirty_rows += 1
                        now = time.monotonic()
                        if (
                            dirty_rows >= CSV_FLUSH_EVERY_N
                            or (now - last_csv_flush) >= CSV_FLUSH_EVERY_SEC
                        ):
                            csv_snapshot = [r for r in planned_csv_rows if r is not None]
                            dirty_rows = 0
                            last_csv_flush = now
                        summary = _job_summary(job)

                    job.broadcast(
                        "item_done",
                        {"item": item_info, "summary": summary},
                    )

                    if csv_snapshot is not None:
                        asyncio.create_task(flush_csv_snapshot(csv_snapshot))

                except Exception as exc:
                    async with state_lock:
                        job.failed += 1
                        summary = _job_summary(job)
                    job.broadcast(
                        "item_error",
                        {
                            "pano_id": meta["id"],
                            "image_name": task["img_name"],
                            "error": str(exc),
                            "summary": summary,
                        },
                    )

            async def worker():
                while not job.cancelled:
                    try:
                        task = queue.get_nowait()
                    except asyncio.QueueEmpty:
                        return
                    try:
                        await process_one(task)
                    finally:
                        queue.task_done()

            workers = [asyncio.create_task(worker()) for _ in range(worker_count)]
            await asyncio.gather(*workers)

        job.status = "cancelled" if job.cancelled else "completed"
        async with csv_write_lock:
            await asyncio.to_thread(_write_csv, Path(job.csv_path), planned_csv_rows)
        job.broadcast(job.status, _job_summary(job))

    except Exception as exc:
        job.status = "error"
        job.error_message = str(exc)
        job.broadcast("error", {"message": str(exc), "summary": _job_summary(job)})


def _job_summary(job: DownloadJob) -> dict[str, Any]:
    return {
        "job_id": job.job_id,
        "status": job.status,
        "total": job.total,
        "completed": job.completed,
        "failed": job.failed,
        "skipped": job.skipped,
        "output_dir": job.output_dir,
        "csv_path": job.csv_path,
        "error_message": job.error_message,
    }