import type { DbAdapter, SqlValue } from "../db/adapter.js";
import { APP_TIME_ZONE, LocalTimeConverter, localDateMs, localDateString } from "../util/time.js";
import { ARTIST_CREDITS, artistMatch } from "./credits.js";
import type { Insights } from "./insights.js";
import type { ItemAlbum, ItemFacts, ItemRef, ItemYear, NextTrack } from "./items.js";
import { readEnrichmentState } from "../spotify/enrichment.js";
import * as extras from "./extras.js";

export { artistMatch };

/** Inclusive local-date range, "YYYY-MM-DD". Either end may be omitted. */
export interface DateRange {
  from?: string;
  to?: string;
}

export type RankBy = "plays" | "minutes";
export type Granularity = "day" | "week" | "month" | "year";

export interface StatsSettings {
  /** A play counts only if at least this long (default 30 s). */
  minPlayMs: number;
  /** Include API plays whose ms_played is an estimate (default true). */
  includeEstimated: boolean;
  /** Include plays made in a private session (default true). */
  includeIncognito: boolean;
  /** IANA zone; only used to work out "today" for streaks. */
  timeZone: string;
}

export const DEFAULT_SETTINGS: StatsSettings = {
  minPlayMs: 30_000,
  includeEstimated: true,
  includeIncognito: true,
  timeZone: APP_TIME_ZONE,
};

export interface TopTrack {
  trackKey: string;
  name: string;
  artistName: string;
  albumName: string | null;
  imageUrl: string | null;
  imageSmall: string | null;
  plays: number;
  ms: number;
}
export interface TopArtist {
  name: string;
  artistId: string | null;
  imageUrl: string | null;
  imageSmall: string | null;
  /** Includes plays of tracks the artist is only featured on. */
  plays: number;
  ms: number;
  tracks: number;
  /** The part of `plays` and `ms` where the artist is featured, not the main artist. */
  featuredPlays: number;
  featuredMs: number;
}
export interface TopAlbum {
  name: string;
  artistName: string;
  albumId: string | null;
  imageUrl: string | null;
  imageSmall: string | null;
  plays: number;
  ms: number;
}
export interface Totals {
  plays: number;
  ms: number;
  tracks: number;
  artists: number;
  albums: number;
  activeDays: number;
  firstTs: number | null;
  lastTs: number | null;
}
export interface Bucket {
  key: string;
  plays: number;
  ms: number;
}
export interface PlayRow {
  playId: number;
  ts: number;
  tsLocal: number;
  msPlayed: number;
  estimated: number;
  source: "export" | "api";
  platform: string | null;
  trackKey: string;
  name: string;
  artistName: string;
  albumName: string | null;
  durationMs: number | null;
  imageSmall: string | null;
  /** 1 when this play is the result of a manual edit. */
  edited: number;
}
export interface Streaks {
  longest: { days: number; from: string | null; to: string | null };
  current: { days: number; from: string | null };
}

/** Expression giving the album grouping key (name-based so export and API rows agree). */
export const ALBUM_KEY = "lower(t.artist_name) || '|' || lower(coalesce(t.album_name, ''))";

/**
 * The track a row counts as. A track merged into another (edits/merges.ts)
 * has canon_key set; its name, artist and album already match the kept
 * track, so only per-track grouping needs this.
 */
export const CANON = "coalesce(t.canon_key, t.track_key)";

/**
 * `p.track_key IN (...)`: every track that counts as the same track as the
 * parameter, merged ones included. Takes the track key twice.
 */
/** The play is the result of a manual edit (stream editor). Alias of plays is `p`. */
const EDITED_ROW = "EXISTS (SELECT 1 FROM play_edits e WHERE e.kind = 'edit' AND e.new_track_key = p.track_key AND e.new_ts = p.ts AND e.source = p.source)";

/** The stream editor's filters. */
export interface PlayFilter {
  range?: DateRange;
  q?: string;
  trackKey?: string;
  artistName?: string;
  /** "export" or "api" (live sync). */
  source?: string;
  /** Only plays shorter than this (ms), e.g. ones under the counting minimum. */
  maxMs?: number;
  /** Only plays that were edited by hand. */
  edited?: boolean;
}

export const sameTrack = () => `p.track_key IN (
  SELECT track_key FROM tracks WHERE track_key = (SELECT coalesce(canon_key, track_key) FROM tracks WHERE track_key = ?)
  UNION ALL SELECT track_key FROM tracks WHERE canon_key = (SELECT coalesce(canon_key, track_key) FROM tracks WHERE track_key = ?))`;

/**
 * All stats are plain SQL over `plays`, using `ts_local` (see schema.ts) so
 * calendar maths needs no timezone logic in SQL.
 */
/** Methods whose results are cached until the data or settings change. */
const CACHED = [
  "totals", "topTracks", "topArtists", "topAlbums", "timeline", "listeningClock", "weekdayHourGrid",
  "discoveryCounts", "monthOfYear", "periodSummary", "dayOfWeek", "albumDetail", "artistDetail", "trackDetail",
  "topPlaylists", "playlistDetail", "contextBreakdown", "mostSkipped", "podcasts",
  "itemFacts", "itemYears", "playedNext", "artistAlbums",
] as const;

export class StatsEngine {
  settings: StatsSettings;
  private cache = new Map<string, { rev: number; value: Promise<unknown> }>();

  constructor(private readonly db: DbAdapter, settings: Partial<StatsSettings> = {}) {
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    // Results are cached per (method, arguments) and invalidated whenever
    // any write transaction bumps kv 'data.rev' (imports, sync, enrichment,
    // timezone changes) or the settings change. All-time queries over
    // hundreds of thousands of plays then only cost their full price once.
    // Callers must treat returned objects as read-only.
    const self = this as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    for (const name of CACHED) {
      const orig = self[name]!.bind(this);
      self[name] = (...args: unknown[]) => this.memo(name, args, () => orig(...args));
    }
  }

  /** Change what counts as a play etc.; clears the cache. */
  updateSettings(patch: Partial<StatsSettings>): void {
    this.settings = { ...this.settings, ...patch };
    this.cache.clear();
    this.insightsCache = null;
  }

  clearCache(): void {
    this.cache.clear();
    this.insightsCache = null;
  }

  private insightsCache: { rev: number; value: Promise<Insights> } | null = null;

