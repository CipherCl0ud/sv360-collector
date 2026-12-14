import { useState } from "react";
import {
  BrowserRouter,
  NavLink,
  useLocation,
  useNavigate,
} from "react-router-dom";
import { Globe2, Layers, PenTool, Radar } from "lucide-react";
import CollectorPage from "./pages/CollectorPage";
import DrawStudioPage from "./pages/DrawStudioPage";
import VectorStudioPage from "./pages/VectorStudioPage";

function AppShell() {
  const location = useLocation();
  const navigate = useNavigate();

  // Shared cross-page workspace state
  const [activeScan, setActiveScan] = useState(null);
  const [activeJob, setActiveJob] = useState(null);
  const [drawnGeojson, setDrawnGeojson] = useState({
    type: "FeatureCollection",
    features: [],
  });
  const [vectorBoundary, setVectorBoundary] = useState(null);
  const [pendingDrawnScan, setPendingDrawnScan] = useState(null);

  const handleDetect360FromDraw = (geojson, officialOnly) => {
    setPendingDrawnScan({
      id: Date.now(),
      geojson,
      officialOnly,
    });
    navigate("/");
  };

  const handleExtractVectorsFromDraw = (geojson) => {
    setVectorBoundary(geojson);
    navigate("/vectors");
  };

  const navItems = [
    { to: "/", label: "360° Collector", icon: Radar },
    {
      to: "/draw",
      label: "Draw Studio",
      icon: PenTool,
      badge: drawnGeojson?.features?.length || null,
    },
    { to: "/vectors", label: "Vector Studio", icon: Layers },
  ];

  const path = location.pathname;
  const isDraw = path === "/draw";
  const isVectors = path === "/vectors";
  const isCollector = !isDraw && !isVectors;
  const isBusy = activeJob?.status === "running";

  return (
    <div className="min-h-screen flex flex-col text-slate-100 relative">
      {/* Shared animated emerald backdrop across all pages */}
      <div className={`aurora-stage ${isBusy ? "aurora-boost" : ""}`}>
        <div className="aurora-orb aurora-orb-1" />
        <div className="aurora-orb aurora-orb-2" />
        <div className="aurora-orb aurora-orb-3" />
      </div>

      {/* Persistent Multipage Top Navbar */}
      <nav className="header-glass sticky top-0 z-40 px-4 py-2.5 h-14 flex items-center">
        <div className="max-w-[1800px] w-full mx-auto flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center">
              <Globe2 className="w-4 h-4 text-emerald-400" />
            </div>
            <div className="leading-tight">
              <div className="text-sm font-bold tracking-tight text-white">
                SV360 Collector
              </div>
              <div className="text-[10px] text-emerald-300/80">
                360° Street View • GeoJSON Draw • OSM Vectors
              </div>
            </div>
          </div>

          <div className="flex items-center gap-1.5 bg-[#080f18] p-1 rounded-xl border border-[#1d2b3c]">
            {navItems.map(({ to, label, icon: Icon, badge }) => (
              <NavLink
                key={to}
                to={to}
                end={to === "/"}
                className={({ isActive }) =>
                  `px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition ${
                    isActive
                      ? "bg-[#0a2d22] text-emerald-300 border border-[#1a6b51]"
                      : "text-slate-400 hover:text-slate-100 border border-transparent"
                  }`
                }
              >
                <Icon className="w-3.5 h-3.5" />
                {label}
                {badge ? (
                  <span className="ml-0.5 px-1.5 py-0.5 rounded-full text-[10px] bg-emerald-500/20 text-emerald-300">
                    {badge}
                  </span>
                ) : null}
              </NavLink>
            ))}
          </div>

          <div className="hidden md:flex items-center gap-2 text-[11px] text-slate-400">
            {activeJob?.status === "running" && (
              <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-medium">
                Downloading {activeJob.completed}/{activeJob.total}
              </span>
            )}
            {activeScan && (
              <span className="px-2.5 py-1 rounded-full bg-sky-500/10 border border-sky-500/30 text-sky-300 font-mono">
                Scan #{activeScan.scan_id} ({activeScan.total})
              </span>
            )}
          </div>
        </div>
      </nav>

      {/* Keep all 3 pages mounted so drawn GeoJSON, active scans, and OSM vectors persist across tabs */}
      <div className={isCollector ? "flex-1 flex flex-col min-h-0" : "hidden"}>
        <CollectorPage
          pendingDrawnScan={pendingDrawnScan}
          onConsumedDrawnScan={() => setPendingDrawnScan(null)}
          onScanChange={setActiveScan}
          onJobChange={setActiveJob}
        />
      </div>

      <div className={isDraw ? "flex-1 flex flex-col min-h-0" : "hidden"}>
        <DrawStudioPage
          isVisible={isDraw}
          drawnGeojson={drawnGeojson}
          onChangeDrawnGeojson={setDrawnGeojson}
          onDetect360={handleDetect360FromDraw}
          onExtractVectors={handleExtractVectorsFromDraw}
        />
      </div>

      <div className={isVectors ? "flex-1 flex flex-col min-h-0" : "hidden"}>
        <VectorStudioPage
          isVisible={isVectors}
          activeScan={activeScan}
          activeJob={activeJob}
          drawnGeojson={drawnGeojson}
          vectorBoundary={vectorBoundary}
          onSetVectorBoundary={setVectorBoundary}
        />
      </div>
    </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AppShell />
    </BrowserRouter>
  );
}