/// <reference lib="webworker" />
/**
 * The web app's data worker. It owns the SQLite database (OPFS, via the
 * `opfs-sahpool` backend) and runs everything that touches it: migrations,
 * the stats engine and Insights, the importer, stream edits and, from
 * Phase 2, the sync-server pull. The page talks to it through rpc.ts, so
 * heavy work (a 300k-play import, an Insights pass) never blocks the UI.
 */
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { migrate, dataRevision, checkIntegrity, SCHEMA_VERSION } from "@core/db/schema";
import { importExport, isAudioHistoryFile, type ExportFile } from "@core/importer/export-importer";
import { uploadExportFiles } from "@core/cloud/sync";
import { unzipSync, strFromU8 } from "fflate";
import { listSyncGaps } from "@core/spotify/sync";
import { CloudClient, CloudError, CloudTokenSource } from "@core/cloud/client";
import { SpotifyClient } from "@core/spotify/client";
import { EnrichmentQueue, EnrichmentRunner } from "@core/spotify/enrichment";
import { refreshPlaylistNames } from "@core/spotify/playlists";
import { pullFromCloud, cloudSyncState, type CloudPullResult } from "@core/cloud/sync";
import { loadCredentials, saveCredentials, clearCredentials, type Credentials } from "./credentials";
import { EngineStats, makeEditsApi } from "../data/engine-source";
import type { EditsApi, StatsApi, StatsSettings } from "../data/types";
import { SqliteWasmAdapter } from "./sqlite-wasm-adapter";
import type { PlayLogData } from "@core/stats/insights";
import { expose } from "./rpc";

declare const self: DedicatedWorkerGlobalScope;

let db: SqliteWasmAdapter | null = null;
let stats: EngineStats | null = null;
let edits: EditsApi | null = null;
/** The last Insights log handed to the page, and its token (see insightsLog). */
let sentLog: PlayLogData | null = null;
let sentToken = 0;

export type EditMethod =
  | "deletePlays" | "editPlay" | "editPlays" | "undo" | "list" | "revert" | "revertMany"
  | "duplicates" | "merge" | "keepApart" | "undoMerge" | "merges" | "unmerge" | "clearKeptApart" | "searchMergeable";
let lastRev = -1;
let cloud: CloudClient | null = null;
let creds: Credentials | null = null;
let pulling: Promise<CloudPullResult> | null = null;
let enrichment: EnrichmentRunner | null = null;
let spotify: SpotifyClient | null = null;

/**
 * Artist photos and artwork for tracks that arrived without it (exports),
 * one Spotify call per item with a token from the sync server. Kicked after
 * each pull. (Planned to move to the server so devices don't each do it.)
 */
function setCloud(c: CloudClient | null) {
  cloud = c;
  enrichment?.stop();
  enrichment = null;
  spotify = null;
  if (!c || !db) return;
  const client = (spotify = new SpotifyClient(new CloudTokenSource(c)));
  const d = db;
  enrichment = new EnrichmentRunner(() => new EnrichmentQueue(d, client), {
    onBatch: () => void announceIfChanged(),
    onError: (e) => console.warn(e),
  });
}

function normaliseUrl(url: string): string {
  const u = new URL(url.trim());
  if (u.protocol !== "https:" && !(u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost"))) {
    throw new Error("The sync server address must start with https://");
  }
  return u.origin;
}
let pool: Awaited<ReturnType<Awaited<ReturnType<typeof sqlite3InitModule>>["installOpfsSAHPoolVfs"]>> | null = null;

export class OtherTabError extends Error {
  code = "OTHER_TAB";
}

function need<T>(x: T | null): T {
  if (!x) throw new Error("The database is not open yet.");
  return x;
}

/** Tells the page when data changed, so screens re-query (once per revision). */
async function announceIfChanged() {
  const rev = await dataRevision(need(db));
  if (rev !== lastRev) {
    lastRev = rev;
    emit("changed", rev);
  }
}

/** Holds a Web Lock for the life of the worker; only one tab may open the database. */
function takeLock(name: string): Promise<boolean> {
  if (!("locks" in navigator)) return Promise.resolve(true);
  return new Promise((resolve) => {
    void navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return resolve(false);
      resolve(true);
      await new Promise(() => {}); // never released while the worker lives
    });
  });
}

