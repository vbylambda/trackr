import { BUMP_DATA_REV, type DbAdapter, type SqlValue, type Stmt } from "../db/adapter.js";

/**
 * Merged duplicates: tracks, albums and artists that are the same thing
 * under different names or ids ("Song - Remastered 2011" and "Song",
 * "Album (Deluxe Edition)" and "Album", "Beyonce" and "Beyoncé").
 *
 * A merge is a RULE, not a rewrite of plays. Plays keep their original
 * track_key, so dedup, re-imports, stream edits and the sync server work
 * exactly as before. Rules live in `merges` and `APPLY_MERGES` folds them
 * into the `tracks` table, which every stat reads:
 *
 *  - artist rule  (from = lower(src artist name)) -> tracks.artist_name
 *  - album rule   (scope = lower(artist), from = lower(src album name)) -> tracks.album_name
 *  - track rule   (from = merged-away track_key, to = kept track_key)
 *    -> tracks.canon_key, and the merged-away row takes the kept track's
 *       name, artist and album so artist and album stats follow it.
 *
 * tracks.src_* hold the original values, so removing a rule restores them.
 * APPLY_MERGES is part of APPLY_EDITS (edits.ts) and so runs in every
 * transaction that can add tracks: new tracks with an old name are folded
 * in as they arrive. With nothing to change it writes nothing (no
 * data.rev bump on an empty sync).
 *
 * Rules are kept flat: a rule always points at an item that is not itself
 * merged away, so applying them is a single lookup. Merging B into C
 * re-points the rules that pointed at B.
 *
 * "Apart" records remember suggestions the user said are not duplicates.
 *
 * Sync: records travel through the same server channel as stream edits
 * (POST /v1/edits, /v1/changes). The server stores bodies verbatim, so no
 * server change is needed; uids start with "m-" so devices can route them,
 * and older app versions ignore them.
 */

export type MergeKind = "track" | "artist" | "album";

export type MergeRef =
  | { kind: "track"; trackKey: string }
  | { kind: "artist"; name: string }
  | { kind: "album"; artistName: string; name: string };

export interface MergeRecord {
  uid: string;
  kind: MergeKind;
  op: "merge" | "apart";
  /** Album rules: lower(artist). Otherwise ''. */
  scope: string;
  from_key: string;
  /** Track rules: the kept track_key. Artist and album rules: the kept display name. Apart: the other item's key. */
  to_key: string;
  /** JSON { from: Label, to: Label } for the history list. */
  label: string | null;
  /** "manual" or "suggested". */
  reason: string | null;
  created_at: number;
  updated_at: number;
  pending?: number;
}

export interface MergeLabel {
  name: string;
  sub: string | null;
}

const COLS = ["uid", "kind", "op", "scope", "from_key", "to_key", "label", "reason", "created_at", "updated_at", "pending"] as const;

export const MERGE_UID_PREFIX = "m-";
export const isMergeUid = (uid: string) => uid.startsWith(MERGE_UID_PREFIX);

/** SQLite's lower() and NOCASE fold ASCII only; keys must match them exactly. */
export const lc = (s: string) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

/** Stable key of an item, as used in apart records and suggestion ids. */
export function refKey(r: MergeRef): string {
  if (r.kind === "track") return r.trackKey;
  if (r.kind === "artist") return lc(r.name);
  return `${lc(r.artistName)}\u001f${lc(r.name)}`;
}

// ---------------------------------------------------------------- applying

const RULE = (kind: MergeKind) => `m.op = 'merge' AND m.kind = '${kind}'`;
const EA = `coalesce((SELECT m.to_key FROM merges m WHERE ${RULE("artist")} AND m.scope = '' AND m.from_key = lower(tracks.src_artist)), tracks.src_artist)`;
const EAL = `CASE WHEN tracks.src_album IS NULL THEN NULL ELSE coalesce((SELECT m.to_key FROM merges m WHERE ${RULE("album")} AND m.scope = lower(${EA}) AND m.from_key = lower(tracks.src_album)), tracks.src_album) END`;
const IS_MERGED = `(${EA} IS NOT tracks.src_artist OR ${EAL} IS NOT tracks.src_album)`;
const ALIAS = `EXISTS (SELECT 1 FROM merges m JOIN tracks c ON c.track_key = m.to_key
                 WHERE ${RULE("track")} AND m.scope = '' AND m.from_key = tracks.track_key AND m.to_key <> tracks.track_key)`;
