/**
 * Which artists a track counts for.
 *
 * A play counts in full for the track's main artist (`tracks.artist_name`)
 * and for every other artist Spotify credits on the track, who are
 * "featured". Overall totals never add artists up, so each play is still
 * counted once there.
 *
 * Featured artists come from `track_artists`, which Spotify's track details
 * fill in, so a track that hasn't been looked up yet has only its main artist.
 *
 * - Merges (edits/merges.ts) apply: a featured artist who was merged into
 *   another name counts as that name, and a merged-away track has the
 *   credits of the track it now counts as.
 * - An export names the album's artist as it was then. If Spotify's first
 *   artist has another name but is also the album's artist, it is the same
 *   artist renamed, not a feature, and is left out.
 */

/** A featured artist's display name, after artist merges. Aliases: artists `fa`. */
const FEATURED_NAME = `coalesce((SELECT m.to_key FROM merges m WHERE m.op = 'merge' AND m.kind = 'artist' AND m.scope = '' AND m.from_key = lower(fa.name)), fa.name)`;

/** Featured credits (track_key of the kept track, name) for the given track_artists rows. */
const featured = (where: string) => `
  SELECT fc.track_key AS canon, fc.artist_name AS main, ${FEATURED_NAME} AS name
    FROM track_artists fta
    JOIN tracks fc ON fc.track_key = fta.track_key
    JOIN artists fa ON fa.artist_id = fta.artist_id
    LEFT JOIN albums fal ON fal.album_id = fc.album_id
   WHERE fc.canon_key IS NULL AND lower(fa.name) <> lower(fc.artist_name)
     AND NOT (fta.position = 0 AND fal.artist_name IS NOT NULL AND lower(fa.name) = lower(fal.artist_name))${where}`;

/** Subquery (track_key, name): featured credits of every track, one row per artist and track. */
export const FEATURED_CREDITS = `(
  WITH fx AS MATERIALIZED (SELECT canon, MIN(name) AS name FROM (${featured("")}) WHERE lower(name) <> lower(main) GROUP BY canon, lower(name))
  SELECT canon AS track_key, name FROM fx
  UNION ALL SELECT ft.track_key, fx.name FROM tracks ft JOIN fx ON fx.canon = ft.canon_key WHERE ft.canon_key IS NOT NULL)`;

/** Subquery (track_key, name, featured): every artist credit, main and featured. */
export const ARTIST_CREDITS = `(
  SELECT track_key, artist_name AS name, 0 AS featured FROM tracks
  UNION ALL SELECT track_key, name, 1 FROM ${FEATURED_CREDITS})`;

/**
 * Predicate: the play counts for this artist, as main or featured artist.
 * `alias` is a table with a `track_key` column (plays `p` or tracks `t`).
 * Binds the artist's name once. It starts from the artist, so it only looks
 * at that artist's own tracks.
 */
export function artistMatch(alias = "p"): string {
  return `${alias}.track_key IN (
    WITH q(n) AS (SELECT ?),
    ids AS (
      SELECT a.artist_id FROM q JOIN artists a ON a.name = q.n COLLATE NOCASE
      UNION SELECT a.artist_id FROM q JOIN merges m ON m.op = 'merge' AND m.kind = 'artist' AND m.to_key = q.n COLLATE NOCASE
              JOIN artists a ON a.name = m.from_key COLLATE NOCASE),
    fx AS MATERIALIZED (SELECT DISTINCT canon FROM (${featured(" AND fta.artist_id IN (SELECT artist_id FROM ids)")}), q WHERE name = q.n COLLATE NOCASE)
    SELECT t0.track_key FROM q JOIN tracks t0 ON t0.artist_name = q.n COLLATE NOCASE
    UNION SELECT canon FROM fx
    UNION SELECT t1.track_key FROM fx JOIN tracks t1 ON t1.canon_key = fx.canon WHERE t1.canon_key IS NOT NULL)`;
}