  /**
   * Gaps, streaks, sessions, monthly rankings, chart series and the bar
   * chart race (see insights.ts). Loads every counted play once per data
   * revision; each insight after that is a fast pass in memory.
   */
  async insights(): Promise<Insights> {
    const rev = await this.dataRev();
    if (this.insightsCache && this.insightsCache.rev === rev) return this.insightsCache.value;
    const f = this.filter({});
    // insights.ts is loaded on first use, so it isn't parsed at start-up.
    const value = import("./insights.js").then(({ Insights, loadPlayLog }) => loadPlayLog(this.db, f.sql, f.params).then((log) => new Insights(log)));
    this.insightsCache = { rev, value };
    value.catch(() => { if (this.insightsCache?.value === value) this.insightsCache = null; });
    return value;
  }

  /** WHERE clause for the stream editor's filters. Aliases: plays `p`, tracks `t`. */
  private playsWhere(opts: PlayFilter): { sql: string; params: SqlValue[] } {
    const parts: string[] = [];
    const params: SqlValue[] = [];
    const r = opts.range ?? {};
    if (r.from) { parts.push("p.ts_local >= ?"); params.push(localDateMs(r.from)); }
    if (r.to) { parts.push("p.ts_local < ?"); params.push(localDateMs(r.to) + 86_400_000); }
    if (opts.trackKey) { parts.push(sameTrack()); params.push(opts.trackKey, opts.trackKey); }
    if (opts.artistName) { parts.push("t.artist_name = ? COLLATE NOCASE"); params.push(opts.artistName); }
    if (opts.q?.trim()) {
      const like = `%${opts.q.trim().replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      parts.push("(t.name LIKE ? ESCAPE '\\' OR t.artist_name LIKE ? ESCAPE '\\' OR t.album_name LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    if (opts.source) { parts.push("p.source = ?"); params.push(opts.source); }
    if (opts.maxMs !== undefined) { parts.push("p.ms_played < ?"); params.push(opts.maxMs); }
    if (opts.edited) parts.push(EDITED_ROW);
    return { sql: parts.length ? parts.join(" AND ") : "1", params };
  }

  /**
   * Raw plays for the stream editor, newest first. Ignores the counting
   * filter (so short and private plays can be found and fixed too).
   * `q` matches track, artist or album name.
   */
  async listPlays(opts: PlayFilter & { beforeTs?: number; beforeId?: number; limit?: number } = {}): Promise<PlayRow[]> {
    const w = this.playsWhere(opts);
    const parts = [w.sql];
    const params = [...w.params];
    if (opts.beforeTs !== undefined) {
      parts.push("(p.ts < ? OR (p.ts = ? AND p.play_id < ?))");
      params.push(opts.beforeTs, opts.beforeTs, opts.beforeId ?? Number.MAX_SAFE_INTEGER);
    }
    return this.db.select<PlayRow>(
      `SELECT p.play_id AS playId, p.ts, p.ts_local AS tsLocal, p.ms_played AS msPlayed, p.ms_estimated AS estimated,
              p.source, p.platform, p.track_key AS trackKey, t.name, t.artist_name AS artistName, t.album_name AS albumName,
              t.duration_ms AS durationMs, al.image_small AS imageSmall,
              ${EDITED_ROW} AS edited
         FROM plays p JOIN tracks t ON t.track_key = p.track_key LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE ${parts.join(" AND ")}
        ORDER BY p.ts DESC, p.play_id DESC LIMIT ?`,
      [...params, opts.limit ?? 100],
    );
  }

  /**
   * Every play matching the stream editor's filters, for "select all
   * matching": play ids, newest first, up to `limit`, plus the true total.
   */
  async matchPlays(opts: PlayFilter, limit: number): Promise<{ ids: number[]; total: number }> {
    const w = this.playsWhere(opts);
    const from = `FROM plays p JOIN tracks t ON t.track_key = p.track_key WHERE ${w.sql}`;
    const [c] = await this.db.select<{ n: number }>(`SELECT COUNT(*) AS n ${from}`, w.params);
    const rows = await this.db.select<{ id: number }>(`SELECT p.play_id AS id ${from} ORDER BY p.ts DESC, p.play_id DESC LIMIT ?`, [...w.params, limit]);
    return { ids: rows.map((r) => r.id), total: c?.n ?? 0 };
  }

  private revRead: Promise<number> | null = null;

  /**
   * Current data revision. A screen asks for ten or more stats at once;
   * they share one read (one IPC round trip on desktop) instead of each
   * making its own.
   */
  private dataRev(): Promise<number> {
    return (this.revRead ??= this.db
      .select<{ value: string }>("SELECT value FROM kv WHERE key = 'data.rev'")
      .then(([r]) => Number(r?.value ?? 0))
      .finally(() => {
        this.revRead = null;
      }));
  }

  private async memo<T>(name: string, args: unknown[], fn: () => Promise<T>): Promise<T> {
    const rev = await this.dataRev();
    const key = name + JSON.stringify(args);
    const hit = this.cache.get(key);
    if (hit && hit.rev === rev) return hit.value as Promise<T>;
    const value = fn();
    this.cache.set(key, { rev, value });
    value.catch(() => this.cache.delete(key));
    if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  /** WHERE clause for "counted" plays in a range. Alias of plays is `p`. */
  private filter(range: DateRange = {}, opts: { minMs?: boolean } = {}): { sql: string; params: SqlValue[] } {
    const parts: string[] = [];
    const params: SqlValue[] = [];
    if (opts.minMs !== false) {
      parts.push("p.ms_played >= ?");
      params.push(this.settings.minPlayMs);
    }
    if (!this.settings.includeEstimated) parts.push("p.ms_estimated = 0");
    if (!this.settings.includeIncognito) parts.push("coalesce(p.incognito, 0) = 0");
    if (range.from) {
      parts.push("p.ts_local >= ?");
      params.push(localDateMs(range.from));
    }
    if (range.to) {
      parts.push("p.ts_local < ?");
      params.push(localDateMs(range.to) + 86_400_000);
    }
    return { sql: parts.length ? parts.join(" AND ") : "1", params };
  }

  private orderBy(by: RankBy): string {
    return by === "minutes" ? "ms DESC, plays DESC" : "plays DESC, ms DESC";
  }

  // ---------------------------------------------------------------- totals

  async totals(range: DateRange = {}): Promise<Totals> {
    const f = this.filter(range);
    // Plays are grouped per track first (from the covering index
    // plays_track_ts), so the join and the DISTINCTs on artist and album run
    // over tracks (thousands), not plays (100k+). First/last play: with no
    // range, walking plays_ts from either end stops at the first counted play;
    // with a range, MIN/MAX over the plays_ts_local range is cheaper.
    const open = !range.from && !range.to;
    const first = open ? `(SELECT p.ts FROM plays p WHERE ${f.sql} ORDER BY p.ts LIMIT 1)` : `(SELECT MIN(p.ts) FROM plays p WHERE ${f.sql})`;
    const last = open ? `(SELECT p.ts FROM plays p WHERE ${f.sql} ORDER BY p.ts DESC LIMIT 1)` : `(SELECT MAX(p.ts) FROM plays p WHERE ${f.sql})`;
    const [r] = await this.db.select<Totals>(
      `SELECT coalesce(SUM(x.n), 0) AS plays,
              coalesce(SUM(x.ms), 0) AS ms,
              COUNT(DISTINCT ${CANON}) AS tracks,
              (SELECT COUNT(DISTINCT lower(c.name)) FROM (SELECT DISTINCT p.track_key FROM plays p WHERE ${f.sql}) y
                 JOIN ${ARTIST_CREDITS} c ON c.track_key = y.track_key) AS artists,
              COUNT(DISTINCT CASE WHEN t.album_name IS NOT NULL THEN ${ALBUM_KEY} END) AS albums,
              (SELECT COUNT(DISTINCT p.ts_local / 86400000) FROM plays p WHERE ${f.sql}) AS activeDays,
              ${first} AS firstTs,
              ${last} AS lastTs
         FROM (SELECT p.track_key, COUNT(*) AS n, SUM(p.ms_played) AS ms
                 FROM plays p WHERE ${f.sql} GROUP BY p.track_key) x
         JOIN tracks t ON t.track_key = x.track_key`,
      [...f.params, ...f.params, ...f.params, ...f.params, ...f.params],
    );
    return r!;
  }

  // ---------------------------------------------------------------- top lists

  async topTracks(range: DateRange = {}, by: RankBy = "plays", limit = 50, offset = 0): Promise<TopTrack[]> {
    const f = this.filter(range);
    return this.db.select<TopTrack>(
      `SELECT x.track_key AS trackKey, t.name, t.artist_name AS artistName, t.album_name AS albumName,
              al.image_url AS imageUrl, al.image_small AS imageSmall, x.plays, x.ms
         FROM (SELECT ${CANON} AS track_key, SUM(pt.n) AS plays, SUM(pt.ms) AS ms
                 FROM (SELECT p.track_key, COUNT(*) AS n, SUM(p.ms_played) AS ms FROM plays p WHERE ${f.sql} GROUP BY p.track_key) pt
                 JOIN tracks t ON t.track_key = pt.track_key
                GROUP BY ${CANON}
                ORDER BY ${this.orderBy(by)}
                LIMIT ? OFFSET ?) x
         JOIN tracks t ON t.track_key = x.track_key
         LEFT JOIN albums al ON al.album_id = t.album_id
        ORDER BY ${this.orderBy(by).replace(/\b(ms|plays)\b/g, "x.$1")}`,
      [...f.params, limit, offset],
    );
  }

  async topArtists(range: DateRange = {}, by: RankBy = "plays", limit = 50, offset = 0): Promise<TopArtist[]> {
    const f = this.filter(range);
    return this.db.select<TopArtist>(
      `SELECT x.name, ar.artist_id AS artistId, ar.image_url AS imageUrl, ar.image_small AS imageSmall,
              x.plays, x.ms, x.tracks, x.featuredPlays, x.featuredMs
         FROM (SELECT coalesce(MIN(CASE WHEN c.featured = 0 THEN c.name END), MIN(c.name)) AS name,
                      SUM(pt.n) AS plays, SUM(pt.ms) AS ms, COUNT(DISTINCT ${CANON}) AS tracks,
                      SUM(pt.n * c.featured) AS featuredPlays, SUM(pt.ms * c.featured) AS featuredMs
                 FROM (SELECT p.track_key, COUNT(*) AS n, SUM(p.ms_played) AS ms FROM plays p WHERE ${f.sql} GROUP BY p.track_key) pt
                 JOIN tracks t ON t.track_key = pt.track_key
                 JOIN ${ARTIST_CREDITS} c ON c.track_key = pt.track_key
                GROUP BY lower(c.name)
                ORDER BY ${this.orderBy(by)}
                LIMIT ? OFFSET ?) x
         LEFT JOIN artists ar ON ar.artist_id = (
              SELECT a2.artist_id FROM artists a2 WHERE a2.name = x.name COLLATE NOCASE
               ORDER BY a2.image_url IS NULL LIMIT 1)
        ORDER BY ${this.orderBy(by).replace(/\b(ms|plays)\b/g, "x.$1")}`,
      [...f.params, limit, offset],
    );
  }

  async topAlbums(range: DateRange = {}, by: RankBy = "plays", limit = 50, offset = 0): Promise<TopAlbum[]> {
    const f = this.filter(range);
    return this.db.select<TopAlbum>(
      `SELECT MIN(t.album_name) AS name, MIN(t.artist_name) AS artistName,
              MAX(al.album_id) AS albumId, MAX(al.image_url) AS imageUrl, MAX(al.image_small) AS imageSmall,
              SUM(pt.n) AS plays, SUM(pt.ms) AS ms
         FROM (SELECT p.track_key, COUNT(*) AS n, SUM(p.ms_played) AS ms FROM plays p WHERE ${f.sql} GROUP BY p.track_key) pt
         JOIN tracks t ON t.track_key = pt.track_key
         LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE t.album_name IS NOT NULL
        GROUP BY ${ALBUM_KEY}
        ORDER BY ${this.orderBy(by)}
        LIMIT ? OFFSET ?`,
      [...f.params, limit, offset],
    );
  }

  // ---------------------------------------------------------------- time shapes

  /** 24 buckets, hour of day 0–23, local time. */
  async listeningClock(range: DateRange = {}): Promise<{ hour: number; plays: number; ms: number }[]> {
    const f = this.filter(range);
    const rows = await this.db.select<{ hour: number; plays: number; ms: number }>(
      `SELECT (p.ts_local / 3600000) % 24 AS hour, COUNT(*) AS plays, SUM(p.ms_played) AS ms
         FROM plays p WHERE ${f.sql} GROUP BY hour`,
      f.params,
    );
    const out = Array.from({ length: 24 }, (_, hour) => ({ hour, plays: 0, ms: 0 }));
    for (const r of rows) out[r.hour] = r;
    return out;
  }

  /** 7×24 grid, weekday 0 = Sunday (SQLite %w), local time. */
  async weekdayHourGrid(range: DateRange = {}): Promise<{ weekday: number; hour: number; plays: number; ms: number }[]> {
    const f = this.filter(range);
    const rows = await this.db.select<{ weekday: number; hour: number; plays: number; ms: number }>(
      `SELECT ${WEEKDAY} AS weekday, (p.ts_local / 3600000) % 24 AS hour, COUNT(*) AS plays, SUM(p.ms_played) AS ms
         FROM plays p WHERE ${f.sql} GROUP BY weekday, hour`,
      f.params,
    );
    const out = [];
    const map = new Map(rows.map((r) => [r.weekday * 24 + r.hour, r]));
    for (let w = 0; w < 7; w++) for (let h = 0; h < 24; h++) out.push(map.get(w * 24 + h) ?? { weekday: w, hour: h, plays: 0, ms: 0 });
    return out;
  }

  /** Per-day totals for a calendar heatmap. Only days with plays are returned. */
  async calendar(range: DateRange = {}): Promise<Bucket[]> {
    return this.timeline(range, "day");
  }

  /**
   * Plays and time per day/week/month/year. Week keys are the date the week
   * starts on: Monday by default, Sunday with `{ weekStart: 0 }`.
   */
  async timeline(range: DateRange = {}, granularity: Granularity = "month", opts: { weekStart?: 0 | 1 } = {}): Promise<Bucket[]> {
    const f = this.filter(range);
    return this.db.select<Bucket>(bucketed(granularity, opts.weekStart ?? 1, `FROM plays p WHERE ${f.sql}`), f.params);
  }

  /** Longest run of consecutive listening days, and the run ending today/yesterday. */
  async streaks(range: DateRange = {}, nowUtcMs = Date.now()): Promise<Streaks> {
    const f = this.filter(range);
    const days = (await this.db.select<{ d: number }>(
      `SELECT DISTINCT p.ts_local / 86400000 AS d FROM plays p WHERE ${f.sql} ORDER BY d`,
      f.params,
    )).map((r) => r.d);
    const longest = { days: 0, from: null as string | null, to: null as string | null };
    let runStart = 0;
    for (let i = 0; i < days.length; i++) {
      if (i === 0 || days[i]! !== days[i - 1]! + 1) runStart = i;
      const len = i - runStart + 1;
      if (len > longest.days) {
        longest.days = len;
        longest.from = localDateString(days[runStart]! * 86_400_000);
        longest.to = localDateString(days[i]! * 86_400_000);
      }
    }
    const today = Math.floor(new LocalTimeConverter(this.settings.timeZone).toLocal(nowUtcMs) / 86_400_000);
    const current = { days: 0, from: null as string | null };
    const last = days[days.length - 1];
    if (last !== undefined && last >= today - 1) {
      let i = days.length - 1;
      while (i > 0 && days[i - 1] === days[i]! - 1) i--;
      current.days = days.length - i;
      current.from = localDateString(days[i]! * 86_400_000);
    }
    return { longest, current };
  }

  // ---------------------------------------------------------------- discovery

  /**
   * Tracks or artists whose first ever counted play falls inside `range`,
   * newest first. "Ever" ignores the range but respects the play filter.
   */
  async firstListens(kind: "track" | "artist", range: DateRange = {}, limit = 50): Promise<{ key: string; name: string; artistName: string; firstTs: number; plays: number }[]> {
    const all = this.filter({});
    const bounds: SqlValue[] = [range.from ? localDateMs(range.from) : -8.64e15, range.to ? localDateMs(range.to) + 86_400_000 : 8.64e15];
    // Per-track first plays, then (for artists) the earliest track per artist.
    const perTrack = `SELECT p.track_key, MIN(p.ts) AS lo, MIN(p.ts_local) AS lo_local, COUNT(*) AS n FROM plays p WHERE ${all.sql} GROUP BY p.track_key`;
    if (kind === "track") {
      return this.db.select(
        `SELECT x.track_key AS key, t.name, t.artist_name AS artistName, x.lo AS firstTs, x.n AS plays
           FROM (SELECT ${CANON} AS track_key, MIN(y.lo) AS lo, MIN(y.lo_local) AS lo_local, SUM(y.n) AS n
                   FROM (${perTrack}) y JOIN tracks t ON t.track_key = y.track_key GROUP BY ${CANON}) x
           JOIN tracks t ON t.track_key = x.track_key
          WHERE x.lo_local >= ? AND x.lo_local < ?
          ORDER BY firstTs DESC
          LIMIT ?`,
        [...all.params, ...bounds, limit],
      );
    }
    return this.db.select(
      `SELECT lower(c.name) AS key, MIN(c.name) AS name, MIN(c.name) AS artistName,
              MIN(x.lo) AS firstTs, SUM(x.n) AS plays
         FROM (${perTrack}) x JOIN ${ARTIST_CREDITS} c ON c.track_key = x.track_key
        GROUP BY lower(c.name)
       HAVING MIN(x.lo_local) >= ? AND MIN(x.lo_local) < ?
        ORDER BY firstTs DESC
        LIMIT ?`,
      [...all.params, ...bounds, limit],
    );
  }

  /** Number of new tracks / artists discovered in the range. */
  async discoveryCounts(range: DateRange = {}): Promise<{ tracks: number; artists: number }> {
    const all = this.filter({});
    const lo = range.from ? localDateMs(range.from) : -8.64e15;
    const hi = range.to ? localDateMs(range.to) + 86_400_000 : 8.64e15;
    // First play per track is computed once; artists take their earliest track.
    const [r] = await this.db.select<{ tracks: number; artists: number }>(
      `WITH pt AS (SELECT p.track_key, MIN(p.ts_local) AS f FROM plays p WHERE ${all.sql} GROUP BY p.track_key)
       SELECT (SELECT COUNT(*) FROM (SELECT MIN(pt.f) AS f FROM pt JOIN tracks t ON t.track_key = pt.track_key
                                      GROUP BY ${CANON}) WHERE f >= ? AND f < ?) AS tracks,
              (SELECT COUNT(*) FROM (SELECT MIN(pt.f) AS f FROM pt JOIN ${ARTIST_CREDITS} c ON c.track_key = pt.track_key
                                      GROUP BY lower(c.name)) WHERE f >= ? AND f < ?) AS artists`,
      [...all.params, lo, hi, lo, hi],
    );
    return { tracks: r!.tracks, artists: r!.artists };
  }

  // ---------------------------------------------------------------- per-item history

  async artistHistory(artistName: string, granularity: Granularity = "month", range: DateRange = {}, opts: { weekStart?: 0 | 1 } = {}): Promise<Bucket[]> {
    const f = this.filter(range);
    return this.db.select<Bucket>(
      bucketed(granularity, opts.weekStart ?? 1, `FROM plays p WHERE ${f.sql} AND ${artistMatch("p")}`),
      [...f.params, artistName],
    );
  }

  async trackHistory(trackKey: string, granularity: Granularity = "month", range: DateRange = {}, opts: { weekStart?: 0 | 1 } = {}): Promise<Bucket[]> {
    const f = this.filter(range);
    return this.db.select<Bucket>(bucketed(granularity, opts.weekStart ?? 1, `FROM plays p WHERE ${f.sql} AND ${sameTrack()}`), [...f.params, trackKey, trackKey]);
  }

  /**
   * One artist's page. plays, ms and tracks include tracks the artist is
   * only featured on; featuredPlays and featuredMs are that part of them.
   */
  async artistDetail(artistName: string, range: DateRange = {}) {
    const f = this.filter(range);
    // 1 when the artist is credited on the track but isn't its main artist (binds the name).
    const FEATURED = "(t.artist_name <> ? COLLATE NOCASE)";
    const [summary] = await this.db.select<{ plays: number; ms: number; tracks: number; firstTs: number | null; lastTs: number | null; featuredPlays: number; featuredMs: number }>(
      `SELECT COUNT(*) AS plays, coalesce(SUM(p.ms_played), 0) AS ms, COUNT(DISTINCT ${CANON}) AS tracks,
              MIN(p.ts) AS firstTs, MAX(p.ts) AS lastTs,
              coalesce(SUM(${FEATURED}), 0) AS featuredPlays, coalesce(SUM(p.ms_played * ${FEATURED}), 0) AS featuredMs
         FROM plays p JOIN tracks t ON t.track_key = p.track_key
        WHERE ${f.sql} AND ${artistMatch("p")}`,
      [artistName, artistName, ...f.params, artistName],
    );
    const topTracks = await this.db.select<TopTrack & { featured: number }>(
      `SELECT ${CANON} AS trackKey, MIN(t.name) AS name, MIN(t.artist_name) AS artistName, MIN(t.album_name) AS albumName,
              MAX(al.image_url) AS imageUrl, MAX(al.image_small) AS imageSmall, COUNT(*) AS plays, SUM(p.ms_played) AS ms, ${FEATURED} AS featured
         FROM plays p JOIN tracks t ON t.track_key = p.track_key LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE ${f.sql} AND ${artistMatch("p")}
        GROUP BY ${CANON} ORDER BY plays DESC, ms DESC LIMIT 20`,
      [artistName, ...f.params, artistName],
    );
    const [artist] = await this.db.select<{ artistId: string; imageUrl: string | null; genres: string | null }>(
      `SELECT artist_id AS artistId, image_url AS imageUrl, genres FROM artists WHERE name = ? COLLATE NOCASE
        ORDER BY image_url IS NULL LIMIT 1`,
      [artistName],
    );
    return {
      name: artistName,
      artistId: artist?.artistId ?? null,
      imageUrl: artist?.imageUrl ?? null,
      genres: artist?.genres ? (JSON.parse(artist.genres) as string[]) : [],
      ...summary!,
      topTracks,
    };
  }

  async trackDetail(trackKey: string, range: DateRange = {}) {
    const f = this.filter(range);
    const [summary] = await this.db.select<{ plays: number; ms: number; firstTs: number | null; lastTs: number | null }>(
      `SELECT COUNT(*) AS plays, coalesce(SUM(p.ms_played), 0) AS ms, MIN(p.ts) AS firstTs, MAX(p.ts) AS lastTs
         FROM plays p WHERE ${f.sql} AND ${sameTrack()}`,
      [...f.params, trackKey, trackKey],
    );
    // A merged-away track's page shows the track it was merged into.
    const [track] = await this.db.select<Record<string, unknown>>(
      `SELECT t.track_key AS trackKey, t.name, t.artist_name AS artistName, t.album_name AS albumName,
              t.duration_ms AS durationMs, al.image_url AS imageUrl, al.release_date AS releaseDate
         FROM tracks t LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE t.track_key = (SELECT coalesce(canon_key, track_key) FROM tracks WHERE track_key = ?)`,
      [trackKey],
    );
    const skips = await this.skipRate(range, trackKey);
    return { ...track, ...summary!, skipRate: skips.rate };
  }

  // ---------------------------------------------------------------- one item in depth (see items.ts)

  /** Rank, share, best day, streaks, hours, weekdays, skips and milestones of one artist, track or album. */
  async itemFacts(ref: ItemRef, range: DateRange = {}, nowUtcMs = Date.now()): Promise<ItemFacts> {
    const [m, totals] = await Promise.all([import("./items.js"), this.totals(range)]);
    const f = { range: this.filter(range), all: this.filter({}), anyLength: this.filter(range, { minMs: false }) };
    return m.itemFacts(this.db, ref, f, range, totals, this.localDay(nowUtcMs));
  }

  /** Streams, minutes and rank per calendar year, from the item's first year to this one. */
  async itemYears(ref: ItemRef, nowUtcMs = Date.now()): Promise<ItemYear[]> {
    const m = await import("./items.js");
    return m.itemYears(this.db, ref, (r) => this.filter(r), new Date(this.localDay(nowUtcMs) * 86_400_000).getUTCFullYear());
  }

  /** Tracks most often played straight after this one. */
  async playedNext(trackKey: string, range: DateRange = {}, limit = 5): Promise<{ repeats: number; next: NextTrack[] }> {
    return (await import("./items.js")).playedNext(this.db, trackKey, this.filter(range), this.settings.minPlayMs, limit);
  }

  async artistAlbums(artistName: string, range: DateRange = {}, limit = 20): Promise<ItemAlbum[]> {
    return (await import("./items.js")).artistAlbums(this.db, artistName, this.filter(range), limit);
  }

  /** Local day number (days since 1970-01-01). */
  private localDay(utcMs: number): number {
    return Math.floor(new LocalTimeConverter(this.settings.timeZone).toLocal(utcMs) / 86_400_000);
  }

  // ---------------------------------------------------------------- behaviour

  /**
   * Skip rate over export plays (API plays carry no skip data). A play is a
   * skip if Spotify flagged it skipped or it ended via the next button.
   * Ignores the minimum-length filter on purpose: skips are short.
   */
  async skipRate(range: DateRange = {}, trackKey?: string): Promise<{ plays: number; skips: number; rate: number | null }> {
    const f = this.filter(range, { minMs: false });
    const [r] = await this.db.select<{ plays: number; skips: number }>(
      `SELECT COUNT(*) AS plays,
              coalesce(SUM(CASE WHEN p.skipped = 1 OR p.reason_end = 'fwdbtn' THEN 1 ELSE 0 END), 0) AS skips
         FROM plays p WHERE ${f.sql} AND p.source = 'export' ${trackKey ? `AND ${sameTrack()}` : ""}`,
      trackKey ? [...f.params, trackKey, trackKey] : f.params,
    );
    return { plays: r!.plays, skips: r!.skips, rate: r!.plays ? r!.skips / r!.plays : null };
  }

  /** Most-skipped tracks (with at least `minPlays` starts) in the range. */
  async mostSkipped(range: DateRange = {}, minPlays = 5, limit = 20) {
    const f = this.filter(range, { minMs: false });
    return this.db.select<{ trackKey: string; name: string; artistName: string; imageSmall: string | null; plays: number; skips: number; rate: number }>(
      `SELECT x.trackKey, t.name, t.artist_name AS artistName, al.image_small AS imageSmall, x.plays, x.skips, x.rate
         FROM (SELECT ${CANON} AS trackKey, COUNT(*) AS plays,
                      SUM(CASE WHEN p.skipped = 1 OR p.reason_end = 'fwdbtn' THEN 1 ELSE 0 END) AS skips,
                      1.0 * SUM(CASE WHEN p.skipped = 1 OR p.reason_end = 'fwdbtn' THEN 1 ELSE 0 END) / COUNT(*) AS rate
                 FROM plays p JOIN tracks t ON t.track_key = p.track_key
                WHERE ${f.sql} AND p.source = 'export'
                GROUP BY ${CANON} HAVING COUNT(*) >= ?
                ORDER BY rate DESC, plays DESC LIMIT ?) x
         JOIN tracks t ON t.track_key = x.trackKey
         LEFT JOIN albums al ON al.album_id = t.album_id
        ORDER BY x.rate DESC, x.plays DESC`,
      [...f.params, minPlays, limit],
    );
  }

  async platformBreakdown(range: DateRange = {}): Promise<{ platform: string; plays: number; ms: number }[]> {
    const f = this.filter(range);
    return this.db.select(
      `SELECT coalesce(p.platform_family, 'unknown') AS platform, COUNT(*) AS plays, SUM(p.ms_played) AS ms
         FROM plays p WHERE ${f.sql} GROUP BY platform ORDER BY ms DESC`,
      f.params,
    );
  }

  async countryBreakdown(range: DateRange = {}): Promise<{ country: string; plays: number; ms: number }[]> {
    const f = this.filter(range);
    return this.db.select(
      `SELECT p.conn_country AS country, COUNT(*) AS plays, SUM(p.ms_played) AS ms
         FROM plays p WHERE ${f.sql} AND p.conn_country IS NOT NULL GROUP BY country ORDER BY ms DESC`,
      f.params,
    );
  }

  /** Share of plays started in shuffle mode (export plays only). */
  async shuffleShare(range: DateRange = {}): Promise<number | null> {
    const f = this.filter(range);
    const [r] = await this.db.select<{ n: number; s: number }>(
      `SELECT COUNT(*) AS n, coalesce(SUM(p.shuffle), 0) AS s FROM plays p WHERE ${f.sql} AND p.shuffle IS NOT NULL`,
      f.params,
    );
    return r!.n ? r!.s / r!.n : null;
  }

  // ---------------------------------------------------------------- feeds

  async recentPlays(limit = 50, beforeTs?: number) {
    const f = this.filter({}, { minMs: false });
    return this.db.select<{ ts: number; msPlayed: number; estimated: number; source: string; trackKey: string; name: string; artistName: string; imageSmall: string | null }>(
      `SELECT p.ts, p.ms_played AS msPlayed, p.ms_estimated AS estimated, p.source, coalesce(t.canon_key, p.track_key) AS trackKey,
              t.name, t.artist_name AS artistName, al.image_small AS imageSmall
         FROM plays p JOIN tracks t ON t.track_key = p.track_key LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE ${f.sql} ${beforeTs !== undefined ? "AND p.ts < ?" : ""}
        ORDER BY p.ts DESC LIMIT ?`,
      [...f.params, ...(beforeTs !== undefined ? [beforeTs] : []), limit],
    );
  }

  async search(q: string, limit = 20) {
    const like = `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
    const tracks = await this.db.select<{ trackKey: string; name: string; artistName: string }>(
      `SELECT track_key AS trackKey, name, artist_name AS artistName FROM tracks
        WHERE canon_key IS NULL AND (name LIKE ? ESCAPE '\\' OR artist_name LIKE ? ESCAPE '\\') LIMIT ?`,
      [like, like, limit],
    );
    const artists = await this.db.select<{ name: string }>(
      `SELECT MIN(name) AS name FROM ${ARTIST_CREDITS} WHERE name LIKE ? ESCAPE '\\'
        GROUP BY lower(name) ORDER BY MIN(featured) LIMIT ?`,
      [like, limit],
    );
    return { tracks, artists: artists.map((a) => a.name) };
  }

  // ---------------------------------------------------------------- wrapped

  /** A "Wrapped"-style summary for a calendar year (local time). */
  async wrapped(year: number) {
    const range = { from: `${year}-01-01`, to: `${year}-12-31` };
    const [totals, topTracks, topArtists, topAlbums, months, clock, days, discoveries, streaks, skips, platforms] = await Promise.all([
      this.totals(range),
      this.topTracks(range, "plays", 5),
      this.topArtists(range, "minutes", 5),
      this.topAlbums(range, "plays", 5),
      this.timeline(range, "month"),
      this.listeningClock(range),
      this.timeline(range, "day"),
      this.discoveryCounts(range),
      this.streaks(range),
      this.skipRate(range),
      this.platformBreakdown(range),
    ]);
    const topDay = days.reduce<Bucket | null>((a, d) => (!a || d.ms > a.ms ? d : a), null);
    const peakHour = clock.reduce((a, h) => (h.ms > a.ms ? h : a), clock[0]!);
    return {
      year,
      totals,
      minutes: Math.round(totals.ms / 60_000),
      topTracks,
      topArtists,
      topAlbums,
      months,
      topMonth: months.reduce<Bucket | null>((a, m) => (!a || m.ms > a.ms ? m : a), null),
      topDay,
      peakHour: peakHour.plays ? peakHour.hour : null,
      newTracks: discoveries.tracks,
      newArtists: discoveries.artists,
      longestStreak: streaks.longest,
      skipRate: skips.rate,
      platforms,
    };
  }

  // ---------------------------------------------------------------- albums

  /** One album, identified like topAlbums groups it: by artist and album name (case-insensitive). */
  async albumDetail(artistName: string, albumName: string, range: DateRange = {}) {
    const f = this.filter(range);
    // Same matching as lower() = lower() (both fold ASCII only), but lets SQLite use tracks_artist_name.
    const match = "t.artist_name = ? COLLATE NOCASE AND coalesce(t.album_name, '') = ? COLLATE NOCASE";
    const [summary] = await this.db.select<{ name: string | null; artistName: string | null; albumId: string | null; imageUrl: string | null; imageSmall: string | null; releaseDate: string | null; plays: number; ms: number; tracks: number; firstTs: number | null; lastTs: number | null }>(
      `SELECT MIN(t.album_name) AS name, MIN(t.artist_name) AS artistName, MAX(al.album_id) AS albumId,
              MAX(al.image_url) AS imageUrl, MAX(al.image_small) AS imageSmall, MAX(al.release_date) AS releaseDate,
              COUNT(*) AS plays, coalesce(SUM(p.ms_played), 0) AS ms, COUNT(DISTINCT ${CANON}) AS tracks,
              MIN(p.ts) AS firstTs, MAX(p.ts) AS lastTs
         FROM plays p JOIN tracks t ON t.track_key = p.track_key LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE ${f.sql} AND ${match}`,
      [...f.params, artistName, albumName],
    );
    const topTracks = await this.db.select<TopTrack>(
      `SELECT ${CANON} AS trackKey, MIN(t.name) AS name, MIN(t.artist_name) AS artistName, MIN(t.album_name) AS albumName,
              MAX(al.image_url) AS imageUrl, MAX(al.image_small) AS imageSmall, COUNT(*) AS plays, SUM(p.ms_played) AS ms
         FROM plays p JOIN tracks t ON t.track_key = p.track_key LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE ${f.sql} AND ${match}
        GROUP BY ${CANON} ORDER BY plays DESC, ms DESC`,
      [...f.params, artistName, albumName],
    );
    const s = summary!;
    return {
      ...s,
      name: s.name ?? albumName,
      artistName: s.artistName ?? artistName,
      topTracks,
    };
  }

  async albumHistory(artistName: string, albumName: string, granularity: Granularity = "month", range: DateRange = {}, opts: { weekStart?: 0 | 1 } = {}): Promise<Bucket[]> {
    const f = this.filter(range);
    return this.db.select<Bucket>(
      bucketed(granularity, opts.weekStart ?? 1, `FROM plays p JOIN tracks t ON t.track_key = p.track_key
        WHERE ${f.sql} AND t.artist_name = ? COLLATE NOCASE AND coalesce(t.album_name, '') = ? COLLATE NOCASE`),
      [...f.params, artistName, albumName],
    );
  }

  // ---------------------------------------------------------------- calendar profiles

  /** All Januaries together, all Februaries together, etc. Always 12 rows, month 1–12. */
  async monthOfYear(range: DateRange = {}): Promise<{ month: number; plays: number; ms: number }[]> {
    const f = this.filter(range);
    const rows = await this.db.select<{ month: number; plays: number; ms: number }>(
      `SELECT CAST(strftime('%m', d * 86400, 'unixepoch') AS INTEGER) AS month, SUM(n) AS plays, SUM(ms) AS ms
         FROM (SELECT p.ts_local / 86400000 AS d, COUNT(*) AS n, SUM(p.ms_played) AS ms FROM plays p WHERE ${f.sql} GROUP BY d)
        GROUP BY month`,
      f.params,
    );
    const out = Array.from({ length: 12 }, (_, i) => ({ month: i + 1, plays: 0, ms: 0 }));
    for (const r of rows) out[r.month - 1] = r;
    return out;
  }

  /**
   * Totals and averages per weekday, ordered from `weekStart` (1 = Monday).
   * Averages divide by how many times that weekday occurs in the period, so
   * a range with five Mondays and four Sundays compares fairly.
   */
  async dayOfWeek(range: DateRange = {}, opts: { weekStart?: 0 | 1; nowUtcMs?: number } = {}) {
    const f = this.filter(range);
    const rows = await this.db.select<{ weekday: number; plays: number; ms: number }>(
      `SELECT ${WEEKDAY} AS weekday, COUNT(*) AS plays, SUM(p.ms_played) AS ms
         FROM plays p WHERE ${f.sql} GROUP BY weekday`,
      f.params,
    );
    const span = await this.calendarSpan(range, opts.nowUtcMs);
    const occurrences = new Array(7).fill(0) as number[];
    if (span) for (let d = span.fromDay; d <= span.toDay; d++) occurrences[(((d + 4) % 7) + 7) % 7]!++; // 1970-01-01 was a Thursday
    const byDay = new Map(rows.map((r) => [r.weekday, r]));
    const order = opts.weekStart === 0 ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0];
    return order.map((weekday) => {
      const r = byDay.get(weekday) ?? { plays: 0, ms: 0 };
      const n = occurrences[weekday]!;
      return { weekday, plays: r.plays, ms: r.ms, occurrences: n, avgPlays: n ? r.plays / n : 0, avgMs: n ? r.ms / n : 0 };
    });
  }

