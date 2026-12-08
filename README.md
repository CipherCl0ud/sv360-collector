# SV360 Collector
 
A full-stack local web application for scanning, spatially organizing, previewing, and batch-downloading **360° Google Street View equirectangular panoramas** with automated **area-first road naming** and **CSV metadata export**.
 
Built with **FastAPI**, **Shapely**, **SciPy**, and **streetlevel** on the backend, paired with **React**, **Vite**, **Tailwind CSS**, **Leaflet (Canvas)**, **Pannellum**, and **Motion** on the frontend.
 
---
 
## Features
 
### Coverage Scanning & Spatial Resolution
 
- **Dual Input Modes:**
  - **Area (`.geojson`):** Supports `Polygon`, `MultiPolygon`, `LineString`, `MultiLineString`, `Point`, `MultiPoint`, and `GeometryCollection`. Automatically detects/reprojects CRS to `EPSG:4326` (WGS84), sanitizes malformed geometries, and buffers line/point corridors by 35 m.
  - **Batch URLs / IDs:** Paste Google Maps Street View URLs (`!1s<id>` / `panoid=<id>`) or raw Panorama IDs.
- **Official Coverage Filter:** Optionally excludes third-party user photospheres to keep official Google road imagery only.
- **Area-First Road & Locality Naming:**
  - Single-query Overpass API engine (with mirror failover and automatic centroid fallback) matches panoramas to physical OSM roads and true locality/sector polygons.
  - Combines macro locality + micro sector/block + road name (e.g., `Dwarka Sector-4 Desh Bandhu Gupta Marg`, `Dwarka Sector-12 Central Rd`, `Janakpuri C2 Service Rd`).
  - Prioritizes descriptive road and flyover names (e.g., *Punjabi Bagh Club Flyover*) over bare highway route codes (`AH1`, `NH 44`, `SH 15A`).
  - Filters out generic administrative/tehsil fallbacks and falls back cleanly through OSM `cKDTree`, Photon, Nominatim, and local spatial snapping.
- **Live Streaming Scan Progress:** Streams real-time NDJSON progress across tile discovery, metadata retrieval (panos/sec + ETA), and OSM road/area matching, with mid-scan cancellation.
 
### Street Management & Batch Exporting
 
- **Inline Street Renaming & Merging:** Double-click any scanned street (or click its edit icon) to rename it before exporting. Renaming two streets to the same name automatically merges their panorama lists and updates map tooltips, folder slugs, filenames, and CSV output.
- **High-Speed Concurrent Downloader:** Async worker pool (`1–20` concurrent workers) with automatic resume (skips existing non-empty JPEGs).
- **Resolution & Filtering Controls:**
  - **360° Resolution (Zoom 1–5):** From `1K (1024×512)` up to `16K (16384×8192)`.
  - **Min Spacing (m):** Orders panoramas sequentially along each street and thins frames closer than the chosen ground distance.
  - **Min Year:** Filters out imagery captured before a target year.
- **Atomic Batched CSV Export:** Writes `streetview_metadata.csv` (UTF-8 with BOM) via atomic temp-file replacement every 200 images / 20 seconds and on job completion, preventing file corruption or slowdowns on 50k+ image exports.
 
### Interactive Map, 360° Viewer & UI
 
- **High-Performance Leaflet Canvas Map:** Renders tens of thousands of points smoothly on HTML5 Canvas with incremental live marker updates (`Queued` → `Saved` → `Selected`) that never interrupt zooming or panning while downloads run.
- **Expandable Fullscreen Map & Basemaps:** One-click fullscreen expand (`Esc` to collapse) with a floating live download progress pill, fit-to-bounds button, and zero-API-key **OSM**, **Dark**, and **Satellite (Esri)** basemaps.
- **Interactive 360° Sphere Viewer:** Portal-rendered Pannellum WebGL modal with true compass north alignment, custom high-contrast zoom/reset controls, fullscreen toggle, keyboard navigation (`←` / `→` to step panoramas, `Esc` to close), and direct Google Maps Street View links.
- **Modern Animated Workspace:** Dark obsidian theme with a drifting emerald ambient gradient (which intensifies during active scans/downloads), frosted glass panels, Motion spring transitions, persisted local settings, searchable street/batch tables, and `↑` / `↓` inspector navigation.
 
---
 
## Project Structure
 