const CANDIDATES = `
  SELECT rowid FROM tracks WHERE merged = 1
  UNION SELECT t.rowid FROM merges m JOIN tracks t ON t.src_artist = m.from_key COLLATE NOCASE WHERE ${RULE("artist")}
  UNION SELECT t.rowid FROM merges m JOIN tracks t ON t.artist_name = m.scope COLLATE NOCASE AND t.src_album = m.from_key COLLATE NOCASE WHERE ${RULE("album")}
  UNION SELECT t.rowid FROM merges m JOIN tracks t ON t.track_key = m.from_key WHERE ${RULE("track")}`;
const CANON = (col: string) =>
  `(SELECT c.${col} FROM merges m JOIN tracks c ON c.track_key = m.to_key WHERE ${RULE("track")} AND m.scope = '' AND m.from_key = tracks.track_key)`;

/**
 * Folds every merge rule into `tracks`. Static SQL, idempotent, and it
 * touches only rows that a rule covers or covered. Runs inside APPLY_EDITS.
 */
export const APPLY_MERGES: readonly Stmt[] = [
  // 1. Remember the original values of tracks added since the last run.
  { sql: "UPDATE tracks SET src_name = name, src_artist = artist_name, src_album = album_name WHERE src_artist IS NULL" },
  // 2. Artist and album rules (and undoing removed ones) on every row that isn't a merged-away track.
  {
    sql: `UPDATE tracks SET name = src_name, artist_name = ${EA}, album_name = ${EAL}, canon_key = NULL, merged = ${IS_MERGED}
           WHERE rowid IN (${CANDIDATES}) AND NOT ${ALIAS}
             AND (name IS NOT src_name OR artist_name IS NOT ${EA} OR album_name IS NOT ${EAL}
                  OR canon_key IS NOT NULL OR merged IS NOT ${IS_MERGED})`,
  },
  // 3. Merged-away tracks take the kept track's (already merged) details.
  {
    sql: `UPDATE tracks SET canon_key = ${CANON("track_key")}, name = ${CANON("name")}, artist_name = ${CANON("artist_name")},
                 album_name = ${CANON("album_name")}, merged = 1
           WHERE rowid IN (
             SELECT t.rowid FROM merges m JOIN tracks t ON t.track_key = m.from_key JOIN tracks c ON c.track_key = m.to_key
              WHERE ${RULE("track")} AND m.scope = '' AND m.to_key <> m.from_key
                AND (t.canon_key IS NOT c.track_key OR t.name IS NOT c.name OR t.artist_name IS NOT c.artist_name
                     OR t.album_name IS NOT c.album_name OR t.merged <> 1))`,
  },
];

// ---------------------------------------------------------------- records

function upsertStmt(r: MergeRecord): Stmt {
  return {
    sql: `INSERT INTO merges(${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})
          ON CONFLICT(uid) DO UPDATE SET ${COLS.filter((c) => c !== "uid").map((c) => `${c} = excluded.${c}`).join(", ")}`,
    params: COLS.map((c) => (c === "pending" ? (r.pending ?? 1) : (r[c] as SqlValue))),
  };
}
const deleteStmt = (uid: string): Stmt => ({ sql: "DELETE FROM merges WHERE uid = ?", params: [uid] });
const revokeStmt = (uid: string, at: number): Stmt => ({
  sql: "INSERT INTO play_edit_revocations(uid, at) VALUES (?, ?) ON CONFLICT(uid) DO UPDATE SET at = excluded.at",
  params: [uid, at],
});
const unrevokeStmt = (uid: string): Stmt => ({ sql: "DELETE FROM play_edit_revocations WHERE uid = ?", params: [uid] });

