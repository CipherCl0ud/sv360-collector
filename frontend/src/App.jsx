import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, MotionConfig, motion } from "motion/react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Compass,
  Copy,
  Download,
  ExternalLink,
  FileSpreadsheet,
  Folder,
  Globe,
  Loader2,
  MapPin,
  Maximize2,
  Navigation,
  Pencil,
  Search,
  SlidersHorizontal,
  StopCircle,
  Upload,
  X,
} from "lucide-react";
import MapPreview from "./components/MapPreview";
import PanoModal from "./components/PanoModal";

const ZOOM_OPTIONS = [
  { value: 1, label: "Zoom 1 — 1K (1024×512)" },
  { value: 2, label: "Zoom 2 — 2K (2048×1024)" },
  { value: 3, label: "Zoom 3 — 4K (4096×2048)" },
  { value: 4, label: "Zoom 4 — 8K (8192×4096)" },
  { value: 5, label: "Zoom 5 — 16K (16384×8192)" },
];

const SETTINGS_KEY = "sv360_collector_settings_v1";
const INITIAL_VISIBLE_ROWS = 300;
const SPRING_SNAPPY = { type: "spring", stiffness: 460, damping: 34 };

function loadSavedSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

function formatEta(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) {
    return "Estimating...";
  }
  if (seconds <= 0) return "Almost done";
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}h ${m}m left`;
  if (m > 0) return `${m}m ${s}s left`;
  return `${s}s left`;
}

export default function App() {
  const saved = useMemo(() => loadSavedSettings(), []);

  const [mode, setMode] = useState("geojson"); // "geojson" | "urls"
  const [geojsonFile, setGeojsonFile] = useState(null);
  const [urlsText, setUrlsText] = useState("");
  const [officialOnly, setOfficialOnly] = useState(
    saved.officialOnly ?? true
  );

  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState(null);
  const [scanData, setScanData] = useState(null);
  const [selectedStreets, setSelectedStreets] = useState(new Set());
  const [streetQuery, setStreetQuery] = useState("");
  const [editingStreetSlug, setEditingStreetSlug] = useState(null);
  const [editingStreetName, setEditingStreetName] = useState("");
  const [renamingStreet, setRenamingStreet] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  const [outputDir, setOutputDir] = useState(
    saved.outputDir ?? "D:\\exports\\Haryana\\Gurugram"
  );
  const [zoom, setZoom] = useState(saved.zoom ?? 3);
  const [minSpacing, setMinSpacing] = useState(saved.minSpacing ?? "5");
  const [minYear, setMinYear] = useState(saved.minYear ?? "");
  const [concurrency, setConcurrency] = useState(saved.concurrency ?? "8");

  const [jobSummary, setJobSummary] = useState(null);
  const [jobMetrics, setJobMetrics] = useState({ speed: null, etaSeconds: null });
  const [downloadedItems, setDownloadedItems] = useState([]);
  const [failedItems, setFailedItems] = useState([]);
  const [batchTab, setBatchTab] = useState("saved"); // "saved" | "failed"
  const [batchQuery, setBatchQuery] = useState("");
  const [showAllRows, setShowAllRows] = useState(false);

  const [selectedItem, setSelectedItem] = useState(null);
  const [showModal, setShowModal] = useState(false);
  const [isMapExpanded, setIsMapExpanded] = useState(false);
  const [startingJob, setStartingJob] = useState(false);
  const [copiedKey, setCopiedKey] = useState("");

  const fileInputRef = useRef(null);
  const scanAbortRef = useRef(null);
  const eventSourceRef = useRef(null);
  const downloadedItemsRef = useRef([]);
  const jobRateWindowRef = useRef([]);
  const pendingItemsRef = useRef([]);
  const pendingSummaryRef = useRef(null);
  const seenPathsRef = useRef(new Set());
  const flushTimerRef = useRef(null);

  useEffect(() => {
    try {
      localStorage.setItem(
        SETTINGS_KEY,
        JSON.stringify({
          officialOnly,
          outputDir,
          zoom,
          minSpacing,
          minYear,
          concurrency,
        })
      );
    } catch {
      // Ignore storage quota errors
    }
  }, [officialOnly, outputDir, zoom, minSpacing, minYear, concurrency]);

  useEffect(() => {
    downloadedItemsRef.current = downloadedItems;
  }, [downloadedItems]);

  useEffect(() => {
    return () => {
      if (eventSourceRef.current) eventSourceRef.current.close();
      if (scanAbortRef.current) scanAbortRef.current.abort();
      if (flushTimerRef.current) clearInterval(flushTimerRef.current);
    };
  }, []);

  const downloadedIds = useMemo(
    () => new Set(downloadedItems.map((it) => it.Panorama_Id)),
    [downloadedItems]
  );

  const filteredStreets = useMemo(() => {
    const streets = scanData?.streets || [];
    const q = streetQuery.trim().toLowerCase();
    if (!q) return streets;
    return streets.filter(
      (st) =>
        st.name.toLowerCase().includes(q) || st.slug.toLowerCase().includes(q)
    );
  }, [scanData, streetQuery]);

  const visiblePanos = useMemo(() => {
    if (!scanData?.panos) return [];
    if (!scanData.streets?.length) return scanData.panos;
    return scanData.panos.filter((p) => selectedStreets.has(p.street_slug));
  }, [scanData, selectedStreets]);

  const selectedPanoCount = useMemo(() => {
    if (!scanData?.streets) return 0;
    return scanData.streets.reduce(
      (sum, st) => (selectedStreets.has(st.slug) ? sum + st.count : sum),
      0
    );
  }, [scanData, selectedStreets]);

  const filteredDownloaded = useMemo(() => {
    const q = batchQuery.trim().toLowerCase();
    if (!q) return downloadedItems;
    return downloadedItems.filter(
      (it) =>
        it.Image_Name.toLowerCase().includes(q) ||
        it.Panorama_Id.toLowerCase().includes(q) ||
        (it.street_raw || "").toLowerCase().includes(q)
    );
  }, [downloadedItems, batchQuery]);

  const displayedRows = useMemo(() => {
    if (showAllRows || filteredDownloaded.length <= INITIAL_VISIBLE_ROWS) {
      return filteredDownloaded;
    }
    return filteredDownloaded.slice(0, INITIAL_VISIBLE_ROWS);
  }, [filteredDownloaded, showAllRows]);

  const selectedRowIndex = useMemo(() => {
    if (!selectedItem) return -1;
    return filteredDownloaded.findIndex(
      (it) => it.Image_Path === selectedItem.Image_Path
    );
  }, [filteredDownloaded, selectedItem]);

  const stepSelection = useCallback(
    (delta) => {
      if (!filteredDownloaded.length) return;
      const currentIdx = filteredDownloaded.findIndex(
        (it) => it.Image_Path === selectedItem?.Image_Path
      );
      const nextIdx =
        currentIdx === -1
          ? 0
          : Math.min(
              filteredDownloaded.length - 1,
              Math.max(0, currentIdx + delta)
            );
      setSelectedItem(filteredDownloaded[nextIdx]);
    },
    [filteredDownloaded, selectedItem]
  );

  // Keyboard shortcuts: Esc to collapse expanded map, Up/Down to step panoramas
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape" && isMapExpanded && !showModal) {
        setIsMapExpanded(false);
        return;
      }
      if (
        showModal ||
        isMapExpanded ||
        batchTab !== "saved" ||
        !filteredDownloaded.length
      ) {
        return;
      }
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (e.key === "ArrowDown") {
        e.preventDefault();
        stepSelection(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        stepSelection(-1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    showModal,
    isMapExpanded,
    batchTab,
    filteredDownloaded.length,
    stepSelection,
  ]);

  const handleSelectPano = useCallback((panoId) => {
    const match = downloadedItemsRef.current.find(
      (it) => it.Panorama_Id === panoId
    );
    if (match) {
      setSelectedItem(match);
    }
  }, []);

  const handleCopy = async (key, value) => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? "" : curr));
      }, 1400);
    } catch {
      // Clipboard API unavailable
    }
  };

  const handleFilePick = (file) => {
    if (!file) return;
    setGeojsonFile(file);
    setErrorMsg("");
  };

  const handleDrop = (e) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file) handleFilePick(file);
  };

  const applyScanResult = (data) => {
    setScanData(data);
    setStreetQuery("");
    setEditingStreetSlug(null);
    setEditingStreetName("");
    setSelectedStreets(new Set((data.streets || []).map((s) => s.slug)));
  };

  const handleCancelScan = () => {
    if (scanAbortRef.current) {
      scanAbortRef.current.abort();
    }
  };

  const handleScan = async () => {
    setErrorMsg("");
    setScanning(true);

    const controller = new AbortController();
    scanAbortRef.current = controller;

    try {
      if (mode === "geojson") {
        if (!geojsonFile) {
          throw new Error("Please select a .geojson file first.");
        }

        setScanProgress({
          phase: "parsing",
          label: "Uploading GeoJSON...",
          percent: 2,
          eta_seconds: null,
          speed: null,
        });

        const formData = new FormData();
        formData.append("file", geojsonFile);
        formData.append("official_only", String(officialOnly));

        const res = await fetch("/api/scan/geojson/stream", {
          method: "POST",
          body: formData,
          signal: controller.signal,
        });

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.detail || `Scan failed (HTTP ${res.status})`);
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
              setScanProgress(msg.data);
            } else if (msg.type === "result") {
              finalResult = msg.data;
            } else if (msg.type === "error") {
              throw new Error(msg.message || "Scan failed");
            }
          }
        }

        if (buffer.trim()) {
          const msg = JSON.parse(buffer);
          if (msg.type === "result") finalResult = msg.data;
          if (msg.type === "error") throw new Error(msg.message || "Scan failed");
        }

        if (!finalResult) {
          throw new Error("Scan ended unexpectedly without results.");
        }

        applyScanResult(finalResult);
      } else {
        if (!urlsText.trim()) {
          throw new Error("Paste at least one Street View URL or Panorama ID.");
        }

        setScanProgress({
          phase: "metadata",
          label: "Resolving Panorama IDs...",
          percent: 45,
          eta_seconds: null,
          speed: null,
        });

        const res = await fetch("/api/scan/urls", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            raw_text: urlsText,
            official_only: officialOnly,
          }),
          signal: controller.signal,
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.detail || `Scan failed (HTTP ${res.status})`);
        }

        applyScanResult(data);
      }
    } catch (err) {
      if (err.name === "AbortError") {
        setErrorMsg("Scan cancelled.");
      } else {
        setErrorMsg(err.message || "Failed to scan panoramas.");
      }
    } finally {
      scanAbortRef.current = null;
      setScanning(false);
      setScanProgress(null);
    }
  };

  const toggleStreet = (slug) => {
    setSelectedStreets((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  };

  const selectFilteredStreets = () => {
    setSelectedStreets((prev) => {
      const next = new Set(prev);
      filteredStreets.forEach((s) => next.add(s.slug));
      return next;
    });
  };

  const clearFilteredStreets = () => {
    setSelectedStreets((prev) => {
      const next = new Set(prev);
      filteredStreets.forEach((s) => next.delete(s.slug));
      return next;
    });
  };

  const startEditingStreet = (st) => {
    if (jobSummary?.status === "running") return;
    setEditingStreetSlug(st.slug);
    setEditingStreetName(st.name);
    setErrorMsg("");
  };

  const cancelEditingStreet = () => {
    setEditingStreetSlug(null);
    setEditingStreetName("");
  };

  const saveStreetRename = async (oldSlug) => {
    const trimmed = editingStreetName.trim();
    if (!trimmed) {
      cancelEditingStreet();
      return;
    }

    const currentStreet = scanData?.streets?.find((s) => s.slug === oldSlug);
    if (currentStreet && currentStreet.name === trimmed) {
      cancelEditingStreet();
      return;
    }

    if (!scanData?.scan_id) return;

    setRenamingStreet(true);
    setErrorMsg("");

    try {
      const res = await fetch(`/api/scan/${scanData.scan_id}/rename`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          old_slug: oldSlug,
          new_name: trimmed,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Rename failed (HTTP ${res.status})`);
      }

      setScanData((prev) =>
        prev
          ? {
              ...prev,
              streets: data.streets,
              panos: data.panos,
            }
          : prev
      );

      setSelectedStreets((prev) => {
        const next = new Set(prev);
        if (next.has(data.old_slug)) {
          next.delete(data.old_slug);
          next.add(data.new_slug);
        }
        return next;
      });

      cancelEditingStreet();
    } catch (err) {
      setErrorMsg(err.message || "Failed to rename street.");
    } finally {
      setRenamingStreet(false);
    }
  };

  const updateJobMetrics = useCallback((summary) => {
    if (!summary || summary.status !== "running") {
      setJobMetrics({ speed: null, etaSeconds: null });
      return;
    }
    const processed = (summary.completed || 0) + (summary.failed || 0);
    const now = performance.now() / 1000;
    const win = jobRateWindowRef.current;

    if (win.length === 0 || processed > win[win.length - 1].count) {
      win.push({ t: now, count: processed });
      if (win.length > 24) win.shift();
    }

    const dt = now - win[0].t;
    const dd = processed - win[0].count;
    if (dt >= 1.2 && dd > 0) {
      const speed = dd / dt;
      const remaining = Math.max(0, (summary.total || 0) - processed);
      setJobMetrics({
        speed: Number(speed.toFixed(1)),
        etaSeconds: Math.max(0, Math.round(remaining / speed)),
      });
    }
  }, []);

  const connectJobStream = (jobId) => {
    if (eventSourceRef.current) eventSourceRef.current.close();
    if (flushTimerRef.current) clearInterval(flushTimerRef.current);

    pendingItemsRef.current = [];
    pendingSummaryRef.current = null;
    seenPathsRef.current = new Set();
    jobRateWindowRef.current = [{ t: performance.now() / 1000, count: 0 }];
    setJobMetrics({ speed: null, etaSeconds: null });

    const flushPending = () => {
      if (pendingSummaryRef.current) {
        const latest = pendingSummaryRef.current;
        pendingSummaryRef.current = null;
        setJobSummary(latest);
        updateJobMetrics(latest);
      }
      if (pendingItemsRef.current.length > 0) {
        const batch = pendingItemsRef.current;
        pendingItemsRef.current = [];
        setDownloadedItems((prev) => [...prev, ...batch]);
        setSelectedItem((curr) => curr || batch[0]);
      }
    };

    flushTimerRef.current = setInterval(flushPending, 500);

    const es = new EventSource(`/api/jobs/${jobId}/events`);
    eventSourceRef.current = es;

    es.addEventListener("init", (e) => {
      const payload = JSON.parse(e.data);
      if (payload.summary) {
        setJobSummary(payload.summary);
        updateJobMetrics(payload.summary);
      }
      if (Array.isArray(payload.items)) {
        seenPathsRef.current = new Set(payload.items.map((it) => it.Image_Path));
        setDownloadedItems(payload.items);
        if (payload.items.length > 0) {
          setSelectedItem((curr) => curr || payload.items[0]);
        }
      }
    });

    es.addEventListener("item_done", (e) => {
      const payload = JSON.parse(e.data);
      if (payload.summary) {
        pendingSummaryRef.current = payload.summary;
      }
      if (payload.item && !seenPathsRef.current.has(payload.item.Image_Path)) {
        seenPathsRef.current.add(payload.item.Image_Path);
        pendingItemsRef.current.push(payload.item);
      }
    });

    es.addEventListener("item_error", (e) => {
      const payload = JSON.parse(e.data);
      if (payload.summary) {
        pendingSummaryRef.current = payload.summary;
      }
      setFailedItems((prev) => [
        ...prev,
        {
          pano_id: payload.pano_id,
          image_name: payload.image_name,
          error: payload.error || "Unknown download error",
        },
      ]);
    });

    const closeOnFinish = (e) => {
      if (flushTimerRef.current) {
        clearInterval(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      flushPending();
      const payload = JSON.parse(e.data);
      const finalSummary = payload.summary || payload;
      setJobSummary(finalSummary);
      setJobMetrics({ speed: null, etaSeconds: 0 });
      if (payload.message) setErrorMsg(payload.message);
      es.close();
    };

    es.addEventListener("completed", closeOnFinish);
    es.addEventListener("cancelled", closeOnFinish);
    es.addEventListener("error", (e) => {
      if (flushTimerRef.current) {
        clearInterval(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      flushPending();
      if (e.data) {
        closeOnFinish(e);
      } else {
        es.close();
      }
    });
  };

  const handleStartDownload = async () => {
    if (!scanData?.scan_id) {
      setErrorMsg("Scan an area or URL list before downloading.");
      return;
    }
    if (selectedStreets.size === 0) {
      setErrorMsg("Select at least one street to download.");
      return;
    }

    cancelEditingStreet();
    setErrorMsg("");
    setStartingJob(true);
    setDownloadedItems([]);
    setFailedItems([]);
    setBatchTab("saved");
    setBatchQuery("");
    setShowAllRows(false);
    setSelectedItem(null);

    try {
      const parsedYear = minYear.trim() ? parseInt(minYear.trim(), 10) : null;
      const res = await fetch("/api/jobs/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scan_id: scanData.scan_id,
          output_dir: outputDir.trim(),
          selected_streets: Array.from(selectedStreets),
          zoom: Number(zoom),
          min_spacing_m: Math.max(0, parseFloat(minSpacing) || 0),
          min_year: Number.isNaN(parsedYear) ? null : parsedYear,
          concurrency: Math.min(20, Math.max(1, parseInt(concurrency, 10) || 4)),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.detail || `Failed to start job (HTTP ${res.status})`);
      }

      setJobSummary(data);
      connectJobStream(data.job_id);
    } catch (err) {
      setErrorMsg(err.message || "Failed to start download job.");
    } finally {
      setStartingJob(false);
    }
  };

  const handleCancelJob = async () => {
    if (!jobSummary?.job_id) return;
    try {
      await fetch(`/api/jobs/${jobSummary.job_id}/cancel`, { method: "POST" });
    } catch {
      // SSE stream will reflect final state
    }
  };

  const isJobRunning = jobSummary?.status === "running";
  const jobProcessed = (jobSummary?.completed || 0) + (jobSummary?.failed || 0);
  const jobPercent =
    jobSummary && jobSummary.total > 0
      ? Math.min(100, Math.round((jobProcessed / jobSummary.total) * 100))
      : 0;

  const statusBadgeStyle =
    jobSummary?.status === "completed"
      ? "bg-[#08261d] text-emerald-300 border-[#145842]"
      : jobSummary?.status === "running"
      ? "bg-[#092033] text-sky-300 border-[#174e78]"
      : jobSummary?.status === "cancelled"
      ? "bg-[#291d08] text-amber-300 border-[#6e4b0e]"
      : "bg-[#2b0c14] text-rose-300 border-[#731c32]";

  const progressFillClass =
    jobSummary?.status === "cancelled"
      ? "progress-fill-amber"
      : jobSummary?.status === "error"
      ? "progress-fill-rose"
      : "progress-fill-emerald";

  const selectedImageUrl =
    jobSummary?.job_id && selectedItem?.Image_Path
      ? `/api/jobs/${jobSummary.job_id}/image?path=${encodeURIComponent(
          selectedItem.Image_Path
        )}`
      : "";

  const googleMapsUrl = selectedItem?.Panorama_Id
    ? `https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(
        selectedItem.Panorama_Id
      )}`
    : "";

  const hasPrev = selectedRowIndex > 0;
  const hasNext =
    selectedRowIndex !== -1 &&
    selectedRowIndex < filteredDownloaded.length - 1;

  return (
    <MotionConfig reducedMotion="user">
      <div className="relative isolate min-h-screen lg:h-screen lg:overflow-hidden bg-[#030508] text-slate-100 flex flex-col">
        {/* Active Green Gradient Backdrop */}
        <div
          className={`aurora-stage ${scanning || isJobRunning ? "aurora-boost" : ""}`}
          aria-hidden="true"
        >
          <div className="aurora-orb aurora-orb-1" />
          <div className="aurora-orb aurora-orb-2" />
          <div className="aurora-orb aurora-orb-3" />
        </div>

        {/* Top Header */}
        <motion.header
          initial={{ opacity: 0, y: -12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3 }}
          className="header-glass h-14 px-4 flex items-center justify-between gap-4 shrink-0 z-20"
        >
          <div className="flex items-center gap-3">
            <motion.div
              whileHover={{ rotate: 18, scale: 1.06 }}
              transition={SPRING_SNAPPY}
              className="w-8 h-8 rounded-lg bg-[#09241c] border border-[#175743] flex items-center justify-center shrink-0"
            >
              <Globe className="w-4 h-4 text-emerald-400" />
            </motion.div>
            <div className="leading-tight">
              <div className="flex items-center gap-2">
                <h1 className="text-sm font-bold tracking-tight text-white">
                  SV360 Collector
                </h1>
                <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold tracking-wide uppercase bg-[#09241c] text-emerald-300 border border-[#175743]">
                  360° Studio
                </span>
              </div>
              <p className="hidden sm:block text-[11px] text-slate-400">
                Street-level panorama scanner, OSM road matcher &amp; batch exporter
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 min-w-0">
            <AnimatePresence>
              {isJobRunning && (
                <motion.span
                  key="live-pill"
                  initial={{ opacity: 0, scale: 0.88 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.88 }}
                  className="hidden lg:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[#092033] border border-[#174e78] text-[11px] font-semibold text-sky-300 tabular-nums"
                >
                  <span className="w-2 h-2 rounded-full bg-sky-400 animate-pulse" />
                  Downloading {jobPercent}%
                </motion.span>
              )}

              {scanData && (
                <motion.div
                  key="scan-stats"
                  initial={{ opacity: 0, x: 10 }}
                  animate={{ opacity: 1, x: 0 }}
                  className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#0c111a] border border-[#1d2736] text-xs text-slate-300 tabular-nums"
                >
                  <MapPin className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                  <span className="font-semibold text-white">
                    {scanData.total.toLocaleString()}
                  </span>
                  <span className="text-slate-500">panos</span>
                  <span className="text-slate-700">•</span>
                  <span className="font-semibold text-white">
                    {scanData.streets.length.toLocaleString()}
                  </span>
                  <span className="text-slate-500">streets</span>
                </motion.div>
              )}

              {jobSummary?.csv_path && (
                <motion.a
                  key="csv-pill"
                  initial={{ opacity: 0, x: 10 }}
                  animate={{ opacity: 1, x: 0 }}
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.98 }}
                  href={`/api/jobs/${jobSummary.job_id}/csv`}
                  className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-[#09241c] hover:bg-[#0d3328] border border-[#175743] hover:border-[#238567] text-xs text-emerald-200 transition truncate max-w-[200px] sm:max-w-xs"
                  title="Download CSV metadata"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  <span className="truncate font-mono text-[11px]">
                    {jobSummary.csv_path}
                  </span>
                </motion.a>
              )}
            </AnimatePresence>
          </div>
        </motion.header>

        {/* Main Aligned Workspace */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[364px_1fr] gap-3.5 p-3.5">
          {/* Left Control Rail */}
          <motion.aside
            initial={{ opacity: 0, x: -16 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
            className="panel-glass rounded-2xl p-4 flex flex-col gap-4 lg:h-full lg:min-h-0 lg:overflow-y-auto"
          >
            {/* Step 1: Coverage Source */}
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                <span className="w-5 h-5 rounded-md bg-[#092033] border border-[#174e78] text-sky-300 inline-flex items-center justify-center text-[10px] font-bold">
                  1
                </span>
                Coverage Source
              </div>

              {/* Animated Segmented Mode Tabs */}
              <div className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-[#04070b] border border-[#1a2331]">
                {[
                  { id: "geojson", label: "Area (.geojson)" },
                  { id: "urls", label: "Batch URLs / IDs" },
                ].map((tab) => {
                  const active = mode === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setMode(tab.id)}
                      className={`relative py-2 text-xs font-semibold rounded-lg transition cursor-pointer ${
                        active
                          ? "text-[#03130e]"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {active && (
                        <motion.span
                          layoutId="mode-tab-pill"
                          transition={SPRING_SNAPPY}
                          className="absolute inset-0 rounded-lg bg-emerald-500 border border-emerald-400 shadow-[0_2px_10px_rgba(16,185,129,0.28)]"
                        />
                      )}
                      <span className="relative z-10">{tab.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Animated Source Input Swap */}
              <AnimatePresence mode="wait">
                {mode === "geojson" ? (
                  <motion.div
                    key="dropzone"
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={{ duration: 0.16 }}
                    whileHover={{ scale: 1.01 }}
                    whileTap={{ scale: 0.99 }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={handleDrop}
                    onClick={() => fileInputRef.current?.click()}
                    className={`group border border-dashed rounded-xl p-3.5 text-center cursor-pointer transition ${
                      geojsonFile
                        ? "border-[#1d7a5c] bg-[#071f18] hover:bg-[#092920]"
                        : "border-[#263245] hover:border-[#1d7a5c] bg-[#05080d] hover:bg-[#09111b]"
                    }`}
                  >
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".geojson,.json"
                      className="hidden"
                      onChange={(e) => handleFilePick(e.target.files?.[0])}
                    />
                    <div className="w-8 h-8 rounded-lg bg-[#0d141f] border border-[#1f2b3d] group-hover:border-[#1d7a5c] mx-auto mb-1.5 flex items-center justify-center transition">
                      <Upload className="w-4 h-4 text-emerald-400 group-hover:-translate-y-0.5 transition-transform" />
                    </div>
                    <p className="text-xs font-semibold text-slate-100 truncate">
                      {geojsonFile
                        ? geojsonFile.name
                        : "Drop or browse .geojson"}
                    </p>
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {geojsonFile
                        ? `${(geojsonFile.size / 1024).toFixed(1)} KB • Click to replace`
                        : "Polygon, MultiPolygon, or LineString (WGS84)"}
                    </p>
                  </motion.div>
                ) : (
                  <motion.div
                    key="urlbox"
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={{ duration: 0.16 }}
                  >
                    <textarea
                      rows={4}
                      value={urlsText}
                      onChange={(e) => setUrlsText(e.target.value)}
                      placeholder="Paste Google Maps Street View URLs or Panorama IDs (one per line)..."
                      className="w-full rounded-xl bg-[#05080d] border border-[#1f2937] focus:border-emerald-500 focus:outline-none p-3 text-xs text-slate-200 placeholder:text-slate-500 resize-none transition"
                    />
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Official Only Toggle */}
              <label className="flex items-start gap-2.5 text-xs text-slate-300 cursor-pointer select-none px-0.5">
                <input
                  type="checkbox"
                  checked={officialOnly}
                  onChange={(e) => setOfficialOnly(e.target.checked)}
                  className="mt-0.5 accent-emerald-500 rounded shrink-0"
                />
                <span className="leading-snug text-slate-400">
                  Official Google road coverage only (exclude user photospheres)
                </span>
              </label>

              {/* Scan Button + Animated Progress */}
              <div>
                <div className="flex gap-2">
                  <motion.button
                    type="button"
                    whileHover={scanning ? undefined : { scale: 1.015 }}
                    whileTap={scanning ? undefined : { scale: 0.98 }}
                    disabled={scanning}
                    onClick={handleScan}
                    className="btn-scan flex-1 h-10 px-4 rounded-xl text-xs font-bold tracking-wide flex items-center justify-center gap-2 transition cursor-pointer disabled:cursor-not-allowed"
                  >
                    {scanning ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Scanning Coverage...</span>
                      </>
                    ) : (
                      <>
                        <Navigation className="w-3.5 h-3.5" />
                        <span>1. Scan Panoramas</span>
                      </>
                    )}
                  </motion.button>

                  <AnimatePresence>
                    {scanning && (
                      <motion.button
                        key="cancel-scan-btn"
                        type="button"
                        initial={{ opacity: 0, scale: 0.85 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.85 }}
                        whileTap={{ scale: 0.95 }}
                        onClick={handleCancelScan}
                        className="h-10 px-3.5 rounded-xl bg-[#151c27] hover:bg-[#2b0c14] border border-[#2a3649] hover:border-[#731c32] text-xs font-semibold text-slate-200 hover:text-rose-200 transition cursor-pointer"
                        title="Cancel scan"
                      >
                        Cancel
                      </motion.button>
                    )}
                  </AnimatePresence>
                </div>

                <AnimatePresence>
                  {scanning && scanProgress && (
                    <motion.div
                      key="scan-progress"
                      initial={{ opacity: 0, height: 0, y: -6 }}
                      animate={{ opacity: 1, height: "auto", y: 0 }}
                      exit={{ opacity: 0, height: 0, y: -6 }}
                      transition={{ duration: 0.22 }}
                      className="overflow-hidden"
                    >
                      <div className="mt-2.5 rounded-xl border border-[#174e78] bg-[#050910] p-3 space-y-2">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-slate-200 font-medium truncate">
                            {scanProgress.label}
                          </span>
                          <span className="text-sky-400 font-bold tabular-nums shrink-0">
                            {scanProgress.percent}%
                          </span>
                        </div>

                        <div className="h-2 w-full rounded-full bg-[#131c29] overflow-hidden">
                          <div
                            className="progress-fill-sky progress-shimmer h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${Math.min(
                                100,
                                Math.max(2, scanProgress.percent || 0)
                              )}%`,
                            }}
                          />
                        </div>

                        <div className="flex items-center justify-between text-[11px] text-slate-400 tabular-nums">
                          <span>{formatEta(scanProgress.eta_seconds)}</span>
                          {scanProgress.speed ? (
                            <span>{scanProgress.speed} panos/s</span>
                          ) : (
                            <span />
                          )}
                        </div>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>

            {/* Animated Error Banner */}
            <AnimatePresence>
              {errorMsg && (
                <motion.div
                  key="error-banner"
                  initial={{ opacity: 0, y: -6, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -6, scale: 0.98 }}
                  transition={{ duration: 0.18 }}
                  className="rounded-xl border border-[#731c32] bg-[#240a11] p-3 text-xs text-rose-200 flex items-start justify-between gap-2"
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <span className="break-words leading-snug">{errorMsg}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setErrorMsg("")}
                    className="text-rose-300 hover:text-white shrink-0 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Streets Selection + Inline Rename */}
            <AnimatePresence>
              {scanData && (
                <motion.div
                  key="streets-panel"
                  initial={{ opacity: 0, y: 10 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.25 }}
                  className="rounded-xl border border-[#1a2331] bg-[#05080d] p-3 flex flex-col gap-2 min-h-0"
                >
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-200 truncate tabular-nums">
                      Streets ({scanData.streets.length}) •{" "}
                      <span className="text-emerald-400">
                        {selectedPanoCount.toLocaleString()}
                      </span>{" "}
                      selected
                    </span>
                    <div className="flex items-center gap-2 text-[11px] shrink-0">
                      <button
                        type="button"
                        onClick={selectFilteredStreets}
                        className="text-sky-400 hover:text-sky-300 font-semibold cursor-pointer"
                      >
                        {streetQuery.trim() ? "Select shown" : "All"}
                      </button>
                      <span className="text-slate-700">|</span>
                      <button
                        type="button"
                        onClick={clearFilteredStreets}
                        className="text-slate-400 hover:text-slate-200 font-semibold cursor-pointer"
                      >
                        {streetQuery.trim() ? "Clear shown" : "None"}
                      </button>
                    </div>
                  </div>

                  {scanData.streets.length > 6 && (
                    <div className="relative">
                      <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={streetQuery}
                        onChange={(e) => setStreetQuery(e.target.value)}
                        placeholder="Filter sectors or road names..."
                        className="w-full h-8 pl-8 pr-7 rounded-lg bg-[#0b1018] border border-[#1f2937] focus:border-sky-500 focus:outline-none text-[11px] text-slate-200 placeholder:text-slate-500"
                      />
                      {streetQuery && (
                        <button
                          type="button"
                          onClick={() => setStreetQuery("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )}

                  <div className="max-h-40 overflow-y-auto space-y-0.5 pr-1">
                    {filteredStreets.length === 0 ? (
                      <p className="py-3 text-center text-[11px] text-slate-500">
                        No matching streets.
                      </p>
                    ) : (
                      filteredStreets.map((st) => {
                        const isEditing = editingStreetSlug === st.slug;
                        return (
                          <div
                            key={st.slug}
                            className="group flex items-center justify-between gap-1.5 px-2 py-1 rounded-lg hover:bg-[#101723] text-xs transition"
                          >
                            {isEditing ? (
                              <div className="flex items-center gap-1.5 flex-1 min-w-0">
                                <input
                                  type="text"
                                  autoFocus
                                  disabled={renamingStreet}
                                  value={editingStreetName}
                                  onFocus={(e) => e.target.select()}
                                  onChange={(e) =>
                                    setEditingStreetName(e.target.value)
                                  }
                                  onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      saveStreetRename(st.slug);
                                    } else if (e.key === "Escape") {
                                      e.preventDefault();
                                      cancelEditingStreet();
                                    }
                                  }}
                                  className="flex-1 min-w-0 h-6 px-2 rounded-md bg-[#0b1018] border border-emerald-500 text-xs text-white focus:outline-none"
                                />
                                <button
                                  type="button"
                                  disabled={renamingStreet}
                                  onClick={() => saveStreetRename(st.slug)}
                                  className="p-1 rounded-md bg-[#09241c] hover:bg-[#0e362a] border border-[#175743] text-emerald-300 shrink-0 cursor-pointer disabled:opacity-50"
                                  title="Save name (Enter)"
                                >
                                  {renamingStreet ? (
                                    <Loader2 className="w-3 h-3 animate-spin" />
                                  ) : (
                                    <Check className="w-3 h-3" />
                                  )}
                                </button>
                                <button
                                  type="button"
                                  disabled={renamingStreet}
                                  onClick={cancelEditingStreet}
                                  className="p-1 rounded-md bg-[#121a26] hover:bg-[#1d2838] border border-[#243043] text-slate-400 hover:text-white shrink-0 cursor-pointer"
                                  title="Cancel (Esc)"
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </div>
                            ) : (
                              <>
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  <input
                                    type="checkbox"
                                    checked={selectedStreets.has(st.slug)}
                                    onChange={() => toggleStreet(st.slug)}
                                    className="accent-emerald-500 rounded shrink-0 cursor-pointer"
                                  />
                                  <span
                                    onClick={() => toggleStreet(st.slug)}
                                    onDoubleClick={(e) => {
                                      e.stopPropagation();
                                      startEditingStreet(st);
                                    }}
                                    className="truncate text-slate-200 cursor-pointer select-none"
                                    title={`${st.name} (double-click to rename)`}
                                  >
                                    {st.name}
                                  </span>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    disabled={isJobRunning}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      startEditingStreet(st);
                                    }}
                                    className="p-1 rounded text-slate-500 hover:text-emerald-300 hover:bg-[#162231] opacity-0 group-hover:opacity-100 focus:opacity-100 disabled:hidden transition cursor-pointer"
                                    title="Edit street name"
                                  >
                                    <Pencil className="w-3 h-3" />
                                  </button>
                                  <span className="px-1.5 py-0.5 rounded bg-[#121a26] border border-[#202b3d] text-slate-300 text-[10px] font-mono tabular-nums">
                                    {st.count}
                                  </span>
                                </div>
                              </>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Step 2: Export Configuration */}
            <div className="space-y-3 pt-3 border-t border-[#18202c] mt-auto">
              <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                <span className="w-5 h-5 rounded-md bg-[#09241c] border border-[#175743] text-emerald-300 inline-flex items-center justify-center text-[10px] font-bold">
                  2
                </span>
                Export Configuration
                <SlidersHorizontal className="w-3.5 h-3.5 text-slate-600 ml-auto" />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">
                  Base Output Folder
                </label>
                <div className="h-9 flex items-center gap-2 px-3 rounded-xl bg-[#05080d] border border-[#1f2937] focus-within:border-emerald-500 transition">
                  <Folder className="w-4 h-4 text-emerald-400 shrink-0" />
                  <input
                    type="text"
                    value={outputDir}
                    onChange={(e) => setOutputDir(e.target.value)}
                    className="w-full bg-transparent text-xs font-mono text-slate-100 focus:outline-none"
                  />
                </div>
              </div>

              {/* Full-width 360° Resolution selector with pixel dimensions */}
              <div>
                <label className="block text-[11px] font-medium text-slate-400 mb-1">
                  360° Resolution
                </label>
                <select
                  value={zoom}
                  onChange={(e) => setZoom(Number(e.target.value))}
                  className="w-full h-9 px-2.5 rounded-xl bg-[#05080d] border border-[#1f2937] text-xs text-slate-100 focus:border-emerald-500 focus:outline-none transition"
                >
                  {ZOOM_OPTIONS.map((opt) => (
                    <option
                      key={opt.value}
                      value={opt.value}
                      className="bg-[#0b1018] text-slate-100"
                    >
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              {/* Aligned 3-column numeric parameters */}
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block text-[11px] font-medium text-slate-400 mb-1 truncate">
                    Spacing (m)
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="1"
                    value={minSpacing}
                    onChange={(e) => setMinSpacing(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-[#05080d] border border-[#1f2937] text-xs text-slate-100 tabular-nums focus:border-emerald-500 focus:outline-none transition"
                  />
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-400 mb-1 truncate">
                    Min Year
                  </label>
                  <input
                    type="number"
                    placeholder="e.g. 2023"
                    value={minYear}
                    onChange={(e) => setMinYear(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-[#05080d] border border-[#1f2937] text-xs text-slate-100 placeholder:text-slate-600 tabular-nums focus:border-emerald-500 focus:outline-none transition"
                  />
                </div>

                <div>
                  <label
                    className="block text-[11px] font-medium text-slate-400 mb-1 truncate"
                    title="Parallel download workers (1–20)"
                  >
                    Concurrency
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="20"
                    value={concurrency}
                    onChange={(e) => setConcurrency(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-xl bg-[#05080d] border border-[#1f2937] text-xs text-slate-100 tabular-nums focus:border-emerald-500 focus:outline-none transition"
                  />
                </div>
              </div>

              {/* Step 3: Download / Cancel Action */}
              {isJobRunning ? (
                <motion.button
                  type="button"
                  whileHover={{ scale: 1.015 }}
                  whileTap={{ scale: 0.98 }}
                  onClick={handleCancelJob}
                  className="btn-danger w-full h-10 px-4 rounded-xl text-xs font-bold tracking-wide flex items-center justify-center gap-2 transition cursor-pointer"
                >
                  <StopCircle className="w-4 h-4" />
                  <span>Cancel Batch Download</span>
                </motion.button>
              ) : (
                <motion.button
                  type="button"
                  whileHover={
                    !scanData || selectedPanoCount === 0 || startingJob
                      ? undefined
                      : { scale: 1.015 }
                  }
                  whileTap={
                    !scanData || selectedPanoCount === 0 || startingJob
                      ? undefined
                      : { scale: 0.98 }
                  }
                  disabled={!scanData || selectedPanoCount === 0 || startingJob}
                  onClick={handleStartDownload}
                  className="btn-download w-full h-10 px-4 rounded-xl text-xs font-bold tracking-wide flex items-center justify-center gap-2 transition cursor-pointer disabled:cursor-not-allowed"
                >
                  {startingJob ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Starting Batch...</span>
                    </>
                  ) : (
                    <>
                      <Download className="w-4 h-4" />
                      <span>
                        {selectedPanoCount > 0
                          ? `3. Download ${selectedPanoCount.toLocaleString()} Panos + CSV`
                          : "3. Download 360° Batch + CSV"}
                      </span>
                    </>
                  )}
                </motion.button>
              )}
            </div>
          </motion.aside>

          {/* Right Column: Flex Map + Status Bar + Aligned Bottom Split */}
          <main className="flex flex-col gap-3.5 min-w-0 lg:h-full lg:min-h-0">
            {/* Dimmed backdrop when map is expanded */}
            <AnimatePresence>
              {isMapExpanded && (
                <motion.div
                  key="map-backdrop"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  onClick={() => setIsMapExpanded(false)}
                  className="backdrop-dim fixed inset-0 z-40"
                />
              )}
            </AnimatePresence>

            {/* Expandable Map Container */}
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, delay: 0.05 }}
              className={
                isMapExpanded
                  ? "fixed inset-4 z-50 rounded-2xl border border-[#2a3649] bg-[#080c12] p-2 shadow-2xl flex flex-col"
                  : "panel-glass flex-1 min-h-[280px] rounded-2xl p-1.5 flex flex-col"
              }
            >
              <div className="relative flex-1 w-full h-full min-h-0">
                <MapPreview
                  scanId={scanData?.scan_id || null}
                  geojson={scanData?.geojson || null}
                  panos={visiblePanos}
                  downloadedIds={downloadedIds}
                  selectedId={selectedItem?.Panorama_Id || null}
                  onSelectPano={handleSelectPano}
                  isExpanded={isMapExpanded}
                  onToggleExpand={() => setIsMapExpanded((v) => !v)}
                />

                {/* Floating Live Progress Pill Inside Expanded Map */}
                <AnimatePresence>
                  {isMapExpanded && jobSummary && (
                    <motion.div
                      key="expanded-map-progress"
                      initial={{ opacity: 0, y: 16 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: 16 }}
                      transition={{ duration: 0.2 }}
                      className="map-glass absolute bottom-3 left-1/2 -translate-x-1/2 z-[450] w-[min(560px,calc(100%-24px))] rounded-2xl px-4 py-2.5 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-3 text-xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`px-2 py-0.5 rounded-md border text-[10px] font-bold uppercase ${statusBadgeStyle}`}
                          >
                            {jobSummary.status}
                          </span>
                          <span className="text-slate-200 font-medium tabular-nums truncate">
                            {jobSummary.completed.toLocaleString()} /{" "}
                            {jobSummary.total.toLocaleString()} saved
                          </span>
                        </div>
                        <div className="flex items-center gap-2.5 text-[11px] text-slate-400 tabular-nums shrink-0">
                          {isJobRunning && jobMetrics.speed ? (
                            <span className="text-sky-300 font-semibold">
                              {jobMetrics.speed} img/s
                            </span>
                          ) : null}
                          {isJobRunning ? (
                            <span>{formatEta(jobMetrics.etaSeconds)}</span>
                          ) : null}
                          <span className="font-bold text-white">
                            {jobPercent}%
                          </span>
                          {isJobRunning && (
                            <button
                              type="button"
                              onClick={handleCancelJob}
                              className="px-2 py-0.5 rounded-md bg-[#2b0c14] hover:bg-[#3f111d] border border-[#731c32] text-rose-200 text-[10px] font-semibold transition cursor-pointer"
                            >
                              Stop
                            </button>
                          )}
                        </div>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-[#131c29] overflow-hidden">
                        <div
                          className={`${progressFillClass} ${
                            isJobRunning ? "progress-shimmer" : ""
                          } h-full rounded-full transition-all duration-300`}
                          style={{ width: `${jobPercent}%` }}
                        />
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </motion.div>

            {/* Download Job Status Bar */}
            <AnimatePresence>
              {jobSummary && (
                <motion.div
                  key="job-status-bar"
                  initial={{ opacity: 0, y: -8, scale: 0.99 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -8 }}
                  transition={{ duration: 0.25 }}
                  className="panel-glass shrink-0 rounded-2xl px-4 py-3 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border text-[10px] font-bold uppercase tracking-wider ${statusBadgeStyle}`}
                      >
                        {isJobRunning ? (
                          <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
                        ) : jobSummary.status === "completed" ? (
                          <CheckCircle2 className="w-3 h-3" />
                        ) : null}
                        {jobSummary.status}
                      </span>

                      <span className="font-semibold text-slate-200 tabular-nums">
                        {jobSummary.completed.toLocaleString()}{" "}
                        <span className="text-slate-600">/</span>{" "}
                        {jobSummary.total.toLocaleString()} saved
                      </span>

                      {jobSummary.skipped > 0 && (
                        <span className="px-2 py-0.5 rounded-md bg-[#121a26] border border-[#202b3d] text-[11px] text-slate-300 tabular-nums">
                          {jobSummary.skipped.toLocaleString()} resumed
                        </span>
                      )}

                      {jobSummary.failed > 0 && (
                        <span className="px-2 py-0.5 rounded-md bg-[#2b0c14] border border-[#731c32] text-[11px] text-rose-300 tabular-nums">
                          {jobSummary.failed.toLocaleString()} failed
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-3 text-[11px] text-slate-400 tabular-nums">
                      {isJobRunning && jobMetrics.speed ? (
                        <span className="px-2 py-0.5 rounded-md bg-[#092033] border border-[#174e78] text-sky-300 font-semibold">
                          {jobMetrics.speed} img/s
                        </span>
                      ) : null}
                      {isJobRunning ? (
                        <span>{formatEta(jobMetrics.etaSeconds)}</span>
                      ) : null}
                      <span className="font-bold text-white text-xs">
                        {jobPercent}%
                      </span>
                    </div>
                  </div>

                  <div className="h-2 w-full rounded-full bg-[#131c29] overflow-hidden">
                    <div
                      className={`${progressFillClass} ${
                        isJobRunning ? "progress-shimmer" : ""
                      } h-full rounded-full transition-all duration-300`}
                      style={{ width: `${jobPercent}%` }}
                    />
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Bottom Split: Locked Equal-Height Batch Table + 360° Inspector */}
            <motion.div
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.35, delay: 0.1 }}
              className="shrink-0 grid grid-cols-1 xl:grid-cols-[1.35fr_1fr] gap-3.5 xl:h-[360px]"
            >
              {/* Compact Scrollable Batch Table */}
              <section className="panel-glass h-[360px] xl:h-full rounded-2xl flex flex-col overflow-hidden min-h-0">
                <div className="px-3.5 py-2.5 border-b border-[#18202c] flex flex-wrap items-center justify-between gap-2 shrink-0">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setBatchTab("saved")}
                      className={`relative px-2.5 py-1 rounded-lg text-xs font-semibold transition tabular-nums cursor-pointer ${
                        batchTab === "saved"
                          ? "text-white"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                    >
                      {batchTab === "saved" && (
                        <motion.span
                          layoutId="batch-tab-pill"
                          transition={SPRING_SNAPPY}
                          className="absolute inset-0 rounded-lg bg-[#141d2b] border border-[#29364a]"
                        />
                      )}
                      <span className="relative z-10">
                        Saved ({downloadedItems.length.toLocaleString()})
                      </span>
                    </button>
                    {failedItems.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setBatchTab("failed")}
                        className={`relative px-2.5 py-1 rounded-lg text-xs font-semibold transition tabular-nums cursor-pointer ${
                          batchTab === "failed"
                            ? "text-rose-200"
                            : "text-rose-400 hover:text-rose-200"
                        }`}
                      >
                        {batchTab === "failed" && (
                          <motion.span
                            layoutId="batch-tab-pill"
                            transition={SPRING_SNAPPY}
                            className="absolute inset-0 rounded-lg bg-[#2b0c14] border border-[#731c32]"
                          />
                        )}
                        <span className="relative z-10">
                          Failed ({failedItems.length.toLocaleString()})
                        </span>
                      </button>
                    )}
                  </div>

                  {batchTab === "saved" && downloadedItems.length > 0 && (
                    <div className="relative w-44 sm:w-56">
                      <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={batchQuery}
                        onChange={(e) => {
                          setBatchQuery(e.target.value);
                          setShowAllRows(false);
                        }}
                        placeholder="Filter image, street, or ID..."
                        className="w-full h-7 pl-8 pr-7 rounded-lg bg-[#0c111a] border border-[#1f2937] focus:border-emerald-500 focus:outline-none text-[11px] text-slate-200 placeholder:text-slate-500"
                      />
                      {batchQuery && (
                        <button
                          type="button"
                          onClick={() => setBatchQuery("")}
                          className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 cursor-pointer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex-1 min-h-0 overflow-auto">
                  {batchTab === "failed" ? (
                    <table className="w-full text-left border-collapse text-[11px]">
                      <thead className="sticky top-0 z-10 bg-[#0c111a] border-b border-[#1a2331] text-slate-400">
                        <tr>
                          <th className="py-2 px-3 font-semibold">Image_Name</th>
                          <th className="py-2 px-3 font-semibold">Panorama_Id</th>
                          <th className="py-2 px-3 font-semibold">Error</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#141c28]">
                        {failedItems.map((f, idx) => (
                          <tr
                            key={`${f.pano_id}-${idx}`}
                            className="text-rose-200"
                          >
                            <td className="py-2 px-3 font-mono whitespace-nowrap">
                              {f.image_name}
                            </td>
                            <td className="py-2 px-3 font-mono text-slate-400 whitespace-nowrap">
                              {f.pano_id}
                            </td>
                            <td className="py-2 px-3 break-words">{f.error}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : downloadedItems.length === 0 ? (
                    <div className="h-full flex flex-col items-center justify-center p-6 text-center gap-2">
                      <div className="w-10 h-10 rounded-xl bg-[#0d121a] border border-[#1d2736] flex items-center justify-center">
                        <FileSpreadsheet className="w-5 h-5 text-slate-600" />
                      </div>
                      <p className="text-xs font-semibold text-slate-400">
                        No panoramas downloaded yet
                      </p>
                      <p className="text-[11px] text-slate-500 max-w-xs">
                        Scan a GeoJSON area or URL list, then start a batch
                        download to stream saved frames here.
                      </p>
                    </div>
                  ) : filteredDownloaded.length === 0 ? (
                    <div className="h-full flex items-center justify-center p-6 text-center text-xs text-slate-500">
                      No saved panoramas match &ldquo;{batchQuery}&rdquo;.
                    </div>
                  ) : (
                    <>
                      <table className="w-full text-left border-collapse text-[11px]">
                        <thead className="sticky top-0 z-10 bg-[#0c111a] border-b border-[#1a2331] text-slate-400">
                          <tr>
                            <th className="py-2 px-3 font-semibold">
                              Image_Name
                            </th>
                            <th className="py-2 px-3 font-semibold">
                              Panorama_Id
                            </th>
                            <th className="py-2 px-3 font-semibold">
                              GeoLocation
                            </th>
                            <th className="py-2 px-3 font-semibold">
                              Compass_N
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[#121a26]">
                          {displayedRows.map((item) => {
                            const isSelected =
                              selectedItem?.Image_Path === item.Image_Path;
                            return (
                              <tr
                                key={item.Image_Path}
                                onClick={() => setSelectedItem(item)}
                                className={`cursor-pointer transition-colors duration-150 ${
                                  isSelected
                                    ? "bg-[#09241c] text-emerald-200"
                                    : "hover:bg-[#101723] text-slate-300"
                                }`}
                              >
                                <td className="py-1.5 px-3 font-mono whitespace-nowrap">
                                  <span className="inline-flex items-center gap-2">
                                    <span
                                      className={`w-1.5 h-1.5 rounded-full shrink-0 transition-colors ${
                                        isSelected
                                          ? "bg-amber-400"
                                          : "bg-emerald-500"
                                      }`}
                                    />
                                    {item.Image_Name}
                                  </span>
                                </td>
                                <td
                                  className="py-1.5 px-3 font-mono text-slate-400 whitespace-nowrap max-w-[140px] truncate"
                                  title={item.Panorama_Id}
                                >
                                  {item.Panorama_Id}
                                </td>
                                <td className="py-1.5 px-3 font-mono text-slate-400 whitespace-nowrap tabular-nums">
                                  {item.GeoLocation}
                                </td>
                                <td className="py-1.5 px-3 whitespace-nowrap tabular-nums">
                                  {item.Compass_N || "—"}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>

                      {!showAllRows &&
                        filteredDownloaded.length > INITIAL_VISIBLE_ROWS && (
                          <div className="p-2.5 text-center border-t border-[#18202c] bg-[#06090f]">
                            <button
                              type="button"
                              onClick={() => setShowAllRows(true)}
                              className="text-[11px] font-semibold text-sky-400 hover:text-sky-300 cursor-pointer"
                            >
                              Showing first {INITIAL_VISIBLE_ROWS} of{" "}
                              {filteredDownloaded.length.toLocaleString()} rows
                              — Show all
                            </button>
                          </div>
                        )}
                    </>
                  )}
                </div>
              </section>

              {/* Selected Pano Inspector */}
              <section className="panel-glass h-[360px] xl:h-full rounded-2xl p-3.5 flex flex-col gap-2.5 overflow-y-auto min-h-0">
                {!selectedItem ? (
                  <div className="h-full flex flex-col items-center justify-center text-center gap-2 px-4">
                    <div className="w-10 h-10 rounded-xl bg-[#0d121a] border border-[#1d2736] flex items-center justify-center">
                      <Compass className="w-5 h-5 text-slate-600" />
                    </div>
                    <p className="text-xs font-semibold text-slate-400">
                      360° Panorama Inspector
                    </p>
                    <p className="text-[11px] text-slate-500 max-w-xs">
                      Click any downloaded row or green map marker to preview
                      the 360° sphere and inspect metadata.
                    </p>
                  </div>
                ) : (
                  <AnimatePresence mode="wait">
                    <motion.div
                      key={selectedItem.Image_Path}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -4 }}
                      transition={{ duration: 0.16 }}
                      className="flex flex-col gap-2.5"
                    >
                      {/* Inspector Header + Controls */}
                      <div className="flex items-center justify-between gap-2 shrink-0">
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-white font-mono truncate">
                            {selectedItem.Image_Name}
                          </p>
                          {selectedItem.street_raw && (
                            <p className="text-[10px] text-emerald-400 truncate">
                              {selectedItem.street_raw}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <motion.button
                            type="button"
                            whileTap={{ scale: 0.9 }}
                            disabled={!hasPrev}
                            onClick={() => stepSelection(-1)}
                            className="p-1.5 rounded-lg bg-[#121924] hover:bg-[#1a2434] disabled:opacity-35 border border-[#243043] text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                            title="Previous panorama (Up Arrow)"
                          >
                            <ChevronLeft className="w-3.5 h-3.5" />
                          </motion.button>
                          <motion.button
                            type="button"
                            whileTap={{ scale: 0.9 }}
                            disabled={!hasNext}
                            onClick={() => stepSelection(1)}
                            className="p-1.5 rounded-lg bg-[#121924] hover:bg-[#1a2434] disabled:opacity-35 border border-[#243043] text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                            title="Next panorama (Down Arrow)"
                          >
                            <ChevronRight className="w-3.5 h-3.5" />
                          </motion.button>
                          {googleMapsUrl && (
                            <a
                              href={googleMapsUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="p-1.5 rounded-lg bg-[#121924] hover:bg-[#1a2434] border border-[#243043] text-sky-400 transition"
                              title="Open in Google Maps Street View"
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          )}
                        </div>
                      </div>

                      {/* Equirectangular Preview */}
                      <motion.div
                        whileHover={{ scale: 1.01 }}
                        whileTap={{ scale: 0.99 }}
                        onClick={() => setShowModal(true)}
                        className="relative group rounded-xl overflow-hidden border border-[#243043] bg-[#05080d] cursor-pointer aspect-[2/1] shrink-0"
                      >
                        <img
                          src={selectedImageUrl}
                          alt={selectedItem.Image_Name}
                          className="w-full h-full object-cover transition duration-300 group-hover:scale-[1.03]"
                        />
                        <div className="absolute inset-0 bg-[#030508] opacity-0 group-hover:opacity-65 transition" />
                        <div className="absolute inset-0 opacity-0 group-hover:opacity-100 transition flex items-center justify-center">
                          <span className="px-3.5 py-1.5 rounded-xl bg-[#080c12] border border-[#1d7a5c] text-xs font-semibold text-white flex items-center gap-1.5 shadow-xl">
                            <Maximize2 className="w-3.5 h-3.5 text-emerald-400" />
                            Open Interactive 360°
                          </span>
                        </div>
                      </motion.div>

                      {/* Metadata Details */}
                      <div className="space-y-1.5 text-[11px]">
                        <div className="flex items-start justify-between gap-2 p-2 rounded-lg bg-[#05080d] border border-[#18202c]">
                          <div className="flex items-start gap-2 min-w-0">
                            <Folder className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                            <div className="min-w-0">
                              <p className="text-[10px] text-slate-500 uppercase tracking-wider">
                                File location
                              </p>
                              <p className="text-slate-200 font-mono break-all">
                                {selectedItem.Image_Path}
                              </p>
                            </div>
                          </div>
                          <motion.button
                            type="button"
                            whileTap={{ scale: 0.85 }}
                            onClick={() =>
                              handleCopy("path", selectedItem.Image_Path)
                            }
                            className="p-1 rounded-md hover:bg-[#141d2b] text-slate-400 hover:text-white shrink-0 transition cursor-pointer"
                            title="Copy path"
                          >
                            {copiedKey === "path" ? (
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </motion.button>
                        </div>

                        <div className="grid grid-cols-2 gap-1.5">
                          <div className="flex items-start justify-between gap-1 p-2 rounded-lg bg-[#05080d] border border-[#18202c]">
                            <div className="flex items-start gap-1.5 min-w-0">
                              <Globe className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
                              <div className="min-w-0">
                                <p className="text-[10px] text-slate-500 uppercase tracking-wider">
                                  Pano ID
                                </p>
                                <p className="text-slate-200 font-mono truncate">
                                  {selectedItem.Panorama_Id}
                                </p>
                              </div>
                            </div>
                            <motion.button
                              type="button"
                              whileTap={{ scale: 0.85 }}
                              onClick={() =>
                                handleCopy("id", selectedItem.Panorama_Id)
                              }
                              className="p-1 rounded-md hover:bg-[#141d2b] text-slate-400 hover:text-white shrink-0 transition cursor-pointer"
                              title="Copy Panorama ID"
                            >
                              {copiedKey === "id" ? (
                                <Check className="w-3 h-3 text-emerald-400" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </motion.button>
                          </div>

                          <div className="flex items-start justify-between gap-1 p-2 rounded-lg bg-[#05080d] border border-[#18202c]">
                            <div className="flex items-start gap-1.5 min-w-0">
                              <MapPin className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
                              <div className="min-w-0">
                                <p className="text-[10px] text-slate-500 uppercase tracking-wider">
                                  Coordinates
                                </p>
                                <p className="text-slate-200 font-mono truncate tabular-nums">
                                  {selectedItem.GeoLocation}
                                </p>
                              </div>
                            </div>
                            <motion.button
                              type="button"
                              whileTap={{ scale: 0.85 }}
                              onClick={() =>
                                handleCopy("geo", selectedItem.GeoLocation)
                              }
                              className="p-1 rounded-md hover:bg-[#141d2b] text-slate-400 hover:text-white shrink-0 transition cursor-pointer"
                              title="Copy coordinates"
                            >
                              {copiedKey === "geo" ? (
                                <Check className="w-3 h-3 text-emerald-400" />
                              ) : (
                                <Copy className="w-3 h-3" />
                              )}
                            </motion.button>
                          </div>
                        </div>

                        <div className="grid grid-cols-4 gap-1.5 text-center">
                          <div className="p-1.5 rounded-lg bg-[#05080d] border border-[#18202c]">
                            <p className="text-[10px] text-slate-500">Heading</p>
                            <p className="text-slate-200 font-semibold tabular-nums">
                              {selectedItem.Compass_N || "N/A"}
                            </p>
                          </div>
                          <div className="p-1.5 rounded-lg bg-[#05080d] border border-[#18202c]">
                            <p className="text-[10px] text-slate-500">Date</p>
                            <p className="text-slate-200 font-semibold tabular-nums">
                              {selectedItem.date_taken || "N/A"}
                            </p>
                          </div>
                          <div className="p-1.5 rounded-lg bg-[#05080d] border border-[#18202c]">
                            <p className="text-[10px] text-slate-500">Res</p>
                            <p className="text-slate-200 font-semibold tabular-nums">
                              {selectedItem.resolution || "N/A"}
                            </p>
                          </div>
                          <div className="p-1.5 rounded-lg bg-[#05080d] border border-[#18202c]">
                            <p className="text-[10px] text-slate-500">Size</p>
                            <p className="text-slate-200 font-semibold tabular-nums">
                              {selectedItem.file_size_mb} MB
                            </p>
                          </div>
                        </div>
                      </div>
                    </motion.div>
                  </AnimatePresence>
                )}
              </section>
            </motion.div>
          </main>
        </div>

        {/* 360° Pannellum Preview Modal (Portal at z-9999) */}
        <AnimatePresence>
          {showModal && selectedItem && (
            <PanoModal
              imageUrl={selectedImageUrl}
              title={selectedItem.Image_Name}
              item={selectedItem}
              onClose={() => setShowModal(false)}
              onPrev={() => stepSelection(-1)}
              onNext={() => stepSelection(1)}
              hasPrev={hasPrev}
              hasNext={hasNext}
            />
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}