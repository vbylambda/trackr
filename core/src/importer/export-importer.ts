import { APPLY_EDITS } from "../edits/edits.js";
import { BUMP_DATA_REV, buildInsertMany, insertMany, type DbAdapter, type SqlValue, type Stmt } from "../db/adapter.js";
import { LocalTimeConverter } from "../util/time.js";
import { platformFamily } from "../util/platform.js";
import { SHORTEN_LIVE_PLAYS } from "../spotify/live-minutes.js";
import { DEFAULT_DEDUP_TOLERANCE_MS, removeApiPlaysCoveredByExportStmt } from "./dedup.js";

/** One file of Spotify's "Extended streaming history" export. */
export interface ExportFile {
  name: string;
  text: string;
}

/** Shape of a row in Streaming_History_Audio_*.json (fields seen 2018–2026). */
export interface ExtendedHistoryRow {
  ts: string;
  platform?: string | null;
  ms_played: number;
  conn_country?: string | null;
  master_metadata_track_name?: string | null;
  master_metadata_album_artist_name?: string | null;
  master_metadata_album_album_name?: string | null;
  spotify_track_uri?: string | null;
  episode_name?: string | null;
  episode_show_name?: string | null;
  spotify_episode_uri?: string | null;
  audiobook_title?: string | null;
  audiobook_uri?: string | null;
  audiobook_chapter_uri?: string | null;
  reason_start?: string | null;
  reason_end?: string | null;
  shuffle?: boolean | null;
  skipped?: boolean | null;
  offline?: boolean | null;
  incognito_mode?: boolean | null;
  // ip_addr / user_agent fields exist in some exports; deliberately not stored.
}

export interface ImportOptions {
  /** IANA timezone used for local-time stats. Defaults to the system zone. */
  timeZone?: string;
  /** Store podcast episodes in episode_plays (default true). */
  keepEpisodes?: boolean;
  dedupToleranceMs?: number;
  onProgress?: (p: { phase: "parse" | "tracks" | "stage" | "merge" | "done"; done: number; total: number }) => void;
}

export interface ImportResult {
  importId: number;
  filesRead: string[];
  filesIgnored: { name: string; reason: string }[];
  rowsRead: number;
  inserted: number;
  duplicates: number;
  replacedApiPlays: number;
  episodes: number;
  skipped: number;
  firstTs: number | null;
  lastTs: number | null;
}

export class ExportFormatError extends Error {}

/** The only fields Trackr reads from an export row; everything else is dropped before upload. */
const KEPT_EXPORT_FIELDS: readonly (keyof ExtendedHistoryRow)[] = [
  "ts", "platform", "ms_played", "conn_country",
  "master_metadata_track_name", "master_metadata_album_artist_name", "master_metadata_album_album_name", "spotify_track_uri",
  "episode_name", "episode_show_name", "spotify_episode_uri", "audiobook_title", "audiobook_uri", "audiobook_chapter_uri",
  "reason_start", "reason_end", "shuffle", "skipped", "offline", "incognito_mode",
];

/**
 * Returns the export file's text with every field Trackr doesn't use removed,
 * notably Spotify's per-play IP address (`ip_addr`, older `ip_addr_decrypted`)
 * and user agent. Used before a file leaves the device. Deterministic: the
 * same input always gives the same text, so the server still stores one copy
 * per file whichever device uploads it. Text that isn't a JSON array is
 * returned unchanged (the importer reports it).
 */
export function stripExportText(text: string): string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  if (!Array.isArray(data)) return text;
  const rows = data.map((r) => {
    const out: Record<string, unknown> = {};
    if (r && typeof r === "object") for (const k of KEPT_EXPORT_FIELDS) if (k in r) out[k] = (r as Record<string, unknown>)[k];
    return out;
  });
  return JSON.stringify(rows);
}

/** True when export text still carries fields that should not leave the device. */
export function exportTextHasPrivateFields(text: string): boolean {
  return /"(ip_addr|ip_addr_decrypted|user_agent_decrypted|user_agent)"\s*:/.test(text);
}

const AUDIO_FILE = /Streaming_History_Audio_.*\.json$/i;
const VIDEO_FILE = /Streaming_History_Video_.*\.json$/i;
const LEGACY_FILE = /^StreamingHistory(_music|_podcast)?_?\d*\.json$/i;

/** True for the files the importer reads (Streaming_History_Audio_*.json). */
export function isAudioHistoryFile(name: string): boolean {
  return AUDIO_FILE.test(name.split(/[\\/]/).pop() ?? name);
}

