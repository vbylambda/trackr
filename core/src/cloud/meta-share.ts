import { BUMP_DATA_REV, type DbAdapter, type Stmt } from "../db/adapter.js";
import type { Artist, SpotifyImage, Track } from "../spotify/client.js";
import { artistMetadataStatement, trackMetadataStatements } from "../spotify/metadata.js";
import { CloudError, type CloudClient } from "./client.js";

/**
 * Artwork and track details shared through the sync server.
 *
 * Without a batch endpoint, Spotify costs one request per track and one per
 * artist, so a big library takes hours to fill in, and every device used to
 * do it again. Now whichever device looks an item up sends the result to the
 * server, and the others take it from there instead of asking Spotify.
 *
 * Items travel in the shape Spotify returns, cut down to what Trackr stores,
 * and are written with the same statements as a fresh lookup. They are
 * rebuilt from the local database, so a device that already filled in its
 * library shares all of it on its first sync. The server stores each upload
 * as one row (a few hundred items) and never parses them: on the free plan
 * that keeps a 30,000-track library to under a hundred writes.
 */

export type SharedMeta = { kind: "track"; item: Track } | { kind: "artist"; item: Artist };

const K = { cursor: "cloud.cursor.meta", unsupported: "cloud.meta_unsupported" };
export const META_UPLOAD_BATCH = 400;

