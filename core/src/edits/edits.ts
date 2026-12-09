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

/** The edit record whose result is this play, if any. */
async function editProducing(db: DbAdapter, p: { track_key: string; ts: number; source: string }): Promise<EditRecord | null> {
  const [r] = await db.select<EditRecord>(
    `SELECT ${COLS.join(", ")} FROM play_edits WHERE kind = 'edit' AND new_track_key = ? AND new_ts = ? AND source = ?`,
    [p.track_key, p.ts, p.source],
  );
  return r ?? null;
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

/** Deletes plays by play_id. Returns an undo token. */
export async function deletePlays(db: DbAdapter, playIds: readonly number[], opts: EditOptions = {}): Promise<UndoToken & { deleted: number }> {
  const now = opts.now ?? Date.now();
  const plays = await loadPlays(db, [...new Set(playIds)]);
  const stmts: Stmt[] = [];
  const token: UndoToken = { changes: [] };
  for (const p of plays) {
    const prod = await editProducing(db, p);
    let next: EditRecord;
    if (prod) {
      // Deleting an edited play: the record becomes a delete of the original
      // and keeps new_* so the edited row is removed everywhere.
      next = { ...prod, kind: "delete", updated_at: now, pending: 1 };
      token.changes.push({ uid: prod.uid, before: prod });
    } else {
      next = {
        uid: newUid(), kind: "delete", track_key: p.track_key, ts: p.ts, source: p.source, ms_played: p.ms_played,
        snapshot: JSON.stringify(snapshotOf(p)), new_track_key: null, new_ts: null, new_ts_local: null, new_ms_played: null,
        new_track_name: null, new_artist_name: null, new_album_name: null, created_at: now, updated_at: now, pending: 1,
      };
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
  const [track] = await db.select<{ name: string; artist_name: string; album_name: string | null }>(
    "SELECT name, artist_name, album_name FROM tracks WHERE track_key = ?",
    [trackKey],
  );
  if (!track) throw new Error("Unknown track.");
  if (trackKey !== p.track_key || ts !== p.ts) {
    const [clash] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays WHERE track_key = ? AND ts = ? AND source = ?", [trackKey, ts, p.source]);
    if (clash?.n) throw new Error("There is already a stream of that track at exactly that time.");
  }
  const prod = await editProducing(db, p);
  const base: EditRecord = prod ?? {
    uid: newUid(), kind: "edit", track_key: p.track_key, ts: p.ts, source: p.source, ms_played: p.ms_played,
    snapshot: JSON.stringify(snapshotOf(p)), new_track_key: null, new_ts: null, new_ts_local: null, new_ms_played: null,
    new_track_name: null, new_artist_name: null, new_album_name: null, created_at: now, updated_at: now, pending: 1,
  };
  const next: EditRecord = {
    ...base,
    kind: "edit",
    new_track_key: trackKey,
    new_ts: ts,
    new_ts_local: ts === p.ts ? p.ts_local : new LocalTimeConverter(opts.timeZone).toLocal(ts),
    new_ms_played: msPlayed,
    new_track_name: track.name,
    new_artist_name: track.artist_name,
    new_album_name: track.album_name,
    updated_at: now,
    pending: 1,
  };
  // Editing a play back to exactly its original: drop the record instead.
  const isOriginal = next.new_track_key === base.track_key && next.new_ts === base.ts && next.new_ms_played === base.ms_played;
  await db.transaction([...transitionStmts(prod, isOriginal ? null : next), ...APPLY_EDITS, BUMP_DATA_REV]);
  if (isOriginal && prod) await queueRevocation(db, prod.uid, now);
  return { changes: [{ uid: base.uid, before: prod }] };
}

async function queueRevocation(db: DbAdapter, uid: string, at: number) {
  await db.transaction([{ sql: "INSERT INTO play_edit_revocations(uid, at) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET at = excluded.at", params: [uid, at] }]);
}

/** Reverses the operations an undo token came from (newest first). */
export async function undoEdits(db: DbAdapter, token: UndoToken, opts: EditOptions = {}): Promise<void> {
  const now = opts.now ?? Date.now();
  const stmts: Stmt[] = [];
  const revoke: string[] = [];
  for (const ch of [...token.changes].reverse()) {
    const cur = await getEdit(db, ch.uid);
    const next = ch.before ? { ...ch.before, updated_at: now, pending: 1 } : null;
    stmts.push(...transitionStmts(cur, next));
    if (!next) revoke.push(ch.uid);
    else stmts.push({ sql: "DELETE FROM play_edit_revocations WHERE uid = ?", params: [ch.uid] });
  }
  stmts.push(...revoke.map((uid) => ({ sql: "INSERT INTO play_edit_revocations(uid, at) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET at = excluded.at", params: [uid, now] as SqlValue[] })));
  await db.transaction([...stmts, ...APPLY_EDITS, BUMP_DATA_REV]);
}

/** Permanently reverts an edit or deletion (restores the original play). */
export async function revertEdit(db: DbAdapter, uid: string, opts: EditOptions = {}): Promise<void> {
  await undoEdits(db, { changes: [{ uid, before: null }] }, opts);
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
export async function listEdits(db: DbAdapter, limit = 500): Promise<EditListItem[]> {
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
