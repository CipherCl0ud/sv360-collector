import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { motion } from "motion/react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Loader2,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

export default function PanoModal({
  imageUrl,
  title,
  item,
  onClose,
  onPrev,
  onNext,
  hasPrev = false,
  hasNext = false,
}) {
  const viewerContainerRef = useRef(null);
  const viewerInstanceRef = useRef(null);
  const [isFullscreenModal, setIsFullscreenModal] = useState(false);
  const [loading, setLoading] = useState(true);

  const googleMapsUrl = item?.Panorama_Id
    ? `https://www.google.com/maps/@?api=1&map_action=pano&pano=${encodeURIComponent(
        item.Panorama_Id
      )}`
    : "";

  // Keyboard shortcuts inside 360° viewer
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose?.();
      } else if (e.key === "ArrowLeft" && hasPrev) {
        e.preventDefault();
        onPrev?.();
      } else if (e.key === "ArrowRight" && hasNext) {
        e.preventDefault();
        onNext?.();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, onPrev, onNext, hasPrev, hasNext]);

  // Initialize / swap Pannellum viewer cleanly
  useEffect(() => {
    if (!viewerContainerRef.current || !imageUrl) return;
    const pannellum = window.pannellum;
    if (!pannellum) return;

    setLoading(true);
    if (viewerInstanceRef.current) {
      try {
        viewerInstanceRef.current.destroy();
      } catch {
        // Ignore cleanup errors
      }
      viewerInstanceRef.current = null;
    }

    const parsedHeading = item?.Compass_N
      ? parseFloat(String(item.Compass_N).replace(/[^\d.-]/g, ""))
      : 0;

    const viewer = pannellum.viewer(viewerContainerRef.current, {
      type: "equirectangular",
      panorama: imageUrl,
      autoLoad: true,
      compass: true,
      northOffset: Number.isFinite(parsedHeading) ? parsedHeading : 0,
      showControls: false, // Using crisp custom dark UI controls below
      hfov: 100,
      minHfov: 35,
      maxHfov: 120,
      mouseZoom: true,
    });

    viewer.on("load", () => setLoading(false));
    viewer.on("error", () => setLoading(false));
    viewerInstanceRef.current = viewer;

    return () => {
      if (viewerInstanceRef.current) {
        try {
          viewerInstanceRef.current.destroy();
        } catch {
          // Ignore
        }
        viewerInstanceRef.current = null;
      }
    };
  }, [imageUrl, item?.Compass_N]);

  // Resize WebGL canvas smoothly when toggling expanded modal size
  useEffect(() => {
    const resizeTimer = setTimeout(() => {
      try {
        viewerInstanceRef.current?.resize();
      } catch {
        // Ignore
      }
    }, 240);
    return () => clearTimeout(resizeTimer);
  }, [isFullscreenModal]);

  const handleZoomIn = () => {
    const v = viewerInstanceRef.current;
    if (!v) return;
    v.setHfov(Math.max(35, v.getHfov() - 14), 220);
  };

  const handleZoomOut = () => {
    const v = viewerInstanceRef.current;
    if (!v) return;
    v.setHfov(Math.min(120, v.getHfov() + 14), 220);
  };

  const handleResetView = () => {
    const v = viewerInstanceRef.current;
    if (!v) return;
    v.setPitch(0, 260);
    v.setYaw(0, 260);
    v.setHfov(100, 260);
  };

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      onClick={onClose}
      className="backdrop-dim fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-5"
    >
      <motion.div
        layout
        initial={{ opacity: 0, scale: 0.94, y: 14 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 10 }}
        transition={{ type: "spring", stiffness: 380, damping: 32 }}
        onClick={(e) => e.stopPropagation()}
        className={`flex flex-col rounded-2xl border border-[#2a3649] bg-[#070b11] shadow-2xl overflow-hidden ${
          isFullscreenModal
            ? "w-full h-full"
            : "w-full max-w-6xl h-[82vh]"
        }`}
      >
        {/* Modal Header */}
        <div className="px-4 py-3 border-b border-[#1a2331] bg-[#05080d] flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-sm font-bold text-white font-mono truncate">
              {title}
            </h2>
            <p className="text-[11px] text-slate-400 truncate mt-0.5 tabular-nums">
              {item?.Panorama_Id}
              {item?.GeoLocation ? ` • ${item.GeoLocation}` : ""}
              {item?.Compass_N ? ` • North: ${item.Compass_N}` : ""}
              {item?.resolution ? ` • ${item.resolution}` : ""}
            </p>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {(onPrev || onNext) && (
              <div className="flex items-center gap-1 mr-1">
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.92 }}
                  disabled={!hasPrev}
                  onClick={onPrev}
                  className="p-1.5 rounded-lg bg-[#111823] hover:bg-[#1a2434] disabled:opacity-35 border border-[#243043] text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                  title="Previous panorama (Left Arrow)"
                >
                  <ChevronLeft className="w-4 h-4" />
                </motion.button>
                <motion.button
                  type="button"
                  whileTap={{ scale: 0.92 }}
                  disabled={!hasNext}
                  onClick={onNext}
                  className="p-1.5 rounded-lg bg-[#111823] hover:bg-[#1a2434] disabled:opacity-35 border border-[#243043] text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                  title="Next panorama (Right Arrow)"
                >
                  <ChevronRight className="w-4 h-4" />
                </motion.button>
              </div>
            )}

            {googleMapsUrl && (
              <a
                href={googleMapsUrl}
                target="_blank"
                rel="noreferrer"
                className="p-1.5 rounded-lg bg-[#111823] hover:bg-[#1a2434] border border-[#243043] text-sky-400 transition"
                title="Open in Google Maps Street View"
              >
                <ExternalLink className="w-4 h-4" />
              </a>
            )}

            <motion.button
              type="button"
              whileTap={{ scale: 0.92 }}
              onClick={() => setIsFullscreenModal((v) => !v)}
              className="p-1.5 rounded-lg bg-[#111823] hover:bg-[#1a2434] border border-[#243043] text-slate-200 hover:text-emerald-300 transition cursor-pointer"
              title={isFullscreenModal ? "Restore window" : "Fill screen"}
            >
              {isFullscreenModal ? (
                <Minimize2 className="w-4 h-4" />
              ) : (
                <Maximize2 className="w-4 h-4" />
              )}
            </motion.button>

            <motion.button
              type="button"
              whileTap={{ scale: 0.92 }}
              onClick={onClose}
              className="p-1.5 rounded-lg bg-[#111823] hover:bg-[#2b0c14] border border-[#243043] hover:border-[#731c32] text-slate-200 hover:text-rose-200 transition cursor-pointer"
              title="Close (Esc)"
            >
              <X className="w-4 h-4" />
            </motion.button>
          </div>
        </div>

        {/* 360° Canvas Area */}
        <div className="relative flex-1 min-h-0 bg-[#030508]">
          <div ref={viewerContainerRef} className="w-full h-full" />

          {/* Crisp Custom Top-Left Zoom & Reset Controls */}
          <div className="absolute top-3 left-3 z-20 flex flex-col gap-1.5">
            <div className="map-glass flex flex-col rounded-xl overflow-hidden">
              <motion.button
                type="button"
                whileTap={{ scale: 0.9 }}
                onClick={handleZoomIn}
                className="p-2 text-slate-100 hover:text-emerald-300 hover:bg-[#141d2b] border-b border-[#1f2937] transition cursor-pointer"
                title="Zoom in"
              >
                <ZoomIn className="w-4 h-4" />
              </motion.button>
              <motion.button
                type="button"
                whileTap={{ scale: 0.9 }}
                onClick={handleZoomOut}
                className="p-2 text-slate-100 hover:text-emerald-300 hover:bg-[#141d2b] border-b border-[#1f2937] transition cursor-pointer"
                title="Zoom out"
              >
                <ZoomOut className="w-4 h-4" />
              </motion.button>
              <motion.button
                type="button"
                whileTap={{ scale: 0.9 }}
                onClick={handleResetView}
                className="p-2 text-slate-100 hover:text-sky-300 hover:bg-[#141d2b] transition cursor-pointer"
                title="Reset camera"
              >
                <RotateCcw className="w-4 h-4" />
              </motion.button>
            </div>
          </div>

          {/* Subtle Loading Overlay */}
          {loading && (
            <div className="absolute inset-0 z-10 bg-[#030508]/75 flex items-center justify-center pointer-events-none">
              <div className="map-glass px-4 py-2.5 rounded-xl flex items-center gap-2.5 text-xs text-slate-200">
                <Loader2 className="w-4 h-4 text-emerald-400 animate-spin" />
                <span>Loading 360° sphere...</span>
              </div>
            </div>
          )}
        </div>
      </motion.div>
    </motion.div>,
    document.body
  );
}