function newUid(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  const id = c?.randomUUID ? c.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  return MERGE_UID_PREFIX + id;
}

export async function getMerge(db: DbAdapter, uid: string): Promise<MergeRecord | null> {
  const [r] = await db.select<MergeRecord>(`SELECT ${COLS.join(", ")} FROM merges WHERE uid = ?`, [uid]);
  return r ?? null;
}

async function rulesOf(db: DbAdapter, kind: MergeKind, scope: string): Promise<MergeRecord[]> {
  return db.select<MergeRecord>(`SELECT ${COLS.join(", ")} FROM merges WHERE op = 'merge' AND kind = ? AND scope = ?`, [kind, scope]);
}

/** What `undoMerges` needs to put the rules back exactly as they were. */
export interface MergeUndoToken {
  merges: { uid: string; before: MergeRecord | null }[];
}

export interface MergeOptions {
  now?: number;
  /** "manual" (picked by hand) or "suggested" (accepted suggestion). */
  reason?: string;
}

// ---------------------------------------------------------------- labels

async function labelOf(db: DbAdapter, r: MergeRef): Promise<MergeLabel> {
  if (r.kind === "track") {
    // The track's own title (a merged-away track shows the kept one's), with the artist stats use.
    const [t] = await db.select<{ name: string; artist_name: string }>("SELECT coalesce(src_name, name) AS name, artist_name FROM tracks WHERE track_key = ?", [r.trackKey]);
    return t ? { name: t.name, sub: t.artist_name } : { name: r.trackKey, sub: null };
  }
  if (r.kind === "artist") return { name: r.name, sub: null };
  return { name: r.name, sub: r.artistName };
}

/** The item a reference currently counts as (follows a rule if it was merged away). */
async function resolve(db: DbAdapter, r: MergeRef): Promise<MergeRef> {
  if (r.kind === "track") {
    const [t] = await db.select<{ k: string }>("SELECT coalesce(canon_key, track_key) AS k FROM tracks WHERE track_key = ?", [r.trackKey]);
    if (t) return { kind: "track", trackKey: t.k };
    const [m] = await db.select<{ to_key: string }>("SELECT to_key FROM merges WHERE op = 'merge' AND kind = 'track' AND scope = '' AND from_key = ?", [r.trackKey]);
    return m ? { kind: "track", trackKey: m.to_key } : r;
  }
  if (r.kind === "artist") {
    const [m] = await db.select<{ to_key: string }>("SELECT to_key FROM merges WHERE op = 'merge' AND kind = 'artist' AND scope = '' AND from_key = ?", [lc(r.name)]);
    return m ? { kind: "artist", name: m.to_key } : r;
  }
  const [m] = await db.select<{ to_key: string }>("SELECT to_key FROM merges WHERE op = 'merge' AND kind = 'album' AND scope = ? AND from_key = ?", [lc(r.artistName), lc(r.name)]);
  return m ? { ...r, name: m.to_key } : r;
}

function ruleParts(r: MergeRef): { scope: string; from: string } {
  if (r.kind === "track") return { scope: "", from: r.trackKey };
  if (r.kind === "artist") return { scope: "", from: lc(r.name) };
  return { scope: lc(r.artistName), from: lc(r.name) };
}
const toValue = (r: MergeRef) => (r.kind === "track" ? r.trackKey : r.name);
/** Does a rule's to_key name this item? */
const pointsAt = (rule: MergeRecord, r: MergeRef) => (r.kind === "track" ? rule.to_key === r.trackKey : lc(rule.to_key) === ruleParts(r).from);

// ---------------------------------------------------------------- public operations

/**
 * Merges `sources` into `target`: from now on they count as the target in
 * every stat, on every device, including plays that arrive later. Albums
 * must be by the same artist (merge the artists first). Returns an undo token.
 */
