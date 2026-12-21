import type { DbAdapter, SqlValue } from "../db/adapter.js";
import { DEFAULT_DEDUP_TOLERANCE_MS as TOL } from "../importer/dedup.js";
import { LIKED_SONGS_URI } from "../spotify/playlists.js";
import { localDateMs } from "../util/time.js";
import type { Bucket, DateRange, RankBy, TopTrack } from "./engine.js";

/**
 * Stats on data outside the main track/artist/album tables: where plays were
 * started from (playlists), and podcasts. StatsEngine has thin methods over
 * these, so they share its cache and its rules for what counts as a play.
 */

/** The engine's "counted plays" WHERE clause. Alias of plays is `p`. */
export interface PlayFilterSql { sql: string; params: SqlValue[] }

export interface TopPlaylist {
  /** Playlist id for links, or "liked" for Liked Songs. */
  id: string;
  /** Null when Spotify won't tell Trackr the name (private, deleted or not looked up yet). */
  name: string | null;
  owner: string | null;
  /** Artwork of the track you played most from it. */
  imageUrl: string | null;
  imageSmall: string | null;
  plays: number;
  ms: number;
  tracks: number;
  firstTs: number;
  lastTs: number;
}
export interface PlaylistDetail extends TopPlaylist { topTracks: TopTrack[] }
export interface ContextShare { type: "playlist" | "collection" | "album" | "artist" | "other"; plays: number; ms: number }
export interface PodcastStats {
  plays: number;
  ms: number;
  episodes: number;
  shows: { name: string; plays: number; episodes: number; ms: number; lastTs: number }[];
}

const DAY = 86_400_000;
const MAX_PLAY_MS = 4 * 3_600_000;
export const playlistUri = (id: string) => (id === "liked" ? LIKED_SONGS_URI : `spotify:playlist:${id}`);
export const playlistId = (uri: string) => (uri === LIKED_SONGS_URI ? "liked" : uri.split(":").pop()!);

/**
 * CTE `cp(play_id, type, uri)`: each stored context matched to the play it
 * belongs to. That is the API play with the same time, or the export play
 * that replaced it (same tolerance as importer/dedup.ts), or the result of a
 * manual edit of it. A deleted play has no match and so isn't counted, and
 * GROUP BY keeps a play from ever counting twice.
 */
function matched(range: DateRange, where = "1", params: SqlValue[] = []): PlayFilterSql {
  const parts = [where];
  const ps = [...params];
  // ts is UTC and ranges are local dates, so widen by a day or more here; the caller filters exactly.
  if (range.from) { parts.push("c.ts >= ?"); ps.push(localDateMs(range.from) - 2 * DAY); }
  if (range.to) { parts.push("c.ts < ?"); ps.push(localDateMs(range.to) + 3 * DAY); }
  return {
    sql: `cp AS (
      SELECT play_id, MIN(type) AS type, MIN(uri) AS uri FROM (
        SELECT x.type, x.uri, (
          SELECT p.play_id FROM plays p
           WHERE p.track_key = x.k AND p.ts BETWEEN x.t - ${TOL} AND x.t + ${TOL + MAX_PLAY_MS}
             AND ((p.source = 'api' AND p.ts = x.t)
               OR (p.source = 'export' AND (p.ts <= x.t + ${TOL} OR abs(p.ts - p.ms_played - x.t) <= ${TOL})))
           ORDER BY p.source = 'api' DESC, abs(p.ts - x.t) LIMIT 1) AS play_id
          FROM (SELECT c.type, c.uri, coalesce(e.new_track_key, c.track_key) AS k, coalesce(e.new_ts, c.ts) AS t
                  FROM play_contexts c
                  LEFT JOIN play_edits e ON e.kind = 'edit' AND e.track_key = c.track_key AND e.ts = c.ts AND e.source = 'api'
                 WHERE ${parts.join(" AND ")}) x)
       WHERE play_id IS NOT NULL GROUP BY play_id)`,
    params: ps,
  };
}

const IS_PLAYLIST = "c.type IN ('playlist', 'collection')";

interface Row extends TopTrack { uri: string; firstTs: number; lastTs: number }

/** Plays per (playlist, track), which both the list and the detail page add up from. */
function perTrack(db: DbAdapter, f: PlayFilterSql, range: DateRange, where: string, params: SqlValue[] = []): Promise<Row[]> {
  const m = matched(range, where, params);
  return db.select<Row>(
    `WITH ${m.sql},
     g AS (SELECT cp.uri, coalesce(t.canon_key, t.track_key) AS k, COUNT(*) AS plays, SUM(p.ms_played) AS ms, MIN(p.ts) AS firstTs, MAX(p.ts) AS lastTs
             FROM cp JOIN plays p ON p.play_id = cp.play_id JOIN tracks t ON t.track_key = p.track_key
            WHERE ${f.sql} GROUP BY cp.uri, k)
     SELECT g.uri, g.k AS trackKey, t.name, t.artist_name AS artistName, t.album_name AS albumName,
            al.image_url AS imageUrl, al.image_small AS imageSmall, g.plays, g.ms, g.firstTs, g.lastTs
       FROM g JOIN tracks t ON t.track_key = g.k LEFT JOIN albums al ON al.album_id = t.album_id
      ORDER BY g.plays DESC, g.ms DESC, t.name`,
    [...m.params, ...f.params],
  );
}