  /**
   * Local day numbers (days since 1970-01-01, local) the range covers: from
   * `from` (or the first play) to `to` (or today), never past today.
   */
  private async calendarSpan(range: DateRange, nowUtcMs = Date.now()): Promise<{ fromDay: number; toDay: number } | null> {
    const today = Math.floor(new LocalTimeConverter(this.settings.timeZone).toLocal(nowUtcMs) / 86_400_000);
    let fromDay: number;
    if (range.from) fromDay = Math.floor(localDateMs(range.from) / 86_400_000);
    else {
      const f = this.filter({});
      const [r] = await this.db.select<{ lo: number | null }>(`SELECT MIN(p.ts_local) AS lo FROM plays p WHERE ${f.sql}`, f.params);
      if (r?.lo === null || r?.lo === undefined) return null;
      fromDay = Math.floor(r.lo / 86_400_000);
    }
    const toDay = Math.min(range.to ? Math.floor(localDateMs(range.to) / 86_400_000) : today, today);
    return toDay < fromDay ? null : { fromDay, toDay };
  }

  /**
   * Headline numbers for a period, with averages per calendar day (days in
   * the period up to today, so a week off lowers the average) and per active
   * day (days you listened).
   */
  async periodSummary(range: DateRange = {}, nowUtcMs = Date.now()) {
    const totals = await this.totals(range);
    const span = await this.calendarSpan(range, nowUtcMs);
    const calendarDays = span ? span.toDay - span.fromDay + 1 : 0;
    return {
      ...totals,
      calendarDays,
      from: span ? localDateString(span.fromDay * 86_400_000) : null,
      to: span ? localDateString(span.toDay * 86_400_000) : null,
      avgPlaysPerDay: calendarDays ? totals.plays / calendarDays : 0,
      avgMsPerDay: calendarDays ? totals.ms / calendarDays : 0,
      avgPlaysPerActiveDay: totals.activeDays ? totals.plays / totals.activeDays : 0,
      avgMsPerActiveDay: totals.activeDays ? totals.ms / totals.activeDays : 0,
    };
  }