/** Builds the stable key for a track row. */
export function trackKeyFor(row: Pick<ExtendedHistoryRow, "spotify_track_uri" | "master_metadata_album_artist_name" | "master_metadata_track_name">): string | null {
  if (row.spotify_track_uri) return row.spotify_track_uri;
  const name = row.master_metadata_track_name?.trim();
  if (!name) return null;
  const artist = row.master_metadata_album_artist_name?.trim() ?? "";
  return `local:${artist.toLowerCase()}|${name.toLowerCase()}`;
}

const b = (v: boolean | null | undefined): SqlValue => (v === null || v === undefined ? null : v ? 1 : 0);

/**
 * Parses a set of export files. Pure function: no database access, so it can
 * run in a worker. Throws ExportFormatError for the older 1-year
 * "StreamingHistory_music_N.json" format, which has no track URIs and only
 * minute precision, so it cannot be merged reliably.
 */
export function parseExportFiles(files: readonly ExportFile[]): {
  rows: ExtendedHistoryRow[];
  filesRead: string[];
  filesIgnored: { name: string; reason: string }[];
} {
  const rows: ExtendedHistoryRow[] = [];
  const filesRead: string[] = [];
  const filesIgnored: { name: string; reason: string }[] = [];
  for (const f of files) {
    const base = f.name.split(/[\\/]/).pop() ?? f.name;
    if (VIDEO_FILE.test(base)) {
      filesIgnored.push({ name: base, reason: "video history is not imported" });
      continue;
    }
    if (LEGACY_FILE.test(base)) {
      throw new ExportFormatError(
        `${base} is from the basic 1-year "Account data" export, which has no track IDs. ` +
          `Request "Extended streaming history" from Spotify's privacy page instead.`,
      );
    }
    if (!AUDIO_FILE.test(base)) {
      filesIgnored.push({ name: base, reason: "not a Streaming_History_Audio_*.json file" });
      continue;
    }
    let data: unknown;
    try {
      data = JSON.parse(f.text);
    } catch (e) {
      throw new ExportFormatError(`${base}: not valid JSON (${(e as Error).message})`);
    }
    if (!Array.isArray(data)) throw new ExportFormatError(`${base}: expected a JSON array`);
    if (data.length > 0) {
      const first = data[0] as Record<string, unknown>;
      if (!("ts" in first) || !("ms_played" in first)) {
        throw new ExportFormatError(`${base}: rows lack "ts"/"ms_played"; not an extended streaming history file`);
      }
    }
    rows.push(...(data as ExtendedHistoryRow[]));
    filesRead.push(base);
  }
  return { rows, filesRead, filesIgnored };
}

export class ImportInProgressError extends Error {}
let importRunning = false;

/**
 * Imports export files into the database.
 *
 * 1. Rows are parsed and validated in memory (nothing written yet).
 * 2. Rows are copied into `import_staging` in chunks. Staging is scratch
 *    space: if the app dies here, the next import simply clears it.
 * 3. ONE transaction then upserts track names, merges staging into `plays`
 *    (INSERT OR IGNORE on UNIQUE(track_key, ts, source)), stores podcast
 *    plays, removes API plays the export now covers, clears staging and
 *    marks the import finished. Either all of that happens or none of it.
 * Re-running the same files is a no-op apart from a new import record.
 */
export async function importExport(db: DbAdapter, files: readonly ExportFile[], opts: ImportOptions = {}): Promise<ImportResult> {
  if (importRunning) throw new ImportInProgressError("An import is already running.");
  importRunning = true;
  try {
    return await runImport(db, files, opts);
  } finally {
    importRunning = false;
  }
}

