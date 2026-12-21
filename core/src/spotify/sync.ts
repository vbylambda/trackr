import { APPLY_EDITS } from "../edits/edits.js";
import { BUMP_DATA_REV, type DbAdapter, type Stmt } from "../db/adapter.js";
import { kvGet } from "../db/schema.js";
import { DEFAULT_DEDUP_TOLERANCE_MS, exportMatchesApi } from "../importer/dedup.js";
import { LocalTimeConverter } from "../util/time.js";
import type { PlayHistory, SpotifyClient, Track } from "./client.js";
import { SHORTEN_LIVE_PLAYS } from "./live-minutes.js";
import { trackMetadataStatements } from "./metadata.js";
import { contextStmts } from "./playlists.js";

export interface SyncResult {
  fetched: number;
  inserted: number;
  /** Set when the oldest fetched play is newer than the last one we had: plays in between were lost. */
  gap: { from: number; to: number } | null;
}

const LAST_PLAYED_KEY = "sync.last_played_at";
/** Ordinary sync_log rows kept (gap rows are always kept). */
const SYNC_LOG_KEEP = 500;

export function keyForApiTrack(t: Track): string {
  if (t.is_local || !t.id) {
    // Same scheme as the importer so local files line up across sources.
    return `local:${(t.artists[0]?.name ?? "").trim().toLowerCase()}|${t.name.trim().toLowerCase()}`;
  }
  return t.uri;
}

/**
 * Pulls the latest recently-played page straight from Spotify and stores new
 * plays. Used when the app polls Spotify itself ("direct" mode). With the
 * always-on server configured, the server polls instead and the app calls
 * `pullFromCloud` (src/cloud/sync.ts), which feeds the same
 * `ingestPlayHistory` below.
 *
 * No `after` cursor is used: the endpoint only ever exposes the last 50
 * plays, so always reading the newest 50 and relying on
 * UNIQUE(track_key, ts, source) is simpler and cannot miss items through
 * cursor edge cases. The last seen played_at is kept only to detect gaps.
 */
export async function syncRecentlyPlayed(
  db: DbAdapter,
  client: SpotifyClient,
  opts: { timeZone?: string; dedupToleranceMs?: number; now?: number } = {},
): Promise<SyncResult> {
  const now = opts.now ?? Date.now();
  let page;
  try {
    page = await client.recentlyPlayed({ limit: 50 });
  } catch (e) {
    await db.execute("INSERT INTO sync_log(at, fetched, inserted, error) VALUES (?, 0, 0, ?)", [now, String((e as Error).message ?? e)]);
    throw e;
  }
  return ingestPlayHistory(db, page.items, { ...opts, now, detectGap: true });
}

export interface IngestOptions {
  timeZone?: string;
  dedupToleranceMs?: number;
  now?: number;
  /**
   * Compare the batch with the last known play to detect plays Spotify has
   * already dropped. Only meaningful for one recently-played page of 50; a
   * page pulled from the server is not such a window, and the server
   * reports its own gaps.
   */
  detectGap?: boolean;
  /** Extra statements committed in the same transaction (e.g. a sync cursor). */
  extra?: readonly Stmt[];
}

/**
 * Writes Spotify PlayHistory items (from recently-played or from the server)
 * into the database in ONE transaction: metadata, plays, the last-seen
 * marker, the log row and `extra` land together or not at all.
 *
 * ms_played is estimated (flagged ms_estimated = 1) as the track's duration,
 * or less when the previous play ended too recently for that.
 * A play already present from an export (within the dedup tolerance) is not
 * inserted again, and a play already present from the API is ignored by the
 * unique constraint, so ingesting the same items twice changes nothing.
 */
