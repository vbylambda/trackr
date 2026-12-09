import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { deriveAccent, type AccentTokens } from "../lib/color";

export type HomeModule = "nowPlaying" | "minutes" | "topArtists" | "topTracks" | "recent" | "streaks" | "daily";
export type StatsChart = "overTime" | "clock" | "weekday" | "heatmap" | "byMonth" | "monthOfYear" | "byYear" | "calendar" | "extras";

export interface Settings {
  // Appearance
  accent: string;
  accentFromArt: boolean;
  glass: "off" | "subtle" | "full";
  background: "solid" | "ambient" | "mica" | "cover";
  density: "comfortable" | "compact";
  radius: number;
  fontScale: number;
  motion: "system" | "reduce" | "full";
  numberFormat: "locale" | "comma" | "space" | "plain";
  durationUnit: "auto" | "minutes" | "hours";
  // Layout
  homeModules: { id: HomeModule; on: boolean }[];
  homeListLength: 5 | 10;
  homePeriod: string;
  statsCharts: { id: StatsChart; on: boolean }[];
  defaultTab: "home" | "top" | "stats";
  defaultRank: "plays" | "minutes";
  topView: "list" | "grid";
  podium: boolean;
  showShareBars: boolean;
  showRankChange: boolean;
  sidebarCollapsed: boolean;
  // Counting (mirrors engine StatsSettings)
  minPlaySec: number;
  includeEstimated: boolean;
  includeIncognito: boolean;
  // Time
  timeZone: string;
  weekStart: 0 | 1;
  clock: "12" | "24";
  avgBasis: "calendar" | "active";
  // Spotify
  pollMinutes: number;
  nowPlayingSec: number;
  // Insights (UI-only; kept in localStorage on desktop too)
  /** Minimum streams in the period for an item to appear in "notable" lists. */
  notableArtist: number;
  notableTrack: number;
  notableAlbum: number;
  /** Rows shown before "Show more" in Insights lists. */
  insightListLength: 3 | 5 | 10;
  /** Silence that ends a listening session. */
  sessionGapMin: number;
  /** How far ahead "On this day" looks when nothing falls on today. */
  anniversaryWindowDays: number;
  /** Minimum average streams per month for the "most unusual artist" chart. */
  zMinAvg: number;
  /** Variety chart: artists or tracks. */
  diversityKind: "artist" | "track";
  /** Discovery-year chart: by first listen of the artist or the track. */
  discoveryKind: "artist" | "track";
  raceTopN: 5 | 10 | 15;
  raceStep: "week" | "month";
  /** Milliseconds per race frame at 1x. */
  raceFrameMs: number;
  cumulativeTopN: 3 | 5 | 8;
  /** Ask before deleting a single stream (bulk deletes always ask). */
  confirmSingleDelete: boolean;
  // System (desktop)
  /** Closing the window hides Trackr in the tray instead of quitting. */
  closeToTray: boolean;
}

/** Trackr always uses UK time (BST included), whatever the device says. */
export const APP_TIME_ZONE = "Europe/London";

export const DEFAULTS: Settings = {
  accent: "#1ed760",
  accentFromArt: false,
  glass: "subtle",
  background: "ambient",
  density: "comfortable",
  radius: 12,
  fontScale: 100,
  motion: "system",
  numberFormat: "locale",
  durationUnit: "auto",
  homeModules: [
    { id: "nowPlaying", on: true },
    { id: "minutes", on: true },
    { id: "topArtists", on: true },
    { id: "topTracks", on: true },
    { id: "recent", on: true },
    { id: "streaks", on: true },
    { id: "daily", on: true },
  ],
  homeListLength: 5,
  homePeriod: "4w",
  statsCharts: [
    { id: "overTime", on: true },
    { id: "clock", on: true },
    { id: "weekday", on: true },
    { id: "heatmap", on: true },
    { id: "byMonth", on: true },
    { id: "monthOfYear", on: true },
    { id: "byYear", on: true },
    { id: "calendar", on: true },
    { id: "extras", on: true },
  ],
  defaultTab: "home",
  defaultRank: "plays",
  topView: "list",
  podium: false,
  showShareBars: true,
  showRankChange: true,
  sidebarCollapsed: false,
  minPlaySec: 30,
  includeEstimated: true,
  includeIncognito: true,
  timeZone: APP_TIME_ZONE,
  weekStart: 1,
  clock: "24",
  avgBasis: "calendar",
  pollMinutes: 30,
  nowPlayingSec: 5,
  notableArtist: 50,
  notableTrack: 25,
  notableAlbum: 40,
  insightListLength: 5,
  sessionGapMin: 20,
  anniversaryWindowDays: 14,
  zMinAvg: 1,
  diversityKind: "artist",
  discoveryKind: "artist",
  raceTopN: 10,
  raceStep: "month",
  raceFrameMs: 700,
  cumulativeTopN: 5,
  confirmSingleDelete: true,
  closeToTray: false,
};

