import { BUMP_DATA_REV, type DbAdapter, type SqlValue, type Stmt } from "../db/adapter.js";
import { DEFAULT_DEDUP_TOLERANCE_MS } from "../importer/dedup.js";
import { LocalTimeConverter } from "../util/time.js";
import { APPLY_MERGES, isMergeUid, markMergesUploadedStmts, pendingMergeUploads, remoteMergeStmts } from "./merges.js";

/**
 * Manual stream edits and deletions.
 *
 * Why records and not a plain DELETE/UPDATE: plays come back. Re-importing
 * an export re-inserts every export play (INSERT OR IGNORE), a sync-server
 * pull from cursor 0 (a new device) re-sends every API play, and another
 * device knows nothing of a local delete. So each change is stored as a
 * record in `play_edits` keyed by the play's original identity
 * (track_key, ts, source), and `APPLY_EDITS` re-applies all records inside
 * every transaction that can add plays (import merge, recently-played
 * ingest, cloud pull). The statements are idempotent and driven from the
 * (small) edits table through the UNIQUE(track_key, ts, source) index, so
 * they cost next to nothing when there are no edits.
 *
 * Records sync through the server (POST /v1/edits, then /v1/changes) so
 * every device applies the same edits. An undo of an already-synced record
 * is sent as a revocation.
 *
 * Matching: a record removes the play with exactly its identity, and also
 * a play of the same track from the OTHER source within the export-vs-API
 * dedup tolerance (an API play you deleted must not reappear when your next
 * export brings the export copy of it).
 */

export interface PlaySnapshot {
  ts: number;
  ts_local: number;
  ms_played: number;
  ms_estimated: number;
  track_key: string;
  source: string;
  platform: string | null;
  platform_family: string | null;
  conn_country: string | null;
  reason_start: string | null;
  reason_end: string | null;
  skipped: number | null;
  shuffle: number | null;
  offline: number | null;
  incognito: number | null;
  track_name: string | null;
  artist_name: string | null;
  album_name: string | null;
}

export interface EditRecord {
  uid: string;
  kind: "delete" | "edit";
  track_key: string;
  ts: number;
  source: string;
  ms_played: number;
  /** JSON PlaySnapshot of the original play, for undo and for other devices. */
  snapshot: string;
  new_track_key: string | null;
  new_ts: number | null;
  new_ts_local: number | null;
  new_ms_played: number | null;
  new_track_name: string | null;
  new_artist_name: string | null;
  new_album_name: string | null;
  created_at: number;
  updated_at: number;
  pending?: number;
}

const COLS = [
  "uid", "kind", "track_key", "ts", "source", "ms_played", "snapshot", "new_track_key", "new_ts", "new_ts_local",
  "new_ms_played", "new_track_name", "new_artist_name", "new_album_name", "created_at", "updated_at", "pending",
] as const;

const TOL = DEFAULT_DEDUP_TOLERANCE_MS;
/** Longest play we expect; bounds the index range scan for start-vs-end matching. */
const MAX_PLAY_MS = 4 * 3_600_000;

/** Rows of `plays p` that record `e` targets (its original play, plus a cross-source duplicate). */
const TARGETS = `
  FROM play_edits e JOIN plays p
    ON p.track_key = e.track_key
   AND p.ts BETWEEN e.ts - e.ms_played - ${TOL} - ${MAX_PLAY_MS} AND e.ts + ${TOL} + ${MAX_PLAY_MS}
 WHERE ((p.ts = e.ts AND p.source = e.source)
     OR (p.source <> e.source AND (abs(p.ts - e.ts) <= ${TOL}
                                OR abs((p.ts - p.ms_played) - e.ts) <= ${TOL}
                                OR abs(p.ts - (e.ts - e.ms_played)) <= ${TOL})))`;

const IS_EDITED_ROW = "p.track_key = e.new_track_key AND p.ts = e.new_ts AND p.source = e.source";

