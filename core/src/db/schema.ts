import type { DbAdapter } from "./adapter.js";

/**
 * Time model
 * ----------
 * `ts`        UTC epoch milliseconds of when the play ENDED. Both the export's
 *             `ts` field and the API's `played_at` are stored here as given.
 * `ts_local`  The same instant expressed as local wall-clock time, encoded as
 *             if it were UTC (i.e. ts + utcOffset at that instant). All
 *             calendar maths (day, hour, weekday, month, ranges) uses this
 *             column with SQLite's 'unixepoch' modifier, so DST and the
 *             user's timezone are already baked in and SQL stays identical on
 *             desktop and in SQLite-WASM. Changing the timezone setting means
 *             recomputing it (see `recomputeLocalTimes`).
 *
 * Identity
 * --------
 * `track_key` is the Spotify URI (`spotify:track:<id>`) where there is one,
 * otherwise `local:<artist>|<track>` for local files.
 *
 * Artists are grouped by name in stats (`tracks.artist_name`, the primary
 * artist), because export rows only carry a name; Spotify artist ids appear
 * only after enrichment. See README for the trade-off.
 */
export const MIGRATIONS: readonly (readonly string[])[] = [
  // v1
  [
    `CREATE TABLE IF NOT EXISTS artists (
       artist_id   TEXT PRIMARY KEY,
       name        TEXT NOT NULL,
       image_url   TEXT,
       image_small TEXT,
       genres      TEXT,
       enriched_at INTEGER,
       enrich_attempts INTEGER NOT NULL DEFAULT 0,
       enrich_error TEXT
     )`,
    `CREATE INDEX IF NOT EXISTS artists_name ON artists(name COLLATE NOCASE)`,
    `CREATE TABLE IF NOT EXISTS albums (
       album_id     TEXT PRIMARY KEY,
       name         TEXT NOT NULL,
       album_type   TEXT,
       release_date TEXT,
       image_url    TEXT,
       image_small  TEXT,
       artist_name  TEXT
     )`,
    `CREATE TABLE IF NOT EXISTS tracks (
       track_key   TEXT PRIMARY KEY,
       spotify_id  TEXT,
       name        TEXT NOT NULL,
       artist_name TEXT NOT NULL,
       album_name  TEXT,
       album_id    TEXT REFERENCES albums(album_id),
       duration_ms INTEGER,
       explicit    INTEGER,
       isrc        TEXT,
       enriched_at INTEGER,
       enrich_attempts INTEGER NOT NULL DEFAULT 0,
       enrich_error TEXT
     )`,
    `CREATE INDEX IF NOT EXISTS tracks_artist_name ON tracks(artist_name COLLATE NOCASE)`,
    `CREATE INDEX IF NOT EXISTS tracks_unenriched ON tracks(enriched_at) WHERE enriched_at IS NULL`,
    `CREATE TABLE IF NOT EXISTS track_artists (
       track_key TEXT NOT NULL REFERENCES tracks(track_key),
       artist_id TEXT NOT NULL REFERENCES artists(artist_id),
       position  INTEGER NOT NULL,
       PRIMARY KEY (track_key, artist_id)
     ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS track_artists_artist ON track_artists(artist_id)`,
    `CREATE TABLE IF NOT EXISTS imports (
       import_id   INTEGER PRIMARY KEY,
       started_at  INTEGER NOT NULL,
       finished_at INTEGER,
       files       TEXT,
       rows_read   INTEGER NOT NULL DEFAULT 0,
       inserted    INTEGER NOT NULL DEFAULT 0,
       duplicates  INTEGER NOT NULL DEFAULT 0,
       replaced_api INTEGER NOT NULL DEFAULT 0,
       episodes    INTEGER NOT NULL DEFAULT 0,
       skipped     INTEGER NOT NULL DEFAULT 0
     )`,
    `CREATE TABLE IF NOT EXISTS plays (
       play_id      INTEGER PRIMARY KEY,
       ts           INTEGER NOT NULL,
       ts_local     INTEGER NOT NULL,
       ms_played    INTEGER NOT NULL,
       ms_estimated INTEGER NOT NULL DEFAULT 0,
       track_key    TEXT NOT NULL REFERENCES tracks(track_key),
       source       TEXT NOT NULL CHECK (source IN ('export','api')),
       platform     TEXT,
       platform_family TEXT,
       conn_country TEXT,
       reason_start TEXT,
       reason_end   TEXT,
       skipped      INTEGER,
       shuffle      INTEGER,
       offline      INTEGER,
       incognito    INTEGER,
       import_id    INTEGER REFERENCES imports(import_id),
       UNIQUE (track_key, ts, source)
     )`,
    `CREATE INDEX IF NOT EXISTS plays_ts_local ON plays(ts_local)`,
    `CREATE INDEX IF NOT EXISTS plays_ts ON plays(ts)`,
    `CREATE INDEX IF NOT EXISTS plays_track_ts ON plays(track_key, ts_local, ms_played, ms_estimated)`,
    `CREATE TABLE IF NOT EXISTS episode_plays (
       ts          INTEGER NOT NULL,
       ts_local    INTEGER NOT NULL,
       ms_played   INTEGER NOT NULL,
       episode_uri TEXT NOT NULL,
       episode_name TEXT,
       show_name   TEXT,
       platform    TEXT,
       PRIMARY KEY (episode_uri, ts)
     ) WITHOUT ROWID`,
    // Staging is a regular table (not TEMP) because TEMP tables are
    // per-connection and the Tauri plugin uses a pool.
    `CREATE TABLE IF NOT EXISTS import_staging (
       import_id    INTEGER NOT NULL,
       ts           INTEGER NOT NULL,
       ts_local     INTEGER NOT NULL,
       ms_played    INTEGER NOT NULL,
       track_key    TEXT NOT NULL,
       platform     TEXT,
       platform_family TEXT,
       conn_country TEXT,
       reason_start TEXT,
       reason_end   TEXT,
       skipped      INTEGER,
       shuffle      INTEGER,
       offline      INTEGER,
       incognito    INTEGER
     )`,
    `CREATE INDEX IF NOT EXISTS import_staging_id ON import_staging(import_id)`,
    `CREATE TABLE IF NOT EXISTS kv (
       key   TEXT PRIMARY KEY,
       value TEXT NOT NULL
     )`,
    `CREATE TABLE IF NOT EXISTS sync_log (
       sync_id     INTEGER PRIMARY KEY,
       at          INTEGER NOT NULL,
       fetched     INTEGER NOT NULL,
       inserted    INTEGER NOT NULL,
       gap_from    INTEGER,
       gap_to      INTEGER,
       error       TEXT
     )`,
  ],
  // v2: manual stream edits and deletions (see edits/edits.ts). Plays come
  // back on re-import and from the sync server, so an edit is kept as a
  // record that is re-applied after every write that can add plays.
  [
    `CREATE TABLE IF NOT EXISTS play_edits (
       uid          TEXT PRIMARY KEY,
       kind         TEXT NOT NULL CHECK (kind IN ('delete','edit')),
       track_key    TEXT NOT NULL,
       ts           INTEGER NOT NULL,
       source       TEXT NOT NULL,
       ms_played    INTEGER NOT NULL,
       snapshot     TEXT NOT NULL,
       new_track_key TEXT,
       new_ts       INTEGER,
       new_ts_local INTEGER,
       new_ms_played INTEGER,
       new_track_name  TEXT,
       new_artist_name TEXT,
       new_album_name  TEXT,
       created_at   INTEGER NOT NULL,
       updated_at   INTEGER NOT NULL,
       pending      INTEGER NOT NULL DEFAULT 1
     )`,
    `CREATE INDEX IF NOT EXISTS play_edits_target ON play_edits(track_key, ts)`,
    `CREATE INDEX IF NOT EXISTS play_edits_new ON play_edits(new_track_key, new_ts)`,
    `CREATE INDEX IF NOT EXISTS play_edits_pending ON play_edits(pending) WHERE pending = 1`,
    // Undos of edits that the sync server may already have; sent once, then dropped.
    `CREATE TABLE IF NOT EXISTS play_edit_revocations (
       uid TEXT PRIMARY KEY,
       at  INTEGER NOT NULL
     )`,
  ],
  // v3: artwork and metadata shared through the sync server (cloud/meta-share.ts).
  // A row means the server already has this item: sent from here, or received.
  [
    `CREATE TABLE IF NOT EXISTS meta_shared (
       kind TEXT NOT NULL CHECK (kind IN ('track','artist')),
       id   TEXT NOT NULL,
       PRIMARY KEY (kind, id)
     ) WITHOUT ROWID`,
  ],
  // v4: merged duplicates (see edits/merges.ts). tracks.name/artist_name/
  // album_name become the values stats show (after merges); src_* keep what
  // Spotify or the export said, so a merge can always be undone. canon_key
  // points a merged-away track at the track it now counts as.
  [
    `ALTER TABLE tracks ADD COLUMN src_name TEXT`,
    `ALTER TABLE tracks ADD COLUMN src_artist TEXT`,
    `ALTER TABLE tracks ADD COLUMN src_album TEXT`,
    `ALTER TABLE tracks ADD COLUMN canon_key TEXT`,
    `ALTER TABLE tracks ADD COLUMN merged INTEGER NOT NULL DEFAULT 0`,
    `UPDATE tracks SET src_name = name, src_artist = artist_name, src_album = album_name`,
    `CREATE INDEX IF NOT EXISTS tracks_src_artist ON tracks(src_artist COLLATE NOCASE)`,
    `CREATE INDEX IF NOT EXISTS tracks_merged ON tracks(merged) WHERE merged = 1`,
    `CREATE INDEX IF NOT EXISTS tracks_canon ON tracks(canon_key) WHERE canon_key IS NOT NULL`,
    `CREATE TABLE IF NOT EXISTS merges (
       uid        TEXT PRIMARY KEY,
       kind       TEXT NOT NULL CHECK (kind IN ('track','artist','album')),
       op         TEXT NOT NULL CHECK (op IN ('merge','apart')),
       scope      TEXT NOT NULL DEFAULT '',
       from_key   TEXT NOT NULL,
       to_key     TEXT NOT NULL,
       label      TEXT,
       reason     TEXT,
       created_at INTEGER NOT NULL,
       updated_at INTEGER NOT NULL,
       pending    INTEGER NOT NULL DEFAULT 1
     )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS merges_from ON merges(kind, scope, from_key) WHERE op = 'merge'`,
    `CREATE INDEX IF NOT EXISTS merges_to ON merges(kind, to_key)`,
    `CREATE INDEX IF NOT EXISTS merges_pending ON merges(pending) WHERE pending = 1`,
  ],
  // v5: where live plays were started from, and playlist names (spotify/playlists.ts).
  // Keyed like the API play, not by play_id: an export import replaces that row.
  [
    `CREATE TABLE IF NOT EXISTS play_contexts (
       track_key TEXT NOT NULL,
       ts        INTEGER NOT NULL,
       type      TEXT NOT NULL,
       uri       TEXT NOT NULL,
       PRIMARY KEY (track_key, ts)
     ) WITHOUT ROWID`,
    `CREATE INDEX IF NOT EXISTS play_contexts_uri ON play_contexts(uri, ts)`,
    `CREATE TABLE IF NOT EXISTS playlists (
       uri        TEXT PRIMARY KEY,
       name       TEXT,
       owner      TEXT,
       checked_at INTEGER NOT NULL,
       failed     INTEGER NOT NULL DEFAULT 0
     ) WITHOUT ROWID`,
  ],
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export class SchemaTooNewError extends Error {}

export interface MigrateOptions {
  /**
   * Called once before the first pending migration runs on a database that
   * already has data (version > 0). The desktop app takes a backup here, so
   * a migration bug can never cost data.
   */
  beforeMigrate?: (fromVersion: number, toVersion: number) => Promise<void>;
}

/**
 * Applies pending migrations. Each migration runs in ONE transaction
 * together with its `PRAGMA user_version` bump, so a crash leaves the
 * database either fully at the old version or fully at the new one.
 * Refuses to open a database written by a newer app version.
 */
export async function migrate(db: DbAdapter, opts: MigrateOptions = {}): Promise<number> {
  let version = await schemaVersion(db);
  if (version > MIGRATIONS.length) {
    throw new SchemaTooNewError(
      `This database is from a newer version of the app (schema ${version}, this build knows ${MIGRATIONS.length}). Update the app; nothing was changed.`,
    );
  }
  if (version < MIGRATIONS.length && version > 0) await opts.beforeMigrate?.(version, MIGRATIONS.length);
  while (version < MIGRATIONS.length) {
    const next = version + 1;
    await db.transaction([
      ...MIGRATIONS[version]!.map((sql) => ({ sql })),
      { sql: `PRAGMA user_version = ${next}` },
    ]);
    version = next;
  }
  return version;
}

export async function schemaVersion(db: DbAdapter): Promise<number> {
  const rows = await db.select<{ user_version: number }>("PRAGMA user_version");
  return Number(rows[0]?.user_version ?? 0);
}

export interface IntegrityReport {
  ok: boolean;
  /** Messages from SQLite's check; empty when ok. */
  problems: string[];
  /** Rows whose foreign key points nowhere. */
  foreignKeyViolations: number;
  checkedAt: number;
  mode: "quick" | "full";
}

/**
 * `quick` runs PRAGMA quick_check (structure, fast enough for every start).
 * `full` runs PRAGMA integrity_check (also verifies indexes match tables).
 * Both also run PRAGMA foreign_key_check.
 */
export async function checkIntegrity(db: DbAdapter, mode: "quick" | "full" = "quick"): Promise<IntegrityReport> {
  const rows = await db.select<Record<string, string>>(mode === "full" ? "PRAGMA integrity_check" : "PRAGMA quick_check");
  const problems = rows.map((r) => String(Object.values(r)[0])).filter((m) => m !== "ok");
  const fk = await db.select("PRAGMA foreign_key_check");
  return { ok: problems.length === 0 && fk.length === 0, problems, foreignKeyViolations: fk.length, checkedAt: Date.now(), mode };
}

/** Monotonic counter bumped by every write transaction; used for caching. */
export async function dataRevision(db: DbAdapter): Promise<number> {
  return Number((await kvGet(db, "data.rev")) ?? 0);
}

// ---------- key/value helpers (settings + sync cursors) ----------

export async function kvGet(db: DbAdapter, key: string): Promise<string | undefined> {
  const r = await db.select<{ value: string }>("SELECT value FROM kv WHERE key = ?", [key]);
  return r[0]?.value;
}

export async function kvSet(db: DbAdapter, key: string, value: string): Promise<void> {
  await db.execute(
    "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [key, value],
  );
}

/**
 * Writes a consistent copy of the live database to `path` (must not exist).
 * Safe while the app keeps running. The desktop app uses the Rust
 * `db_backup` command instead, which also names and prunes backups.
 */
export async function vacuumInto(db: DbAdapter, path: string): Promise<void> {
  await db.execute(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
}
