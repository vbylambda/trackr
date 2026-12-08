/// <reference lib="webworker" />
/**
 * The web app's data worker. It owns the SQLite database (OPFS, via the
 * `opfs-sahpool` backend) and runs everything that touches it: migrations,
 * the stats engine and Insights, the importer, stream edits and, from
 * Phase 2, the sync-server pull. The page talks to it through rpc.ts, so
 * heavy work (a 300k-play import, an Insights pass) never blocks the UI.
 */
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { migrate, dataRevision, checkIntegrity } from "@core/db/schema";
import { importExport, type ExportFile } from "@core/importer/export-importer";
import { listSyncGaps } from "@core/spotify/sync";
import { EngineStats, makeEditsApi } from "../data/engine-source";
import type { EditsApi, StatsApi, StatsSettings } from "../data/types";
import { SqliteWasmAdapter } from "./sqlite-wasm-adapter";
import { expose } from "./rpc";

declare const self: DedicatedWorkerGlobalScope;

let db: SqliteWasmAdapter | null = null;
let stats: EngineStats | null = null;
let edits: EditsApi | null = null;
let lastRev = -1;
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
    return { schemaVersion, sqlite: sqlite3.version.libVersion };
  },

  /** Any StatsApi method, by name. */
  stats(method: keyof StatsApi, args: unknown[]) {
    const s = need(stats) as unknown as Record<string, (...a: unknown[]) => unknown>;
    if (typeof s[method] !== "function") throw new Error(`Unknown stats method ${String(method)}`);
    return s[method]!(...args);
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
    return res;
  },

  /** Any EditsApi method, by name (list, deletePlays, editPlay, undo, revert). */
  async edits(method: "deletePlays" | "editPlay" | "undo" | "list" | "revert", args: unknown[]) {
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

  /** Raw SQL for diagnostics and tests. Read-only statements only. */
  async query(sql: string, params: (string | number | null)[] = []) {
    if (!/^\s*(select|pragma|with)\b/i.test(sql)) throw new Error("query() is read-only.");
    return need(db).select(sql, params);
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