/**
 * Re-applies every edit record, then every merge (merges.ts). Static SQL
 * with no parameters; append it to any transaction that may (re)insert
 * plays or tracks, before BUMP_DATA_REV.
 */
const APPLY_PLAY_EDITS: readonly Stmt[] = [
  // 1. Tracks an edit points at may be unknown on this device.
  {
    sql: `INSERT INTO tracks(track_key, name, artist_name, album_name)
          SELECT new_track_key, new_track_name, new_artist_name, new_album_name FROM play_edits
           WHERE kind = 'edit' AND new_track_name IS NOT NULL AND new_artist_name IS NOT NULL
          ON CONFLICT(track_key) DO NOTHING`,
  },
  // 2. Remove targeted plays (but never an edit's own result row).
  {
    sql: `DELETE FROM plays WHERE play_id IN (
            SELECT p.play_id ${TARGETS}
               AND NOT (e.kind = 'edit' AND ${IS_EDITED_ROW}))`,
  },
  // 3. A deleted play that had been edited: remove the edited row too.
  {
    sql: `DELETE FROM plays WHERE play_id IN (
            SELECT p.play_id FROM play_edits e JOIN plays p
              ON p.track_key = e.new_track_key AND p.ts = e.new_ts AND p.source = e.source
             WHERE e.kind = 'delete' AND e.new_track_key IS NOT NULL)`,
  },
  // 4. Insert edited plays that are missing (copying the original's other fields).
  {
    sql: `INSERT OR IGNORE INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source, platform, platform_family,
             conn_country, reason_start, reason_end, skipped, shuffle, offline, incognito)
          SELECT e.new_ts, e.new_ts_local, e.new_ms_played,
                 CASE WHEN e.new_ms_played = e.ms_played THEN coalesce(json_extract(e.snapshot, '$.ms_estimated'), 0) ELSE 0 END,
                 e.new_track_key, e.source,
                 json_extract(e.snapshot, '$.platform'), json_extract(e.snapshot, '$.platform_family'),
                 json_extract(e.snapshot, '$.conn_country'), json_extract(e.snapshot, '$.reason_start'),
                 json_extract(e.snapshot, '$.reason_end'), json_extract(e.snapshot, '$.skipped'),
                 json_extract(e.snapshot, '$.shuffle'), json_extract(e.snapshot, '$.offline'),
                 json_extract(e.snapshot, '$.incognito')
            FROM play_edits e
           WHERE e.kind = 'edit' AND EXISTS (SELECT 1 FROM tracks t WHERE t.track_key = e.new_track_key)`,
  },
  // 5. Edited length on a play that kept its identity.
  {
    sql: `UPDATE plays SET
            ms_played = (SELECT e.new_ms_played FROM play_edits e WHERE e.kind = 'edit' AND e.new_track_key = plays.track_key AND e.new_ts = plays.ts AND e.source = plays.source),
            ms_estimated = 0
          WHERE play_id IN (
            SELECT p.play_id FROM play_edits e JOIN plays p ON ${IS_EDITED_ROW}
             WHERE e.kind = 'edit' AND p.ms_played <> e.new_ms_played)`,
  },
];

export const APPLY_EDITS: readonly Stmt[] = [...APPLY_PLAY_EDITS, ...APPLY_MERGES];

// ---------------------------------------------------------------- reading

interface RawPlay {
  play_id: number;
  ts: number;
  ts_local: number;
  ms_played: number;
  ms_estimated: number;
  track_key: string;
  source: string;
  platform: string | null;
  platform_family: string | null;
  conn_country: string | null;
  reason_start: string | null;
  reason_end: string | null;
  skipped: number | null;
  shuffle: number | null;
  offline: number | null;
  incognito: number | null;
  track_name: string | null;
  artist_name: string | null;
  album_name: string | null;
}