  // ---------------------------------------------------------------- data status

  /** How far artwork/metadata enrichment has got. */
  async enrichmentStatus() {
    const [t] = await this.db.select<{ total: number; enriched: number; art: number; failed: number; local: number }>(
      `SELECT COUNT(*) AS total,
              coalesce(SUM(enriched_at IS NOT NULL), 0) AS enriched,
              coalesce(SUM(album_id IS NOT NULL AND spotify_id IS NOT NULL), 0) AS art,
              coalesce(SUM(enriched_at IS NULL AND spotify_id IS NOT NULL AND enrich_attempts >= 3), 0) AS failed,
              coalesce(SUM(spotify_id IS NULL), 0) AS local
         FROM tracks`,
    );
    const [a] = await this.db.select<{ total: number; enriched: number }>(
      "SELECT COUNT(*) AS total, coalesce(SUM(enriched_at IS NOT NULL), 0) AS enriched FROM artists",
    );
    const st = await readEnrichmentState(this.db);
    return {
      tracks: { total: t!.total, enriched: t!.enriched, withArtwork: t!.art, failed: t!.failed, notOnSpotify: t!.local, remaining: t!.total - t!.enriched - t!.failed - t!.local },
      artists: { total: a!.total, enriched: a!.enriched, remaining: a!.total - a!.enriched },
      /** Set while Spotify has asked for a wait (ms since epoch). */
      pausedUntil: st.holdUntil > Date.now() ? st.holdUntil : null,
      lastError: st.lastError,
    };
  }

