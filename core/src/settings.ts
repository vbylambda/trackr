import type { DbAdapter } from "./db/adapter.js";
import type { StatsSettings } from "./stats/engine.js";
import { systemTimeZone } from "./util/time.js";

/**
 * All user settings, persisted as one JSON document in kv ('settings').
 * Every value is validated on load and on write: an unknown key is dropped,
 * a bad value falls back to its default, so a damaged or older settings
 * blob can never break the app.
 */
export interface AppSettings {
  appearance: {
    accent: string; // #rrggbb
    accentMode: "fixed" | "album-art";
    glass: "off" | "subtle" | "full";
    background: "mica" | "solid" | "cover";
    density: "comfortable" | "compact";
    cornerRadius: number; // px, 0–24
    fontScale: number; // 0.85–1.3
    reduceMotion: "system" | "on" | "off";
    numberFormat: "comma" | "space" | "locale";
    durationUnit: "minutes" | "hours" | "auto";
  };
  layout: {
    defaultTab: "home" | "top" | "stats" | "settings";
    defaultRankBy: "plays" | "minutes";
    homeModules: string[]; // order = display order; absent = hidden
    homePeriod: "4w" | "6m" | "1y";
    homeListLength: 5 | 10;
    statsCharts: string[];
    topView: "list" | "grid";
    podium: boolean;
    showRankChange: boolean;
  };
  counting: {
    minPlayMs: number; // 0–60000
    includeEstimated: boolean;
    includeIncognito: boolean;
  };
  time: {
    timeZone: string; // IANA
    weekStart: 0 | 1; // 0 = Sunday, 1 = Monday
    clock: "12h" | "24h";
  };
  spotify: {
    pollMinutes: number; // 5–120
    nowPlayingSeconds: number; // 3–60, while visible
    nowPlayingHiddenSeconds: number; // 15–600, when hidden/tray
    enrichmentEnabled: boolean;
    enrichmentIntervalMs: number; // 200–5000 between requests
  };
  /**
   * Always-on sync server (../cloud). When enabled, the server is the only
   * thing that polls Spotify and this device pulls from it; `spotify.pollMinutes`
   * then no longer applies. The server's API token lives in the OS secret
   * store, never here.
   */
  cloud: {
    enabled: boolean;
    url: string; // https://… (or http://127.0.0.1… for local testing); "" = not set
    pullMinutes: number; // 1–60: how often this device pulls from the server
    downloadExports: boolean; // import export files other devices uploaded
  };
  system: {
    startWithWindows: boolean;
    minimiseToTray: boolean;
    closeToTray: boolean;
    autoBackupDays: number; // 0 = off, else every N days
  };
}

export const DEFAULT_APP_SETTINGS: AppSettings = {
  appearance: {
    accent: "#1DB954",
    accentMode: "fixed",
    glass: "subtle",
    background: "mica",
    density: "comfortable",
    cornerRadius: 12,
    fontScale: 1,
    reduceMotion: "system",
    numberFormat: "locale",
    durationUnit: "auto",
  },
  layout: {
    defaultTab: "home",
    defaultRankBy: "plays",
    homeModules: ["nowPlaying", "minutes", "topArtists", "topTracks", "recent", "streaks", "daily"],
    homePeriod: "4w",
    homeListLength: 5,
    // Ids match the UI's chart ids (frontend/src/state/settings.tsx).
    statsCharts: ["overTime", "clock", "weekday", "heatmap", "byMonth", "monthOfYear", "byYear", "calendar", "extras"],
    topView: "list",
    podium: false,
    showRankChange: true,
  },
  counting: { minPlayMs: 30_000, includeEstimated: true, includeIncognito: true },
  time: { timeZone: systemTimeZone(), weekStart: 1, clock: "24h" },
  spotify: { pollMinutes: 30, nowPlayingSeconds: 5, nowPlayingHiddenSeconds: 60, enrichmentEnabled: true, enrichmentIntervalMs: 500 },
  cloud: { enabled: false, url: "", pullMinutes: 5, downloadExports: true },
  system: { startWithWindows: false, minimiseToTray: true, closeToTray: false, autoBackupDays: 7 },
};

export type SettingsGroup = keyof AppSettings;
export type SettingsPatch = { [G in SettingsGroup]?: Partial<AppSettings[G]> };

const KV_KEY = "settings";

// ---------------------------------------------------------------- validation

type Rule = (v: unknown, fallback: unknown) => unknown;
const oneOf = (...opts: unknown[]): Rule => (v, d) => (opts.includes(v) ? v : d);
const num = (min: number, max: number, int = false): Rule => (v, d) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, int ? Math.round(v) : v)) : d;
const bool: Rule = (v, d) => (typeof v === "boolean" ? v : d);
const hex: Rule = (v, d) => (typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toUpperCase() : d);
const strList = (allowed?: readonly string[]): Rule => (v, d) =>
  Array.isArray(v) && v.every((x) => typeof x === "string") ? [...new Set(v as string[])].filter((x) => !allowed || allowed.includes(x)) : d;
const serverUrl: Rule = (v, d) => {
  if (v === "") return "";
  if (typeof v !== "string") return d;
  try {
    const u = new URL(v.trim());
    const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return d;
    return u.origin;
  } catch {
    return d;
  }
};
const tz: Rule = (v, d) => {
  if (typeof v !== "string") return d;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: v });
    return v;
  } catch {
    return d;
  }
};