async function runImport(db: DbAdapter, files: readonly ExportFile[], opts: ImportOptions): Promise<ImportResult> {
  const progress = opts.onProgress ?? (() => {});
  const keepEpisodes = opts.keepEpisodes ?? true;
  const tol = opts.dedupToleranceMs ?? DEFAULT_DEDUP_TOLERANCE_MS;
  const tz = new LocalTimeConverter(opts.timeZone);

  const parsed = parseExportFiles(files);
  progress({ phase: "parse", done: parsed.rows.length, total: parsed.rows.length });

  const tracks = new Map<string, SqlValue[]>();
  const staged: SqlValue[][] = [];
  const episodes: SqlValue[][] = [];
  let skipped = 0;
  let firstTs: number | null = null;
  let lastTs: number | null = null;

  for (const r of parsed.rows) {
    const ts = typeof r.ts === "string" ? Date.parse(r.ts) : NaN;
    // Reject anything that would store garbage: bad dates, negative or
    // absurd durations (> 24 h), timestamps before Spotify existed or in the future.
    if (!Number.isFinite(ts) || ts < Date.UTC(2006, 0, 1) || ts > Date.now() + 86_400_000) {
      skipped++;
      continue;
    }
    if (typeof r.ms_played !== "number" || !Number.isFinite(r.ms_played) || r.ms_played < 0 || r.ms_played > 86_400_000) {
      skipped++;
      continue;
    }
    const tsLocal = tz.toLocal(ts);

    if (r.spotify_episode_uri) {
      if (keepEpisodes) {
        episodes.push([ts, tsLocal, Math.round(r.ms_played), r.spotify_episode_uri, r.episode_name ?? null, r.episode_show_name ?? null, r.platform ?? null]);
      } else skipped++;
      continue;
    }
    const key = trackKeyFor(r);
    if (!key) {
      // Audiobooks, and rows with neither URI nor name.
      skipped++;
      continue;
    }
    if (!tracks.has(key)) {
      const spotifyId = key.startsWith("spotify:track:") ? key.slice("spotify:track:".length) : null;
      tracks.set(key, [
        key,
        spotifyId,
        r.master_metadata_track_name?.trim() || "Unknown track",
        r.master_metadata_album_artist_name?.trim() || "Unknown artist",
        r.master_metadata_album_album_name?.trim() || null,
      ]);
    }
    staged.push([
      0, ts, tsLocal, Math.round(r.ms_played), key,
      r.platform ?? null, platformFamily(r.platform), r.conn_country ?? null,
      r.reason_start ?? null, r.reason_end ?? null,
      b(r.skipped), b(r.shuffle), b(r.offline), b(r.incognito_mode),
    ]);
    if (firstTs === null || ts < firstTs) firstTs = ts;
    if (lastTs === null || ts > lastTs) lastTs = ts;
  }

  // Leftovers from an interrupted import are scratch data; clear them.
  await db.execute("DELETE FROM import_staging");
  const ins = await db.execute("INSERT INTO imports(started_at, files) VALUES (?, ?)", [Date.now(), JSON.stringify(parsed.filesRead)]);
  const importId = ins.lastInsertId!;
  for (const row of staged) row[0] = importId;

  const slice = 20_000;
  for (let i = 0; i < staged.length; i += slice) {
    await insertMany(
      db,
      `INSERT INTO import_staging(import_id, ts, ts_local, ms_played, track_key, platform, platform_family,
         conn_country, reason_start, reason_end, skipped, shuffle, offline, incognito)`,
      14,
      staged.slice(i, i + slice),
    );
    progress({ phase: "stage", done: Math.min(i + slice, staged.length), total: staged.length });
  }

  progress({ phase: "merge", done: 0, total: staged.length });
  const trackStmts = buildInsertMany(
    db.maxVariables,
    "INSERT INTO tracks(track_key, spotify_id, name, artist_name, album_name)",
    5,
    [...tracks.values()],
    "ON CONFLICT(track_key) DO NOTHING",
  );
  const episodeStmts = buildInsertMany(
    db.maxVariables,
    "INSERT OR IGNORE INTO episode_plays(ts, ts_local, ms_played, episode_uri, episode_name, show_name, platform)",
    7,
    episodes,
  );
  const mergeStmt: Stmt = {
    sql: `INSERT OR IGNORE INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source, platform, platform_family,
        conn_country, reason_start, reason_end, skipped, shuffle, offline, incognito, import_id)
     SELECT ts, ts_local, ms_played, 0, track_key, 'export', platform, platform_family,
        conn_country, reason_start, reason_end, skipped, shuffle, offline, incognito, import_id
       FROM import_staging WHERE import_id = ?
      ORDER BY ts`,
    params: [importId],
  };
  // Guard inside the transaction: if staging does not hold exactly the rows
  // we wrote (e.g. something cleared it), this inserts NULL into a NOT NULL
  // column, which fails the statement and rolls the whole transaction back.
  const guardStmt: Stmt = {
    sql: `INSERT INTO kv(key, value)
          SELECT 'import.guard', NULL WHERE (SELECT COUNT(*) FROM import_staging WHERE import_id = ?) <> ?`,
    params: [importId, staged.length],
  };
  const dedupStmt =
    firstTs === null ? null : removeApiPlaysCoveredByExportStmt(tol, firstTs - tol - 86_400_000);

  const stmts: Stmt[] = [
    ...trackStmts,
    guardStmt,
    mergeStmt,
    // Must directly follow the merge: changes() is the merge's row count.
    { sql: "UPDATE imports SET finished_at = ?, inserted = changes() WHERE import_id = ?", params: [Date.now(), importId] },
    ...episodeStmts,
    ...(dedupStmt ? [dedupStmt] : []),
    { sql: "DELETE FROM import_staging WHERE import_id = ?", params: [importId] },
    // The imported plays can show that a remaining live play was cut short.
    SHORTEN_LIVE_PLAYS,
    // Manual deletions/edits must survive a re-import (see edits/edits.ts).
    ...APPLY_EDITS,
    BUMP_DATA_REV,
  ];
  let results;
  try {
    results = await db.transaction(stmts);
  } catch (e) {
    if (/NOT NULL constraint failed: kv\.value/.test(String((e as Error).message ?? e))) {
      throw new Error("Import aborted: staging data changed during the import. Nothing was imported; please retry.");
    }
    throw e;
  }
  const at = (i: number) => results[i]!.changes;
  const inserted = at(trackStmts.length + 1);
  const episodeCount = episodeStmts.reduce((n, _, i) => n + at(trackStmts.length + 3 + i), 0);
  const replaced = dedupStmt ? at(trackStmts.length + 3 + episodeStmts.length) : 0;

  const result: ImportResult = {
    importId,
    filesRead: parsed.filesRead,
    filesIgnored: parsed.filesIgnored,
    rowsRead: parsed.rows.length,
    inserted,
    duplicates: staged.length - inserted,
    replacedApiPlays: replaced,
    episodes: episodeCount,
    skipped,
    firstTs,
    lastTs,
  };
  await db.execute(
    `UPDATE imports SET rows_read = ?, duplicates = ?, replaced_api = ?, episodes = ?, skipped = ?
      WHERE import_id = ?`,
    [result.rowsRead, result.duplicates, result.replacedApiPlays, result.episodes, result.skipped, importId],
  );
  progress({ phase: "done", done: staged.length, total: staged.length });
  return result;
}

