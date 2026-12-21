// Checks that protect the listening data on the sync server. Pure functions
// over a node:sqlite copy of the database, so the release command, the
// restore command and the tests all use the same rules.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";

/** Rows here are never deleted by normal use, so a count that drops means lost data. */
export const APPEND_ONLY = ["plays", "tracks", "gaps", "exports", "export_parts", "edits", "devices", "settings", "meta_batches"] as const;

/** AUTOINCREMENT tables whose number is a cursor on every device. */
export const CURSOR_TABLES = ["plays", "gaps", "edits", "meta_batches"] as const;

/** D1 refuses a single SQL statement longer than 100,000 bytes. */
export const D1_MAX_STATEMENT_BYTES = 100_000;

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

// ---------------------------------------------------------------- migrations

export interface Migration {
  name: string;
  sql: string;
}

export function readMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

/** Same hash on Windows and Linux checkouts. */
export function migrationHash(sql: string): string {
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

/** A migration that changes or removes stored rows must say why, on a line like this. */
const DATA_CHANGE = /^--\s*data-change:\s*\S.{9,}$/m;
export const allowsDataChange = (m: Migration) => DATA_CHANGE.test(m.sql);

/** Problems with the migration files themselves: numbering, edits to published files, destructive SQL. */
export function checkMigrationFiles(migrations: Migration[], lock: Record<string, string>): string[] {
  const problems: string[] = [];
  migrations.forEach((m, i) => {
    const want = String(i + 1).padStart(4, "0");
    if (!new RegExp(`^${want}_[a-z0-9_]+\\.sql$`).test(m.name)) {
      problems.push(`${m.name}: expected number ${want}. Two changes may have used the same number; renumber the newer one.`);
    }
    if (!(m.name in lock)) problems.push(`${m.name}: not in checksums.json. Add "${m.name}": "${migrationHash(m.sql)}"`);
    else if (lock[m.name] !== migrationHash(m.sql)) {
      problems.push(`${m.name}: changed since it was recorded. The live database won't run it again, so put the change in a new migration. (Only if it was never deployed: update its checksum to ${migrationHash(m.sql)})`);
    }
    const code = m.sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const risky = code.match(/\b(DROP\s+(TABLE|COLUMN)|DELETE\s+FROM|REPLACE\s+INTO|RENAME\s+(TO|COLUMN)|UPDATE\s+\w+\s+SET)\b/i);
    if (risky && !allowsDataChange(m)) problems.push(`${m.name}: contains "${risky[0]}". If that is intended, explain it on a line starting "-- data-change:".`);
  });
  for (const name of Object.keys(lock)) if (!migrations.some((m) => m.name === name)) problems.push(`${name}: recorded in checksums.json but the file is gone.`);
  return problems;
}

// ---------------------------------------------------------------- copies of the database

/** Loads a `wrangler d1 export` file into memory and checks SQLite considers it intact. */
export function loadDump(sql: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(sql);
  const check = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
  if (check[0]?.integrity_check !== "ok") throw new Error(`The backup is damaged: ${JSON.stringify(check.slice(0, 3))}`);
  return db;
}

export function tables(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name").all();
  return rows.map((r) => String(r.name));
}

export function columns(db: DatabaseSync, table: string): string[] {
  return db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table).map((r) => String(r.name));
}

export function rowCounts(db: DatabaseSync): Record<string, number> {
  return Object.fromEntries(tables(db).map((t) => [t, Number(db.prepare(`SELECT COUNT(*) AS n FROM ${q(t)}`).get()!.n)]));
}

export function appliedMigrations(db: DatabaseSync): string[] {
  if (!tables(db).includes("d1_migrations")) return [];
  return db.prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((r) => String(r.name));
}

/** Compares counts; returns one line per table that lost rows. */
export function lostRows(before: Record<string, number>, after: Record<string, number>): string[] {
  return APPEND_ONLY.filter((t) => t in before && (after[t] ?? 0) < before[t]!).map((t) => `${t}: ${before[t]} rows before, ${after[t] ?? "table missing"} after`);
}

type Snapshot = Map<string, { columns: string[]; rows: number; hash: string }>;

function hashTable(db: DatabaseSync, table: string, cols: string[]) {
  const h = createHash("sha256");
  let rows = 0;
  const list = cols.map(q).join(", ");
  for (const r of db.prepare(`SELECT ${list} FROM ${q(table)} ORDER BY ${list}`).iterate()) {
    h.update(JSON.stringify(Object.values(r))).update("\n");
    rows++;
  }
  return { columns: cols, rows, hash: h.digest("hex") };
}

function snapshot(db: DatabaseSync): Snapshot {
  return new Map(tables(db).filter((t) => t !== "d1_migrations").map((t) => [t, hashTable(db, t, columns(db, t))]));
}

/**
 * Runs migrations on a copy and reports any stored row that would change.
 * New tables and new columns are fine; anything already there must be
 * byte-for-byte the same, unless that migration carries a data-change note.
 */
export function rehearse(copy: DatabaseSync, pending: Migration[]): string[] {
  const problems: string[] = [];
  for (const m of pending) {
    const before = snapshot(copy);
    try {
      copy.exec(m.sql);
    } catch (e) {
      return [...problems, `${m.name}: fails on this database: ${(e as Error).message}`];
    }
    if (allowsDataChange(m)) continue;
    const now = tables(copy);
    for (const [t, b] of before) {
      if (!now.includes(t)) problems.push(`${m.name}: removes table ${t} (${b.rows} rows)`);
      else if (b.columns.some((c) => !columns(copy, t).includes(c))) problems.push(`${m.name}: removes a column from ${t}`);
      else {
        const a = hashTable(copy, t, b.columns);
        if (a.hash !== b.hash) problems.push(`${m.name}: changes stored data in ${t} (${b.rows} rows before, ${a.rows} after)`);
      }
    }
  }
  return problems;
}