```text
sv360-collector/
├── backend/
│   ├── main.py             # FastAPI routes, NDJSON scan stream, SSE job stream, file/CSV serving
│   ├── downloader.py       # Async scan/download orchestrator, street renaming, atomic CSV writer
│   ├── geo_utils.py        # GeoJSON parsing, tile math, Overpass/STRtree/cKDTree spatial naming
│   └── requirements.txt    # Python backend dependencies
├── frontend/
│   ├── index.html          # App entry (includes Pannellum viewer scripts)
│   ├── package.json        # Node dependencies & Vite scripts
│   ├── vite.config.js      # Vite config & /api proxy to localhost:8000
│   └── src/
│       ├── main.jsx
│       ├── index.css       # Obsidian theme, aurora backdrop, Leaflet & Pannellum overrides
│       ├── App.jsx         # Main workspace, scan/rename/export controls, table & inspector
│       └── components/
│           ├── MapPreview.jsx  # Canvas Leaflet map, basemap switcher, expand & incremental updates
│           └── PanoModal.jsx   # Portal 360° Pannellum modal with custom zoom & keyboard nav
└── README.md
```
 
---
 
## Prerequisites
 
- Python 3.11+ (tested on Python 3.12)
- Node.js 20+ and npm
- Active internet connection (for Google Street View tiles/panoramas and Overpass/OSM road & locality lookup)
 
---
 
## Setup & Installation
 
### 1. Backend Setup
 
```powershell
cd backend
 
# Create and activate a virtual environment
python -m venv .venv
.\.venv\Scripts\Activate.ps1
 
# Install Python dependencies
pip install -r requirements.txt
```
 
> On macOS/Linux, activate the environment with `source .venv/bin/activate`.
 
### 2. Frontend Setup
 
```powershell
cd frontend
npm install
```
 
If setting up fresh without a `package-lock.json`, ensure core frontend packages are installed:
 
```powershell
npm install react react-dom leaflet lucide-react motion
```
 
---
 
## Running the App
 
Start both servers in separate terminals.
 
**Terminal 1 — Backend API (port 8000):**
 
```powershell
cd backend
.\.venv\Scripts\Activate.ps1
python -m uvicorn main:app --reload --port 8000
```
 
**Terminal 2 — Frontend Dev Server (port 5173):**
 
```powershell
cd frontend
npm run dev
```
 
Open <http://localhost:5173> in your browser.
 
---
 
## Usage Workflow
 
### 1. Scan Panoramas (Coverage Source)
 
1. Upload or drag-and-drop a `.geojson` file (Polygon or LineString), or switch to **Batch URLs / IDs** and paste Street View links/IDs.
2. Toggle official Google road coverage filtering as needed and click **1. Scan Panoramas**.
3. Review detected streets, filter/select which corridors to export, and double-click or click the pencil icon on any street to rename or merge it.
 
### 2. Export Configuration
 
1. Set **Base Output Folder** (reusing an existing folder resumes and skips already-downloaded images).
2. Pick **360° Resolution** (Zoom 1–Zoom 5), **Spacing (m)**, optional **Min Year**, and **Concurrency** (1–20).
 
### 3. Download Panos + CSV
 
1. Click **3. Download** to stream images and metadata live.
2. Zoom/expand the map while downloading, click any green dot or table row to inspect metadata, and click the preview thumbnail to launch the interactive 360° viewer.
 
---
 
## Output Format
 
Each export creates per-street subfolders and a master CSV inside the chosen Base Output Folder:
 
```text
<Base Output Folder>/
├── streetview_metadata.csv
├── dwarka_sector-4_rd/
│   ├── dwarka_sector-4_rd_01.jpg
│   └── dwarka_sector-4_rd_02.jpg
└── punjabi_bagh_club_flyover/
    └── punjabi_bagh_club_flyover_01.jpg
```
 
### CSV Schema (`streetview_metadata.csv`)
 
| Column | Description |
| --- | --- |
| `Image_Name` | Filename (e.g., `dwarka_sector-4_rd_01.jpg`) |
| `Panorama_Id` | Google Street View Panorama ID |
| `GeoLocation` | Formatted coordinates (`lat, lon`) |
| `GeoLocation_Latitude` | Latitude (WGS84, 6 decimal places) |
| `GeoLocation_Longitude` | Longitude (WGS84, 6 decimal places) |
| `Compass_N` | Camera north heading in degrees (e.g., `309°`) |
| `Image_Path` | Full local file path to the saved JPEG |
 
---
 
## API Reference
 
| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Backend health check |
| `POST` | `/api/scan/geojson` | Scan a GeoJSON file (blocking JSON response) |
| `POST` | `/api/scan/geojson/stream` | Scan a GeoJSON file with NDJSON progress streaming |
| `POST` | `/api/scan/urls` | Scan pasted Street View URLs or Panorama IDs |
| `POST` | `/api/scan/{scan_id}/rename` | Rename/merge a street within an active scan session |
| `POST` | `/api/jobs/start` | Start an async 360° batch download job |
| `POST` | `/api/jobs/{job_id}/cancel` | Cancel a running download job |
| `GET` | `/api/jobs/{job_id}/events` | SSE stream for live job progress and saved items |
| `GET` | `/api/jobs/{job_id}/csv` | Download the generated `streetview_metadata.csv` |
| `GET` | `/api/jobs/{job_id}/image` | Serve a downloaded panorama JPEG for preview |
 