export async function ingestPlayHistory(db: DbAdapter, rawItems: readonly PlayHistory[], opts: IngestOptions = {}): Promise<SyncResult> {
  const tz = new LocalTimeConverter(opts.timeZone);
  const tol = opts.dedupToleranceMs ?? DEFAULT_DEDUP_TOLERANCE_MS;
  const now = opts.now ?? Date.now();
  const detectGap = opts.detectGap ?? true;

  const items = rawItems.filter((i) => i.track && (i.track.type ?? "track") === "track" && Number.isFinite(Date.parse(i.played_at)));
  if (!items.length) {
    // Nothing new (the usual result of a pull from the sync server): commit
    // only the caller's cursor statements. No log row and no data-revision
    // bump, so the stats caches stay valid and the disk is barely touched.
    if (opts.extra?.length) await db.transaction(opts.extra);
    return { fetched: 0, inserted: 0, gap: null };
  }
  const stmts: Stmt[] = [];
  const playIdx: number[] = [];
  const seen = new Set<string>();
  let oldest = Infinity;
  let newest = -Infinity;

  for (const item of items) {
    const t = item.track;
    const key = keyForApiTrack(t);
    if (!seen.has(key)) {
      seen.add(key);
      if (key.startsWith("local:")) {
        stmts.push({
          sql: "INSERT INTO tracks(track_key, name, artist_name, album_name, duration_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
          params: [key, t.name, t.artists[0]?.name ?? "Unknown artist", t.album?.name ?? null, t.duration_ms],
        });
      } else {
        stmts.push(...trackMetadataStatements(t, now));
      }
    }
    const ts = Date.parse(item.played_at);
    oldest = Math.min(oldest, ts);
    newest = Math.max(newest, ts);
    stmts.push(...contextStmts(key, ts, item.context)); // before the play, so it counts as a data change
    playIdx.push(stmts.length);
    stmts.push({
      sql: `INSERT OR IGNORE INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source)
            SELECT ?, ?, ?, 1, ?, 'api'
             WHERE NOT EXISTS (
               SELECT 1 FROM plays e WHERE e.source = 'export' AND e.track_key = ? AND ${exportMatchesApi("e", "?")}
             )`,
      params: [ts, tz.toLocal(ts), Math.max(0, t.duration_ms ?? 0), key, key, ts, tol, ts, tol, ts, tol, ts, tol],
    });
  }

  const lastStr = await kvGet(db, LAST_PLAYED_KEY);
  const last = lastStr ? Number(lastStr) : null;
  // A full page whose oldest entry is newer than our last known play means
  // Spotify has already dropped some plays in between.
  const gap = detectGap && last !== null && items.length >= 50 && oldest > last ? { from: last, to: oldest } : null;
  if (items.length && (last === null || newest > last)) {
    stmts.push({
      sql: "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      params: [LAST_PLAYED_KEY, String(newest)],
    });
  }
  stmts.push({
    sql: "INSERT INTO sync_log(at, fetched, inserted, gap_from, gap_to) VALUES (?, ?, ?, ?, ?)",
    params: [now, items.length, 0, gap?.from ?? null, gap?.to ?? null],
  });
  const logIdx = stmts.length - 1;
  // The log only needs recent history; gap rows are kept for the UI.
  stmts.push({ sql: `DELETE FROM sync_log WHERE gap_from IS NULL AND sync_id <= (SELECT MAX(sync_id) FROM sync_log) - ${SYNC_LOG_KEEP}` });
  stmts.push(...(opts.extra ?? []));
  const editsFrom = stmts.length;
  // Before the edits, so it sees every play Spotify listed (see live-minutes.ts).
  stmts.push(SHORTEN_LIVE_PLAYS);
  // Plays deleted or edited by hand must not come back (see edits/edits.ts).
  stmts.push(...APPLY_EDITS);

  const results = await db.transaction(stmts);
  const inserted = playIdx.reduce((n, i) => n + results[i]!.changes, 0);
  // Statements that touch stats data: metadata and plays (everything before
  // the kv/log rows) the length correction and APPLY_EDITS. Upserts there only report a change
  // when a value differs (see metadata.ts).
  const dataChanges = results.slice(0, playIdx.at(-1)! + 1).reduce((n, r) => n + r.changes, 0) + results.slice(editsFrom).reduce((n, r) => n + r.changes, 0);
  if (inserted) {
    await db.execute("UPDATE sync_log SET inserted = ? WHERE sync_id = ?", [inserted, results[logIdx]!.lastInsertId ?? -1]);
  }
  // Bump the data revision (which invalidates every cached stat and the
  // Insights play log) only when something changed. Done right after the
  // commit: the caches it guards live in memory, so a crash in between
  // loses nothing.
  if (dataChanges) await db.transaction([BUMP_DATA_REV]);
  return { fetched: items.length, inserted, gap };
}

/** Gaps the UI can show as "plays may be missing; re-import your export to fill them". */
export async function listSyncGaps(db: DbAdapter): Promise<{ from: number; to: number; at: number }[]> {
  return db.select(
    "SELECT gap_from AS \"from\", gap_to AS \"to\", at FROM sync_log WHERE gap_from IS NOT NULL ORDER BY at DESC",
  );
}

export interface SchedulerTimers {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/**
 * Runs a job now and then every `intervalMs` (default 30 min) while the app
 * is open, never overlapping itself. Call `runNow()` on wake-from-sleep or
 * when the window regains focus to shorten gaps.
 */
export class PollScheduler {
  private handle: unknown = null;
  private running: Promise<void> | null = null;

  constructor(
    private readonly job: () => Promise<unknown>,
    private readonly intervalMs = 30 * 60_000,
    private readonly onError: (e: unknown) => void = () => {},
    private readonly timers: SchedulerTimers = { setInterval: (f, ms) => setInterval(f, ms), clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>) },
  ) {}

  start(): void {
    if (this.handle !== null) return;
    this.handle = this.timers.setInterval(() => void this.runNow(), this.intervalMs);
    void this.runNow();
  }

  stop(): void {
    if (this.handle !== null) this.timers.clearInterval(this.handle);
    this.handle = null;
  }

  runNow(): Promise<void> {
    if (!this.running) {
      this.running = this.job()
        .then(() => undefined, (e) => this.onError(e))
        .finally(() => {
          this.running = null;
        });
    }
    return this.running;
  }
}

/** For the Settings → Spotify panel. */
export async function syncStatus(db: DbAdapter) {
  const [ok] = await db.select<{ at: number; fetched: number; inserted: number }>(
    "SELECT at, fetched, inserted FROM sync_log WHERE error IS NULL ORDER BY sync_id DESC LIMIT 1",
  );
  const [err] = await db.select<{ at: number; error: string }>(
    "SELECT at, error FROM sync_log WHERE error IS NOT NULL ORDER BY sync_id DESC LIMIT 1",
  );
  return {
    lastSuccessAt: ok?.at ?? null,
    lastFetched: ok?.fetched ?? null,
    lastInserted: ok?.inserted ?? null,
    lastError: err && (!ok || err.at > ok.at) ? { at: err.at, message: err.error } : null,
  };
}