// ---------------------------------------------------------------- SQL that D1 accepts

function literal(v: SQLOutputValue): string {
  if (v === null) return "NULL";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`;
  return `X'${Buffer.from(v).toString("hex")}'`;
}

const PIECE_CHARS = 20_000; // at most 80 KB of UTF-8, so every statement stays under D1's limit

/**
 * INSERT statements for some rows. A long text value (export files are up to
 * 1.4 MB each) is written in pieces, because D1 rejects long statements even
 * when they come from its own export.
 */
export function* insertRows(table: string, rows: Iterable<Record<string, SQLOutputValue>>, key: string[], verb = "INSERT"): Generator<string> {
  for (const row of rows) {
    const cols = Object.keys(row);
    const long = cols.filter((c) => typeof row[c] === "string" && (row[c] as string).length > PIECE_CHARS);
    // Long values start empty and are appended piece by piece below.
    const first = cols.map((c) => literal(long.includes(c) ? "" : row[c]!));
    yield `${verb} INTO ${q(table)}(${cols.map(q).join(", ")}) VALUES (${first.join(", ")});`;
    if (!long.length) continue;
    const where = key.map((k) => `${q(k)} = ${literal(row[k]!)}`).join(" AND ");
    for (const c of long) {
      // Split by code point so an emoji is never cut in half.
      const chars = Array.from(row[c] as string);
      for (let i = 0; i < chars.length; i += PIECE_CHARS) {
        yield `UPDATE ${q(table)} SET ${q(c)} = ${q(c)} || ${literal(chars.slice(i, i + PIECE_CHARS).join(""))} WHERE ${where};`;
      }
    }
  }
}

function keyOf(db: DatabaseSync, table: string): string[] {
  const pk = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(table).map((r) => String(r.name));
  return pk.length ? pk : columns(db, table);
}

/** The whole database as SQL that a new, empty D1 database accepts. */
export function* rebuildSql(db: DatabaseSync): Generator<string> {
  yield "PRAGMA defer_foreign_keys=TRUE;";
  const names = tables(db);
  for (const t of names) {
    yield `${String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t)!.sql)};`;
    yield* insertRows(t, db.prepare(`SELECT * FROM ${q(t)}`).iterate() as Iterable<Record<string, SQLOutputValue>>, keyOf(db, t));
  }
  for (const r of db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger', 'view') AND sql IS NOT NULL").all()) yield `${String(r.sql)};`;
  yield* cursorSql(cursorNumbers(db), 0);
}

// ---------------------------------------------------------------- after going back in time

export function cursorNumbers(db: DatabaseSync): Record<string, number> {
  const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'sqlite_sequence'").get();
  if (!has) return {};
  return Object.fromEntries(db.prepare("SELECT name, seq FROM sqlite_sequence").all().map((r) => [String(r.name), Number(r.seq)]));
}

/**
 * Moves each table's numbering past every number already handed out. Devices
 * ask for "everything after number N"; if numbering restarted lower, new
 * plays would reuse numbers the devices think they already have, and would
 * never reach them.
 */
export function* cursorSql(highest: Record<string, number>, headroom: number): Generator<string> {
  for (const [name, seq] of Object.entries(highest)) {
    const n = seq + ((CURSOR_TABLES as readonly string[]).includes(name) ? headroom : 0);
    yield `DELETE FROM sqlite_sequence WHERE name = ${literal(name)};`;
    yield `INSERT INTO sqlite_sequence(name, seq) VALUES (${literal(name)}, ${n});`;
  }
}

/**
 * What to put back after Time Travel, taken from a backup made just before it:
 * - the Spotify sign-in (its token is replaced on use, so the old one is dead),
 * - paired and revoked devices (going back must not re-admit a revoked phone),
 * - plays recorded since, which Spotify may no longer list,
 * - numbering, see cursorSql.
 */
export function* afterTimeTravelSql(latest: DatabaseSync): Generator<string> {
  const have = tables(latest);
  const all = (t: string) => latest.prepare(`SELECT * FROM ${q(t)}`).iterate() as Iterable<Record<string, SQLOutputValue>>;
  for (const t of ["auth", "devices"]) {
    if (!have.includes(t)) continue;
    yield `DELETE FROM ${q(t)};`;
    yield* insertRows(t, all(t), keyOf(latest, t));
  }
  if (have.includes("tracks")) yield* insertMissing(latest, "tracks", ["track_key"]);
  yield* cursorSql(cursorNumbers(latest), 1000);
  // Without their old number, so devices that never saw them still pull them.
  if (have.includes("plays")) yield* insertMissing(latest, "plays", ["track_key", "played_at"], ["seq"]);
}

function* insertMissing(db: DatabaseSync, table: string, key: string[], omit: string[] = []): Generator<string> {
  const cols = columns(db, table).filter((c) => !omit.includes(c));
  for (const row of db.prepare(`SELECT ${cols.map(q).join(", ")} FROM ${q(table)}`).iterate() as Iterable<Record<string, SQLOutputValue>>) {
    const where = key.map((k) => `${q(k)} = ${literal(row[k]!)}`).join(" AND ");
    yield `INSERT INTO ${q(table)}(${cols.map(q).join(", ")}) SELECT ${cols.map((c) => literal(row[c]!)).join(", ")} WHERE NOT EXISTS (SELECT 1 FROM ${q(table)} WHERE ${where});`;
  }
}