export async function mergeItems(db: DbAdapter, target: MergeRef, sources: readonly MergeRef[], opts: MergeOptions = {}): Promise<MergeUndoToken & { merged: number }> {
  const now = opts.now ?? Date.now();
  const kind = target.kind;
  if (sources.some((s) => s.kind !== kind)) throw new Error("Only items of the same kind can be merged.");
  let tgt = await resolve(db, target);
  // Keeping an item that is currently merged into one of the sources swaps them round.
  if (refKey(tgt) !== refKey(target)) {
    const resolved = await Promise.all(sources.map((s) => resolve(db, s)));
    if (resolved.some((s) => refKey(s) === refKey(tgt))) tgt = target;
  }
  const { scope } = ruleParts(tgt);
  if (tgt.kind === "album" && sources.some((s) => s.kind === "album" && lc(s.artistName) !== scope)) {
    throw new Error("Albums can only be merged with albums by the same artist. Merge the artists first.");
  }
  const tgtKey = refKey(tgt);
  const toLabel = await labelOf(db, tgt);
  const rules = new Map((await rulesOf(db, kind, scope)).map((r) => [r.uid, r]));
  const before = new Map<string, MergeRecord | null>();
  const next = new Map<string, MergeRecord>();
  const put = (r: MergeRecord) => {
    if (!before.has(r.uid)) before.set(r.uid, rules.get(r.uid) ?? null);
    rules.set(r.uid, r);
    next.set(r.uid, r);
  };
  let merged = 0;
  for (const raw of sources) {
    const src = await resolve(db, raw);
    if (refKey(src) === tgtKey) continue;
    const { from } = ruleParts(src);
    const fromLabel = await labelOf(db, src);
    // Rules that pointed at the source now point at the target (rules stay flat).
    for (const r of [...rules.values()]) {
      if (pointsAt(r, src)) put({ ...r, to_key: toValue(tgt), label: JSON.stringify({ from: JSON.parse(r.label ?? "null")?.from ?? null, to: toLabel }), updated_at: now, pending: 1 });
    }
    const existing = [...rules.values()].find((r) => r.from_key === from);
    put({
      uid: existing?.uid ?? newUid(),
      kind, op: "merge", scope, from_key: from, to_key: toValue(tgt),
      label: JSON.stringify({ from: fromLabel, to: toLabel }),
      reason: opts.reason ?? "manual",
      created_at: existing?.created_at ?? now, updated_at: now, pending: 1,
    });
    merged++;
  }
  // Never leave a rule pointing at itself (e.g. merging A into B after B into A).
  const stmts: Stmt[] = [];
  const token: MergeUndoToken = { merges: [] };
  for (const [uid, r] of next) {
    token.merges.push({ uid, before: before.get(uid) ?? null });
    const self = r.kind === "track" ? r.to_key === r.from_key : lc(r.to_key) === r.from_key;
    if (self) {
      stmts.push(deleteStmt(uid), revokeStmt(uid, now));
    } else {
      stmts.push(upsertStmt(r), unrevokeStmt(uid));
    }
  }
  if (!stmts.length) return { ...token, merged: 0 };
  await db.transaction([...stmts, ...APPLY_MERGES, BUMP_DATA_REV]);
  return { ...token, merged };
}

/** Remembers that these items are NOT duplicates of each other, so they aren't suggested again. */
export async function keepApart(db: DbAdapter, items: readonly MergeRef[], opts: MergeOptions = {}): Promise<MergeUndoToken> {
  const now = opts.now ?? Date.now();
  const kind = items[0]?.kind;
  const token: MergeUndoToken = { merges: [] };
  if (!kind) return token;
  const keys = [...new Set(items.map(refKey))].sort();
  const existing = new Set(
    (await db.select<{ from_key: string; to_key: string }>("SELECT from_key, to_key FROM merges WHERE op = 'apart' AND kind = ?", [kind])).map((r) => `${r.from_key}\n${r.to_key}`),
  );
  const stmts: Stmt[] = [];
  for (let i = 0; i < keys.length; i++) {
    for (let j = i + 1; j < keys.length; j++) {
      if (existing.has(`${keys[i]}\n${keys[j]}`)) continue;
      const r: MergeRecord = { uid: newUid(), kind, op: "apart", scope: "", from_key: keys[i]!, to_key: keys[j]!, label: null, reason: null, created_at: now, updated_at: now, pending: 1 };
      stmts.push(upsertStmt(r));
      token.merges.push({ uid: r.uid, before: null });
    }
  }
  if (stmts.length) await db.transaction(stmts);
  return token;
}