export const GROUPS: Record<string, (keyof Settings)[]> = {
  appearance: ["accent", "accentFromArt", "glass", "background", "density", "radius", "fontScale", "motion", "numberFormat", "durationUnit"],
  layout: ["homeModules", "homeListLength", "homePeriod", "statsCharts", "defaultTab", "defaultRank", "topView", "podium", "showShareBars", "showRankChange", "sidebarCollapsed"],
  counting: ["minPlaySec", "includeEstimated", "includeIncognito"],
  time: ["timeZone", "weekStart", "clock", "avgBasis"],
  spotify: ["pollMinutes", "nowPlayingSec"],
  insights: ["notableArtist", "notableTrack", "notableAlbum", "insightListLength", "sessionGapMin", "anniversaryWindowDays", "zMinAvg", "diversityKind", "discoveryKind", "raceTopN", "raceStep", "raceFrameMs", "cumulativeTopN", "confirmSingleDelete"],
};

/**
 * Where settings persist. The browser uses localStorage; the desktop app can
 * pass the backend's SettingsStore (same get/patch shape) instead.
 */
export interface SettingsPersistence {
  load(): Partial<Settings> | null;
  save(s: Settings): void;
}

export const localPersistence: SettingsPersistence = {
  load() {
    try {
      const raw = localStorage.getItem("stats.settings.v1");
      return raw ? (JSON.parse(raw) as Partial<Settings>) : null;
    } catch {
      return null;
    }
  },
  save(s) {
    try {
      localStorage.setItem("stats.settings.v1", JSON.stringify(s));
    } catch {
      /* storage unavailable: settings last for this session only */
    }
  },
};

function merge(saved: Partial<Settings> | null): Settings {
  const s = { ...DEFAULTS, ...(saved ?? {}), timeZone: APP_TIME_ZONE };
  // Keep module lists complete if new modules were added since saving.
  const fix = <T extends { id: string }>(list: T[], def: T[]) => [...list.filter((x) => def.some((d) => d.id === x.id)), ...def.filter((d) => !list.some((x) => x.id === d.id))];
  s.homeModules = fix(s.homeModules, DEFAULTS.homeModules);
  s.statsCharts = fix(s.statsCharts, DEFAULTS.statsCharts);
  return s;
}

interface Ctx {
  settings: Settings;
  set: <K extends keyof Settings>(key: K, value: Settings[K]) => void;
  patch: (p: Partial<Settings>) => void;
  resetGroup: (group: keyof typeof GROUPS) => void;
  resetAll: () => void;
  accent: AccentTokens;
  /** Set by the now-playing card when "accent from album art" is on. */
  setArtAccent: (hex: string | null) => void;
  reducedMotion: boolean;
}

const SettingsCtx = createContext<Ctx | null>(null);

export function SettingsProvider({ children, persistence = localPersistence }: { children: ReactNode; persistence?: SettingsPersistence }) {
  const [settings, setSettings] = useState<Settings>(() => merge(persistence.load()));
  const [artAccent, setArtAccent] = useState<string | null>(null);
  const [sysReduce, setSysReduce] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);

  useEffect(() => {
    const mq = matchMedia("(prefers-reduced-motion: reduce)");
    const on = () => setSysReduce(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  useEffect(() => persistence.save(settings), [settings, persistence]);

  const patch = useCallback((p: Partial<Settings>) => setSettings((s) => ({ ...s, ...p })), []);
  const set = useCallback(<K extends keyof Settings>(k: K, v: Settings[K]) => setSettings((s) => ({ ...s, [k]: v })), []);
  const resetGroup = useCallback((g: keyof typeof GROUPS) => {
    setSettings((s) => {
      const next = { ...s };
      for (const k of GROUPS[g]) (next as Record<string, unknown>)[k] = DEFAULTS[k];
      return next;
    });
  }, []);
  const resetAll = useCallback(() => setSettings(DEFAULTS), []);

  const effectiveAccent = settings.accentFromArt && artAccent ? artAccent : settings.accent;
  const accent = useMemo(() => deriveAccent(effectiveAccent), [effectiveAccent]);
  const reducedMotion = settings.motion === "reduce" || (settings.motion === "system" && sysReduce);

  // Push tokens to CSS custom properties.
  useEffect(() => {
    const r = document.documentElement;
    r.style.setProperty("--accent", accent.accent);
    r.style.setProperty("--accent-text", accent.accentText);
    r.style.setProperty("--accent-hover", accent.hover);
    r.style.setProperty("--accent-pressed", accent.pressed);
    r.style.setProperty("--on-accent", accent.onAccent);
    r.style.setProperty("--accent-rgb", accent.rgb);
    accent.ramp.forEach((c, i) => r.style.setProperty(`--ramp-${i}`, c));
    r.style.setProperty("--radius", `${settings.radius}px`);
    r.style.setProperty("--font-scale", String(settings.fontScale / 100));
    r.dataset.glass = settings.glass;
    r.dataset.bg = settings.background;
    r.dataset.density = settings.density;
    r.dataset.motion = reducedMotion ? "reduce" : "full";
  }, [accent, settings.radius, settings.fontScale, settings.glass, settings.background, settings.density, reducedMotion]);

  const value = useMemo<Ctx>(() => ({ settings, set, patch, resetGroup, resetAll, accent, setArtAccent, reducedMotion }), [settings, set, patch, resetGroup, resetAll, accent, reducedMotion]);
  return <SettingsCtx.Provider value={value}>{children}</SettingsCtx.Provider>;
}

export function useSettings(): Ctx {
  const c = useContext(SettingsCtx);
  if (!c) throw new Error("useSettings outside SettingsProvider");
  return c;
}
