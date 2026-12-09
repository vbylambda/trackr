/**
 * DataSource for the desktop app. It takes the object returned by
 * desktop/src/backend.ts `backend()` plus that file's helper functions, so
 * this package needs no Tauri imports. Wiring (in desktop/src/main.tsx):
 *
 *   import App from "../../frontend/src/App";
 *   import { createTauriSource, tauriPersistence } from "../../frontend/src/data/tauri-source";
 *   import * as be from "./backend";
 *   const b = await be.backend();
 *   const source = createTauriSource(b, be);
 *   root.render(<App source={source} persistence={tauriPersistence(b.settings)} />);
 */
import type { StatsEngine } from "@core/stats/engine";
import type { DbAdapter } from "@core/db/adapter";
import type { SettingsStore, AppSettings, SettingsPatch } from "@core/settings";
import { listSyncGaps } from "@core/spotify/sync";
import { EngineStats, makeEditsApi } from "./engine-source";
import { cloudSyncState } from "@core/cloud/sync";
import type { CloudInfo, DataSource, NowPlaying, StatsSettings } from "./types";
import { DEFAULTS, localPersistence, type Settings, type SettingsPersistence } from "../state/settings";

interface CloudStatusLike {
  signed_in: boolean;
  reauth_by: number | null;
  auth_error: { message: string } | null;
  last_poll: { at: number; error: string | null } | null;
  last_success_at: number | null;
  poll_every_minutes: number;
  latest_seq: number;
}
interface BackendLike {
  db: DbAdapter;
  mode?: "cloud" | "direct";
  stats: StatsEngine;
  settings: SettingsStore;
  tokens: { isSignedIn(): Promise<boolean> };
  nowPlaying: { subscribe(cb: (n: NowPlaying) => void): () => void };
  /** Fires when background work (sync, artwork lookups) changed the data. */
  changes?: { subscribe(cb: () => void): () => void };
  /** The non-overlapping sync scheduler (pull from the server, or poll Spotify). */
  sync?: { runNow(): Promise<unknown> };
  /** The sync-server client in cloud mode (main API token). */
  cloud?: {
    createPairingCode(): Promise<{ code: string; expires_at: number }>;
    listDevices(): Promise<{ devices: { id: string; name: string; created_at: number; last_seen_at: number; revoked_at: number | null }[]; migrated: boolean; me?: string }>;
    revokeDevice(id: string): Promise<unknown>;
    getSettings(): Promise<{ items: { key: string; value: string; updated_at: number }[] }>;
    putSettings(items: readonly { key: string; value: string; updated_at: number }[]): Promise<{ items: { key: string; value: string; updated_at: number }[] }>;
  } | null;
}
interface Helpers {
  pickAndImportExport(): Promise<{ inserted: number; duplicates: number } | null>;
  spotifySignIn(): Promise<unknown>;
  syncNow(): Promise<{ fetched: number; inserted: number }>;
  cloudStatus?(): Promise<CloudStatusLike | null>;
  connectCloud?(url: string, apiToken: string): Promise<unknown>;
  disconnectCloud?(): Promise<void>;
  backupNow?(): Promise<unknown>;
  listBackups?(): Promise<{ path: string; bytes: number; modifiedMs: number }[]>;
  restoreBackup?(path: string): Promise<unknown>;
  autostart?: { get(): Promise<boolean>; set(on: boolean): Promise<void> };
  setCloseToTray?(on: boolean): Promise<void>;
  updates?: {
    current(): Promise<string>;
    check(): Promise<{ version: string; notes: string | null; date: string | null } | null>;
    install(onProgress?: (done: number, total: number | null) => void): Promise<void>;
  };
}