/** Past imports, newest first. `finishedAt` null means it was interrupted (nothing from it was kept). */
export async function importHistory(db: DbAdapter, limit = 50) {
  return db.select<{ importId: number; startedAt: number; finishedAt: number | null; files: string; rowsRead: number; inserted: number; duplicates: number; replacedApi: number; episodes: number; skipped: number }>(
    `SELECT import_id AS importId, started_at AS startedAt, finished_at AS finishedAt, files, rows_read AS rowsRead,
            inserted, duplicates, replaced_api AS replacedApi, episodes, skipped
       FROM imports ORDER BY import_id DESC LIMIT ?`,
    [limit],
  );
}

/**
 * Recomputes ts_local for every play after the user changes timezone, in
 * one transaction. SQLite has no timezone database, so JS finds the spans
 * of constant UTC offset (one per DST period) and builds one indexed UPDATE
 * per span.
 */
export async function recomputeLocalTimes(db: DbAdapter, timeZone: string): Promise<void> {
  const tz = new LocalTimeConverter(timeZone);
  const stmts: Stmt[] = [];
  for (const table of ["plays", "episode_plays"] as const) {
    const [range] = await db.select<{ lo: number | null; hi: number | null }>(`SELECT MIN(ts) AS lo, MAX(ts) AS hi FROM ${table}`);
    if (!range || range.lo === null || range.hi === null) continue;
    const step = 900_000;
    let spanStart = Math.floor(range.lo / step) * step;
    let off = tz.offsetAt(spanStart);
    for (let t = spanStart + step; ; t += step) {
      const done = t > range.hi;
      const next = done ? off : tz.offsetAt(t);
      if (done || next !== off) {
        stmts.push({ sql: `UPDATE ${table} SET ts_local = ts + ? WHERE ts >= ? AND ts < ?`, params: [off, spanStart, done ? range.hi + 1 : t] });
        spanStart = t;
        off = next;
      }
      if (done) break;
    }
  }
  stmts.push({ sql: "INSERT INTO kv(key, value) VALUES ('settings.timezone_applied', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", params: [timeZone] }, BUMP_DATA_REV);
  await db.transaction(stmts);
}