const RULES: { [G in SettingsGroup]: { [K in keyof AppSettings[G]]: Rule } } = {
  appearance: {
    accent: hex,
    accentMode: oneOf("fixed", "album-art"),
    glass: oneOf("off", "subtle", "full"),
    background: oneOf("mica", "solid", "cover"),
    density: oneOf("comfortable", "compact"),
    cornerRadius: num(0, 24, true),
    fontScale: num(0.85, 1.3),
    reduceMotion: oneOf("system", "on", "off"),
    numberFormat: oneOf("comma", "space", "locale"),
    durationUnit: oneOf("minutes", "hours", "auto"),
  },
  layout: {
    defaultTab: oneOf("home", "top", "stats", "settings"),
    defaultRankBy: oneOf("plays", "minutes"),
    homeModules: strList(DEFAULT_APP_SETTINGS.layout.homeModules),
    homePeriod: oneOf("4w", "6m", "1y"),
    homeListLength: oneOf(5, 10),
    // "dayOfWeek" was this list's old name for the UI's "weekday" chart; the
    // mismatch meant the UI could never save "weekday" or "extras".
    statsCharts: (v, d) => strList(DEFAULT_APP_SETTINGS.layout.statsCharts)(Array.isArray(v) ? v.map((x) => (x === "dayOfWeek" ? "weekday" : x)) : v, d),
    topView: oneOf("list", "grid"),
    podium: bool,
    showRankChange: bool,
  },
  counting: { minPlayMs: num(0, 60_000, true), includeEstimated: bool, includeIncognito: bool },
  time: { timeZone: tz, weekStart: oneOf(0, 1), clock: oneOf("12h", "24h") },
  spotify: {
    pollMinutes: num(5, 120, true),
    nowPlayingSeconds: num(3, 60, true),
    nowPlayingHiddenSeconds: num(15, 600, true),
    enrichmentEnabled: bool,
    enrichmentIntervalMs: num(200, 5000, true),
  },
  cloud: { enabled: bool, url: serverUrl, pullMinutes: num(1, 60, true), downloadExports: bool },
  system: { startWithWindows: bool, minimiseToTray: bool, closeToTray: bool, autoBackupDays: num(0, 365, true) },
};

/** Returns a complete, valid settings object from anything (partial, old, damaged). */
export function sanitizeSettings(input: unknown, base: AppSettings = DEFAULT_APP_SETTINGS): AppSettings {
  const src = (input && typeof input === "object" ? input : {}) as Record<string, Record<string, unknown> | undefined>;
  const out = {} as Record<string, Record<string, unknown>>;
  for (const g of Object.keys(RULES) as SettingsGroup[]) {
    const rules = RULES[g] as Record<string, Rule>;
    const given = src[g] && typeof src[g] === "object" ? src[g]! : {};
    const fallback = base[g] as unknown as Record<string, unknown>;
    out[g] = {};
    for (const k of Object.keys(rules)) out[g]![k] = k in given ? rules[k]!(given[k], fallback[k]) : fallback[k];
  }
  return out as unknown as AppSettings;
}

/** The subset the stats engine needs. */
export function statsSettingsFrom(s: AppSettings): StatsSettings {
  return { ...s.counting, timeZone: s.time.timeZone };
}

// ---------------------------------------------------------------- store

export class SettingsStore {
  private current: AppSettings = DEFAULT_APP_SETTINGS;
  private listeners = new Set<(s: AppSettings, changed: SettingsGroup[]) => void>();

  private constructor(private readonly db: DbAdapter) {}

  static async load(db: DbAdapter): Promise<SettingsStore> {
    const store = new SettingsStore(db);
    const [row] = await db.select<{ value: string }>("SELECT value FROM kv WHERE key = ?", [KV_KEY]);
    let parsed: unknown = {};
    if (row) {
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = {}; // damaged blob: fall back to defaults rather than failing
      }
    }
    store.current = sanitizeSettings(parsed);
    return store;
  }

  get(): AppSettings {
    return this.current;
  }

  /** Validates, persists (single atomic statement) and notifies. Returns the stored result. */
  async patch(patch: SettingsPatch): Promise<AppSettings> {
    const merged: Record<string, unknown> = {};
    for (const g of Object.keys(this.current) as SettingsGroup[]) {
      merged[g] = { ...(this.current[g] as object), ...((patch[g] as object | undefined) ?? {}) };
    }
    const next = sanitizeSettings(merged, this.current);
    const changed = (Object.keys(next) as SettingsGroup[]).filter((g) => JSON.stringify(next[g]) !== JSON.stringify(this.current[g]));
    if (changed.length === 0) return this.current;
    await this.db.execute(
      "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      [KV_KEY, JSON.stringify(next)],
    );
    this.current = next;
    for (const l of this.listeners) l(next, changed);
    return next;
  }

  /** Resets one group (or everything) to defaults. */
  reset(group?: SettingsGroup): Promise<AppSettings> {
    if (!group) return this.patch(structuredClone(DEFAULT_APP_SETTINGS) as SettingsPatch);
    return this.patch({ [group]: structuredClone(DEFAULT_APP_SETTINGS[group]) } as SettingsPatch);
  }

  subscribe(cb: (s: AppSettings, changed: SettingsGroup[]) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

// ---------------------------------------------------------------- accent helpers

/** WCAG relative luminance of a #rrggbb colour. */
export function luminance(hexColour: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hexColour.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

export function contrastRatio(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x! + 0.05) / (y! + 0.05);
}

/** Black or white text on the accent, whichever contrasts more. */
export function textOnAccent(accent: string): "#000000" | "#FFFFFF" {
  return contrastRatio(accent, "#000000") >= contrastRatio(accent, "#FFFFFF") ? "#000000" : "#FFFFFF";
}
