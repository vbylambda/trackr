// Wires the TypeScript core (../core) to Tauri. The real UI imports from here.
import Database from "@tauri-apps/plugin-sql";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open } from "@tauri-apps/plugin-dialog";
import { readDir, readTextFile } from "@tauri-apps/plugin-fs";
import { start, cancel, onUrl } from "@fabianlars/tauri-plugin-oauth";
import { check as checkForUpdate, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { getVersion } from "@tauri-apps/api/app";
import { enable as autostartEnable, disable as autostartDisable, isEnabled as autostartIsEnabled } from "@tauri-apps/plugin-autostart";
import {
  TauriSqlAdapter,
  migrate,
  checkIntegrity,
  kvGet,
  kvSet,
  StatsEngine,
  SettingsStore,
  statsSettingsFrom,
  recomputeLocalTimes,
  TokenManager,
  TauriSecretStore,
  TauriOAuthListener,
  SpotifyClient,
  signIn,
  syncRecentlyPlayed,
  PollScheduler,
  NowPlayingPoller,
  EnrichmentQueue,
  EnrichmentRunner,
  refreshPlaylistNames,
  dataRevision,
  importExport,
  CloudClient,
  CloudTokenSource,
  pullFromCloud,
  uploadExportFiles,
  type AccessTokenSource,
  type CloudStatus,
  type ExportFile,
  type ImportOptions,
  type IntegrityReport,
  type BackupInfo,
} from "stats-app-core";

export const DB_URL = "sqlite:stats.db";
export const REDIRECT_PORT = 43821;
export const CLIENT_ID: string | undefined = import.meta.env.VITE_SPOTIFY_CLIENT_ID || undefined;
const auth = { clientId: CLIENT_ID ?? "", redirectUri: `http://127.0.0.1:${REDIRECT_PORT}/callback` };

const CLOUD_TOKEN_KEY = "cloud.api_token";
const secrets = new TauriSecretStore(invoke);

export interface Backend {
  db: TauriSqlAdapter;
  stats: StatsEngine;
  settings: SettingsStore;
  /**
   * "cloud": the always-on server polls Spotify and this app pulls from it;
   * Spotify tokens come from the server. "direct": this app signs in to
   * Spotify and polls it itself while open (the original behaviour).
   */
  mode: "cloud" | "direct";
  cloud: CloudClient | null;
  tokens: AccessTokenSource;
  spotify: SpotifyClient;
  nowPlaying: NowPlayingPoller;
  sync: PollScheduler;
  /** Background artist/album artwork lookups (kicked at start-up and after each sync). */
  enrichment: EnrichmentRunner;
  /**
   * Fires when the database's data revision moved after background work
   * (a sync pull, a batch of artwork), so open screens re-query.
   */
  changes: { subscribe(cb: () => void): () => void };
  schemaVersion: number;
  /** Result of the quick check run at start-up. If not ok, offer restoreBackup(). */
  integrity: IntegrityReport;
}

let instance: Promise<Backend> | null = null;

/** Opens (or returns) the backend. Safe to call from anywhere. */
export function backend(): Promise<Backend> {
  instance ??= boot().catch((e) => {
    instance = null; // allow a retry after e.g. a restore
    throw e;
  });
  return instance;
}

async function boot(): Promise<Backend> {
  const db = await TauriSqlAdapter.open(DB_URL, Database.load);
  // Check the file before changing anything. A failed check does not stop
  // the app; the UI shows it and offers to restore a backup.
  const integrity = await checkIntegrity(db, "quick");
  const schemaVersion = await migrate(db, {
    beforeMigrate: async (from, to) => {
      await db.backup(`pre-migrate-v${from}-to-v${to}`);
    },
  });
  await maybeAutoBackup(db);

  const settings = await SettingsStore.load(db);
  const s = settings.get();
  // Trackr is fixed to UK time. A database whose local times were computed
  // in another zone (older versions used the PC's zone) is converted once.
  const applied = await kvGet(db, "settings.timezone_applied");
  if (applied && applied !== s.time.timeZone) await recomputeLocalTimes(db, s.time.timeZone);
  const stats = new StatsEngine(db, statsSettingsFrom(s));
  const cloudToken = s.cloud.enabled && s.cloud.url ? await secrets.get(CLOUD_TOKEN_KEY) : null;
  const cloud = cloudToken ? new CloudClient({ url: s.cloud.url, apiToken: cloudToken }) : null;
  const mode: Backend["mode"] = cloud ? "cloud" : "direct";
  const tokens: AccessTokenSource = cloud ? new CloudTokenSource(cloud) : new TokenManager(auth, secrets);
  const spotify = new SpotifyClient(tokens);

  // Background work changes the database without the UI asking; tell the UI
  // when the data revision moved (a no-op sync doesn't bump it).
  const changeListeners = new Set<() => void>();
  let seenRev = await dataRevision(db);
  const announceIfChanged = async () => {
    const rev = await dataRevision(db).catch(() => seenRev);
    if (rev === seenRev) return;
    seenRev = rev;
    changeListeners.forEach((l) => l());
  };
  const changes = {
    subscribe(cb: () => void) {
      changeListeners.add(cb);
      return () => void changeListeners.delete(cb);
    },
  };

  const enrichment = new EnrichmentRunner(
    () => new EnrichmentQueue(db, spotify, { minIntervalMs: settings.get().spotify.enrichmentIntervalMs }),
    {
      enabled: () => settings.get().spotify.enrichmentEnabled,
      onBatch: () => void announceIfChanged(),
      onError: console.error,
    },
  );
  // After each sync: show what it brought in, then look up artwork for anything new.
  const afterSync = async () => {
    await announceIfChanged();
    void refreshPlaylistNames(db, spotify).then((n) => { if (n) void announceIfChanged(); }).catch(console.error);
    void enrichment.kick();
  };

  const sync = cloud
    ? new PollScheduler(() => pullCloud(db, cloud, settings, () => nowPlaying.idleSince()).finally(afterSync), s.cloud.pullMinutes * 60_000, console.error)
    : new PollScheduler(() => syncRecentlyPlayed(db, spotify, { timeZone: settings.get().time.timeZone }).finally(afterSync), s.spotify.pollMinutes * 60_000, console.error);
  let lastEarlySync = 0;
  const nowPlaying = new NowPlayingPoller(spotify, tokens, {
    visibleMs: s.spotify.nowPlayingSeconds * 1000,
    hiddenMs: s.spotify.nowPlayingHiddenSeconds * 1000,
    // A new track means the previous one finished: pull it into the
    // database soon, but at most every 2 minutes.
    onTrackChange: () => {
      if (Date.now() - lastEarlySync > 120_000) {
        lastEarlySync = Date.now();
        void sync.runNow();
      }
    },
  });
  document.addEventListener("visibilitychange", () => nowPlaying.setVisible(document.visibilityState === "visible"));

  settings.subscribe(async (next, changed) => {
    if (changed.includes("counting") || changed.includes("time")) stats.updateSettings(statsSettingsFrom(next));
    if (changed.includes("time") && (await kvGet(db, "settings.timezone_applied")) !== next.time.timeZone) {
      await recomputeLocalTimes(db, next.time.timeZone);
    }
    if (changed.includes("spotify")) {
      if (next.spotify.enrichmentEnabled) void enrichment.kick();
      else enrichment.stop();
    }
  });

  // Cloud pulls don't need a Spotify sign-in on this PC.
  if (cloud || (await tokens.isSignedIn())) sync.start();
  return { db, stats, settings, mode, cloud, tokens, spotify, nowPlaying, sync, enrichment, changes, schemaVersion, integrity };
}

/** When this app last asked the server for an early Spotify poll. */
let lastPollNowAt = 0;

/**
 * One sync with the server: ask it to poll Spotify now (so plays show up
 * within minutes while the app is open; the server ignores this if it
 * polled in the last minute), then pull. Takes a backup before importing an
 * export another device uploaded.
 *
 * The early poll is skipped when the now-playing poller has seen nothing
 * playing on the account since a minute before the last early poll: no new
 * play can exist, and the server's own 15-minute cron still runs. When the
 * poller isn't running (another page is open) it always asks, as before.
 */
async function pullCloud(db: TauriSqlAdapter, cloud: CloudClient, settings: SettingsStore, idleSince: () => number | null = () => null) {
  const quiet = idleSince();
  if (quiet === null || quiet > lastPollNowAt - 60_000) {
    lastPollNowAt = Date.now();
    await cloud.pollNow().catch(() => {}); // a failed poll still lets us pull what the cron stored
  }
  const s = settings.get();
  return pullFromCloud(db, cloud, {
    timeZone: s.time.timeZone,
    includeExports: s.cloud.downloadExports,
    beforeImport: async () => {
      await db.backup("pre-import");
    },
  });
}

/** Takes a backup when the last one is older than the configured interval. */
async function maybeAutoBackup(db: TauriSqlAdapter): Promise<void> {
  const raw = await kvGet(db, "settings");
  let days = 7;
  try {
    days = Number(JSON.parse(raw ?? "{}")?.system?.autoBackupDays ?? 7);
  } catch {
    /* defaults */
  }
  if (!days) return;
  const last = Number((await kvGet(db, "backup.last_auto")) ?? 0);
  const [{ n }] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays");
  if (n > 0 && Date.now() - last > days * 86_400_000) {
    await db.backup("auto");
    await kvSet(db, "backup.last_auto", String(Date.now()));
  }
}

// ---------------------------------------------------------------- data management

/** Folder picker + recursive read of every .json in it, then import. A backup is taken first. */
export async function pickAndImportExport(opts: ImportOptions = {}) {
  // recursive: true grants the file-system scope for exactly this folder and its
  // subfolders (Tauri adds dialog-picked paths to the scope), so the app needs
  // no standing read access to the rest of the disk.
  const dir = await open({ directory: true, recursive: true, title: "Choose your Spotify Extended Streaming History folder" });
  if (!dir || Array.isArray(dir)) return null;
  const files: ExportFile[] = [];
  const walk = async (path: string) => {
    for (const e of await readDir(path)) {
      const child = `${path}\\${e.name}`;
      if (e.isDirectory) await walk(child);
      else if (e.isFile && e.name.toLowerCase().endsWith(".json")) files.push({ name: e.name, text: await readTextFile(child) });
    }
  };
  await walk(dir);
  const { db, settings, cloud, enrichment } = await backend();
  const [{ n }] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays");
  if (n > 0) await db.backup("pre-import");
  const result = await importExport(db, files, { timeZone: settings.get().time.timeZone, ...opts });
  void enrichment.kick(); // artwork for the newly imported tracks
  // Share the export with every other device through the sync server. A
  // failed upload doesn't undo the local import; importing again retries it.
  let cloudUpload: { uploaded: number; alreadyOnServer: number } | { error: string } | null = null;
  if (cloud) {
    try {
      const r = await uploadExportFiles(cloud, files, { db });
      cloudUpload = { uploaded: r.uploaded.length, alreadyOnServer: r.alreadyOnServer.length };
    } catch (e) {
      cloudUpload = { error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ...result, cloudUpload };
}

export async function backupNow(): Promise<BackupInfo> {
  return (await backend()).db.backup("manual");
}

export const listBackups = (): Promise<BackupInfo[]> => TauriSqlAdapter.listBackups();

/** Full integrity check (slower than the start-up one). */
export async function fullIntegrityCheck(): Promise<IntegrityReport> {
  return checkIntegrity((await backend()).db, "full");
}

/**
 * Restores a backup. The current database is backed up first (if it can be
 * read), then replaced; the backend is reopened. Callers should re-render.
 */
export async function restoreBackup(path: string): Promise<Backend> {
  const current = await backend().catch(() => null);
  if (current) {
    current.sync.stop();
    current.nowPlaying.stop();
    current.enrichment.stop();
    await current.db.backup("pre-restore").catch(() => {});
    await current.db.restore(path);
  } else {
    await invoke("db_restore", { db: DB_URL, backupPath: path });
  }
  instance = null;
  return backend();
}

// ---------------------------------------------------------------- Spotify

export async function spotifySignIn() {
  const cur = await backend();
  if (cur.cloud) {
    // The server holds the Spotify sign-in: open Spotify's page; it redirects back to the server.
    const { url } = await cur.cloud.startSignIn();
    await openUrl(url);
    return null;
  }
  if (!CLIENT_ID) throw new Error("Set VITE_SPOTIFY_CLIENT_ID in desktop/.env.local first.");
  const b = cur;
  if (!(b.tokens instanceof TokenManager)) throw new Error("Unexpected token source in direct mode.");
  const tokens = b.tokens;
  const listener = await TauriOAuthListener.start({ start, cancel, onUrl }, REDIRECT_PORT);
  const set = await signIn(auth, { openUrl, listener, tokens });
  b.sync.start(); // its first run kicks enrichment
  b.nowPlaying.refreshNow();
  return set;
}

export async function syncNow(): Promise<{ fetched: number; inserted: number; gap: { from: number; to: number } | null }> {
  const { db, spotify, settings, cloud } = await backend();
  if (cloud) {
    const r = await pullCloud(db, cloud, settings);
    return { fetched: r.playsFetched, inserted: r.playsInserted + (r.importResult?.inserted ?? 0), gap: null };
  }
  return syncRecentlyPlayed(db, spotify, { timeZone: settings.get().time.timeZone });
}

// ---------------------------------------------------------------- sync server

/** Status of the sync server, or null when this PC isn't connected to one. */
export async function cloudStatus(): Promise<CloudStatus | null> {
  const { cloud } = await backend();
  return cloud ? cloud.status() : null;
}

/**
 * Connects this PC to the sync server. Checks the URL and token first, keeps
 * the token in Windows Credential Manager, then reloads the window so the
 * backend starts in cloud mode. Local data stays; the server's plays are
 * merged in on the first pull.
 */
export async function connectCloud(url: string, apiToken: string): Promise<CloudStatus> {
  const probe = new CloudClient({ url, apiToken });
  const status = await probe.status(); // throws CloudError with a readable message
  const { settings } = await backend();
  await secrets.set(CLOUD_TOKEN_KEY, apiToken);
  await settings.patch({ cloud: { enabled: true, url } });
  await reloadSoon();
  return status;
}

/** Back to direct mode (this PC polls Spotify itself while open). The server keeps running. */
export async function disconnectCloud(): Promise<void> {
  const { settings } = await backend();
  await settings.patch({ cloud: { enabled: false } });
  await secrets.delete(CLOUD_TOKEN_KEY);
  await reloadSoon();
}

/** Stops the pollers and reloads the window, which boots the backend in the new mode. */
async function reloadSoon(): Promise<void> {
  const cur = await backend().catch(() => null);
  cur?.sync.stop();
  cur?.nowPlaying.stop();
  cur?.enrichment.stop();
  setTimeout(() => location.reload(), 400);
}

/** Diagnostics: one manual run (the background runner normally does this). */
export async function enrich(maxRequests = 100) {
  const { db, spotify, settings } = await backend();
  return new EnrichmentQueue(db, spotify, { minIntervalMs: settings.get().spotify.enrichmentIntervalMs }).run(maxRequests);
}

/** Settings → System: start Trackr (minimised) when Windows starts. Stored by Windows, not in settings. */
export const autostart = {
  get: (): Promise<boolean> => autostartIsEnabled(),
  set: (on: boolean): Promise<void> => (on ? autostartEnable() : autostartDisable()),
};

/** Settings → System: closing the window hides it to the tray and syncing carries on. */
export const setCloseToTray = (on: boolean): Promise<void> => invoke("set_close_to_tray", { enabled: on });

/**
 * Settings → System → Updates, and the "Update ready" banner. Releases are
 * built and signed by GitHub Actions (.github/workflows/release.yml); the
 * app only installs a download whose signature matches the public key in
 * tauri.conf.json.
 */
let pendingUpdate: Update | null = null;
export const updates = {
  current: (): Promise<string> => getVersion(),
  async check(): Promise<{ version: string; notes: string | null; date: string | null } | null> {
    pendingUpdate = await checkForUpdate();
    return pendingUpdate ? { version: pendingUpdate.version, notes: pendingUpdate.body ?? null, date: pendingUpdate.date ?? null } : null;
  },
  /** Downloads, installs (Windows installer, passive) and restarts Trackr. */
  async install(onProgress?: (done: number, total: number | null) => void): Promise<void> {
    const u = pendingUpdate ?? (await checkForUpdate());
    if (!u) return;
    // A snapshot first, like before any other change the user didn't make by hand.
    await backend().then((b) => b.db.backup("pre-update")).catch(() => {});
    let done = 0;
    let total: number | null = null;
    await u.downloadAndInstall((e) => {
      if (e.event === "Started") total = e.data.contentLength ?? null;
      else if (e.event === "Progress") done += e.data.chunkLength;
      onProgress?.(done, total);
    });
    await relaunch();
  },
};