  /** Years that have any plays, for a Wrapped picker. */
  async years(): Promise<number[]> {
    const rows = await this.db.select<{ y: string }>(
      "SELECT DISTINCT strftime('%Y', ts_local / 1000, 'unixepoch') AS y FROM plays ORDER BY y",
    );
    return rows.map((r) => Number(r.y));
  }

  // ---------------------------------------------------------------- playlists and podcasts (extras.ts)

  topPlaylists(range: DateRange = {}, by: RankBy = "plays") { return extras.topPlaylists(this.db, this.filter(range), range, by); }
  playlistDetail(id: string, range: DateRange = {}) { return extras.playlistDetail(this.db, this.filter(range), range, id); }
  playlistHistory(id: string, granularity: Granularity = "month", range: DateRange = {}, opts: { weekStart?: 0 | 1 } = {}) {
    return extras.playlistHistory(this.db, this.filter(range), range, id, (from) => bucketed(granularity, opts.weekStart ?? 1, from));
  }
  contextBreakdown(range: DateRange = {}) { return extras.contextBreakdown(this.db, this.filter(range), range); }
  contextsSince() { return extras.contextsSince(this.db); }
  podcasts(range: DateRange = {}) { return extras.podcastStats(this.db, range, this.settings.minPlayMs); }
}

