import { lazy, Suspense, useEffect, useState } from "react";
import { SettingsProvider, useSettings, type SettingsPersistence } from "./state/settings";
import { useSettingsSync } from "./state/settings-sync";
import { UpdateBanner } from "./components/UpdateBanner";
import { DataProvider, useData } from "./state/data";
import { navigate, useRoute } from "./state/router";
import { Sidebar, TabBar, SearchPalette } from "./components/Shell";
import { Home } from "./pages/Home";
import { Top } from "./pages/Top";
import { Onboarding } from "./pages/Onboarding";
import type { DataSource } from "./data/types";
import "@fontsource-variable/inter";
import "./styles.css";
import "./extras.css";

// Pages other than Home and Top load on first visit, so start-up parses
// and keeps in memory only what the first screen needs.
const Stats = lazy(() => import("./pages/Stats").then((m) => ({ default: m.Stats })));
const SettingsPage = lazy(() => import("./pages/Settings").then((m) => ({ default: m.SettingsPage })));
const Insights = lazy(() => import("./pages/Insights").then((m) => ({ default: m.Insights })));
const Streams = lazy(() => import("./pages/Streams").then((m) => ({ default: m.Streams })));
const ArtistPage = lazy(() => import("./pages/Detail").then((m) => ({ default: m.ArtistPage })));
const TrackPage = lazy(() => import("./pages/Detail").then((m) => ({ default: m.TrackPage })));
const PlaylistPage = lazy(() => import("./pages/Playlist").then((m) => ({ default: m.PlaylistPage })));
const AlbumPage = lazy(() => import("./pages/Detail").then((m) => ({ default: m.AlbumPage })));
const Compare = lazy(() => import("./pages/Compare").then((m) => ({ default: m.Compare })));

/**
 * The whole UI. The desktop app renders <App source={tauriSource} />, the
 * browser demo renders it with the demo source; nothing else differs.
 */
export default function App({ source, persistence }: { source: DataSource; persistence?: SettingsPersistence }) {
  return (
    <SettingsProvider persistence={persistence}>
      <DataProvider source={source}>
        <Shell />
      </DataProvider>
    </SettingsProvider>
  );
}

function Shell() {
  const route = useRoute();
  const { settings, patch } = useSettings();
  if (import.meta.env.DEV) (window as unknown as { __settings: unknown }).__settings = { get: () => settings, patch }; // browser tests
  const { source, version } = useData();
  const [search, setSearch] = useState(false);
  const [hasData, setHasData] = useState<boolean | null>(null);
  useSettingsSync(source);
  useEffect(() => { void source.system?.setCloseToTray(settings.closeToTray).catch(() => {}); }, [source, settings.closeToTray]);

  // Re-checked on every data change, so the first sync or import replaces the welcome screen by itself.
  useEffect(() => { source.hasData().then(setHasData); }, [source, version]);

  // Stream-counting settings live in the engine.
  useEffect(() => {
    const cur = source.getStatsSettings();
    const next = { minPlayMs: settings.minPlaySec * 1000, includeEstimated: settings.includeEstimated, includeIncognito: settings.includeIncognito, timeZone: settings.timeZone };
    if (cur.minPlayMs !== next.minPlayMs || cur.includeEstimated !== next.includeEstimated || cur.includeIncognito !== next.includeIncognito || cur.timeZone !== next.timeZone) source.setStatsSettings(next);
  }, [source, settings.minPlaySec, settings.includeEstimated, settings.includeIncognito, settings.timeZone]);

  useEffect(() => {
    if (route.path.length === 0) navigate([settings.defaultTab], undefined, true);
  }, [route.path.length, settings.defaultTab]);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setSearch((s) => !s); }
      if (e.key === "/" && !(e.target instanceof HTMLInputElement) && !(e.target instanceof HTMLTextAreaElement)) { e.preventDefault(); setSearch(true); }
    };
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, []);

  // Cover-art background follows now playing.
  useEffect(() => {
    if (settings.background !== "cover" || !source.nowPlaying) return;
    // Only touch the root style when the cover changes: any write there
    // restyles the whole page, and now playing reports every few seconds.
    let current = "";
    return source.nowPlaying.subscribe((np) => {
      const next = np.imageUrl ? `url("${np.imageUrl}")` : "none";
      if (next !== current) document.documentElement.style.setProperty("--cover-url", (current = next));
    });
  }, [settings.background, source]);

  // Scroll to top on page change.
  const pageKey = route.path.join("/");
  useEffect(() => { document.querySelector(".main")?.scrollTo({ top: 0 }); window.scrollTo({ top: 0 }); }, [pageKey]);

  const tab = route.path[0] ?? settings.defaultTab;
  const navTab = ["artist", "track", "album", "playlist"].includes(tab) ? (route.query.get("from") ?? "top") : tab === "streams" ? "settings" : tab === "compare" ? (route.path[1] === "periods" ? "stats" : "top") : tab;

  let page;
  if (hasData === false && tab !== "settings") page = <Onboarding />;
  else switch (tab) {
    case "top": page = <Top />; break;
    case "stats": page = <Stats />; break;
    case "insights": page = <Insights />; break;
    case "compare": page = <Compare />; break;
    case "streams": page = <Streams />; break;
    case "settings": page = <SettingsPage />; break;
    case "artist": page = <ArtistPage key={pageKey} />; break;
    case "track": page = <TrackPage key={pageKey} />; break;
    case "album": page = <AlbumPage key={pageKey} />; break;
    case "playlist": page = <PlaylistPage key={pageKey} />; break;
    default: page = <Home />;
  }

  return (
    <div className={`app ${settings.sidebarCollapsed ? "nav-collapsed" : ""}`}>
      <div className="backdrop" aria-hidden="true" />
      <Sidebar active={navTab} onSearch={() => setSearch(true)} />
      <main className="main" key={tab}><Suspense fallback={null}>{page}</Suspense></main>
      <TabBar active={navTab} />
      <UpdateBanner />
      <button className="fab-search glass-nav" onClick={() => setSearch(true)} aria-label="Search"><SearchIcon /></button>
      <SearchPalette open={search} onClose={() => setSearch(false)} />
    </div>
  );
}

function SearchIcon() {
  return <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="11" cy="11" r="8" /><path d="M21 21l-4.35-4.35" /></svg>;
}
