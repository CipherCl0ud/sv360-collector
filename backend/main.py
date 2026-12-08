import asyncio
import json
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel, Field

from downloader import (
    JOBS,
    ScanSession,
    _job_summary,
    rename_scan_street,
    scan_batch_urls,
    scan_geojson_area,
    start_download_job,
)

app = FastAPI(title="SV360 Collector API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class ScanUrlsRequest(BaseModel):
    raw_text: str
    official_only: bool = False


class RenameStreetRequest(BaseModel):
    old_slug: str
    new_name: str


class StartDownloadRequest(BaseModel):
    scan_id: str
    output_dir: str
    selected_streets: list[str] | None = None
    zoom: int = Field(default=3, ge=1, le=5)
    min_spacing_m: float = Field(default=0.0, ge=0.0)
    min_year: int | None = None
    concurrency: int = Field(default=8, ge=1, le=20)


def _scan_payload(session: ScanSession) -> dict[str, Any]:
    return {
        "scan_id": session.scan_id,
        "total": len(session.panos_meta),
        "geojson": session.geojson,
        "panos": session.panos_meta,
        "streets": session.streets,
    }


def _parse_bool(val: str) -> bool:
    return str(val).strip().lower() in ("true", "1", "yes", "on")


@app.get("/api/health")
async def api_health():
    return {"status": "ok"}


@app.post("/api/scan/geojson")
async def api_scan_geojson(
    file: UploadFile = File(...),
    official_only: str = Form("true"),
):
    raw_bytes = await file.read()
    try:
        geojson_data = json.loads(raw_bytes.decode("utf-8-sig"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid GeoJSON file: {exc}")

    try:
        session = await scan_geojson_area(
            geojson_data, official_only=_parse_bool(official_only)
        )
        return _scan_payload(session)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Scan failed: {exc}")


@app.post("/api/scan/geojson/stream")
async def api_scan_geojson_stream(
    file: UploadFile = File(...),
    official_only: str = Form("true"),
):
    raw_bytes = await file.read()
    try:
        geojson_data = json.loads(raw_bytes.decode("utf-8-sig"))
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid GeoJSON file: {exc}")

    official = _parse_bool(official_only)
    queue: asyncio.Queue[str | None] = asyncio.Queue()

    async def progress_cb(payload: dict[str, Any]):
        await queue.put(json.dumps({"type": "progress", "data": payload}) + "\n")

    async def producer():
        try:
            session = await scan_geojson_area(
                geojson_data,
                official_only=official,
                progress_cb=progress_cb,
            )
            await queue.put(
                json.dumps({"type": "result", "data": _scan_payload(session)}) + "\n"
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await queue.put(
                json.dumps({"type": "error", "message": str(exc)}) + "\n"
            )
        finally:
            await queue.put(None)

    task = asyncio.create_task(producer())

    async def event_stream():
        try:
            while True:
                line = await queue.get()
                if line is None:
                    break
                yield line
        finally:
            if not task.done():
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass

    return StreamingResponse(
        event_stream(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@app.post("/api/scan/urls")
async def api_scan_urls(req: ScanUrlsRequest):
    try:
        session = await scan_batch_urls(
            req.raw_text, official_only=req.official_only
        )
        return _scan_payload(session)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"URL scan failed: {exc}")


@app.post("/api/scan/{scan_id}/rename")
async def api_rename_street(scan_id: str, req: RenameStreetRequest):
    try:
        return rename_scan_street(scan_id, req.old_slug, req.new_name)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/jobs/start")
async def api_start_job(req: StartDownloadRequest):
    output_dir = req.output_dir.strip()
    if not output_dir:
        raise HTTPException(status_code=400, detail="Base output folder is required.")

    try:
        job = start_download_job(
            scan_id=req.scan_id,
            output_dir=output_dir,
            selected_streets=req.selected_streets,
            zoom=req.zoom,
            min_spacing_m=req.min_spacing_m,
            min_year=req.min_year,
            concurrency=req.concurrency,
        )
        return _job_summary(job)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Failed to start job: {exc}")


@app.post("/api/jobs/{job_id}/cancel")
async def api_cancel_job(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Download job not found.")
    job.cancelled = True
    return _job_summary(job)


@app.get("/api/jobs/{job_id}/events")
async def api_job_events(job_id: str, request: Request):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Download job not found.")

    subscriber_queue: asyncio.Queue = asyncio.Queue()
    job.subscribers.append(subscriber_queue)

    async def sse_stream():
        try:
            init_payload = {
                "summary": _job_summary(job),
                "items": list(job.items),
            }
            yield f"event: init\ndata: {json.dumps(init_payload)}\n\n"

            if job.status in ("completed", "cancelled", "error"):
                yield f"event: {job.status}\ndata: {json.dumps(_job_summary(job))}\n\n"
                return

            while True:
                if await request.is_disconnected():
                    break
                try:
                    msg = await asyncio.wait_for(
                        subscriber_queue.get(), timeout=15.0
                    )
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
                    continue

                evt_type = msg["type"]
                evt_data = json.dumps(msg["data"])
                yield f"event: {evt_type}\ndata: {evt_data}\n\n"

                if evt_type in ("completed", "cancelled", "error"):
                    break
        finally:
            if subscriber_queue in job.subscribers:
                job.subscribers.remove(subscriber_queue)

    return StreamingResponse(
        sse_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/jobs/{job_id}/csv")
async def api_job_csv(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Download job not found.")
    csv_path = Path(job.csv_path)
    if not csv_path.is_file():
        raise HTTPException(status_code=404, detail="CSV file not created yet.")
    return FileResponse(
        path=str(csv_path),
        media_type="text/csv",
        filename=csv_path.name,
    )


@app.get("/api/jobs/{job_id}/image")
async def api_job_image(job_id: str, path: str = Query(...)):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Download job not found.")

    resolved = Path(path).resolve()
    if str(resolved) not in job.allowed_paths:
        raise HTTPException(status_code=403, detail="Access denied for image path.")
    if not resolved.is_file():
        raise HTTPException(status_code=404, detail="Image file not found on disk.")

    return FileResponse(path=str(resolved), media_type="image/jpeg")