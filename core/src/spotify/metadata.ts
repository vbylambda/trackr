import { BUMP_DATA_REV, type DbAdapter, type Stmt } from "../db/adapter.js";
import { pickImages, type Artist, type Track } from "./client.js";

/**
 * Statements that write a full Track object (from /tracks/{id} or
 * recently-played) into albums / tracks / artists / track_artists. Callers
 * run them inside one transaction so a track is never left half-written
 * (for example marked enriched but missing its artists).
 *
 * Names already stored from the export are kept, so stats grouping does not
 * shift when Spotify renames something ("- Remastered 2011"). Tracks first
 * seen through the API take Spotify's names.
 *
 * Each upsert only rewrites a row when a value actually differs, so syncing
 * the same recently-played page again writes nothing and reports 0 changes
 * (ingestPlayHistory uses that to skip the data-revision bump). A track's
 * enriched_at therefore records when its metadata last changed.
 */
export function trackMetadataStatements(t: Track, now = Date.now()): Stmt[] {
  const key = t.uri;
  const album = t.album;
  const img = pickImages(album.images);
  const out: Stmt[] = [
    {
      sql: `INSERT INTO albums(album_id, name, album_type, release_date, image_url, image_small, artist_name)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(album_id) DO UPDATE SET
              album_type = excluded.album_type, release_date = excluded.release_date,
              image_url = coalesce(excluded.image_url, albums.image_url),
              image_small = coalesce(excluded.image_small, albums.image_small)
            WHERE albums.album_type IS NOT excluded.album_type OR albums.release_date IS NOT excluded.release_date
               OR (excluded.image_url IS NOT NULL AND albums.image_url IS NOT excluded.image_url)
               OR (excluded.image_small IS NOT NULL AND albums.image_small IS NOT excluded.image_small)`,
      params: [album.id, album.name, album.album_type ?? null, album.release_date ?? null, img.large, img.small, album.artists?.[0]?.name ?? null],
    },
    {
      sql: `INSERT INTO tracks(track_key, spotify_id, name, artist_name, album_name, album_id, duration_ms, explicit, isrc, enriched_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(track_key) DO UPDATE SET
              album_id = excluded.album_id, duration_ms = excluded.duration_ms, explicit = excluded.explicit,
              isrc = coalesce(excluded.isrc, tracks.isrc), enriched_at = excluded.enriched_at, enrich_error = NULL
            WHERE tracks.album_id IS NOT excluded.album_id OR tracks.duration_ms IS NOT excluded.duration_ms
               OR tracks.explicit IS NOT excluded.explicit OR (excluded.isrc IS NOT NULL AND tracks.isrc IS NOT excluded.isrc)
               OR tracks.enriched_at IS NULL OR tracks.enrich_error IS NOT NULL`,
      params: [key, t.id, t.name, t.artists[0]?.name ?? "Unknown artist", album.name, album.id, t.duration_ms,
        t.explicit === undefined ? null : t.explicit ? 1 : 0, t.external_ids?.isrc ?? null, now],
    },
  ];
  for (const [i, a] of t.artists.entries()) {
    if (!a.id) continue;
    out.push(
      { sql: "INSERT INTO artists(artist_id, name) VALUES (?, ?) ON CONFLICT(artist_id) DO NOTHING", params: [a.id, a.name] },
      {
        sql: "INSERT INTO track_artists(track_key, artist_id, position) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET position = excluded.position WHERE track_artists.position IS NOT excluded.position",
        params: [key, a.id, i],
      },
    );
  }
  return out;
}

export function artistMetadataStatement(a: Artist, now = Date.now()): Stmt {
  const img = pickImages(a.images);
  return {
    sql: `INSERT INTO artists(artist_id, name, image_url, image_small, genres, enriched_at, enrich_error)
          VALUES (?, ?, ?, ?, ?, ?, NULL)
          ON CONFLICT(artist_id) DO UPDATE SET
            name = excluded.name, image_url = excluded.image_url, image_small = excluded.image_small,
            genres = excluded.genres, enriched_at = excluded.enriched_at, enrich_error = NULL`,
    params: [a.id, a.name, img.large, img.small, a.genres ? JSON.stringify(a.genres) : null, now],
  };
}

/** Atomic single-track write. */
export async function upsertTrackMetadata(db: DbAdapter, t: Track, now = Date.now()): Promise<string> {
  await db.transaction([...trackMetadataStatements(t, now), BUMP_DATA_REV]);
  return t.uri;
}

export async function upsertArtistMetadata(db: DbAdapter, a: Artist, now = Date.now()): Promise<void> {
  await db.transaction([artistMetadataStatement(a, now), BUMP_DATA_REV]);
}