async function loadPlays(db: DbAdapter, ids: readonly number[]): Promise<RawPlay[]> {
  const out: RawPlay[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    out.push(
      ...(await db.select<RawPlay>(
        `SELECT p.play_id, p.ts, p.ts_local, p.ms_played, p.ms_estimated, p.track_key, p.source, p.platform, p.platform_family,
                p.conn_country, p.reason_start, p.reason_end, p.skipped, p.shuffle, p.offline, p.incognito,
                t.name AS track_name, t.artist_name, t.album_name
           FROM plays p JOIN tracks t ON t.track_key = p.track_key
          WHERE p.play_id IN (${chunk.map(() => "?").join(",")})`,
        chunk,
      )),
    );
  }
  return out;
}

function snapshotOf(p: RawPlay): PlaySnapshot {
  const { play_id: _id, ...rest } = p;
  return rest;
}

export async function getEdit(db: DbAdapter, uid: string): Promise<EditRecord | null> {
  const [r] = await db.select<EditRecord>(`SELECT ${COLS.join(", ")} FROM play_edits WHERE uid = ?`, [uid]);
  return r ?? null;
}

async function getEdits(db: DbAdapter, uids: readonly string[]): Promise<Map<string, EditRecord>> {
  const out = new Map<string, EditRecord>();
  for (let i = 0; i < uids.length; i += 500) {
    const chunk = uids.slice(i, i + 500);
    const rows = await db.select<EditRecord>(`SELECT ${COLS.join(", ")} FROM play_edits WHERE uid IN (${chunk.map(() => "?").join(",")})`, chunk);
    for (const r of rows) out.set(r.uid, r);
  }
  return out;
}

// ---------------------------------------------------------------- record transitions

function upsertStmt(r: EditRecord): Stmt {
  return {
    sql: `INSERT INTO play_edits(${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})
          ON CONFLICT(uid) DO UPDATE SET ${COLS.filter((c) => c !== "uid").map((c) => `${c} = excluded.${c}`).join(", ")}`,
    params: COLS.map((c) => (c === "pending" ? (r.pending ?? 1) : (r[c] as SqlValue))),
  };
}

