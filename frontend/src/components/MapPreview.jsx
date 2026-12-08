import { useCallback, useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { AnimatePresence, motion } from "motion/react";
import { Crosshair, Layers, Maximize2, Minimize2 } from "lucide-react";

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
    label: "Sat",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    attribution: "Tiles &copy; Esri",
    maxZoom: 19,
  },
};

const STYLE_QUEUED = {
  radius: 4.5,
  color: "#0284c7",
  weight: 1,
  fillColor: "#38bdf8",
  fillOpacity: 0.85,
};

const STYLE_SAVED = {
  radius: 4.5,
  color: "#047857",
  weight: 1,
  fillColor: "#10b981",
  fillOpacity: 0.92,
};

const STYLE_SELECTED = {
  radius: 7.5,
  color: "#ffffff",
  weight: 2.5,
  fillColor: "#f59e0b",
  fillOpacity: 1,
};

export default function MapPreview({
  scanId = null,
  geojson = null,
  panos = [],
  downloadedIds = new Set(),
  selectedId = null,
  onSelectPano,
  isExpanded = false,
  onToggleExpand,
}) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const tileLayerRef = useRef(null);
  const canvasRendererRef = useRef(null);
  const geoLayerRef = useRef(null);
  const markersLayerRef = useRef(null);

  const markersByIdRef = useRef(new Map());
  const appliedDownloadedRef = useRef(new Set());
  const prevSelectedIdRef = useRef(null);
  const lastFittedScanIdRef = useRef(null);

  const downloadedIdsRef = useRef(downloadedIds);
  const selectedIdRef = useRef(selectedId);
  const onSelectPanoRef = useRef(onSelectPano);
  const panosRef = useRef(panos);

  const [basemap, setBasemap] = useState("osm");

  downloadedIdsRef.current = downloadedIds;
  selectedIdRef.current = selectedId;
  onSelectPanoRef.current = onSelectPano;
  panosRef.current = panos;

  const fitToData = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;

    if (geoLayerRef.current) {
      const b = geoLayerRef.current.getBounds();
      if (b && b.isValid()) {
        map.fitBounds(b, { padding: [28, 28], maxZoom: 17 });
        return;
      }
    }

    const pts = panosRef.current;
    if (pts && pts.length > 0) {
      const bounds = L.latLngBounds(pts.map((p) => [p.lat, p.lon]));
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [28, 28], maxZoom: 17 });
      }
    }
  }, []);

  // 1. Initialize Leaflet map once with Canvas renderer
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const canvasRenderer = L.canvas({ padding: 0.5 });
    canvasRendererRef.current = canvasRenderer;

    const map = L.map(containerRef.current, {
      center: [28.4595, 77.0266],
      zoom: 12,
      preferCanvas: true,
      scrollWheelZoom: true,
      wheelDebounceTime: 25,
      zoomControl: true,
    });

    const cfg = BASEMAPS.osm;
    tileLayerRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: cfg.maxZoom,
      className: cfg.className || "",
    }).addTo(map);

    markersLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const ro = new ResizeObserver(() => {
      map.invalidateSize({ animate: false });
    });
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
      tileLayerRef.current = null;
      geoLayerRef.current = null;
      markersLayerRef.current = null;
      markersByIdRef.current.clear();
    };
  }, []);

  // 2. Switch basemap tile layer without touching markers or zoom
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const cfg = BASEMAPS[basemap] || BASEMAPS.osm;
    tileLayerRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: cfg.maxZoom,
      className: cfg.className || "",
    }).addTo(map);
    tileLayerRef.current.bringToBack();
  }, [basemap]);

  // 3. Recompute Leaflet viewport cleanly whenever expanded state toggles
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const raf = requestAnimationFrame(() =>
      map.invalidateSize({ animate: false })
    );
    const timer = setTimeout(() => {
      map.invalidateSize({ animate: false });
    }, 240);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(timer);
    };
  }, [isExpanded]);

  // 4. Render GeoJSON corridor/polygon (only auto-fits once per scan)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (geoLayerRef.current) {
      map.removeLayer(geoLayerRef.current);
      geoLayerRef.current = null;
    }

    if (geojson) {
      geoLayerRef.current = L.geoJSON(geojson, {
        interactive: false,
        style: {
          color: "#10b981",
          weight: 2,
          opacity: 0.85,
          fillColor: "#10b981",
          fillOpacity: 0.12,
        },
      }).addTo(map);

      if (scanId && lastFittedScanIdRef.current !== scanId) {
        lastFittedScanIdRef.current = scanId;
        const b = geoLayerRef.current.getBounds();
        if (b && b.isValid()) {
          map.fitBounds(b, { padding: [28, 28], maxZoom: 17 });
        }
      }
    }
  }, [geojson, scanId]);

  // 5. Render markers ONLY when scanned panos / street filter changes (NOT during downloads)
  useEffect(() => {
    const map = mapRef.current;
    const layer = markersLayerRef.current;
    const renderer = canvasRendererRef.current;
    if (!map || !layer || !renderer) return;

    layer.clearLayers();
    markersByIdRef.current.clear();
    appliedDownloadedRef.current = new Set();

    const currentDownloaded = downloadedIdsRef.current;
    const currentSelected = selectedIdRef.current;

    for (let i = 0; i < panos.length; i += 1) {
      const p = panos[i];
      const isSelected = currentSelected && p.id === currentSelected;
      const isSaved = currentDownloaded.has(p.id);
      const style = isSelected
        ? STYLE_SELECTED
        : isSaved
        ? STYLE_SAVED
        : STYLE_QUEUED;

      if (isSaved) {
        appliedDownloadedRef.current.add(p.id);
      }

      const marker = L.circleMarker([p.lat, p.lon], {
        ...style,
        renderer,
      });

      marker.on("mouseover", () => {
        if (!marker.getTooltip()) {
          marker.bindTooltip(
            `${p.street_raw}${p.compass_n ? ` (${p.compass_n})` : ""}`,
            { direction: "top", offset: [0, -6], className: "sv360-tooltip" }
          );
        }
        marker.openTooltip();
      });

      marker.on("mouseout", () => {
        marker.closeTooltip();
      });

      marker.on("click", () => {
        onSelectPanoRef.current?.(p.id);
      });

      marker.addTo(layer);
      markersByIdRef.current.set(p.id, marker);

      if (isSelected) {
        marker.bringToFront();
      }
    }

    if (
      !geojson &&
      scanId &&
      panos.length > 0 &&
      lastFittedScanIdRef.current !== scanId
    ) {
      lastFittedScanIdRef.current = scanId;
      const bounds = L.latLngBounds(panos.map((p) => [p.lat, p.lon]));
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [28, 28], maxZoom: 17 });
      }
    }
  }, [panos, geojson, scanId]);

  // 6. Incremental style updates during downloads (never clears layers or resets zoom)
  useEffect(() => {
    const markers = markersByIdRef.current;
    if (markers.size === 0) return;

    const applied = appliedDownloadedRef.current;
    const currentSelected = selectedIdRef.current;

    if (downloadedIds.size === 0 && applied.size > 0) {
      applied.forEach((id) => {
        const m = markers.get(id);
        if (m && id !== currentSelected) {
          m.setStyle(STYLE_QUEUED);
        }
      });
      applied.clear();
      return;
    }

    downloadedIds.forEach((id) => {
      if (!applied.has(id)) {
        applied.add(id);
        const m = markers.get(id);
        if (m && id !== currentSelected) {
          m.setStyle(STYLE_SAVED);
        }
      }
    });
  }, [downloadedIds]);

  // 7. Highlight selected panorama marker in place
  useEffect(() => {
    const markers = markersByIdRef.current;
    const prevId = prevSelectedIdRef.current;

    if (prevId && prevId !== selectedId) {
      const prevMarker = markers.get(prevId);
      if (prevMarker) {
        prevMarker.setStyle(
          downloadedIdsRef.current.has(prevId) ? STYLE_SAVED : STYLE_QUEUED
        );
      }
    }

    if (selectedId) {
      const nextMarker = markers.get(selectedId);
      if (nextMarker) {
        nextMarker.setStyle(STYLE_SELECTED);
        nextMarker.bringToFront();
      }
    }

    prevSelectedIdRef.current = selectedId;
  }, [selectedId]);

  return (
    <div className="isolate relative z-0 w-full h-full rounded-xl overflow-hidden bg-[#06090f] select-none">
      <div ref={containerRef} className="w-full h-full" />

      {/* Top-Right Floating Map Controls */}
      <div className="absolute top-3 right-3 z-[400] flex items-center gap-1.5">
        {/* Animated Basemap Switcher */}
        <div className="map-glass flex items-center gap-0.5 p-1 rounded-xl">
          <Layers className="w-3.5 h-3.5 text-slate-400 mx-1.5 hidden sm:block" />
          {Object.entries(BASEMAPS).map(([key, cfg]) => {
            const active = basemap === key;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setBasemap(key)}
                className={`relative px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                  active
                    ? "text-emerald-300"
                    : "text-slate-400 hover:text-slate-100"
                }`}
              >
                {active && (
                  <motion.span
                    layoutId="map-basemap-pill"
                    transition={{ type: "spring", stiffness: 460, damping: 34 }}
                    className="absolute inset-0 rounded-lg bg-[#0a2d22] border border-[#1a6b51]"
                  />
                )}
                <span className="relative z-10">{cfg.label}</span>
              </button>
            );
          })}
        </div>

        {/* Fit Bounds / Recenter */}
        <AnimatePresence>
          {(geojson || panos.length > 0) && (
            <motion.button
              key="fit-btn"
              type="button"
              initial={{ opacity: 0, scale: 0.85 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              whileHover={{ scale: 1.06 }}
              whileTap={{ scale: 0.94 }}
              onClick={fitToData}
              className="map-glass p-2 rounded-xl text-slate-300 hover:text-sky-300 hover:bg-[#141c28] transition cursor-pointer"
              title="Fit map to scanned area"
            >
              <Crosshair className="w-4 h-4" />
            </motion.button>
          )}
        </AnimatePresence>

        {/* Expand / Collapse Map */}
        {onToggleExpand && (
          <motion.button
            type="button"
            whileHover={{ scale: 1.04 }}
            whileTap={{ scale: 0.95 }}
            onClick={onToggleExpand}
            className="map-glass flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-xs font-semibold text-slate-200 hover:text-emerald-300 hover:border-[#1a6b51] transition cursor-pointer"
            title={isExpanded ? "Collapse map (Esc)" : "Expand map"}
          >
            {isExpanded ? (
              <>
                <Minimize2 className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Collapse</span>
              </>
            ) : (
              <>
                <Maximize2 className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Expand</span>
              </>
            )}
          </motion.button>
        )}
      </div>

      {/* Bottom-Left Floating Map Legend */}
      <AnimatePresence>
        {panos.length > 0 && (
          <motion.div
            key="map-legend"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            transition={{ duration: 0.2 }}
            className="map-glass absolute bottom-3 left-3 z-[400] flex items-center gap-3 px-3 py-1.5 rounded-xl text-[11px] text-slate-300 pointer-events-none"
          >
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-sky-400" />
              Queued
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
              Saved
            </span>
            {selectedId && (
              <span className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-400 border border-white" />
                Selected
              </span>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}