const names = async (db: DbAdapter) =>
  new Map((await db.select<{ uri: string; name: string | null; owner: string | null }>("SELECT uri, name, owner FROM playlists")).map((r) => [r.uri, r]));

function summarise(uri: string, rows: Row[], known: Awaited<ReturnType<typeof names>>): TopPlaylist {
  const art = rows.find((r) => r.imageSmall ?? r.imageUrl);
  const sum = (k: "plays" | "ms") => rows.reduce((n, r) => n + r[k], 0);
  return {
    id: playlistId(uri),
    name: uri === LIKED_SONGS_URI ? "Liked Songs" : known.get(uri)?.name ?? null,
    owner: known.get(uri)?.owner ?? null,
    imageUrl: art?.imageUrl ?? null,
    imageSmall: art?.imageSmall ?? null,
    plays: sum("plays"),
    ms: sum("ms"),
    tracks: rows.length,
    firstTs: rows.reduce((n, r) => Math.min(n, r.firstTs), Infinity),
    lastTs: rows.reduce((n, r) => Math.max(n, r.lastTs), 0),
  };
}

export async function topPlaylists(db: DbAdapter, f: PlayFilterSql, range: DateRange, by: RankBy): Promise<TopPlaylist[]> {
  const byUri = new Map<string, Row[]>();
  for (const r of await perTrack(db, f, range, IS_PLAYLIST)) {
    const l = byUri.get(r.uri);
    if (l) l.push(r);
    else byUri.set(r.uri, [r]);
  }
  const known = await names(db);
  const out = [...byUri].map(([uri, rows]) => summarise(uri, rows, known));
  return out.sort((a, b) => (by === "minutes" ? b.ms - a.ms || b.plays - a.plays : b.plays - a.plays || b.ms - a.ms) || b.lastTs - a.lastTs);
}

export async function playlistDetail(db: DbAdapter, f: PlayFilterSql, range: DateRange, id: string): Promise<PlaylistDetail> {
  const uri = playlistUri(id);
  const rows = await perTrack(db, f, range, "c.uri = ?", [uri]);
  const s = summarise(uri, rows, await names(db));
  return { ...s, firstTs: rows.length ? s.firstTs : 0, topTracks: rows.map(({ uri: _u, firstTs: _f, lastTs: _l, ...t }) => t) };
}

/** `bucket` turns "FROM plays p WHERE ..." into the engine's per-period query. */
export function playlistHistory(db: DbAdapter, f: PlayFilterSql, range: DateRange, id: string, bucket: (from: string) => string): Promise<Bucket[]> {
  const m = matched(range, "c.uri = ?", [playlistUri(id)]);
  return db.select<Bucket>(`WITH ${m.sql} ${bucket(`FROM cp JOIN plays p ON p.play_id = cp.play_id WHERE ${f.sql}`)}`, [...m.params, ...f.params]);
}

/** Plays by where they were started from, for plays that say so. */
export async function contextBreakdown(db: DbAdapter, f: PlayFilterSql, range: DateRange): Promise<ContextShare[]> {
  const m = matched(range);
  return db.select<ContextShare>(
    `WITH ${m.sql}
     SELECT CASE WHEN cp.type IN ('playlist', 'collection', 'album', 'artist') THEN cp.type ELSE 'other' END AS type,
            COUNT(*) AS plays, SUM(p.ms_played) AS ms
       FROM cp JOIN plays p ON p.play_id = cp.play_id WHERE ${f.sql} GROUP BY 1 ORDER BY ms DESC`,
    [...m.params, ...f.params],
  );
}

/** When Trackr first knew where a play was started from (UTC ms), or null if it never has. */
export async function contextsSince(db: DbAdapter): Promise<number | null> {
  const [r] = await db.select<{ ts: number | null }>("SELECT MIN(ts) AS ts FROM play_contexts");
  return r?.ts ?? null;
}

/** Podcast listening, from exports only: Spotify's live list leaves podcasts out. */
export async function podcastStats(db: DbAdapter, range: DateRange, minMs: number): Promise<PodcastStats> {
  const parts = ["ms_played >= ?"];
  const params: SqlValue[] = [minMs];
  if (range.from) { parts.push("ts_local >= ?"); params.push(localDateMs(range.from)); }
  if (range.to) { parts.push("ts_local < ?"); params.push(localDateMs(range.to) + DAY); }
  const shows = await db.select<PodcastStats["shows"][number]>(
    `SELECT coalesce(MIN(show_name), 'Unknown show') AS name, COUNT(*) AS plays, COUNT(DISTINCT episode_uri) AS episodes,
            SUM(ms_played) AS ms, MAX(ts) AS lastTs
       FROM episode_plays WHERE ${parts.join(" AND ")} GROUP BY lower(show_name) ORDER BY ms DESC`,
    params,
  );
  const sum = (k: "plays" | "ms" | "episodes") => shows.reduce((n, s) => n + s[k], 0);
  return { plays: sum("plays"), ms: sum("ms"), episodes: sum("episodes"), shows };
}