/** Reverses what a token came from (newest first). */
export async function undoMerges(db: DbAdapter, token: MergeUndoToken, opts: MergeOptions = {}): Promise<void> {
  const now = opts.now ?? Date.now();
  const stmts: Stmt[] = [];
  for (const ch of [...token.merges].reverse()) {
    if (ch.before) stmts.push(upsertStmt({ ...ch.before, updated_at: now, pending: 1 }), unrevokeStmt(ch.uid));
    else stmts.push(deleteStmt(ch.uid), revokeStmt(ch.uid, now));
  }
  if (stmts.length) await db.transaction([...stmts, ...APPLY_MERGES, BUMP_DATA_REV]);
}

/** Removes one merge (or "not duplicates") record for good. */
export async function unmerge(db: DbAdapter, uid: string, opts: MergeOptions = {}): Promise<void> {
  await undoMerges(db, { merges: [{ uid, before: null }] }, opts);
}

/** Forgets every "not duplicates" answer, so those suggestions come back. */
export async function clearKeptApart(db: DbAdapter, opts: MergeOptions = {}): Promise<number> {
  const rows = await db.select<{ uid: string }>("SELECT uid FROM merges WHERE op = 'apart'");
  await undoMerges(db, { merges: rows.map((r) => ({ uid: r.uid, before: null })) }, opts);
  return rows.length;
}

export interface MergeListItem {
  uid: string;
  kind: MergeKind;
  reason: string | null;
  updatedAt: number;
  pending: boolean;
  from: MergeLabel;
  to: MergeLabel;
  /** Where the kept item lives in the app. */
  target: MergeRef;
}

/** Every merge, newest first, for the history list. */
export async function listMerges(db: DbAdapter, limit = 1000): Promise<{ items: MergeListItem[]; keptApart: number }> {
  const rows = await db.select<MergeRecord>(`SELECT ${COLS.join(", ")} FROM merges WHERE op = 'merge' ORDER BY updated_at DESC LIMIT ?`, [limit]);
  const [apart] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM merges WHERE op = 'apart'");
  const items = rows.map((r): MergeListItem => {
    let label: { from?: MergeLabel | null; to?: MergeLabel | null } = {};
    try { label = JSON.parse(r.label ?? "{}") ?? {}; } catch { /* keep defaults */ }
    const to = label.to ?? { name: r.to_key, sub: null };
    const target: MergeRef = r.kind === "track" ? { kind: "track", trackKey: r.to_key }
      : r.kind === "artist" ? { kind: "artist", name: r.to_key }
      : { kind: "album", artistName: to.sub ?? r.scope, name: r.to_key };
    return { uid: r.uid, kind: r.kind, reason: r.reason, updatedAt: r.updated_at, pending: !!r.pending, from: label.from ?? { name: r.from_key, sub: null }, to, target };
  });
  return { items, keptApart: apart?.n ?? 0 };
}

// ---------------------------------------------------------------- sync (through the edits channel)

export interface MergeWire {
  uid: string;
  revoked: boolean;
  body: string | null;
}

export async function pendingMergeUploads(db: DbAdapter, limit: number): Promise<{ items: MergeWire[]; versions: Map<string, number> }> {
  const recs = await db.select<MergeRecord>(`SELECT ${COLS.join(", ")} FROM merges WHERE pending = 1 ORDER BY updated_at LIMIT ?`, [Math.max(0, limit)]);
  const versions = new Map<string, number>();
  const items = recs.map((r) => {
    const { pending: _p, ...body } = r;
    versions.set(r.uid, r.updated_at);
    return { uid: r.uid, revoked: false, body: JSON.stringify({ type: "merge", ...body }) };
  });
  return { items, versions };
}