const api = {
  async open(opts: { file?: string; settings?: Partial<StatsSettings> } = {}) {
    const file = opts.file ?? "/trackr.db";
    if (!(await takeLock(`trackr-db:${file}`))) throw new OtherTabError("Trackr is already open in another tab or window.");
    const sqlite3 = await sqlite3InitModule();
    pool = await sqlite3.installOpfsSAHPoolVfs({ name: "trackr", initialCapacity: 6 });
    db = new SqliteWasmAdapter(new pool.OpfsSAHPoolDb(file));
    db.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -65536; PRAGMA temp_store = MEMORY; PRAGMA locking_mode = EXCLUSIVE;");
    const schemaVersion = await migrate(db);
    stats = new EngineStats(db, opts.settings ?? {});
    edits = makeEditsApi(db, () => need(stats).settings.timeZone, () => void announceIfChanged());
    lastRev = await dataRevision(db);
    creds = (await loadCredentials().catch(() => undefined)) ?? null;
    setCloud(creds ? new CloudClient({ url: creds.url, apiToken: creds.token }) : null);
    return { schemaVersion, sqlite: sqlite3.version.libVersion, connected: !!cloud };
  },

  /** Any StatsApi method, by name. */
  stats(method: keyof StatsApi, args: unknown[]) {
    const s = need(stats) as unknown as Record<string, (...a: unknown[]) => unknown>;
    if (typeof s[method] !== "function") throw new Error(`Unknown stats method ${String(method)}`);
    return s[method]!(...args);
  },
  /**
   * The counted-play log behind Insights. An Insights object can't cross
   * postMessage (structured clone drops its methods), so the page builds its
   * own from this log. `have` is the token of the log the page already holds:
   * if it is still current, no log is sent again.
   */
  async insightsLog(have: number | null): Promise<{ token: number; log: PlayLogData | null }> {
    const { log } = await need(stats).insights();
    if (log !== sentLog) {
      sentLog = log;
      sentToken++;
    }
    return { token: sentToken, log: have === sentToken ? null : log };
  },
  getStatsSettings: () => need(stats).settings,
  setStatsSettings(patch: Partial<StatsSettings>) {
    need(stats).setSettings(patch);
    return need(stats).settings;
  },
  enrichmentStatus: () => need(stats).enrichmentStatus(),

  async hasData() {
    const r = await need(db).select<{ n: number }>("SELECT EXISTS(SELECT 1 FROM plays) AS n");
    return !!r[0]?.n;
  },

  async importFiles(files: ExportFile[]) {
    const res = await importExport(need(db), files, {
      timeZone: need(stats).settings.timeZone,
      onProgress: (p) => emit("import-progress", p),
    });
    await announceIfChanged();
    void enrichment?.kick();
    // Share with other devices through the server (IP addresses are stripped first).
    let uploaded: Awaited<ReturnType<typeof uploadExportFiles>> | null = null;
    if (cloud) {
      emit("import-progress", { phase: "upload", done: 0, total: files.length });
      uploaded = await uploadExportFiles(cloud, files, {
        db: need(db),
        onProgress: (p) => emit("import-progress", { phase: "upload", done: p.fileIndex, total: p.files }),
      }).catch((e) => ({ error: String((e as Error).message ?? e) }) as never);
    }
    return { ...res, uploaded };
  },

  /**
   * Imports what the user picked: Spotify's my_spotify_data.zip as it
   * arrives (iOS has no folder picker), or loose JSON files. Only
   * Streaming_History_Audio_*.json entries are decompressed.
   */
  async importBlobs(blobs: { name: string; blob: Blob }[]) {
    const files: ExportFile[] = [];
    for (const b of blobs) {
      if (/\.zip$/i.test(b.name)) {
        const entries = unzipSync(new Uint8Array(await b.blob.arrayBuffer()), { filter: (f) => isAudioHistoryFile(f.name) });
        for (const [name, data] of Object.entries(entries)) files.push({ name: name.split("/").pop() ?? name, text: strFromU8(data) });
      } else if (/\.json$/i.test(b.name)) {
        files.push({ name: b.name, text: await b.blob.text() });
      }
    }
    if (!files.some((f) => isAudioHistoryFile(f.name))) {
      throw new Error("No Streaming_History_Audio files found. Pick the zip from Spotify's “Extended streaming history” email, or the JSON files inside it.");
    }
    return api.importFiles(files);
  },

  /** Any EditsApi method, by name (stream edits and merging duplicates). */
  async edits(method: EditMethod, args: unknown[]) {
    const e = need(edits) as unknown as Record<string, (...a: unknown[]) => unknown>;
    return e[method]!(...args);
  },

  syncGaps: () => listSyncGaps(need(db)),

  async storageInfo() {
    const est = await navigator.storage?.estimate?.();
    const page = await need(db).select<{ n: number }>("PRAGMA page_count");
    const size = await need(db).select<{ n: number }>("PRAGMA page_size");
    return {
      dbBytes: Number(Object.values(page[0] ?? {})[0] ?? 0) * Number(Object.values(size[0] ?? {})[0] ?? 0),
      usage: est?.usage ?? null,
      quota: est?.quota ?? null,
    };
  },

  integrity: () => checkIntegrity(need(db), "quick"),

  // ------------------------------------------------------------ sync server

  /** Saves a server address and token after checking them against the server. */
  async connect(url: string, token: string, deviceId: string | null = null) {
    const base = normaliseUrl(url);
    const c = new CloudClient({ url: base, apiToken: token.trim() });
    const status = await c.status(); // throws on a wrong token or address
    creds = { url: base, token: token.trim(), deviceId };
    await saveCredentials(creds);
    setCloud(c);
    return status;
  },

  /** Trades a pairing code (from another device) for this device's own token. */
  async pair(url: string, code: string, name: string) {
    const base = normaliseUrl(url);
    const r = await CloudClient.pair(base, code.trim(), name);
    return api.connect(base, r.token, r.device_id);
  },

  /** Forgets the server here. A paired device also revokes its own token. */
  async disconnect() {
    if (cloud && creds?.deviceId) await cloud.revokeDevice(creds.deviceId).catch(() => undefined);
    await clearCredentials();
    setCloud(null);
    creds = null;
  },

  connection: () => (creds ? { url: creds.url, deviceId: creds.deviceId ?? null, paired: !!creds.deviceId } : null),
  /** For the page's now-playing poller, which calls Spotify with server-issued tokens. */
  credentials: () => creds,

  async cloudStatus() {
    if (!cloud) return null;
    return cloud.status();
  },

  /**
   * Pulls everything new from the server: plays, gaps, edits, and on a new
   * device the export files (imported here, with progress events). Only one
   * pull runs at a time; a second call joins it.
   */
  async pull(opts: { includeExports?: boolean } = {}) {
    if (!cloud) throw new CloudError("Not connected to a sync server.", 0, "not_connected");
    pulling ??= pullFromCloud(need(db), cloud, {
      timeZone: need(stats).settings.timeZone,
      includeExports: opts.includeExports ?? true,
      importOptions: { onProgress: (p) => emit("import-progress", p) },
    }).finally(() => {
      pulling = null;
    });
    const r = await pulling;
    await announceIfChanged();
    if (spotify) void refreshPlaylistNames(need(db), spotify).then((n) => { if (n) void announceIfChanged(); }).catch((e) => console.warn("Playlist names:", e));
    void enrichment?.kick();
    return r;
  },

  async pollNow() {
    if (!cloud) return null;
    return cloud.pollNow().catch(() => null);
  },

  syncState: () => cloudSyncState(need(db)),
  createPairingCode: () => (cloud ? cloud.createPairingCode() : Promise.reject(new Error("Not connected."))),
  listDevices: () => (cloud ? cloud.listDevices() : Promise.reject(new Error("Not connected."))),
  revokeDevice: (id: string) => (cloud ? cloud.revokeDevice(id) : Promise.reject(new Error("Not connected."))),
  getSettings: async () => (cloud ? (await cloud.getSettings()).items : Promise.reject(new Error("Not connected."))),
  putSettings: async (items: { key: string; value: string; updated_at: number }[]) => (cloud ? (await cloud.putSettings(items)).items : Promise.reject(new Error("Not connected."))),
  startSpotifySignIn: () => (cloud ? cloud.startSignIn() : Promise.reject(new Error("Not connected."))),

  /** Raw SQL for diagnostics and tests. Read-only statements only. */
  async query(sql: string, params: (string | number | null)[] = []) {
    if (!/^\s*(select|pragma|with)\b/i.test(sql)) throw new Error("query() is read-only.");
    return need(db).select(sql, params);
  },

  /** The database file's bytes, for "Download database". Contains no token. */
  async exportDatabase(file = "/trackr.db") {
    return need(pool).exportFile(file);
  },

  async deviceInfo() {
    const s = await api.storageInfo();
    const sync = await cloudSyncState(need(db));
    return {
      ...s,
      persisted: (await navigator.storage?.persisted?.().catch(() => null)) ?? null,
      schemaVersion: Number((await need(db).select<{ user_version: number }>("PRAGMA user_version"))[0]?.user_version ?? 0),
      sqlite: String(need(db).db.selectValue("SELECT sqlite_version()")),
      lastPullAt: sync.lastPullAt,
    };
  },

  /**
   * Replaces this browser's library with a database file (a download from
   * here, or a desktop backup). Checked in a scratch file first; the page
   * reloads afterwards, which reopens and migrates it.
   */
  async restoreDatabase(bytes: Uint8Array, file = "/trackr.db") {
    if (new TextDecoder().decode(bytes.subarray(0, 15)) !== "SQLite format 3") throw new Error("That file isn't a Trackr database.");
    const copy = bytes.slice();
    // Desktop backups can be in WAL mode, which this storage can't open: switch the header to rollback mode.
    if (copy[18] === 2 || copy[19] === 2) { copy[18] = 1; copy[19] = 1; }
    const p = need(pool);
    const check = "/restore-check.db";
    await p.importDb(check, copy);
    try {
      const t = new p.OpfsSAHPoolDb(check);
      try {
        const ok = String(t.selectValue("PRAGMA integrity_check"));
        if (ok !== "ok") throw new Error(`That backup is damaged (${ok}).`);
        if (!t.selectValue("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'plays'")) throw new Error("That file isn't a Trackr database.");
        if (Number(t.selectValue("PRAGMA user_version")) > SCHEMA_VERSION) throw new Error("That backup is from a newer Trackr. Update this device first.");
      } finally {
        t.close();
      }
    } finally {
      await p.unlink(check);
    }
    await db?.close();
    db = null;
    stats = null;
    edits = null;
    await p.importDb(file, copy);
    return true;
  },

  /** Closes and deletes a database file (tests, and "Reset this device"). */
  async destroy(file = "/trackr.db") {
    await db?.close();
    db = null;
    stats = null;
    edits = null;
    return pool ? pool.unlink(file) : false;
  },
};

export type WorkerApi = typeof api;
const emit = expose(api as unknown as Record<string, (...a: never[]) => unknown>, self);
