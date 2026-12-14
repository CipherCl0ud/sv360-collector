# SV360 Collector

Full-stack geospatial studio for discovering, previewing, and batch-exporting 360° Google Street View panoramas alongside a `geojson.io`-style drawing workspace and district-scale OpenStreetMap (OSM) vector extractor.

Built with **FastAPI**, **React + Vite**, **Leaflet (Canvas)**, **Leaflet-Geoman**, **Shapely**, and **Pannellum**.

---

## Features

### 1. 360° Collector (`/`)
* **Flexible Coverage Input:** Scan panoramas inside any uploaded `.geojson` boundary (Polygon, MultiPolygon, LineString), directly from a drawn shape in Draw Studio, or from a batch list of Google Maps URLs / Panorama IDs.
* **Road Grouping & Inline Renaming:** Automatically groups discovered panoramas by street name with search, bulk select/clear, and inline double-click street renaming.
* **Configurable Batch Exporter:** Choose output resolution from **1K (Zoom 1)** up to **16K (Zoom 5)**, minimum spacing in meters, minimum capture year, official-coverage-only filtering, and parallel download concurrency (1–20 workers).
* **Live Streaming & Resume:** Real-time SSE progress bar with speed (img/s), ETA, cancel support, automatic resume/skip for existing files, and structured CSV metadata export.
* **Interactive 360° Inspector:** Click any saved table row or map marker to inspect metadata, copy paths/coordinates, and open the interactive Pannellum 360° sphere viewer (with keyboard arrow navigation).

### 2. Draw Studio (`/draw`)
* **`geojson.io`-Style 3-Pane Workspace:** Top drawing toolbar (**Select**, **Point**, **LineString**, **Polygon**, **Rectangle**, **Edit Vertices**, **Move**, **Cut**, **Eraser**), searchable left **Features** list (click to zoom, hide/unhide, delete), and a right **JSON / Table** inspector.
* **High-Performance Canvas Rendering:** Uses Leaflet's shared HTML5 Canvas renderer (`preferCanvas: true`), lazy single-layer Geoman vertex editing, and automatic Fast Mode for large datasets (500+ features) to keep pan/zoom responsive.
* **Editable Attribute Table & Live JSON:** Edit properties inline, add custom metadata columns across features, paste/apply raw GeoJSON, and import/export `.geojson` files.
* **One-Click Pipeline Handoff:** Send drawn geometries directly to **Detect 360° Data** or **Extract OSM Vectors** while preserving workspace state across tab switches.
* **Basemap Switcher:** Instant toggle between **OSM**, **Dark**, and **Satellite** imagery.

### 3. Vector Studio (`/vectors`)
* **Panorama GeoJSON Export:** Export scanned or downloaded panoramas as RFC 7946 `.geojson` containing `Point` features (heading, capture date, elevation, file path) and chained street `LineString` / `MultiLineString` corridors.
* **District-Scale OSM Vector Extractor:** Pull **Roads** (`highway`), **Buildings** (`building`), **Parks & Water** (`leisure`/`natural`/`landuse`), and **POIs & Transit** (`amenity`/`public_transport`/`railway`) clipped cleanly to your scan, drawn, or uploaded boundary via Shapely.
* **Dual Extraction Engines:**
  * **Live Tiled (Online):** Adaptive quadtree tiling over OpenStreetMap's `/api/0.6/map.json` API (automatically subdivides dense >50k-node urban cells into quadrants), with Overpass API mirror failover, in-memory tile caching, and streamed NDJSON progress + cancel.
  * **Local `.osm.pbf` Turbo Mode (Offline):** Streams regional [Geofabrik](https://download.geofabrik.de/) `.osm.pbf` files locally via C++ `libosmium` (`pyosmium`) to extract entire districts or metro areas in seconds with zero API rate limits.
* **Full-Detail Export & Instant Layer Toggles:** Writes full `.geojson` exports to disk on the backend for lag-free downloads, renders each OSM category into its own Canvas layer group for instant click-to-hide/unhide, supports **OSM / Dark / Satellite** basemaps, and displays feature tags on click.

---

## Project Structure

```text
sv360-collector/
├── backend/
│   ├── main.py              # FastAPI routes, SSE & NDJSON streams, file exports
│   ├── downloader.py        # Street View scanner, street grouping, batch downloader
│   ├── geo_utils.py         # GeoJSON normalization, chaining, spacing thinning
│   ├── vector_utils.py      # Adaptive quadtree OSM fetcher, pyosmium PBF engine, GeoJSON builder
│   └── requirements.txt
└── frontend/
    ├── package.json
    └── src/
        ├── App.jsx                   # Multipage shell (keeps tabs mounted to preserve state)
        ├── index.css                 # Dark obsidian theme, aurora backdrop, Leaflet/Geoman styles
        ├── components/
        │   ├── MapPreview.jsx        # Collector interactive map
        │   └── PanoModal.jsx         # Pannellum 360° viewer modal
        └── pages/
            ├── CollectorPage.jsx     # 360° Collector (/)
            ├── DrawStudioPage.jsx    # geojson.io-style Draw Studio (/draw)
            └── VectorStudioPage.jsx  # Panorama & OSM Vector Studio (/vectors)
```

---

## Quick Start

### Prerequisites
* **Python 3.10+**
* **Node.js 18+**

### 1. Backend Setup
```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt

# Optional: enable Local .osm.pbf Turbo Mode for mega-districts/states
pip install osmium

uvicorn main:app --reload --port 8000
```

### 2. Frontend Setup
```powershell
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173` in your browser.

---

## Using Local `.osm.pbf` Turbo Mode (Optional)

For full districts, cities, or states (500+ km²) with zero online throttling:
1. Install `osmium` in the backend virtual environment (`pip install osmium`).
2. Download your region's `.osm.pbf` snapshot once from [download.geofabrik.de](https://download.geofabrik.de/).
3. In **Vector Studio**, switch the extractor from **Live Tiled** to **Local `.osm.pbf`**, paste the local file path (saved automatically in browser storage), select your layers, and click **Pull OSM Vectors**.

---

## Key API Endpoints

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/scan/geojson/stream` | Stream 360° discovery progress for an uploaded `.geojson` file |
| `POST` | `/api/scan/geojson-raw/stream` | Stream 360° discovery from a drawn GeoJSON payload |
| `POST` | `/api/scan/urls` | Resolve Street View URLs / Panorama IDs |
| `POST` | `/api/scan/{scan_id}/rename` | Rename a street group in an active scan session |
| `GET` | `/api/scan/{scan_id}/geojson` | Build/download panorama Points + street LineStrings `.geojson` |
| `POST` | `/api/vectors/osm/stream` | Stream tiled online or local `.osm.pbf` OSM vector extraction |
| `GET` | `/api/vectors/export/{extract_id}` | Download full-detail extracted OSM `.geojson` from disk |
| `POST` | `/api/jobs/start` | Start a concurrent 360° panorama batch download job |
| `GET` | `/api/jobs/{job_id}/events` | SSE live stream of completed/failed panorama items |
| `GET` | `/api/jobs/{job_id}/csv` | Download batch metadata CSV |