const setKv = (k: string, v: string): Stmt => ({ sql: "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params: [k, v] });
async function kvGet(db: DbAdapter, k: string): Promise<string | null> {
  const r = await db.select<{ value: string }>("SELECT value FROM kv WHERE key = ?", [k]);
  return r[0]?.value ?? null;
}

function images(large: string | null, small: string | null): SpotifyImage[] | undefined {
  if (!large && !small) return undefined;
  const out: SpotifyImage[] = [];
  if (large) out.push({ url: large, width: 640, height: 640 });
  if (small && small !== large) out.push({ url: small, width: 300, height: 300 });
  return out;
}

/** Items this device has filled in that the server doesn't have yet. */
export async function unsharedMeta(db: DbAdapter, limit = META_UPLOAD_BATCH): Promise<SharedMeta[]> {
  const tracks = await db.select<{
    track_key: string; spotify_id: string; name: string; duration_ms: number | null; explicit: number | null; isrc: string | null;
    album_id: string; album_name: string; album_type: string | null; release_date: string | null; a_large: string | null; a_small: string | null; album_artist: string | null;
  }>(
    `SELECT t.track_key, t.spotify_id, t.name, t.duration_ms, t.explicit, t.isrc,
            al.album_id, al.name AS album_name, al.album_type, al.release_date, al.image_url AS a_large, al.image_small AS a_small, al.artist_name AS album_artist
       FROM tracks t JOIN albums al ON al.album_id = t.album_id
      WHERE t.enriched_at IS NOT NULL AND t.spotify_id IS NOT NULL AND t.track_key LIKE 'spotify:track:%'
        AND NOT EXISTS (SELECT 1 FROM meta_shared m WHERE m.kind = 'track' AND m.id = t.track_key)
      LIMIT ?`,
    [limit],
  );
  const out: SharedMeta[] = [];
  if (tracks.length) {
    const keys = tracks.map((t) => t.track_key);
    const ta = await db.select<{ track_key: string; artist_id: string; name: string; position: number }>(
      `SELECT ta.track_key, ta.artist_id, a.name, ta.position FROM track_artists ta JOIN artists a ON a.artist_id = ta.artist_id
        WHERE ta.track_key IN (${keys.map(() => "?").join(",")}) ORDER BY ta.track_key, ta.position`,
      keys,
    );
    const byTrack = new Map<string, { id: string; name: string; uri: string }[]>();
    for (const r of ta) {
      const l = byTrack.get(r.track_key) ?? [];
      l.push({ id: r.artist_id, name: r.name, uri: `spotify:artist:${r.artist_id}` });
      byTrack.set(r.track_key, l);
    }
    for (const t of tracks) {
      const artists = byTrack.get(t.track_key);
      if (!artists?.length) continue; // incomplete row: let the owner look it up again
      out.push({
        kind: "track",
        item: {
          id: t.spotify_id, uri: t.track_key, name: t.name, duration_ms: t.duration_ms ?? 0,
          ...(t.explicit === null ? {} : { explicit: t.explicit === 1 }),
          ...(t.isrc ? { external_ids: { isrc: t.isrc } } : {}),
          album: {
            id: t.album_id, name: t.album_name,
            ...(t.album_type ? { album_type: t.album_type } : {}),
            ...(t.release_date ? { release_date: t.release_date } : {}),
            ...(images(t.a_large, t.a_small) ? { images: images(t.a_large, t.a_small) } : {}),
            ...(t.album_artist ? { artists: [{ id: "", name: t.album_artist, uri: "" }] } : {}),
          },
          artists,
        },
      });
    }
  }
  if (out.length < limit) {
    const artists = await db.select<{ artist_id: string; name: string; image_url: string | null; image_small: string | null; genres: string | null }>(
      `SELECT a.artist_id, a.name, a.image_url, a.image_small, a.genres FROM artists a
        WHERE a.enriched_at IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM meta_shared m WHERE m.kind = 'artist' AND m.id = a.artist_id)
        LIMIT ?`,
      [limit - out.length],
    );
    for (const a of artists) {
      let genres: string[] | undefined;
      try { genres = a.genres ? (JSON.parse(a.genres) as string[]) : undefined; } catch { genres = undefined; }
      out.push({ kind: "artist", item: { id: a.artist_id, name: a.name, ...(genres ? { genres } : {}), ...(images(a.image_url, a.image_small) ? { images: images(a.image_url, a.image_small) } : {}) } });
    }
  }
  return out;
}

const markShared = (items: { kind: string; id: string }[]): Stmt[] =>
  items.map((i) => ({ sql: "INSERT INTO meta_shared(kind, id) VALUES (?, ?) ON CONFLICT DO NOTHING", params: [i.kind, i.id] }));
const idOf = (m: SharedMeta) => (m.kind === "track" ? m.item.uri : m.item.id);

function isTrack(x: unknown): x is Track {
  const t = x as Track;
  return !!t && typeof t.uri === "string" && /^spotify:track:\w+$/.test(t.uri) && typeof t.id === "string" && typeof t.name === "string"
    && !!t.album && typeof t.album.id === "string" && typeof t.album.name === "string" && Array.isArray(t.artists) && t.artists.length > 0
    && t.artists.every((a) => a && typeof a.id === "string" && typeof a.name === "string");
}
function isArtist(x: unknown): x is Artist {
  const a = x as Artist;
  return !!a && typeof a.id === "string" && /^\w+$/.test(a.id) && typeof a.name === "string";
}

/**
 * Applies items received from the server. Only items this library has and
 * hasn't filled in yet are written; everything received is remembered as
 * already on the server, so it is never sent back.
 */
export async function applySharedMeta(db: DbAdapter, raw: unknown[], now = Date.now()): Promise<number> {
  const tracks: Track[] = [];
  const artists: Artist[] = [];
  for (const r of raw) {
    const m = r as { kind?: unknown; item?: unknown };
    if (m?.kind === "track" && isTrack(m.item)) tracks.push(m.item);
    else if (m?.kind === "artist" && isArtist(m.item)) artists.push(m.item);
  }
  let applied = 0;
  const stmts: Stmt[] = [];
  if (tracks.length) {
    const want = new Set((await db.select<{ track_key: string }>(
      `SELECT track_key FROM tracks WHERE (enriched_at IS NULL OR enrich_error IS NOT NULL) AND track_key IN (${tracks.map(() => "?").join(",")})`,
      tracks.map((t) => t.uri),
    )).map((r) => r.track_key));
    for (const t of tracks) if (want.has(t.uri)) { stmts.push(...trackMetadataStatements(t, now)); applied++; }
  }
  if (artists.length) {
    // Artists arrive after the tracks that introduce them, so check after those are written.
    if (stmts.length) await db.transaction(stmts.splice(0));
    const want = new Set((await db.select<{ artist_id: string }>(
      `SELECT artist_id FROM artists WHERE enriched_at IS NULL AND artist_id IN (${artists.map(() => "?").join(",")})`,
      artists.map((a) => a.id),
    )).map((r) => r.artist_id));
    for (const a of artists) if (want.has(a.id)) { stmts.push(artistMetadataStatement(a, now)); applied++; }
  }
  stmts.push(...markShared([...tracks.map((t) => ({ kind: "track", id: t.uri })), ...artists.map((a) => ({ kind: "artist", id: a.id }))]));
  if (applied) stmts.push(BUMP_DATA_REV);
  if (stmts.length) await db.transaction(stmts);
  return applied;
}

export interface MetaSyncResult {
  received: number;
  applied: number;
  sent: number;
  /** The server predates shared artwork (needs migration 0006 and a deploy). */
  unsupported: boolean;
}

/** Pulls shared items, then sends this device's new ones. Part of every cloud sync. */
export async function syncSharedMeta(db: DbAdapter, cloud: CloudClient, opts: { now?: () => number; maxRounds?: number } = {}): Promise<MetaSyncResult> {
  const now = opts.now ?? Date.now;
  const out: MetaSyncResult = { received: 0, applied: 0, sent: 0, unsupported: false };
  const unsupported = async (e: unknown) => {
    if (e instanceof CloudError && (e.status === 404 || e.status === 405)) {
      out.unsupported = true;
      await db.transaction([setKv(K.unsupported, "1")]);
      return true;
    }
    return false;
  };
  let after = Number((await kvGet(db, K.cursor)) ?? 0);
  try {
    for (let round = 0; round < (opts.maxRounds ?? 100); round++) {
      const page = await cloud.metaChanges(after);
      for (const b of page.batches) {
        let items: unknown[] = [];
        try {
          const parsed = JSON.parse(b.body) as { items?: unknown };
          if (Array.isArray(parsed.items)) items = parsed.items;
        } catch {
          /* a damaged batch is skipped */
        }
        out.received += items.length;
        out.applied += await applySharedMeta(db, items, now());
        after = b.seq;
        await db.transaction([setKv(K.cursor, String(after))]);
      }
      if (!page.more) break;
    }
    for (let round = 0; round < (opts.maxRounds ?? 100); round++) {
      const items = await unsharedMeta(db);
      if (!items.length) break;
      await cloud.pushMeta(items);
      await db.transaction(markShared(items.map((m) => ({ kind: m.kind, id: idOf(m) }))));
      out.sent += items.length;
    }
  } catch (e) {
    if (await unsupported(e)) return out;
    throw e;
  }
  if ((await kvGet(db, K.unsupported)) === "1") await db.transaction([setKv(K.unsupported, "0")]);
  return out;
}
