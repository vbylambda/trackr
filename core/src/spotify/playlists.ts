import { BUMP_DATA_REV, type DbAdapter, type Stmt } from "../db/adapter.js";
import { readEnrichmentState } from "./enrichment.js";
import { RateLimitedError, SpotifyApiError, type PlayHistory, type SpotifyClient } from "./client.js";

/**
 * Where a play was started from (a playlist, album, artist page or Liked
 * Songs). Spotify's recently-played list has this "context"; the export does
 * not, so it only exists for plays that arrived live.
 *
 * Contexts are kept in their own table, keyed like the API play they came
 * with, and matched to plays when read (stats/extras.ts). An export import
 * replaces API plays with export plays, and a separate table means the
 * context isn't lost with them.
 */

/** All of Liked Songs is one place, whoever's account it is. */
export const LIKED_SONGS_URI = "spotify:collection";

/** Contexts come in old and new URI styles; store one, without the user name in it. */
export function normaliseContext(c: PlayHistory["context"] | undefined): { type: string; uri: string } | null {
  if (!c || typeof c.uri !== "string" || !c.uri) return null;
  if (c.type === "collection" || /^spotify:user:[^:]+:collection/.test(c.uri)) return { type: "collection", uri: LIKED_SONGS_URI };
  const m = /^spotify:(?:user:[^:]+:)?playlist:(\w+)$/.exec(c.uri);
  if (m) return { type: "playlist", uri: `spotify:playlist:${m[1]}` };
  return { type: String(c.type || "other"), uri: c.uri };
}

/** Records one play's context; a no-op when there is none or it is already stored. */
export function contextStmts(trackKey: string, ts: number, context: PlayHistory["context"] | undefined): Stmt[] {
  const c = normaliseContext(context);
  if (!c) return [];
  return [{ sql: "INSERT INTO play_contexts(track_key, ts, type, uri) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING", params: [trackKey, ts, c.type, c.uri] }];
}

const DAY = 86_400_000;
/** Look a known name up again after this long, to pick up renames. */
const RECHECK_MS = 7 * DAY;
/** Try a playlist Spotify wouldn't show again after this long (it may have been made public, or the sign-in renewed). */
const RETRY_MS = DAY;
const HOLD_KEY = "playlists.hold_until";

/**
 * Looks up the names of playlists that plays were started from: one request
 * per playlist, only for ones never looked up or due a re-check. Private
 * playlists need the playlist-read-private permission; without it Spotify
 * says "not found" and the playlist stays unnamed. Returns how many names
 * changed. Never throws for Spotify or network errors; the next sync retries.
 */
export async function refreshPlaylistNames(db: DbAdapter, client: SpotifyClient, opts: { max?: number; now?: () => number } = {}): Promise<number> {
  const now = opts.now ?? Date.now;
  const [hold] = await db.select<{ value: string }>("SELECT value FROM kv WHERE key = ?", [HOLD_KEY]);
  const wait = Math.max(Number(hold?.value ?? 0), (await readEnrichmentState(db)).holdUntil);
  if (wait > now()) return 0;
  const due = await db.select<{ uri: string; name: string | null }>(
    `SELECT c.uri, pl.name
       FROM (SELECT uri, MAX(ts) AS last FROM play_contexts WHERE type = 'playlist' GROUP BY uri) c
       LEFT JOIN playlists pl ON pl.uri = c.uri
      WHERE pl.uri IS NULL OR (pl.failed = 0 AND pl.checked_at < ?) OR (pl.failed = 1 AND pl.checked_at < ?)
      ORDER BY pl.uri IS NOT NULL, c.last DESC LIMIT ?`,
    [now() - RECHECK_MS, now() - RETRY_MS, opts.max ?? 25],
  );
  let changed = 0;
  for (const d of due) {
    try {
      const p = await client.playlist(d.uri.split(":").pop()!);
      const name = p?.name?.trim() || null;
      await db.execute(
        `INSERT INTO playlists(uri, name, owner, checked_at, failed) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(uri) DO UPDATE SET name = coalesce(excluded.name, playlists.name), owner = coalesce(excluded.owner, playlists.owner),
           checked_at = excluded.checked_at, failed = excluded.failed`,
        [d.uri, name, p?.owner?.display_name ?? null, now(), name ? 0 : 1],
      );
      if (name && name !== d.name) changed++;
    } catch (e) {
      if (e instanceof RateLimitedError) {
        await db.execute("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [HOLD_KEY, String(now() + e.retryAfterMs)]);
        break;
      }
      // Offline, signed out or a server error: about the connection, not this playlist.
      if (!(e instanceof SpotifyApiError) || ![400, 403, 404].includes(e.status)) break;
      // A name we already have is kept: the playlist may simply have been deleted.
      await db.execute(
        "INSERT INTO playlists(uri, checked_at, failed) VALUES (?, ?, 1) ON CONFLICT(uri) DO UPDATE SET checked_at = excluded.checked_at, failed = 1",
        [d.uri, now()],
      );
    }
  }
  if (changed) await db.execute(BUMP_DATA_REV.sql);
  return changed;
}