function restoreSnapshotStmts(snapshotJson: string): Stmt[] {
  const s = JSON.parse(snapshotJson) as PlaySnapshot;
  const out: Stmt[] = [];
  if (s.track_name && s.artist_name) {
    out.push({
      sql: "INSERT INTO tracks(track_key, name, artist_name, album_name) VALUES (?, ?, ?, ?) ON CONFLICT(track_key) DO NOTHING",
      params: [s.track_key, s.track_name, s.artist_name, s.album_name],
    });
  }
  out.push({
    sql: `INSERT OR IGNORE INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source, platform, platform_family,
            conn_country, reason_start, reason_end, skipped, shuffle, offline, incognito)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [s.ts, s.ts_local, s.ms_played, s.ms_estimated, s.track_key, s.source, s.platform, s.platform_family,
      s.conn_country, s.reason_start, s.reason_end, s.skipped, s.shuffle, s.offline, s.incognito],
  });
  return out;
}

/**
 * Statements that move a record from `cur` to `next` (null = no record)
 * and leave `plays` consistent. APPLY_EDITS must run after them.
 */
function transitionStmts(cur: EditRecord | null, next: EditRecord | null): Stmt[] {
  const out: Stmt[] = [];
  // The row `cur` produced (an edit's result) goes unless `next` produces the same row.
  if (cur?.new_track_key && cur.new_ts !== null) {
    const keeps = next?.kind === "edit" && next.new_track_key === cur.new_track_key && next.new_ts === cur.new_ts;
    if (!keeps) {
      out.push({ sql: "DELETE FROM plays WHERE track_key = ? AND ts = ? AND source = ?", params: [cur.new_track_key, cur.new_ts, cur.source] });
    }
  }
  if (next) out.push(upsertStmt(next));
  else if (cur) {
    out.push({ sql: "DELETE FROM play_edits WHERE uid = ?", params: [cur.uid] });
    out.push(...restoreSnapshotStmts(cur.snapshot));
  }
  return out;
}

function newUid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return "e" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
}

// ---------------------------------------------------------------- public operations

/** What `undoEdits` needs to put things back exactly as they were. */
export interface UndoToken {
  changes: { uid: string; before: EditRecord | null }[];
}

export interface EditOptions {
  timeZone?: string;
  now?: number;
}

/**
 * Most streams one action may change. Each changed stream is one record
 * that every device keeps re-applying and that the sync server stores
 * (about three D1 row writes each, against the free plan's 100k a day,
 * and one sync round uploads at most 5,000).
 */
export const MAX_BULK = 5000;

function tooMany(n: number): Error {
  return new Error(`That's ${n.toLocaleString("en-GB")} streams. One change can cover up to ${MAX_BULK.toLocaleString("en-GB")}; narrow the filter and do it in parts.`);
}

/** The edit records whose results are these plays, by play_id (one query per 300 plays). */
async function producingMap(db: DbAdapter, plays: readonly RawPlay[]): Promise<Map<number, EditRecord>> {
  const out = new Map<number, EditRecord>();
  for (let i = 0; i < plays.length; i += 300) {
    const chunk = plays.slice(i, i + 300).map((p) => p.play_id);
    const rows = await db.select<EditRecord & { pid: number }>(
      `SELECT p.play_id AS pid, ${COLS.map((c) => `e.${c}`).join(", ")}
         FROM play_edits e JOIN plays p ON ${IS_EDITED_ROW}
        WHERE e.kind = 'edit' AND p.play_id IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
    for (const { pid, ...r } of rows) out.set(pid, r);
  }
  return out;
}

function freshRecord(p: RawPlay, kind: EditRecord["kind"], now: number): EditRecord {
  return {
    uid: newUid(), kind, track_key: p.track_key, ts: p.ts, source: p.source, ms_played: p.ms_played,
    snapshot: JSON.stringify(snapshotOf(p)), new_track_key: null, new_ts: null, new_ts_local: null, new_ms_played: null,
    new_track_name: null, new_artist_name: null, new_album_name: null, created_at: now, updated_at: now, pending: 1,
  };
}

/** Deletes plays by play_id. Returns an undo token. */
export async function deletePlays(db: DbAdapter, playIds: readonly number[], opts: EditOptions = {}): Promise<UndoToken & { deleted: number }> {
  const now = opts.now ?? Date.now();
  const ids = [...new Set(playIds)];
  if (ids.length > MAX_BULK) throw tooMany(ids.length);
  const plays = await loadPlays(db, ids);
  const prods = await producingMap(db, plays);
  const stmts: Stmt[] = [];
  const token: UndoToken = { changes: [] };
  for (const p of plays) {
    const prod = prods.get(p.play_id) ?? null;
    let next: EditRecord;
    if (prod) {
      // Deleting an edited play: the record becomes a delete of the original
      // and keeps new_* so the edited row is removed everywhere.
      next = { ...prod, kind: "delete", updated_at: now, pending: 1 };
      token.changes.push({ uid: prod.uid, before: prod });
    } else {
      next = freshRecord(p, "delete", now);
      token.changes.push({ uid: next.uid, before: null });
    }
    stmts.push(...transitionStmts(prod, next));
  }
  if (!stmts.length) return { ...token, deleted: 0 };
  await db.transaction([...stmts, ...APPLY_EDITS, BUMP_DATA_REV]);
  return { ...token, deleted: plays.length };
}

export interface PlayPatch {
  /** Move the play to another track (must exist in `tracks`). */
  trackKey?: string;
  /** New end time, UTC epoch ms. */
  ts?: number;
  /** New listened length. */
  msPlayed?: number;
}

/** One change applied to many plays. Fields left out keep each play's own value. */
export interface BulkPatch {
  /** Move every play to this track (must exist in `tracks`). */
  trackKey?: string;
  /** Move every play's time by this much (ms, may be negative). For a wrong clock or timezone. */
  shiftMs?: number;
  /** Set every play's listened length. */
  msPlayed?: number;
  /** Set every play's listened length to its (new) track's full length; plays of tracks with no known length keep theirs. */
  fullLength?: boolean;
}

interface TrackInfo { name: string; artist_name: string; album_name: string | null; duration_ms: number | null }

async function trackInfo(db: DbAdapter, keys: readonly string[]): Promise<Map<string, TrackInfo>> {
  const out = new Map<string, TrackInfo>();
  const uniq = [...new Set(keys)];
  for (let i = 0; i < uniq.length; i += 500) {
    const chunk = uniq.slice(i, i + 500);
    const rows = await db.select<TrackInfo & { track_key: string }>(
      `SELECT track_key, name, artist_name, album_name, duration_ms FROM tracks WHERE track_key IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
    for (const { track_key, ...t } of rows) out.set(track_key, t);
  }
  return out;
}

interface Target { play: RawPlay; prod: EditRecord | null; trackKey: string; ts: number; msPlayed: number; track: TrackInfo }

/**
 * Plays whose new identity would land on (or within the export/API dedup
 * tolerance of) another stream of the same track, or another edit's
 * original. Those would fight each other on every re-apply, so they are
 * refused. One query per 300 plays.
 */
async function clashes(db: DbAdapter, targets: readonly Target[]): Promise<Set<number>> {
  const out = new Set<number>();
  const moved = targets.filter((t) => t.trackKey !== t.play.track_key || t.ts !== t.play.ts);
  for (let i = 0; i < moved.length; i += 300) {
    const chunk = moved.slice(i, i + 300);
    const values = chunk.map(() => "(?, ?, ?, ?)").join(", ");
    const params: SqlValue[] = chunk.flatMap((t) => [t.play.play_id, t.trackKey, t.ts, t.prod?.uid ?? ""]);
    const rows = await db.select<{ pid: number }>(
      `WITH n(pid, tk, ts, uid) AS (VALUES ${values})
       SELECT n.pid FROM n JOIN plays p ON p.track_key = n.tk AND p.ts BETWEEN n.ts - ${TOL} AND n.ts + ${TOL} WHERE p.play_id <> n.pid
       UNION
       SELECT n.pid FROM n JOIN play_edits e ON e.track_key = n.tk AND e.ts BETWEEN n.ts - ${TOL} AND n.ts + ${TOL} WHERE e.uid <> n.uid`,
      params,
    );
    for (const r of rows) out.add(r.pid);
  }
  // Two selected plays landing on each other.
  const byTrack = new Map<string, number[]>();
  for (const t of targets) (byTrack.get(t.trackKey) ?? byTrack.set(t.trackKey, []).get(t.trackKey)!).push(t.ts);
  for (const t of moved) {
    const near = byTrack.get(t.trackKey)!.filter((x) => Math.abs(x - t.ts) <= TOL);
    if (near.length > 1) out.add(t.play.play_id);
  }
  return out;
}

/** Statements moving one play to its target, the undo entry, and whether the record was dropped (needs a revocation). */
function planEdit(t: Target, now: number, conv: LocalTimeConverter): { stmts: Stmt[]; change: UndoToken["changes"][number]; dropped: string | null } {
  const { play: p, prod } = t;
  const base: EditRecord = prod ?? freshRecord(p, "edit", now);
  const next: EditRecord = {
    ...base,
    kind: "edit",
    new_track_key: t.trackKey,
    new_ts: t.ts,
    new_ts_local: t.ts === p.ts ? p.ts_local : conv.toLocal(t.ts),
    new_ms_played: t.msPlayed,
    new_track_name: t.track.name,
    new_artist_name: t.track.artist_name,
    new_album_name: t.track.album_name,
    updated_at: now,
    pending: 1,
  };
  // Editing a play back to exactly its original: drop the record instead.
  const isOriginal = next.new_track_key === base.track_key && next.new_ts === base.ts && next.new_ms_played === base.ms_played;
  return {
    stmts: transitionStmts(prod, isOriginal ? null : next),
    change: { uid: base.uid, before: prod },
    dropped: isOriginal && prod ? prod.uid : null,
  };
}

function revocationStmt(uid: string, at: number): Stmt {
  return { sql: "INSERT INTO play_edit_revocations(uid, at) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET at = excluded.at", params: [uid, at] };
}

/** Edits one play. Returns an undo token, or null when nothing changed. */
export async function editPlay(db: DbAdapter, playId: number, patch: PlayPatch, opts: EditOptions = {}): Promise<UndoToken | null> {
  const now = opts.now ?? Date.now();
  const [p] = await loadPlays(db, [playId]);
  if (!p) throw new Error("That stream no longer exists.");
  const trackKey = patch.trackKey ?? p.track_key;
  const ts = patch.ts ?? p.ts;
  const msPlayed = Math.max(0, Math.round(patch.msPlayed ?? p.ms_played));
  if (!Number.isFinite(ts) || ts <= 0) throw new Error("Invalid date.");
  if (trackKey === p.track_key && ts === p.ts && msPlayed === p.ms_played) return null;
  const track = (await trackInfo(db, [trackKey])).get(trackKey);
  if (!track) throw new Error("Unknown track.");
  if (trackKey !== p.track_key || ts !== p.ts) {
    const [clash] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays WHERE track_key = ? AND ts = ? AND source = ?", [trackKey, ts, p.source]);
    if (clash?.n) throw new Error("There is already a stream of that track at exactly that time.");
  }
  const prod = (await producingMap(db, [p])).get(p.play_id) ?? null;
  const plan = planEdit({ play: p, prod, trackKey, ts, msPlayed, track }, now, new LocalTimeConverter(opts.timeZone));
  await db.transaction([...plan.stmts, ...(plan.dropped ? [revocationStmt(plan.dropped, now)] : []), ...APPLY_EDITS, BUMP_DATA_REV]);
  return { changes: [plan.change] };
}

/** What a bulk edit did. `skipped` were left alone because they'd have landed on another stream. */
export interface BulkEditResult extends UndoToken {
  edited: number;
  unchanged: number;
  skipped: number;
}

/**
 * Applies one change to many plays in a single transaction (and so one
 * sync upload of their records). Plays the change wouldn't alter are
 * left out; plays that would collide with another stream are skipped
 * and counted.
 */
export async function editPlays(db: DbAdapter, playIds: readonly number[], patch: BulkPatch, opts: EditOptions = {}): Promise<BulkEditResult> {
  const now = opts.now ?? Date.now();
  const ids = [...new Set(playIds)];
  if (ids.length > MAX_BULK) throw tooMany(ids.length);
  const shift = Math.round(patch.shiftMs ?? 0);
  if (!Number.isFinite(shift) || Math.abs(shift) > 366 * 86_400_000) throw new Error("Shift by at most a year.");
  if (patch.msPlayed !== undefined && !(patch.msPlayed >= 0 && patch.msPlayed <= 24 * 3_600_000)) throw new Error("Invalid length.");
  const plays = await loadPlays(db, ids);
  const tracks = await trackInfo(db, [...plays.map((p) => p.track_key), ...(patch.trackKey ? [patch.trackKey] : [])]);
  if (patch.trackKey && !tracks.has(patch.trackKey)) throw new Error("Unknown track.");
  const prods = await producingMap(db, plays);
  const targets: Target[] = [];
  let unchanged = 0;
  for (const p of plays) {
    const trackKey = patch.trackKey ?? p.track_key;
    const track = tracks.get(trackKey)!;
    const ts = p.ts + shift;
    let msPlayed = p.ms_played;
    if (patch.fullLength) msPlayed = track.duration_ms ?? p.ms_played;
    else if (patch.msPlayed !== undefined) msPlayed = Math.round(patch.msPlayed);
    if (trackKey === p.track_key && ts === p.ts && msPlayed === p.ms_played) { unchanged++; continue; }
    targets.push({ play: p, prod: prods.get(p.play_id) ?? null, trackKey, ts, msPlayed, track });
  }
  const bad = await clashes(db, targets);
  const conv = new LocalTimeConverter(opts.timeZone);
  const stmts: Stmt[] = [];
  const token: UndoToken = { changes: [] };
  for (const t of targets) {
    if (bad.has(t.play.play_id)) continue;
    const plan = planEdit(t, now, conv);
    stmts.push(...plan.stmts);
    if (plan.dropped) stmts.push(revocationStmt(plan.dropped, now));
    token.changes.push(plan.change);
  }
  if (token.changes.length) await db.transaction([...stmts, ...APPLY_EDITS, BUMP_DATA_REV]);
  return { ...token, edited: token.changes.length, unchanged, skipped: bad.size };
}

/** Reverses the operations an undo token came from (newest first). */
export async function undoEdits(db: DbAdapter, token: UndoToken, opts: EditOptions = {}): Promise<void> {
  const now = opts.now ?? Date.now();
  const stmts: Stmt[] = [];
  const revoke: string[] = [];
  const curs = await getEdits(db, token.changes.map((c) => c.uid));
  for (const ch of [...token.changes].reverse()) {
    const cur = curs.get(ch.uid) ?? null;
    const next = ch.before ? { ...ch.before, updated_at: now, pending: 1 } : null;
    stmts.push(...transitionStmts(cur, next));
    if (!next) revoke.push(ch.uid);
    else stmts.push({ sql: "DELETE FROM play_edit_revocations WHERE uid = ?", params: [ch.uid] });
  }
  stmts.push(...revoke.map((uid) => revocationStmt(uid, now)));
  await db.transaction([...stmts, ...APPLY_EDITS, BUMP_DATA_REV]);
}

/** Permanently reverts an edit or deletion (restores the original play). */
export async function revertEdit(db: DbAdapter, uid: string, opts: EditOptions = {}): Promise<void> {
  await undoEdits(db, { changes: [{ uid, before: null }] }, opts);
}

/** Reverts many edits or deletions at once (History's "Restore all"). */
export async function revertEdits(db: DbAdapter, uids: readonly string[], opts: EditOptions = {}): Promise<void> {
  const u = [...new Set(uids)];
  if (u.length > MAX_BULK) throw tooMany(u.length);
  if (u.length) await undoEdits(db, { changes: u.map((uid) => ({ uid, before: null })) }, opts);
}

export interface EditListItem {
  uid: string;
  kind: "delete" | "edit";
  updatedAt: number;
  pending: boolean;
  original: PlaySnapshot;
  edited: { trackKey: string; trackName: string | null; artistName: string | null; ts: number; tsLocal: number | null; msPlayed: number } | null;
}

/** Every edit and deletion, newest first, for the "Edited streams" list. */
export async function listEdits(db: DbAdapter, limit = 20_000): Promise<EditListItem[]> {
  const rows = await db.select<EditRecord>(`SELECT ${COLS.join(", ")} FROM play_edits ORDER BY updated_at DESC LIMIT ?`, [limit]);
  return rows.map((r) => ({
    uid: r.uid,
    kind: r.kind,
    updatedAt: r.updated_at,
    pending: !!r.pending,
    original: JSON.parse(r.snapshot) as PlaySnapshot,
    edited: r.kind === "edit" && r.new_track_key && r.new_ts !== null
      ? { trackKey: r.new_track_key, trackName: r.new_track_name, artistName: r.new_artist_name, ts: r.new_ts, tsLocal: r.new_ts_local, msPlayed: r.new_ms_played ?? r.ms_played }
      : null,
  }));
}

// ---------------------------------------------------------------- sync

export interface EditWire {
  uid: string;
  revoked: boolean;
  /** JSON of an EditRecord without `pending`; null when revoked. */
  body: string | null;
}

/** Local changes the sync server doesn't have yet. */
export async function pendingEditUploads(db: DbAdapter, limit = 100): Promise<{ items: EditWire[]; versions: Map<string, number> }> {
  const revs = await db.select<{ uid: string }>("SELECT uid FROM play_edit_revocations ORDER BY at LIMIT ?", [limit]);
  const recs = await db.select<EditRecord>(`SELECT ${COLS.join(", ")} FROM play_edits WHERE pending = 1 ORDER BY updated_at LIMIT ?`, [Math.max(0, limit - revs.length)]);
  const versions = new Map<string, number>();
  const items: EditWire[] = revs.map((r) => ({ uid: r.uid, revoked: true, body: null }));
  for (const r of recs) {
    const { pending: _p, ...body } = r;
    versions.set(r.uid, r.updated_at);
    items.push({ uid: r.uid, revoked: false, body: JSON.stringify(body) });
  }
  // Merged duplicates travel the same way (merges.ts).
  const merges = await pendingMergeUploads(db, limit - items.length);
  for (const [k, v] of merges.versions) versions.set(k, v);
  items.push(...merges.items);
  return { items, versions };
}

/** Marks uploaded items as synced, unless they changed again meanwhile. */
export async function markEditsUploaded(db: DbAdapter, items: readonly EditWire[], versions: Map<string, number>): Promise<void> {
  const stmts: Stmt[] = [];
  stmts.push(...markMergesUploadedStmts(items.filter((it) => isMergeUid(it.uid)), versions));
  for (const it of items) {
    if (it.revoked) stmts.push({ sql: "DELETE FROM play_edit_revocations WHERE uid = ?", params: [it.uid] });
    else if (isMergeUid(it.uid)) continue;
    else stmts.push({ sql: "UPDATE play_edits SET pending = 0 WHERE uid = ? AND updated_at = ?", params: [it.uid, versions.get(it.uid) ?? -1] });
  }
  if (stmts.length) await db.transaction(stmts);
}

function parseRecord(body: string): EditRecord | null {
  try {
    const r = JSON.parse(body) as EditRecord;
    if (typeof r.uid !== "string" || (r.kind !== "delete" && r.kind !== "edit") || typeof r.track_key !== "string" || typeof r.ts !== "number" || typeof r.snapshot !== "string") return null;
    for (const c of COLS) if (c !== "pending" && !(c in r)) (r as unknown as Record<string, unknown>)[c] = null;
    return r;
  } catch {
    return null;
  }
}

/**
 * Statements applying edits pulled from the server. A local change that is
 * newer and not yet uploaded wins; a revocation only affects records this
 * device has. Commit them with APPLY_EDITS in one transaction.
 */
export async function remoteEditStmts(db: DbAdapter, items: readonly EditWire[]): Promise<Stmt[]> {
  const stmts: Stmt[] = [];
  const local = new Map<string, EditRecord | null>();
  const cur = async (uid: string) => {
    if (!local.has(uid)) local.set(uid, await getEdit(db, uid));
    return local.get(uid)!;
  };
  stmts.push(...(await remoteMergeStmts(db, items.filter((it) => isMergeUid(it.uid)))));
  for (const it of items) {
    if (isMergeUid(it.uid)) continue;
    const mine = await cur(it.uid);
    if (it.revoked) {
      if (!mine) continue;
      stmts.push(...transitionStmts(mine, null));
      local.set(it.uid, null);
      continue;
    }
    const rec = it.body ? parseRecord(it.body) : null;
    if (!rec || rec.uid !== it.uid) continue;
    const [undone] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM play_edit_revocations WHERE uid = ?", [it.uid]);
    if (undone?.n) continue; // undone here; the revocation goes up next
    if (mine?.pending && mine.updated_at > rec.updated_at) continue;
    const next = { ...rec, pending: 0 };
    stmts.push(...transitionStmts(mine, next));
    local.set(it.uid, next);
  }
  return stmts;
}

/** Applies every record again (e.g. after a timezone recompute or at start-up). Idempotent. */
export async function reapplyEdits(db: DbAdapter): Promise<void> {
  const [r] = await db.select<{ n: number }>("SELECT (SELECT COUNT(*) FROM play_edits) + (SELECT COUNT(*) FROM merges) AS n");
  if (r?.n) await db.transaction([...APPLY_EDITS, BUMP_DATA_REV]);
}
