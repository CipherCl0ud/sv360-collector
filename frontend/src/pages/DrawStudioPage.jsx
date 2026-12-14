import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import "@geoman-io/leaflet-geoman-free";
import "@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css";
import {
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileUp,
  Layers,
  MapPin,
  MousePointer2,
  Move,
  Pencil,
  Plus,
  Radar,
  Route,
  Scissors,
  Search,
  Shapes,
  Square,
  Table,
  Trash2,
  X,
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

const EMPTY_FC = { type: "FeatureCollection", features: [] };
const LARGE_DATASET_THRESHOLD = 60;
const INITIAL_LIST_ROWS = 150;

const DEFAULT_PATH_STYLE = {
  color: "#2563eb",
  weight: 2,
  fillColor: "#3b82f6",
  fillOpacity: 0.2,
};

const SELECTED_PATH_STYLE = {
  color: "#10b981",
  weight: 3.5,
  fillColor: "#10b981",
  fillOpacity: 0.32,
};

const DEFAULT_POINT_STYLE = {
  radius: 6,
  color: "#ffffff",
  weight: 2,
  fillColor: "#3b82f6",
  fillOpacity: 0.95,
};

const SELECTED_POINT_STYLE = {
  radius: 7.5,
  color: "#ffffff",
  weight: 2.5,
  fillColor: "#10b981",
  fillOpacity: 1,
};

function makeLayerId() {
  return `feat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function isPointLayer(layer) {
  return layer instanceof L.CircleMarker || layer instanceof L.Marker;
}

function applyLayerStyle(layer, selected) {
  if (layer instanceof L.CircleMarker) {
    layer.setStyle(selected ? SELECTED_POINT_STYLE : DEFAULT_POINT_STYLE);
  } else if (typeof layer.setStyle === "function") {
    layer.setStyle(selected ? SELECTED_PATH_STYLE : DEFAULT_PATH_STYLE);
  }
}

export default function DrawStudioPage({
  isVisible = true,
  drawnGeojson,
  onChangeDrawnGeojson,
  onDetect360,
  onExtractVectors,
}) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const tileLayerRef = useRef(null);
  const canvasRendererRef = useRef(null);
  const fileInputRef = useRef(null);

  // Single source of truth: Map<id, { layer, visible }>
  const layersMapRef = useRef(new Map());
  const activeToolRef = useRef("select");
  const prevSelectedIdRef = useRef(null);
  const activeEditableLayerRef = useRef(null);

  const [basemap, setBasemap] = useState("dark");
  const [activeTool, setActiveTool] = useState("select");
  const [selectedId, setSelectedId] = useState(null);
  const [featureEntries, setFeatureEntries] = useState([]);
  const [featureQuery, setFeatureQuery] = useState("");
  const [showAllList, setShowAllList] = useState(false);

  const [jsonScope, setJsonScope] = useState("all"); // "all" | "selected"
  const [jsonText, setJsonText] = useState(() =>
    JSON.stringify(drawnGeojson || EMPTY_FC, null, 2)
  );
  const [jsonError, setJsonError] = useState("");
  const [copied, setCopied] = useState(false);
  const [rightTab, setRightTab] = useState("json"); // "json" | "table"
  const [officialOnly, setOfficialOnly] = useState(true);
  const [newPropName, setNewPropName] = useState("");

  useEffect(() => {
    activeToolRef.current = activeTool;
  }, [activeTool]);

  const disableActiveLayerEdit = useCallback(() => {
    const lyr = activeEditableLayerRef.current;
    if (!lyr) return;
    try {
      if (lyr.pm?.enabled?.()) lyr.pm.disable();
      if (lyr.pm?.layerDragEnabled?.()) lyr.pm.disableLayerDrag();
    } catch {
      // Ignore if layer was already removed
    }
    activeEditableLayerRef.current = null;
  }, []);

  const syncFromMap = useCallback(
    (forceScope = null) => {
      const entries = [];
      const features = [];
      let idx = 0;

      layersMapRef.current.forEach((rec, id) => {
        idx += 1;
        const feat = rec.layer.toGeoJSON();
        const props = { ...(rec.layer.feature?.properties || {}) };
        if (!props.name) {
          props.name = `${feat.geometry?.type || "Feature"} ${idx}`;
        }
        feat.properties = props;
        rec.layer.feature = feat;

        entries.push({
          id,
          type: feat.geometry?.type || "Feature",
          properties: props,
          visible: rec.visible,
        });
        features.push(feat);
      });

      const fc = { type: "FeatureCollection", features };
      setFeatureEntries(entries);
      onChangeDrawnGeojson(fc);
      setJsonError("");

      // Avoid stringifying massive FeatureCollections into <textarea> on every edit
      if (features.length > LARGE_DATASET_THRESHOLD && forceScope !== "all") {
        setJsonScope("selected");
      } else if (features.length <= LARGE_DATASET_THRESHOLD) {
        setJsonScope("all");
        setJsonText(JSON.stringify(fc, null, 2));
      }
    },
    [onChangeDrawnGeojson]
  );

  const handleDeleteFeature = useCallback(
    (id) => {
      const map = mapRef.current;
      const rec = layersMapRef.current.get(id);
      if (!map || !rec) return;
      if (activeEditableLayerRef.current === rec.layer) {
        disableActiveLayerEdit();
      }
      if (map.hasLayer(rec.layer)) map.removeLayer(rec.layer);
      layersMapRef.current.delete(id);
      setSelectedId((curr) => (curr === id ? null : curr));
      syncFromMap();
    },
    [disableActiveLayerEdit, syncFromMap]
  );

  const registerLayer = useCallback(
    (layer, existingProps = null, deferGeoman = true) => {
      const id = makeLayerId();
      layer._sv360Id = id;

      // Keep Geoman dormant on bulk-imported layers so mousemove stays 60 FPS
      if (deferGeoman) {
        layer.options.pmIgnore = true;
        layer.options.snapIgnore = true;
      } else {
        layer.options.pmIgnore = false;
      }

      applyLayerStyle(layer, false);

      const raw = layer.toGeoJSON();
      layer.feature = {
        ...raw,
        properties: existingProps
          ? { ...existingProps }
          : { ...(layer.feature?.properties || {}) },
      };

      layer.on("click", (ev) => {
        L.DomEvent.stopPropagation(ev);
        if (activeToolRef.current === "delete") {
          handleDeleteFeature(id);
          return;
        }
        setSelectedId(id);
      });

      layer.on("pm:edit pm:dragend pm:update", () => syncFromMap());
      layersMapRef.current.set(id, { layer, visible: true });
      return id;
    },
    [handleDeleteFeature, syncFromMap]
  );

  const loadGeojsonOntoMap = useCallback(
    (fc, fit = true) => {
      const map = mapRef.current;
      if (!map) return;

      disableActiveLayerEdit();
      layersMapRef.current.forEach(({ layer }) => {
        if (map.hasLayer(layer)) map.removeLayer(layer);
      });
      layersMapRef.current.clear();
      prevSelectedIdRef.current = null;

      const normalized =
        fc?.type === "FeatureCollection"
          ? fc
          : fc?.type === "Feature"
          ? { type: "FeatureCollection", features: [fc] }
          : {
              type: "FeatureCollection",
              features: [{ type: "Feature", geometry: fc, properties: {} }],
            };

      const renderer = canvasRendererRef.current;
      const boundsGroup = L.featureGroup();

      L.geoJSON(normalized, {
        renderer,
        pmIgnore: true,
        snapIgnore: true,
        style: () => DEFAULT_PATH_STYLE,
        pointToLayer: (_f, latlng) =>
          L.circleMarker(latlng, {
            ...DEFAULT_POINT_STYLE,
            renderer,
            pmIgnore: true,
            snapIgnore: true,
          }),
        onEachFeature: (feature, layer) => {
          layer.addTo(map);
          registerLayer(layer, feature.properties || {}, true);
          boundsGroup.addLayer(layer);
        },
      });

      if (fit && boundsGroup.getLayers().length > 0) {
        const b = boundsGroup.getBounds();
        if (b.isValid()) map.fitBounds(b, { padding: [36, 36], maxZoom: 17 });
      }
      setSelectedId(null);
      setShowAllList(false);
      syncFromMap();
    },
    [disableActiveLayerEdit, registerLayer, syncFromMap]
  );

  // Initialize Leaflet (Canvas) + Geoman once
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = L.map(containerRef.current, {
      center: [28.5823, 77.05],
      zoom: 13,
      zoomControl: false,
      preferCanvas: true,
    });

    canvasRendererRef.current = L.canvas({ padding: 0.5 });
    L.control.zoom({ position: "bottomleft" }).addTo(map);

    const cfg = BASEMAPS.dark;
    tileLayerRef.current = L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: cfg.maxZoom,
      className: cfg.className || "",
    }).addTo(map);

    map.pm.setGlobalOptions({
      continueDrawing: false,
      snappable: false,
      limitMarkersToCount: 20,
      pathOptions: {
        ...DEFAULT_PATH_STYLE,
        renderer: canvasRendererRef.current,
      },
    });

    map.on("pm:create", (e) => {
      const id = registerLayer(e.layer, null, false);
      setSelectedId(id);
      setActiveTool("select");
      syncFromMap();
    });

    map.on("pm:cut", (e) => {
      const oldId = e.originalLayer?._sv360Id;
      const prevProps = e.originalLayer?.feature?.properties || {};
      if (oldId) layersMapRef.current.delete(oldId);
      if (e.layer) {
        const newId = registerLayer(e.layer, prevProps, false);
        setSelectedId(newId);
      }
      setActiveTool("select");
      syncFromMap();
    });

    mapRef.current = map;

    if (drawnGeojson?.features?.length > 0) {
      loadGeojsonOntoMap(drawnGeojson, true);
    }

    const ro = new ResizeObserver(() => map.invalidateSize({ animate: false }));
    ro.observe(containerRef.current);

    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Re-measure Leaflet when switching back to Draw Studio tab
  useEffect(() => {
    if (isVisible && mapRef.current) {
      requestAnimationFrame(() => {
        mapRef.current?.invalidateSize({ animate: false });
      });
    }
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

  // O(1) selection highlight: only restyle previous & newly selected layer
  useEffect(() => {
    const prevId = prevSelectedIdRef.current;
    if (prevId && prevId !== selectedId) {
      const prevRec = layersMapRef.current.get(prevId);
      if (prevRec) applyLayerStyle(prevRec.layer, false);
    }
    if (selectedId) {
      const currRec = layersMapRef.current.get(selectedId);
      if (currRec) {
        applyLayerStyle(currRec.layer, true);
        if (!isPointLayer(currRec.layer) && typeof currRec.layer.bringToFront === "function") {
          currRec.layer.bringToFront();
        }
      }
    }
    prevSelectedIdRef.current = selectedId;
  }, [selectedId]);

  // Single-layer lazy Edit / Drag mode (zero lag even with 1,000+ polygons)
  useEffect(() => {
    disableActiveLayerEdit();
    if (!selectedId || (activeTool !== "edit" && activeTool !== "drag")) return;

    const rec = layersMapRef.current.get(selectedId);
    if (!rec || !rec.visible) return;
    const layer = rec.layer;

    if (layer.options.pmIgnore !== false) {
      layer.options.pmIgnore = false;
      L.PM.reInitLayer(layer);
    }

    const allowSnap = layersMapRef.current.size <= 30;
    if (activeTool === "edit" && layer.pm?.enable) {
      layer.pm.enable({
        limitMarkersToCount: 20,
        snappable: allowSnap,
        allowSelfIntersection: true,
      });
      activeEditableLayerRef.current = layer;
    } else if (activeTool === "drag" && layer.pm?.enableLayerDrag) {
      layer.pm.enableLayerDrag();
      activeEditableLayerRef.current = layer;
    }
  }, [activeTool, selectedId, disableActiveLayerEdit]);

  // Keep JSON editor synced cleanly without freezing on huge FeatureCollections
  useEffect(() => {
    if (jsonScope === "selected") {
      if (!selectedId) {
        setJsonText("");
        return;
      }
      const rec = layersMapRef.current.get(selectedId);
      if (rec) {
        setJsonText(JSON.stringify(rec.layer.toGeoJSON(), null, 2));
      }
    } else if (drawnGeojson) {
      setJsonText(JSON.stringify(drawnGeojson, null, 2));
    }
  }, [jsonScope, selectedId, drawnGeojson]);

  const disableAllModes = useCallback(() => {
    const map = mapRef.current;
    disableActiveLayerEdit();
    if (!map) return;
    map.pm.disableDraw();
    if (map.pm.globalCutModeEnabled()) map.pm.disableGlobalCutMode();
  }, [disableActiveLayerEdit]);

  const activateTool = (tool) => {
    const map = mapRef.current;
    if (!map) return;

    if (tool === activeTool && tool !== "select") {
      disableAllModes();
      setActiveTool("select");
      return;
    }

    disableAllModes();
    setActiveTool(tool);

    const allowSnap = layersMapRef.current.size <= 30;
    const drawOpts = {
      snappable: allowSnap,
      pathOptions: {
        ...DEFAULT_PATH_STYLE,
        renderer: canvasRendererRef.current,
      },
    };

    if (tool === "point") {
      map.pm.enableDraw("CircleMarker", {
        snappable: allowSnap,
        pathOptions: {
          ...DEFAULT_POINT_STYLE,
          renderer: canvasRendererRef.current,
        },
      });
    } else if (tool === "line") {
      map.pm.enableDraw("Line", drawOpts);
    } else if (tool === "polygon") {
      map.pm.enableDraw("Polygon", drawOpts);
    } else if (tool === "rectangle") {
      map.pm.enableDraw("Rectangle", drawOpts);
    } else if (tool === "cut") {
      if (selectedId) {
        const rec = layersMapRef.current.get(selectedId);
        if (rec && rec.layer.options.pmIgnore !== false) {
          rec.layer.options.pmIgnore = false;
          L.PM.reInitLayer(rec.layer);
        }
      }
      map.pm.enableGlobalCutMode({ snappable: false });
    }
  };

  const handleToggleFeatureVisible = (id) => {
    const map = mapRef.current;
    const rec = layersMapRef.current.get(id);
    if (!map || !rec) return;
    if (rec.visible) {
      if (activeEditableLayerRef.current === rec.layer) disableActiveLayerEdit();
      map.removeLayer(rec.layer);
      rec.visible = false;
    } else {
      rec.layer.addTo(map);
      rec.visible = true;
    }
    syncFromMap();
  };

  const handleZoomToFeature = (id) => {
    const map = mapRef.current;
    const rec = layersMapRef.current.get(id);
    if (!map || !rec) return;
    setSelectedId(id);
    if (!rec.visible) {
      rec.layer.addTo(map);
      rec.visible = true;
      syncFromMap();
    }
    if (typeof rec.layer.getBounds === "function") {
      map.fitBounds(rec.layer.getBounds(), { padding: [50, 50], maxZoom: 18 });
    } else if (typeof rec.layer.getLatLng === "function") {
      map.setView(rec.layer.getLatLng(), Math.max(map.getZoom(), 17));
    }
  };

  const handleUpdateProperty = (id, key, value) => {
    const rec = layersMapRef.current.get(id);
    if (!rec) return;
    rec.layer.feature = {
      ...(rec.layer.feature || rec.layer.toGeoJSON()),
      properties: {
        ...(rec.layer.feature?.properties || {}),
        [key]: value,
      },
    };
    syncFromMap();
  };

  const handleAddPropertyColumn = () => {
    const key = newPropName.trim();
    if (!key || layersMapRef.current.size === 0) return;
    layersMapRef.current.forEach((rec) => {
      const props = { ...(rec.layer.feature?.properties || {}) };
      if (!(key in props)) props[key] = "";
      rec.layer.feature = {
        ...(rec.layer.feature || rec.layer.toGeoJSON()),
        properties: props,
      };
    });
    setNewPropName("");
    syncFromMap();
  };

  const handleApplyJson = () => {
    try {
      const parsed = JSON.parse(jsonText);
      if (!parsed || typeof parsed !== "object" || !parsed.type) {
        throw new Error("Root must be a valid GeoJSON object with a 'type' field.");
      }

      if (jsonScope === "selected" && selectedId && parsed.type === "Feature") {
        const map = mapRef.current;
        const oldRec = layersMapRef.current.get(selectedId);
        if (map && oldRec) {
          disableActiveLayerEdit();
          if (map.hasLayer(oldRec.layer)) map.removeLayer(oldRec.layer);
          layersMapRef.current.delete(selectedId);

          const renderer = canvasRendererRef.current;
          let newId = null;
          L.geoJSON(parsed, {
            renderer,
            pmIgnore: true,
            snapIgnore: true,
            style: () => SELECTED_PATH_STYLE,
            pointToLayer: (_f, latlng) =>
              L.circleMarker(latlng, {
                ...SELECTED_POINT_STYLE,
                renderer,
                pmIgnore: true,
                snapIgnore: true,
              }),
            onEachFeature: (feature, layer) => {
              layer.addTo(map);
              newId = registerLayer(layer, feature.properties || {}, true);
            },
          });
          setSelectedId(newId);
          syncFromMap();
        }
      } else {
        loadGeojsonOntoMap(parsed, true);
      }
      setJsonError("");
    } catch (err) {
      setJsonError(err.message || "Invalid JSON");
    }
  };

  const handleUploadFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      loadGeojsonOntoMap(parsed, true);
      setJsonError("");
    } catch (err) {
      setJsonError(`Failed to parse file: ${err.message}`);
    }
    e.target.value = "";
  };

  const handleClearAll = () => {
    const map = mapRef.current;
    if (!map) return;
    disableAllModes();
    setActiveTool("select");
    layersMapRef.current.forEach(({ layer }) => {
      if (map.hasLayer(layer)) map.removeLayer(layer);
    });
    layersMapRef.current.clear();
    prevSelectedIdRef.current = null;
    setSelectedId(null);
    setFeatureEntries([]);
    setFeatureQuery("");
    setJsonScope("all");
    onChangeDrawnGeojson(EMPTY_FC);
    setJsonText(JSON.stringify(EMPTY_FC, null, 2));
    setJsonError("");
  };

  const handleDownloadGeojson = () => {
    const blob = new Blob([JSON.stringify(drawnGeojson || EMPTY_FC)], {
      type: "application/geo+json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "sv360_drawn_area.geojson";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleCopyJson = async () => {
    const textToCopy =
      jsonScope === "selected" && jsonText
        ? jsonText
        : JSON.stringify(drawnGeojson || EMPTY_FC, null, 2);
    await navigator.clipboard.writeText(textToCopy);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const filteredEntries = useMemo(() => {
    const q = featureQuery.trim().toLowerCase();
    if (!q) return featureEntries;
    return featureEntries.filter(
      (e) =>
        (e.properties?.name || "").toLowerCase().includes(q) ||
        e.type.toLowerCase().includes(q) ||
        (e.properties?.layer || "").toLowerCase().includes(q)
    );
  }, [featureEntries, featureQuery]);

  const visibleListEntries = useMemo(() => {
    if (showAllList || filteredEntries.length <= INITIAL_LIST_ROWS) {
      return filteredEntries;
    }
    return filteredEntries.slice(0, INITIAL_LIST_ROWS);
  }, [filteredEntries, showAllList]);

  const propertyKeys = useMemo(() => {
    const keys = new Set(["name"]);
    visibleListEntries.forEach((f) => {
      Object.keys(f.properties || {}).forEach((k) => keys.add(k));
    });
    return Array.from(keys).slice(0, 12);
  }, [visibleListEntries]);

  const hasFeatures = featureEntries.length > 0;
  const isLargeDataset = featureEntries.length > LARGE_DATASET_THRESHOLD;

  const drawTools = [
    { id: "select", label: "Select", icon: MousePointer2 },
    { id: "point", label: "Point", icon: MapPin },
    { id: "line", label: "LineString", icon: Route },
    { id: "polygon", label: "Polygon", icon: Shapes },
    { id: "rectangle", label: "Rectangle", icon: Square },
    { id: "edit", label: "Edit Vertices", icon: Pencil },
    { id: "drag", label: "Move", icon: Move },
    { id: "cut", label: "Cut", icon: Scissors },
    { id: "delete", label: "Eraser", icon: Trash2 },
  ];

  const activeHint =
    activeTool === "edit"
      ? selectedId
        ? "Drag vertices on the selected feature, or click another feature to edit it."
        : "Click any feature on the map to edit its vertices."
      : activeTool === "drag"
      ? selectedId
        ? "Drag the selected feature to move it, or click another feature."
        : "Click any feature on the map to move it."
      : activeTool === "delete"
      ? "Click any feature on the map to delete it immediately."
      : activeTool !== "select"
      ? "Click map to place vertices; double-click or click first vertex to finish."
      : "";

  return (
    <div className="h-[calc(100vh-56px)] max-h-[calc(100vh-56px)] overflow-hidden flex flex-col bg-[#06090f]">
      {/* geojson.io-style Top Tool & Action Bar */}
      <div className="shrink-0 px-3 py-2 bg-[#0a1019] border-b border-[#1c2838] flex flex-wrap items-center justify-between gap-2">
        {/* Drawing Tool Palette */}
        <div className="flex items-center gap-1 bg-[#05080e] p-1 rounded-xl border border-[#1a2535]">
          {drawTools.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => activateTool(id)}
              title={label}
              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                activeTool === id
                  ? id === "delete"
                    ? "bg-rose-950/80 text-rose-300 border border-rose-500/50"
                    : "bg-[#0a2d22] text-emerald-300 border border-[#1a6b51]"
                  : "text-slate-400 hover:text-slate-100 border border-transparent hover:bg-[#111a27]"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span className="hidden xl:inline">{label}</span>
            </button>
          ))}
        </div>

        {/* Center SV360 Pipeline Actions */}
        <div className="flex items-center gap-2">
          <label
            className="hidden md:flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer select-none px-2 py-1 rounded-lg bg-[#05080e] border border-[#1a2535]"
            title="Official Google Street View road coverage only"
          >
            <input
              type="checkbox"
              checked={officialOnly}
              onChange={(e) => setOfficialOnly(e.target.checked)}
              className="accent-emerald-500"
            />
            Official 360°
          </label>
          <button
            type="button"
            disabled={!hasFeatures}
            onClick={() => onDetect360(drawnGeojson, officialOnly)}
            className="btn-scan py-1.5 px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
          >
            <Radar className="w-3.5 h-3.5" />
            Detect 360° Data
          </button>
          <button
            type="button"
            disabled={!hasFeatures}
            onClick={() => onExtractVectors(drawnGeojson)}
            className="btn-download py-1.5 px-3 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
          >
            <Layers className="w-3.5 h-3.5" />
            Extract OSM Vectors
          </button>
        </div>

        {/* Right File I/O Controls */}
        <div className="flex items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".geojson,.json"
            onChange={handleUploadFile}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[#101824] border border-[#243247] text-slate-200 hover:border-emerald-500/60 flex items-center gap-1.5 cursor-pointer"
          >
            <FileUp className="w-3.5 h-3.5" /> Import
          </button>
          <button
            type="button"
            disabled={!hasFeatures}
            onClick={handleDownloadGeojson}
            className="px-2.5 py-1.5 rounded-lg text-xs font-medium bg-[#101824] border border-[#243247] text-slate-200 hover:border-sky-500/60 disabled:opacity-40 flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" /> Export
          </button>
          <button
            type="button"
            disabled={!hasFeatures}
            onClick={handleClearAll}
            className="p-1.5 rounded-lg bg-[#1a1116] border border-rose-500/30 text-rose-400 hover:bg-rose-950/60 disabled:opacity-40 cursor-pointer"
            title="Clear all features"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Main 3-Pane geojson.io Workspace */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Feature List Sidebar */}
        <aside className="hidden md:flex w-56 shrink-0 h-full min-h-0 overflow-hidden bg-[#080d14] border-r border-[#1c2838] flex-col">
          <div className="shrink-0 px-3 py-2 border-b border-[#182232] flex items-center justify-between text-[11px] font-semibold text-slate-400">
            <span>Features</span>
            <span className="font-mono text-emerald-300">
              {featureEntries.length.toLocaleString()}
            </span>
          </div>

          {featureEntries.length > 10 && (
            <div className="shrink-0 p-2 border-b border-[#141d2b]">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={featureQuery}
                  onChange={(e) => {
                    setFeatureQuery(e.target.value);
                    setShowAllList(false);
                  }}
                  placeholder="Filter features..."
                  className="w-full h-7 pl-7 pr-6 rounded-lg bg-[#05080e] border border-[#1d2b3c] text-[11px] text-slate-200 focus:outline-none focus:border-emerald-500"
                />
                {featureQuery && (
                  <button
                    type="button"
                    onClick={() => setFeatureQuery("")}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-200 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[#121a26]">
            {visibleListEntries.length === 0 ? (
              <div className="p-4 text-[11px] text-slate-500 leading-relaxed">
                {featureEntries.length === 0
                  ? "Pick a tool above to draw Points, LineStrings, Polygons, or Rectangles — or import a .geojson file."
                  : "No features match your filter."}
              </div>
            ) : (
              <>
                {visibleListEntries.map((entry) => {
                  const isSelected = entry.id === selectedId;
                  return (
                    <div
                      key={entry.id}
                      onClick={() => handleZoomToFeature(entry.id)}
                      className={`group px-2.5 py-1.5 flex items-center justify-between gap-1.5 cursor-pointer transition ${
                        isSelected
                          ? "bg-[#0a2d22]/80 text-emerald-200"
                          : "hover:bg-[#101826] text-slate-300"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium truncate">
                          {entry.properties?.name || entry.type}
                        </div>
                        <div className="text-[10px] font-mono text-slate-500">
                          {entry.type}
                        </div>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleToggleFeatureVisible(entry.id);
                          }}
                          className="p-1 rounded text-slate-400 hover:text-white cursor-pointer"
                          title={entry.visible ? "Hide feature" : "Show feature"}
                        >
                          {entry.visible ? (
                            <Eye className="w-3.5 h-3.5" />
                          ) : (
                            <EyeOff className="w-3.5 h-3.5 text-slate-600" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteFeature(entry.id);
                          }}
                          className="p-1 rounded text-slate-500 hover:text-rose-400 cursor-pointer"
                          title="Delete feature"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}

                {!showAllList && filteredEntries.length > INITIAL_LIST_ROWS && (
                  <div className="p-2 text-center">
                    <button
                      type="button"
                      onClick={() => setShowAllList(true)}
                      className="text-[11px] font-semibold text-sky-400 hover:text-sky-300 cursor-pointer"
                    >
                      Show all {filteredEntries.length.toLocaleString()} features
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </aside>

        {/* Center Interactive Canvas Map */}
        <div className="flex-1 min-w-0 h-full relative bg-[#06090f]">
          <div ref={containerRef} className="w-full h-full" />

          {/* Top-right Basemap Switcher (OSM / Dark / Satellite) */}
          <div className="absolute top-3 right-3 z-[400]">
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

          {/* Active Tool Hint Pill */}
          {activeHint && (
            <div className="map-glass absolute top-3 left-3 z-[400] px-3 py-1.5 rounded-xl text-[11px] text-emerald-200 flex items-center gap-2 max-w-md">
              <span>{activeHint}</span>
              <button
                type="button"
                onClick={() => activateTool("select")}
                className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-[10px] text-slate-200 shrink-0 cursor-pointer"
              >
                Done
              </button>
            </div>
          )}
        </div>

        {/* Right Panel: Fast JSON & Table Inspector */}
        <aside className="w-full max-w-[400px] shrink-0 h-full min-h-0 overflow-hidden bg-[#080d14] border-l border-[#1c2838] flex flex-col">
          {/* Right Tabs Header */}
          <div className="shrink-0 px-3 py-2 border-b border-[#182232] flex items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setRightTab("json")}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                  rightTab === "json"
                    ? "bg-[#0d2620] text-emerald-300 border border-[#1a5c46]"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Code2 className="w-3.5 h-3.5" /> JSON
              </button>
              <button
                type="button"
                onClick={() => setRightTab("table")}
                className={`px-2.5 py-1 rounded-lg text-xs font-semibold flex items-center gap-1.5 cursor-pointer ${
                  rightTab === "table"
                    ? "bg-[#0d2620] text-emerald-300 border border-[#1a5c46]"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                <Table className="w-3.5 h-3.5" /> Table
              </button>
            </div>

            {rightTab === "json" && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCopyJson}
                  className="px-2 py-1 rounded-md text-[11px] text-slate-300 hover:text-white bg-[#101824] border border-[#223044] flex items-center gap-1 cursor-pointer"
                >
                  {copied ? (
                    <Check className="w-3 h-3 text-emerald-400" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  {copied ? "Copied" : "Copy"}
                </button>
                <button
                  type="button"
                  disabled={jsonScope === "selected" && !selectedId}
                  onClick={handleApplyJson}
                  className="px-2.5 py-1 rounded-md text-[11px] font-semibold bg-emerald-600/25 border border-emerald-500/50 text-emerald-300 hover:bg-emerald-600/40 disabled:opacity-40 cursor-pointer"
                >
                  Apply JSON
                </button>
              </div>
            )}
          </div>

          {rightTab === "json" ? (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden p-2.5 gap-2">
              {isLargeDataset && (
                <div className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#0b1522] border border-[#1d314a] text-[11px] text-slate-300">
                  <span>
                    {jsonScope === "selected"
                      ? "Fast mode: editing selected feature"
                      : `Showing all ${featureEntries.length} features`}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setJsonScope((s) => (s === "selected" ? "all" : "selected"))
                    }
                    className="text-sky-400 hover:text-sky-300 font-semibold shrink-0 cursor-pointer"
                  >
                    {jsonScope === "selected" ? "Load Full" : "Selected Only"}
                  </button>
                </div>
              )}

              {jsonError && (
                <div className="shrink-0 text-[11px] text-rose-300 bg-rose-950/50 border border-rose-500/40 px-2.5 py-1.5 rounded-lg">
                  {jsonError}
                </div>
              )}

              {jsonScope === "selected" && !selectedId ? (
                <div className="flex-1 min-h-0 rounded-xl bg-[#04070c] border border-[#1a2636] p-6 flex flex-col items-center justify-center text-center gap-2">
                  <Code2 className="w-6 h-6 text-slate-600" />
                  <p className="text-xs font-semibold text-slate-300">
                    {featureEntries.length.toLocaleString()} features loaded on Canvas
                  </p>
                  <p className="text-[11px] text-slate-500 max-w-xs">
                    Click any feature on the map or sidebar to inspect and edit its JSON without
                    slowing down the editor. Use <strong>Export</strong> to download all features.
                  </p>
                </div>
              ) : (
                <textarea
                  value={jsonText}
                  onChange={(e) => setJsonText(e.target.value)}
                  spellCheck={false}
                  className="flex-1 min-h-0 w-full overflow-y-auto rounded-xl bg-[#04070c] border border-[#1a2636] p-3 font-mono text-[11px] leading-relaxed text-emerald-200 focus:outline-none focus:border-emerald-500/60 resize-none"
                />
              )}
            </div>
          ) : (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden p-2.5 gap-2">
              <div className="shrink-0 flex gap-1.5">
                <input
                  type="text"
                  value={newPropName}
                  onChange={(e) => setNewPropName(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && handleAddPropertyColumn()}
                  placeholder="New column (e.g. sector, zone)..."
                  className="flex-1 h-8 px-2.5 rounded-lg bg-[#05080e] border border-[#1d2b3c] text-xs text-slate-200 focus:outline-none focus:border-emerald-500"
                />
                <button
                  type="button"
                  disabled={!newPropName.trim() || !hasFeatures}
                  onClick={handleAddPropertyColumn}
                  className="px-2.5 h-8 rounded-lg bg-[#0a2d22] border border-[#1a6b51] text-emerald-300 text-xs font-semibold flex items-center gap-1 disabled:opacity-40 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" /> Add
                </button>
              </div>

              <div className="flex-1 min-h-0 overflow-auto rounded-xl border border-[#1a2636] bg-[#04070c]">
                {!hasFeatures ? (
                  <div className="p-6 text-center text-xs text-slate-500">
                    Draw or import features to edit their attribute table.
                  </div>
                ) : (
                  <table className="w-full text-left border-collapse text-[11px]">
                    <thead className="sticky top-0 z-10 bg-[#0b121c] border-b border-[#1c2838] text-slate-400">
                      <tr>
                        <th className="py-2 px-2.5 font-semibold">Type</th>
                        {propertyKeys.map((k) => (
                          <th key={k} className="py-2 px-2.5 font-semibold font-mono">
                            {k}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#121a26]">
                      {visibleListEntries.map((entry) => (
                        <tr
                          key={entry.id}
                          onClick={() => setSelectedId(entry.id)}
                          className={
                            entry.id === selectedId
                              ? "bg-[#0a2d22]/40"
                              : "hover:bg-[#0d1522]"
                          }
                        >
                          <td className="py-1.5 px-2.5 font-mono text-[10px] text-sky-300 whitespace-nowrap">
                            {entry.type}
                          </td>
                          {propertyKeys.map((k) => (
                            <td key={k} className="py-1 px-1.5">
                              <input
                                type="text"
                                value={entry.properties?.[k] ?? ""}
                                onChange={(e) =>
                                  handleUpdateProperty(entry.id, k, e.target.value)
                                }
                                className="w-full min-w-[90px] bg-transparent px-1.5 py-0.5 rounded border border-transparent focus:border-emerald-500/60 focus:bg-[#09111b] text-slate-200 focus:outline-none"
                              />
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}