/**
 * Weekday of a play, 0 = Sunday like SQLite's %w, by integer maths
 * (1970-01-01 was a Thursday). ts_local is never negative.
 */
export const WEEKDAY = "(p.ts_local / 86400000 + 4) % 7";

/**
 * Buckets plays per day/week/month/year. Plays are first summed per local
 * day with integer maths, so the date functions run once per day rather
 * than once per play. `from` is the FROM/WHERE part over plays `p`.
 */
function bucketed(g: Granularity, weekStart: 0 | 1, from: string): string {
  const inner = `SELECT p.ts_local / 86400000 AS d, COUNT(*) AS n, SUM(p.ms_played) AS ms ${from} GROUP BY d`;
  if (g === "day") return `SELECT date(d * 86400, 'unixepoch') AS key, n AS plays, ms FROM (${inner}) ORDER BY d`;
  return `SELECT ${bucketExpr(g, weekStart, "d * 86400, 'unixepoch'")} AS key, SUM(n) AS plays, SUM(ms) AS ms FROM (${inner}) GROUP BY key ORDER BY key`;
}

function bucketExpr(g: Granularity, weekStart: 0 | 1 = 1, t = "p.ts_local / 1000, 'unixepoch'"): string {
  switch (g) {
    case "day":
      return `date(${t})`;
    case "week":
      return `date(${t}, '-6 days', 'weekday ${weekStart === 0 ? 0 : 1}')`;
    case "month":
      return `strftime('%Y-%m', ${t})`;
    case "year":
      return `strftime('%Y', ${t})`;
  }
}