export function markMergesUploadedStmts(items: readonly MergeWire[], versions: Map<string, number>): Stmt[] {
  return items.filter((it) => !it.revoked).map((it) => ({ sql: "UPDATE merges SET pending = 0 WHERE uid = ? AND updated_at = ?", params: [it.uid, versions.get(it.uid) ?? -1] }));
}

function parseRecord(body: string): MergeRecord | null {
  try {
    const r = JSON.parse(body) as MergeRecord & { type?: string };
    if (typeof r.uid !== "string" || !isMergeUid(r.uid)) return null;
    if (r.kind !== "track" && r.kind !== "artist" && r.kind !== "album") return null;
    if (r.op !== "merge" && r.op !== "apart") return null;
    if (typeof r.from_key !== "string" || typeof r.to_key !== "string" || typeof r.updated_at !== "number") return null;
    return {
      uid: r.uid, kind: r.kind, op: r.op, scope: typeof r.scope === "string" ? r.scope : "", from_key: r.from_key, to_key: r.to_key,
      label: typeof r.label === "string" ? r.label : null, reason: typeof r.reason === "string" ? r.reason : null,
      created_at: typeof r.created_at === "number" ? r.created_at : r.updated_at, updated_at: r.updated_at,
    };
  } catch {
    return null;
  }
}

/**
 * Statements applying merge records pulled from the server. Newer wins:
 * a local change not yet uploaded beats an older remote one, and when two
 * devices merged the same item into different targets, the later merge
 * wins on every device. Commit with APPLY_MERGES (APPLY_EDITS) in one transaction.
 */
export async function remoteMergeStmts(db: DbAdapter, items: readonly MergeWire[]): Promise<Stmt[]> {
  const stmts: Stmt[] = [];
  const local = new Map<string, MergeRecord | null>();
  const cur = async (uid: string) => {
    if (!local.has(uid)) local.set(uid, await getMerge(db, uid));
    return local.get(uid)!;
  };
  // Rules this batch has written, by (kind, scope, from), so later items see them.
  const byFrom = new Map<string, MergeRecord>();
  const fromKey = (r: MergeRecord) => `${r.kind}\n${r.scope}\n${r.from_key}`;
  for (const it of items) {
    if (!isMergeUid(it.uid)) continue;
    const mine = await cur(it.uid);
    if (it.revoked) {
      if (!mine) continue;
      stmts.push(deleteStmt(it.uid));
      local.set(it.uid, null);
      if (byFrom.get(fromKey(mine))?.uid === it.uid) byFrom.delete(fromKey(mine));
      continue;
    }
    const rec = it.body ? parseRecord(it.body) : null;
    if (!rec || rec.uid !== it.uid) continue;
    const [undone] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM play_edit_revocations WHERE uid = ?", [it.uid]);
    if (undone?.n) continue; // undone here; the revocation goes up next
    if (mine?.pending && mine.updated_at > rec.updated_at) continue;
    if (rec.op === "merge") {
      // Another record for the same item: keep the newer (ties: larger uid).
      let rival = byFrom.get(fromKey(rec)) ?? null;
      if (!rival) {
        const [r] = await db.select<MergeRecord>(
          `SELECT ${COLS.join(", ")} FROM merges WHERE op = 'merge' AND kind = ? AND scope = ? AND from_key = ? AND uid <> ?`,
          [rec.kind, rec.scope, rec.from_key, rec.uid],
        );
        rival = r && local.get(r.uid) !== null ? r : null;
      }
      if (rival && rival.uid !== rec.uid) {
        const rivalWins = rival.updated_at > rec.updated_at || (rival.updated_at === rec.updated_at && rival.uid > rec.uid);
        if (rivalWins) continue;
        stmts.push(deleteStmt(rival.uid));
        local.set(rival.uid, null);
      }
    }
    const next = { ...rec, pending: 0 };
    stmts.push(upsertStmt(next));
    local.set(it.uid, next);
    if (rec.op === "merge") byFrom.set(fromKey(rec), next);
  }
  return stmts;
}

