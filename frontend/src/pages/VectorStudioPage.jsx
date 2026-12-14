import { useCallback, useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  Building2,
  Download,
  Eye,
  EyeOff,
  FileUp,
  HardDrive,
  Layers,
  Loader2,
  MapPin,
  Route,
  StopCircle,
  Trees,
  Wifi,
} from "lucide-react";

const BASEMAPS = {
  osm: {
    label: "OSM",
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
  },
  dark: {
    label: "Dark",
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19,
    className: "dark-osm-tiles",
  },
  satellite: {
    label: "Satellite",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles &copy; Esri",
    maxZoom: 19,
  },
};

const LAYER_META = {
  roads: { label: "Roads", color: "#38bdf8", icon: Route },
  buildings: { label: "Buildings", color: "#f59e0b", icon: Building2 },
  green_water: { label: "Parks & Water", color: "#10b981", icon: Trees },
  pois: { label: "POIs & Transit", color: "#e879f9", icon: MapPin },
};

const PBF_STORAGE_KEY = "sv360_local_pbf_path";

function downloadJsonFile(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/geo+json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function formatEta(sec) {
  if (sec === null || sec === undefined) return "";
  if (sec <= 0) return "Almost done";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `~${m}m ${s}s left` : `~${s}s left`;
}

export default function VectorStudioPage({
  isVisible = true,
  activeScan,
  activeJob,
  drawnGeojson,
  vectorBoundary,
  onSetVectorBoundary,
}) {
  const mapContainerRef = useRef(null);
  const mapRef = useRef(null);
  const tileLayerRef = useRef(null);
  const canvasRendererRef = useRef(null);
  const boundaryGroupRef = useRef(null);
  const panoGroupRef = useRef(null);
  const osmGroupsRef = useRef({});
  const pendingBoundsRef = useRef(null);
  const fileInputRef = useRef(null);
  const abortRef = useRef(null);

  const [basemap, setBasemap] = useState("dark");
  const [showBoundary, setShowBoundary] = useState(true);

  // Panorama GeoJSON options
  const [incPoints, setIncPoints] = useState(true);
  const [incLines, setIncLines] = useState(true);
  const [incBoundary, setIncBoundary] = useState(true);
  const [onlyDownloaded, setOnlyDownloaded] = useState(false);
  const [panoExportData, setPanoExportData] = useState(null);
  const [panoLoading, setPanoLoading] = useState(false);

  // OSM Vector extraction + live layer visibility
  const [sourceMode, setSourceMode] = useState("auto"); // auto | drawn | scan
  const [extractEngine, setExtractEngine] = useState("online"); // online | pbf
  const [pbfPath, setPbfPath] = useState(
    () => localStorage.getItem(PBF_STORAGE_KEY) || ""
  );
  const [selectedLayers, setSelectedLayers] = useState(["roads", "buildings"]);
  const [visibleLayers, setVisibleLayers] = useState({
    roads: true,
    buildings: true,
    green_water: true,
    pois: true,
  });
  const [clipToBoundary, setClipToBoundary] = useState(true);
  const [osmResult, setOsmResult] = useState(null);
  const [osmLoading, setOsmLoading] = useState(false);
  const [osmProgress, setOsmProgress] = useState(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [selectedProps, setSelectedProps] = useState(null);

  const hasDrawn = Boolean(drawnGeojson?.features?.length);
  const hasScanBoundary = Boolean(activeScan?.geojson);

  const effectiveBoundary =
    sourceMode === "scan"
      ? activeScan?.geojson || null
      : sourceMode === "drawn"
      ? hasDrawn
        ? drawnGeojson
        : null
      : vectorBoundary ||
        (hasDrawn ? drawnGeojson : null) ||
        activeScan?.geojson ||
        null;

  useEffect(() => {
    localStorage.setItem(PBF_STORAGE_KEY, pbfPath);
  }, [pbfPath]);

  const fitBoundsSafe = useCallback((bounds) => {
    if (!bounds || !bounds.isValid()) return;
    const map = mapRef.current;
    if (!map) return;
    const size = map.getSize();
    if (size.x > 0 && size.y > 0) {
      map.fitBounds(bounds, { padding: [32, 32], maxZoom: 17 });
      pendingBoundsRef.current = null;
    } else {
      pendingBoundsRef.current = bounds;
    }
  }, []);

  // Init preview map once with shared Canvas renderer + per-layer groups
  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;

    const map = L.map(mapContainerRef.current, {
      center: [28.5823, 77.05],
      zoom: 13,
      preferCanvas: true,
    });

    canvasRendererRef.current = L.canvas({ padding: 0.5 });

    const cfg = BASEMAPS.dark;
    tileLayerRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: cfg.maxZoom,
      className: cfg.className || "",
    }).addTo(map);

    boundaryGroupRef.current = L.featureGroup().addTo(map);
    panoGroupRef.current = L.featureGroup().addTo(map);

    const groups = {};
    Object.keys(LAYER_META).forEach((key) => {
      groups[key] = L.featureGroup().addTo(map);
    });
    osmGroupsRef.current = groups;
    mapRef.current = map;

    const ro = new ResizeObserver(() => map.invalidateSize({ animate: false }));
    ro.observe(mapContainerRef.current);

    return () => {
      ro.disconnect();
      if (abortRef.current) abortRef.current.abort();
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Re-measure & apply deferred fitBounds when Vector Studio becomes visible
  useEffect(() => {
    if (!isVisible || !mapRef.current) return;
    requestAnimationFrame(() => {
      const map = mapRef.current;
      if (!map) return;
      map.invalidateSize({ animate: false });
      if (pendingBoundsRef.current?.isValid()) {
        map.fitBounds(pendingBoundsRef.current, { padding: [32, 32], maxZoom: 17 });
        pendingBoundsRef.current = null;
      }
    });
  }, [isVisible]);

  // Switch basemap (OSM / Dark / Satellite)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (tileLayerRef.current) map.removeLayer(tileLayerRef.current);
    const cfg = BASEMAPS[basemap] || BASEMAPS.dark;
    tileLayerRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: cfg.maxZoom,
      className: cfg.className || "",
    }).addTo(map);
    tileLayerRef.current.bringToBack();
  }, [basemap]);

  // Render boundary outline whenever effectiveBoundary changes
  useEffect(() => {
    const group = boundaryGroupRef.current;
    if (!group || !mapRef.current) return;
    group.clearLayers();
    if (!effectiveBoundary) return;

    L.geoJSON(effectiveBoundary, {
      renderer: canvasRendererRef.current,
      style: {
        color: "#34d399",
        weight: 2.5,
        dashArray: "6 4",
        fillColor: "#10b981",
        fillOpacity: 0.08,
      },
      pointToLayer: (_f, latlng) =>
        L.circleMarker(latlng, {
          renderer: canvasRendererRef.current,
          radius: 6,
          color: "#34d399",
          weight: 2,
          fillColor: "#10b981",
          fillOpacity: 0.4,
        }),
    }).addTo(group);

    if (!osmResult && !panoExportData) {
      fitBoundsSafe(group.getBounds());
    }
  }, [effectiveBoundary, osmResult, panoExportData, fitBoundsSafe]);

  // Toggle boundary visibility on map
  useEffect(() => {
    const map = mapRef.current;
    const group = boundaryGroupRef.current;
    if (!map || !group) return;
    if (showBoundary && !map.hasLayer(group)) map.addLayer(group);
    if (!showBoundary && map.hasLayer(group)) map.removeLayer(group);
  }, [showBoundary]);

  // Render OSM features into separate layer groups for instant hide/unhide
  useEffect(() => {
    const map = mapRef.current;
    const groups = osmGroupsRef.current;
    if (!map || !groups.roads) return;

    Object.values(groups).forEach((g) => g.clearLayers());
    if (!osmResult?.geojson?.features?.length) return;

    const buckets = { roads: [], buildings: [], green_water: [], pois: [] };
    for (const feat of osmResult.geojson.features) {
      const k = feat.properties?.layer;
      if (k && buckets[k]) buckets[k].push(feat);
    }

    const renderer = canvasRendererRef.current;
    const allBounds = L.latLngBounds([]);

    // Draw order: parks -> buildings -> roads -> pois
    for (const key of ["green_water", "buildings", "roads", "pois"]) {
      const feats = buckets[key];
      if (!feats.length) continue;
      const meta = LAYER_META[key];

      const layer = L.geoJSON(
        { type: "FeatureCollection", features: feats },
        {
          renderer,
          style: () => ({
            color: meta.color,
            weight: key === "roads" ? 1.8 : 1,
            fillColor: meta.color,
            fillOpacity: key === "buildings" ? 0.38 : 0.24,
          }),
          pointToLayer: (_f, latlng) =>
            L.circleMarker(latlng, {
              renderer,
              radius: 4,
              color: "#090d14",
              weight: 1,
              fillColor: meta.color,
              fillOpacity: 0.92,
            }),
          onEachFeature: (feature, lyr) => {
            lyr.on("click", () => setSelectedProps(feature.properties || {}));
          },
        }
      );
      layer.addTo(groups[key]);
      const b = layer.getBounds();
      if (b.isValid()) allBounds.extend(b);
    }

    if (allBounds.isValid()) fitBoundsSafe(allBounds);
  }, [osmResult, fitBoundsSafe]);

  // Instant hide / unhide when visibleLayers toggles (zero re-render lag)
  useEffect(() => {
    const map = mapRef.current;
    const groups = osmGroupsRef.current;
    if (!map) return;

    Object.entries(groups).forEach(([key, group]) => {
      const shouldShow = Boolean(visibleLayers[key]);
      if (shouldShow && !map.hasLayer(group)) {
        map.addLayer(group);
      } else if (!shouldShow && map.hasLayer(group)) {
        map.removeLayer(group);
      }
    });
  }, [visibleLayers]);

  // Render Panorama GeoJSON preview
  useEffect(() => {
    const group = panoGroupRef.current;
    if (!group || !mapRef.current) return;
    group.clearLayers();
    if (!panoExportData?.geojson?.features?.length) return;

    const renderer = canvasRendererRef.current;
    L.geoJSON(panoExportData.geojson, {
      renderer,
      style: (feature) => {
        const p = feature.properties || {};
        if (p.feature_type === "scan_boundary") {
          return { color: "#34d399", weight: 2, dashArray: "6 4", fillOpacity: 0.06 };
        }
        return { color: "#38bdf8", weight: 3, opacity: 0.9 };
      },
      pointToLayer: (feature, latlng) => {
        const p = feature.properties || {};
        return L.circleMarker(latlng, {
          renderer,
          radius: 4.5,
          color: "#090d14",
          weight: 1,
          fillColor: p.downloaded ? "#10b981" : "#38bdf8",
          fillOpacity: 0.92,
        });
      },
      onEachFeature: (feature, lyr) => {
        lyr.on("click", () => setSelectedProps(feature.properties || {}));
      },
    }).addTo(group);

    fitBoundsSafe(group.getBounds());
  }, [panoExportData, fitBoundsSafe]);

  const handleBuildPanoGeojson = async (triggerDownload = false) => {
    if (!activeScan?.scan_id) return;
    setErrorMsg("");
    setPanoLoading(true);
    try {
      const params = new URLSearchParams({
        points: String(incPoints),
        lines: String(incLines),
        boundary: String(incBoundary),
        only_downloaded: String(onlyDownloaded),
      });
      if (activeJob?.job_id) params.set("job_id", activeJob.job_id);
      const res = await fetch(`/api/scan/${activeScan.scan_id}/geojson?${params}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Failed to build panorama GeoJSON");
      setOsmResult(null);
      setPanoExportData(data);
      if (triggerDownload) {
        downloadJsonFile(data.geojson, `sv360_panos_${activeScan.scan_id}.geojson`);
      }
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setPanoLoading(false);
    }
  };

  const handleCancelExtract = () => {
    if (abortRef.current) abortRef.current.abort();
  };

  const handleExtractOsm = async () => {
    if (!effectiveBoundary) {
      setErrorMsg(
        "Draw a polygon in Draw Studio, run a scan, or upload a .geojson boundary first."
      );
      return;
    }
    if (extractEngine === "pbf" && !pbfPath.trim()) {
      setErrorMsg("Enter the full path to your local .osm.pbf file.");
      return;
    }

    setErrorMsg("");
    setOsmLoading(true);
    setOsmProgress({ label: "Starting vector extraction...", percent: 2 });

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const res = await fetch("/api/vectors/osm/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          geojson: effectiveBoundary,
          layers: selectedLayers,
          clip_to_boundary: clipToBoundary,
          pbf_path: extractEngine === "pbf" ? pbfPath.trim() : null,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.detail || `Extraction failed (HTTP ${res.status})`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finalResult = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.type === "progress") {
            setOsmProgress(msg.data);
          } else if (msg.type === "result") {
            finalResult = msg.data;
          } else if (msg.type === "error") {
            throw new Error(msg.message || "Extraction failed");
          }
        }
      }

      if (buffer.trim()) {
        const msg = JSON.parse(buffer);
        if (msg.type === "result") finalResult = msg.data;
        if (msg.type === "error") throw new Error(msg.message || "Extraction failed");
      }

      if (!finalResult) throw new Error("Extraction ended without results.");
      setPanoExportData(null);
      setVisibleLayers({
        roads: true,
        buildings: true,
        green_water: true,
        pois: true,
      });
      setOsmResult(finalResult);
    } catch (err) {
      if (err.name === "AbortError") {
        setErrorMsg("Vector extraction cancelled.");
      } else {
        setErrorMsg(err.message);
      }
    } finally {
      abortRef.current = null;
      setOsmLoading(false);
      setOsmProgress(null);
    }
  };

  const handleDownloadFullOsm = () => {
    if (!osmResult?.extract_id) return;
    window.location.href = `/api/vectors/export/${osmResult.extract_id}`;
  };

  // Clicking a category hides/unhides it immediately if already loaded, or toggles it for extraction if not loaded yet
  const handleLayerButtonClick = (key) => {
    const loadedCount = osmResult?.counts?.[key] || 0;
    if (loadedCount > 0) {
      setVisibleLayers((prev) => ({ ...prev, [key]: !prev[key] }));
    } else {
      setSelectedLayers((prev) =>
        prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
      );
    }
  };

  const handleToggleExtractCheckbox = (e, key) => {
    e.stopPropagation();
    setSelectedLayers((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const handleUploadBoundary = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      setOsmResult(null);
      setPanoExportData(null);
      onSetVectorBoundary(parsed);
      setSourceMode("auto");
      setErrorMsg("");
    } catch (err) {
      setErrorMsg(`Invalid GeoJSON file: ${err.message}`);
    }
    e.target.value = "";
  };

  return (
    <div className="flex-1 min-h-0 h-[calc(100vh-56px)] grid grid-cols-1 lg:grid-cols-12 gap-4 p-4 max-w-[1800px] w-full mx-auto">
      {/* Left Controls Column */}
      <div className="lg:col-span-4 flex flex-col gap-4 overflow-y-auto pr-1">
        {errorMsg && (
          <div className="p-3 rounded-xl bg-rose-950/60 border border-rose-500/40 text-xs text-rose-200 break-words">
            {errorMsg}
          </div>
        )}

        {/* Card 1: Panorama GeoJSON Export */}
        <div className="panel-glass rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Route className="w-4 h-4 text-sky-400" />
              Panorama GeoJSON Export
            </h2>
            <span className="text-[11px] font-mono text-slate-400">
              {activeScan ? `${activeScan.total} panos` : "No active scan"}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 text-xs text-slate-300">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={incPoints}
                onChange={(e) => setIncPoints(e.target.checked)}
                className="accent-sky-400"
              />
              Pano Points
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={incLines}
                onChange={(e) => setIncLines(e.target.checked)}
                className="accent-sky-400"
              />
              Street LineStrings
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={incBoundary}
                onChange={(e) => setIncBoundary(e.target.checked)}
                className="accent-sky-400"
              />
              Scan Boundary
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={onlyDownloaded}
                disabled={!activeJob}
                onChange={(e) => setOnlyDownloaded(e.target.checked)}
                className="accent-emerald-400"
              />
              Saved Only
            </label>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={!activeScan || panoLoading}
              onClick={() => handleBuildPanoGeojson(false)}
              className="btn-scan py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
            >
              {panoLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Layers className="w-3.5 h-3.5" />
              )}
              Preview
            </button>
            <button
              type="button"
              disabled={!activeScan || panoLoading}
              onClick={() => handleBuildPanoGeojson(true)}
              className="btn-download py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Download .geojson
            </button>
          </div>

          {panoExportData && (
            <div className="text-[11px] text-slate-300 bg-[#08101a] border border-[#1a293a] rounded-xl px-3 py-2 flex justify-between">
              <span>
                Points: <strong>{panoExportData.counts.points}</strong>
              </span>
              <span>
                Street Lines: <strong>{panoExportData.counts.lines}</strong>
              </span>
            </div>
          )}
        </div>

        {/* Card 2: District-Scale OSM Vector Extractor */}
        <div className="panel-glass rounded-2xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-100 flex items-center gap-2">
              <Building2 className="w-4 h-4 text-emerald-400" />
              OSM Vector Extractor
            </h2>
            <input
              ref={fileInputRef}
              type="file"
              accept=".geojson,.json"
              onChange={handleUploadBoundary}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="px-2.5 py-1 rounded-lg text-[11px] bg-[#101824] border border-[#243247] text-slate-200 hover:border-emerald-500/60 flex items-center gap-1 cursor-pointer"
            >
              <FileUp className="w-3 h-3" /> Upload Area
            </button>
          </div>

          {/* Engine Selector: Online Tiled vs Local .osm.pbf Turbo */}
          <div className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-[#070d15] border border-[#1c2838]">
            <button
              type="button"
              onClick={() => setExtractEngine("online")}
              className={`py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                extractEngine === "online"
                  ? "bg-[#0a2d22] text-emerald-300 border border-[#1a6b51]"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Wifi className="w-3.5 h-3.5" /> Live Tiled
            </button>
            <button
              type="button"
              onClick={() => setExtractEngine("pbf")}
              className={`py-1.5 px-2 rounded-lg text-[11px] font-semibold flex items-center justify-center gap-1.5 transition cursor-pointer ${
                extractEngine === "pbf"
                  ? "bg-[#092033] text-sky-300 border border-[#174e78]"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <HardDrive className="w-3.5 h-3.5" /> Local .osm.pbf
            </button>
          </div>

          {extractEngine === "pbf" && (
            <div className="space-y-1">
              <label className="text-[11px] text-slate-400 block">
                Local Geofabrik Extract Path (Full District / State in ~5s)
              </label>
              <input
                type="text"
                value={pbfPath}
                onChange={(e) => setPbfPath(e.target.value)}
                placeholder="D:\maps\northern-zone-latest.osm.pbf"
                className="w-full h-8 px-2.5 rounded-lg bg-[#05080e] border border-[#243247] focus:border-sky-500 focus:outline-none font-mono text-[11px] text-slate-200"
              />
              <p className="text-[10px] text-slate-500">
                Download once from{" "}
                <a
                  href="https://download.geofabrik.de/asia/india.html"
                  target="_blank"
                  rel="noreferrer"
                  className="text-sky-400 hover:underline"
                >
                  download.geofabrik.de
                </a>{" "}
                + run <code className="text-slate-300">pip install osmium</code>.
              </p>
            </div>
          )}

          {/* Boundary Source Selector */}
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-slate-400">
              Boundary:{" "}
              <strong
                className={
                  effectiveBoundary ? "text-emerald-300" : "text-slate-500"
                }
              >
                {effectiveBoundary ? "Loaded" : "None"}
              </strong>
            </span>
            <div className="flex items-center gap-1 bg-[#070d15] p-0.5 rounded-lg border border-[#1c2838]">
              {[
                { id: "auto", label: "Auto" },
                { id: "drawn", label: "Drawn", disabled: !hasDrawn },
                { id: "scan", label: "Scan", disabled: !hasScanBoundary },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={opt.disabled}
                  onClick={() => {
                    setOsmResult(null);
                    setSourceMode(opt.id);
                  }}
                  className={`px-2 py-0.5 rounded text-[10px] font-semibold transition cursor-pointer disabled:opacity-35 ${
                    sourceMode === opt.id
                      ? "bg-[#0a2d22] text-emerald-300 border border-[#1a6b51]"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Layer Selector + Click-to-Hide/Unhide Visibility Toggles */}
          <div className="space-y-1">
            {osmResult && (
              <div className="text-[10px] text-slate-400">
                Click any loaded layer below to hide/unhide it on the map:
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              {Object.entries(LAYER_META).map(([key, cfg]) => {
                const Icon = cfg.icon;
                const isSelected = selectedLayers.includes(key);
                const loadedCount = osmResult?.counts?.[key] || 0;
                const isLoaded = loadedCount > 0;
                const isShown = visibleLayers[key];

                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handleLayerButtonClick(key)}
                    title={
                      isLoaded
                        ? isShown
                          ? `Click to hide ${cfg.label} on map`
                          : `Click to show ${cfg.label} on map`
                        : `Include ${cfg.label} in next extraction`
                    }
                    className={`p-2 rounded-xl border text-xs font-medium flex items-center justify-between gap-1.5 transition cursor-pointer ${
                      isLoaded
                        ? isShown
                          ? "bg-[#0b231d] border-[#1f6b53] text-slate-100"
                          : "bg-[#090e16] border-[#1d2838] text-slate-500 opacity-70"
                        : isSelected
                        ? "bg-[#0b231d] border-[#1f6b53] text-slate-100"
                        : "bg-[#0a1019] border-[#1c2838] text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => handleToggleExtractCheckbox(e, key)}
                        className="accent-emerald-500 shrink-0 cursor-pointer"
                        title="Include in next Pull"
                      />
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{
                          backgroundColor: cfg.color,
                          opacity: isLoaded && !isShown ? 0.3 : 1,
                        }}
                      />
                      <Icon className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{cfg.label}</span>
                    </span>

                    {isLoaded ? (
                      <span className="flex items-center gap-1 shrink-0 text-[10px] font-mono">
                        <span>{loadedCount.toLocaleString()}</span>
                        {isShown ? (
                          <Eye className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <EyeOff className="w-3.5 h-3.5 text-slate-500" />
                        )}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={clipToBoundary}
              onChange={(e) => setClipToBoundary(e.target.checked)}
              className="accent-emerald-500"
            />
            Clip roads & polygons strictly to boundary
          </label>

          {/* Action Buttons */}
          <div className="grid grid-cols-2 gap-2">
            {osmLoading ? (
              <button
                type="button"
                onClick={handleCancelExtract}
                className="btn-danger py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <StopCircle className="w-3.5 h-3.5" />
                Cancel
              </button>
            ) : (
              <button
                type="button"
                disabled={!effectiveBoundary || selectedLayers.length === 0}
                onClick={handleExtractOsm}
                className="btn-download py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Layers className="w-3.5 h-3.5" />
                Pull OSM Vectors
              </button>
            )}
            <button
              type="button"
              disabled={!osmResult?.extract_id}
              onClick={handleDownloadFullOsm}
              className="btn-scan py-2 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              Save Full ({osmResult?.file_size_mb ?? 0} MB)
            </button>
          </div>

          {/* Live Tiling Progress Bar */}
          {osmLoading && osmProgress && (
            <div className="rounded-xl border border-[#174e78] bg-[#050910] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-200 truncate">{osmProgress.label}</span>
                <span className="text-sky-400 font-bold tabular-nums">
                  {osmProgress.percent}%
                </span>
              </div>
              <div className="h-1.5 w-full rounded-full bg-[#131c29] overflow-hidden">
                <div
                  className="progress-fill-sky progress-shimmer h-full rounded-full transition-all duration-300"
                  style={{ width: `${Math.max(3, osmProgress.percent || 0)}%` }}
                />
              </div>
              {osmProgress.eta_seconds !== undefined && (
                <div className="text-[10px] text-slate-400">
                  {formatEta(osmProgress.eta_seconds)}
                </div>
              )}
            </div>
          )}

          {osmResult && (
            <div className="space-y-1.5">
              <div className="text-[11px] bg-[#08101a] border border-[#1a293a] rounded-xl px-3 py-2 text-slate-300 flex items-center justify-between tabular-nums">
                <span>
                  Loaded: <strong className="text-white">{osmResult.total.toLocaleString()}</strong>{" "}
                  features
                </span>
                <span className="text-[10px] text-emerald-300 font-mono">
                  {osmResult.source}
                </span>
              </div>
              {osmResult.preview_truncated && (
                <p className="text-[10px] text-amber-300/90 bg-amber-950/30 border border-amber-500/30 rounded-lg px-2.5 py-1.5">
                  Map preview capped at{" "}
                  <strong>{osmResult.preview_count.toLocaleString()}</strong> of{" "}
                  <strong>{osmResult.total.toLocaleString()}</strong> features.{" "}
                  <strong>Save Full</strong> downloads all{" "}
                  {osmResult.total.toLocaleString()} features ({osmResult.file_size_mb}{" "}
                  MB).
                </p>
              )}
            </div>
          )}
        </div>

        {/* Click-to-Inspect Feature Attributes */}
        {selectedProps && (
          <div className="panel-glass rounded-2xl p-3 space-y-1.5">
            <div className="text-xs font-semibold text-emerald-300">
              Selected Feature Attributes
            </div>
            <pre className="text-[11px] font-mono text-slate-300 bg-[#05080e] rounded-lg p-2.5 overflow-x-auto max-h-48">
              {JSON.stringify(selectedProps, null, 2)}
            </pre>
          </div>
        )}
      </div>

      {/* Right: Interactive Vector Preview Map */}
      <div className="lg:col-span-8 panel-glass rounded-2xl p-2 flex flex-col min-h-[540px]">
        <div className="relative flex-1 rounded-xl overflow-hidden bg-[#06090f]">
          <div ref={mapContainerRef} className="w-full h-full" />

          {/* Top-Right Basemap Switcher + Boundary Toggle */}
          <div className="absolute top-3 right-3 z-[400] flex items-center gap-2">
            {effectiveBoundary && (
              <button
                type="button"
                onClick={() => setShowBoundary((v) => !v)}
                className={`map-glass px-2.5 py-1.5 rounded-xl text-[11px] font-semibold flex items-center gap-1.5 cursor-pointer ${
                  showBoundary ? "text-emerald-300" : "text-slate-400"
                }`}
                title="Toggle boundary outline"
              >
                {showBoundary ? (
                  <Eye className="w-3.5 h-3.5" />
                ) : (
                  <EyeOff className="w-3.5 h-3.5" />
                )}
                Boundary
              </button>
            )}

            <div className="map-glass flex items-center gap-0.5 p-1 rounded-xl">
              <Layers className="w-3.5 h-3.5 text-slate-400 mx-1.5" />
              {Object.entries(BASEMAPS).map(([key, cfg]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setBasemap(key)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                    basemap === key
                      ? "bg-[#0a2d22] border border-[#1a6b51] text-emerald-300"
                      : "text-slate-300 hover:text-white"
                  }`}
                >
                  {cfg.label}
                </button>
              ))}
            </div>
          </div>

          <div className="map-glass absolute bottom-3 left-3 z-[400] px-3 py-1.5 rounded-xl text-[11px] text-slate-300 pointer-events-none">
            Click any road, building, or panorama vector on the map to inspect its GeoJSON attributes.
          </div>
        </div>
      </div>
    </div>
  );
}