export function createTauriSource(b: BackendLike, fns: Helpers): DataSource {
  const stats = new EngineStats(b.db, {}, b.stats);
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  // Repaint whenever counting/time settings change in the store.
  b.settings.subscribe((_s, changed) => {
    if (changed.includes("counting") || changed.includes("time")) emit();
  });
  // New plays from a background sync, and artwork as it arrives.
  b.changes?.subscribe(emit);
  return {
    kind: "tauri",
    label: b.mode === "cloud" ? "Your library (stats.db on this PC, synced from your server)" : "Your library (stats.db on this PC)",
    stats,
    getStatsSettings: () => b.stats.settings,
    setStatsSettings(patch: Partial<StatsSettings>) {
      // The store persists and pushes the change into the engine itself.
      void b.settings.patch({
        counting: { minPlayMs: patch.minPlayMs, includeEstimated: patch.includeEstimated, includeIncognito: patch.includeIncognito },
        time: patch.timeZone ? { timeZone: patch.timeZone } : undefined,
      } as SettingsPatch);
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    nowPlaying: b.nowPlaying,
    async hasData() {
      const [r] = await b.db.select<{ n: number }>("SELECT EXISTS(SELECT 1 FROM plays) AS n");
      return !!r?.n;
    },
    async importExport() {
      const r = await fns.pickAndImportExport();
      emit();
      return r ? `${r.inserted.toLocaleString()} new plays, ${r.duplicates.toLocaleString()} already there` : null;
    },
    syncGaps: () => listSyncGaps(b.db),
    edits: makeEditsApi(
      b.db,
      () => b.stats.settings.timeZone,
      () => {
        emit();
        // Send the change to the sync server (and so to other devices) soon.
        if (b.mode === "cloud") void (b.sync ? b.sync.runNow() : fns.syncNow()).catch(() => {});
      },
      async () => {
        if (b.mode !== "cloud") return null;
        const st = await cloudSyncState(b.db);
        return st.editsUnsupported ? "Your sync server needs updating before edits reach your other devices. They are kept on this PC until then." : null;
      },
      b.mode === "cloud",
    ),
    enrichmentStatus: () => stats.enrichmentStatus(),
    backups: fns.backupNow && fns.listBackups && fns.restoreBackup
      ? {
          list: () => fns.listBackups!(),
          create: async () => { await fns.backupNow!(); },
          async restore(path: string) {
            await fns.restoreBackup!(path);
            location.reload();
          },
        }
      : undefined,
    system: fns.autostart && fns.setCloseToTray ? { autostart: fns.autostart, setCloseToTray: fns.setCloseToTray } : undefined,
    updates: fns.updates,
    spotify: {
      isConnected: () => b.tokens.isSignedIn(),
      async connect() {
        await fns.spotifySignIn();
        emit();
      },
      async syncNow() {
        const r = await fns.syncNow();
        emit();
        return `${r.fetched} fetched, ${r.inserted} new`;
      },
    },
    cloud: fns.cloudStatus && fns.connectCloud && fns.disconnectCloud
      ? {
          async info(): Promise<CloudInfo> {
            const url = b.settings.get().cloud?.url || null;
            if (b.mode !== "cloud") return { connected: false, url };
            try {
              const st = await fns.cloudStatus!();
              if (!st) return { connected: false, url };
              return {
                connected: true,
                url,
                signedIn: st.signed_in,
                reauthBy: st.reauth_by,
                authError: st.auth_error?.message ?? null,
                lastPollAt: st.last_poll?.at ?? null,
                lastPollError: st.last_poll?.error ?? null,
                lastSuccessAt: st.last_success_at,
                pollEveryMinutes: st.poll_every_minutes,
                playsOnServer: st.latest_seq,
              };
            } catch (e) {
              return { connected: true, url, error: e instanceof Error ? e.message : String(e) };
            }
          },
          async connect(url, apiToken) {
            await fns.connectCloud!(url, apiToken);
          },
          disconnect: () => fns.disconnectCloud!(),
          async connectSpotify() {
            await fns.spotifySignIn();
          },
          ...(b.cloud
            ? { createPairingCode: () => b.cloud!.createPairingCode(), devices: () => b.cloud!.listDevices(), revokeDevice: (id: string) => b.cloud!.revokeDevice(id),
                settings: { get: async () => (await b.cloud!.getSettings()).items, put: async (items) => (await b.cloud!.putSettings(items)).items } }
            : {}),
        }
      : undefined,
  };
}

/**
 * Persists UI settings into the backend's SettingsStore (the stats.db kv
 * table). The few UI-only options the store has no field for (share bars,
 * sidebar state, average basis, the "ambient" background) stay in
 * localStorage on top.
 */
export function tauriPersistence(store: SettingsStore): SettingsPersistence {
  return {
    load() {
      const a = store.get();
      const local = localPersistence.load() ?? {};
      return { ...local, ...fromApp(a), background: local.background === "ambient" ? "ambient" : fromApp(a).background };
    },
    save(s) {
      localPersistence.save(s);
      void store.patch(toApp(s));
    },
  };
}

function fromApp(a: AppSettings): Partial<Settings> {
  const mods = (ids: string[], def: { id: string; on: boolean }[]) => [
    ...ids.filter((id) => def.some((d) => d.id === id)).map((id) => ({ id, on: true })),
    ...def.filter((d) => !ids.includes(d.id)).map((d) => ({ id: d.id, on: false })),
  ];
  return {
    accent: a.appearance.accent,
    accentFromArt: a.appearance.accentMode === "album-art",
    glass: a.appearance.glass,
    background: a.appearance.background,
    density: a.appearance.density,
    radius: a.appearance.cornerRadius,
    fontScale: Math.round(a.appearance.fontScale * 100),
    motion: a.appearance.reduceMotion === "on" ? "reduce" : a.appearance.reduceMotion === "off" ? "full" : "system",
    numberFormat: a.appearance.numberFormat,
    durationUnit: a.appearance.durationUnit,
    defaultTab: a.layout.defaultTab === "settings" ? "home" : a.layout.defaultTab,
    defaultRank: a.layout.defaultRankBy,
    homeModules: mods(a.layout.homeModules, DEFAULTS.homeModules) as Settings["homeModules"],
    homePeriod: a.layout.homePeriod,
    homeListLength: a.layout.homeListLength,
    statsCharts: mods(a.layout.statsCharts, DEFAULTS.statsCharts) as Settings["statsCharts"],
    topView: a.layout.topView,
    podium: a.layout.podium,
    showRankChange: a.layout.showRankChange,
    minPlaySec: Math.round(a.counting.minPlayMs / 1000),
    includeEstimated: a.counting.includeEstimated,
    includeIncognito: a.counting.includeIncognito,
    timeZone: a.time.timeZone,
    weekStart: a.time.weekStart,
    clock: a.time.clock === "12h" ? "12" : "24",
    pollMinutes: a.spotify.pollMinutes,
    nowPlayingSec: a.spotify.nowPlayingSeconds,
  };
}

function toApp(s: Settings): SettingsPatch {
  return {
    appearance: {
      accent: s.accent,
      accentMode: s.accentFromArt ? "album-art" : "fixed",
      glass: s.glass,
      background: s.background === "ambient" ? "solid" : s.background,
      density: s.density,
      cornerRadius: s.radius,
      fontScale: s.fontScale / 100,
      reduceMotion: s.motion === "reduce" ? "on" : s.motion === "full" ? "off" : "system",
      numberFormat: s.numberFormat === "plain" ? "locale" : s.numberFormat,
      durationUnit: s.durationUnit,
    },
    layout: {
      defaultTab: s.defaultTab,
      defaultRankBy: s.defaultRank,
      homeModules: s.homeModules.filter((m) => m.on).map((m) => m.id),
      homePeriod: s.homePeriod as "4w" | "6m" | "1y",
      homeListLength: s.homeListLength,
      statsCharts: s.statsCharts.filter((m) => m.on).map((m) => m.id),
      topView: s.topView,
      podium: s.podium,
      showRankChange: s.showRankChange,
    },
    counting: { minPlayMs: s.minPlaySec * 1000, includeEstimated: s.includeEstimated, includeIncognito: s.includeIncognito },
    time: { timeZone: s.timeZone, weekStart: s.weekStart, clock: s.clock === "12" ? "12h" : "24h" },
    spotify: { pollMinutes: s.pollMinutes, nowPlayingSeconds: s.nowPlayingSec },
  };
}