// ---------------------------------------------------------------- finding items to merge by hand

export interface MergeCandidate {
  ref: MergeRef;
  name: string;
  sub: string | null;
  plays: number;
  imageSmall: string | null;
}

/** Library search for the manual merge picker (items as stats show them, most played first). */
export async function searchMergeable(db: DbAdapter, kind: MergeKind, q: string, opts: { artistName?: string; limit?: number } = {}): Promise<MergeCandidate[]> {
  const like = `%${q.trim().replace(/[\\%_]/g, (c) => "\\" + c)}%`;
  const limit = opts.limit ?? 30;
  if (kind === "track") {
    const rows = await db.select<{ k: string; name: string; artist: string; album: string | null; img: string | null; n: number }>(
      `SELECT t.track_key AS k, t.name, t.artist_name AS artist, t.album_name AS album, al.image_small AS img,
              (SELECT COUNT(*) FROM plays p WHERE p.track_key IN (SELECT t2.track_key FROM tracks t2 WHERE t2.track_key = t.track_key OR t2.canon_key = t.track_key)) AS n
         FROM tracks t LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE t.canon_key IS NULL AND (t.name LIKE ? ESCAPE '\\' OR t.artist_name LIKE ? ESCAPE '\\')
          ${opts.artistName ? "AND t.artist_name = ? COLLATE NOCASE" : ""}
        ORDER BY n DESC LIMIT ?`,
      [like, like, ...(opts.artistName ? [opts.artistName] : []), limit],
    );
    return rows.map((r) => ({ ref: { kind: "track", trackKey: r.k }, name: r.name, sub: [r.artist, r.album].filter(Boolean).join(" · "), plays: r.n, imageSmall: r.img }));
  }
  if (kind === "artist") {
    const rows = await db.select<{ name: string; n: number; img: string | null }>(
      `SELECT MIN(t.artist_name) AS name, SUM(pc.n) AS n,
              (SELECT a.image_small FROM artists a WHERE a.name = MIN(t.artist_name) COLLATE NOCASE AND a.image_small IS NOT NULL LIMIT 1) AS img
         FROM tracks t JOIN (SELECT track_key, COUNT(*) AS n FROM plays GROUP BY track_key) pc ON pc.track_key = t.track_key
        WHERE t.artist_name LIKE ? ESCAPE '\\'
        GROUP BY lower(t.artist_name) ORDER BY n DESC LIMIT ?`,
      [like, limit],
    );
    return rows.map((r) => ({ ref: { kind: "artist", name: r.name }, name: r.name, sub: null, plays: r.n, imageSmall: r.img }));
  }
  const rows = await db.select<{ name: string; artist: string; n: number; img: string | null }>(
    `SELECT MIN(t.album_name) AS name, MIN(t.artist_name) AS artist, SUM(pc.n) AS n, MAX(al.image_small) AS img
       FROM tracks t JOIN (SELECT track_key, COUNT(*) AS n FROM plays GROUP BY track_key) pc ON pc.track_key = t.track_key
       LEFT JOIN albums al ON al.album_id = t.album_id
      WHERE t.album_name IS NOT NULL AND (t.album_name LIKE ? ESCAPE '\\' OR t.artist_name LIKE ? ESCAPE '\\')
        ${opts.artistName ? "AND t.artist_name = ? COLLATE NOCASE" : ""}
      GROUP BY lower(t.artist_name), lower(t.album_name) ORDER BY n DESC LIMIT ?`,
    [like, like, ...(opts.artistName ? [opts.artistName] : []), limit],
  );
  return rows.map((r) => ({ ref: { kind: "album", artistName: r.artist, name: r.name }, name: r.name, sub: r.artist, plays: r.n, imageSmall: r.img }));
}