// ---------------------------------------------------------------- period helpers

/**
 * The equal-length period immediately before `range`, for "vs previous"
 * comparisons. Returns null for open-ended ranges (all time).
 */
export function previousRange(range: DateRange): DateRange | null {
  if (!range.from || !range.to) return null;
  const from = localDateMs(range.from);
  const to = localDateMs(range.to);
  const days = Math.round((to - from) / 86_400_000) + 1;
  return { from: localDateString(from - days * 86_400_000), to: localDateString(from - 86_400_000) };
}

/** Preset periods as the brief defines them, ending today (local). */
export function presetRange(preset: "4w" | "6m" | "1y" | "all" | { year: number }, todayLocal: string): DateRange {
  if (preset === "all") return {};
  if (typeof preset === "object") return { from: `${preset.year}-01-01`, to: `${preset.year}-12-31` };
  const today = localDateMs(todayLocal);
  if (preset === "4w") return { from: localDateString(today - 27 * 86_400_000), to: todayLocal };
  const d = new Date(today);
  d.setUTCMonth(d.getUTCMonth() - (preset === "6m" ? 6 : 12));
  d.setUTCDate(d.getUTCDate() + 1);
  return { from: localDateString(d.getTime()), to: todayLocal };
}

export type RankChange = "up" | "down" | "same" | "new";

/**
 * Adds rank movement against a previous period's list.
 * `keyOf` must identify the same item in both lists (trackKey, lower-cased
 * artist name, artist|album). Pass a previous list at least as long as the
 * current one (ideally longer) so "new" really means new.
 */
export function withRankChange<T>(current: T[], previous: T[], keyOf: (x: T) => string, offset = 0) {
  const prev = new Map(previous.map((x, i) => [keyOf(x), i + 1]));
  return current.map((x, i) => {
    const rank = offset + i + 1;
    const prevRank = prev.get(keyOf(x)) ?? null;
    const change: RankChange = prevRank === null ? "new" : prevRank > rank ? "up" : prevRank < rank ? "down" : "same";
    return { ...x, rank, prevRank, change, delta: prevRank === null ? null : prevRank - rank };
  });
}
