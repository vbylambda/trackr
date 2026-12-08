/**
 * The one seam between the stats code and a concrete SQLite driver.
 *
 * Desktop uses the Tauri SQL plugin, tests use node:sqlite, and the phone
 * build can later use SQLite-WASM. Everything above this interface is
 * driver-agnostic.
 *
 * Rules every implementation must follow:
 * - Placeholders are positional `?` (supported by sqlx-sqlite, node:sqlite
 *   and SQLite-WASM alike).
 * - Each `execute`/`select` call is atomic on its own.
 * - Callers must NOT send BEGIN/COMMIT through `execute`. The Tauri SQL
 *   plugin runs every call on an sqlx connection pool, so a `BEGIN` in one
 *   call and `COMMIT` in the next can land on different connections. Anything
 *   that must be atomic goes through `transaction()`, which runs the whole
 *   list on one connection inside BEGIN IMMEDIATE … COMMIT and rolls back
 *   on any error (desktop: the `db_transaction` Rust command). TEMP tables
 *   are avoided for the same reason (they are per-connection).
 */
export type SqlValue = string | number | null;

export interface ExecResult {
  /** Rows changed by the statement. */
  changes: number;
  lastInsertId?: number;
}

export interface Stmt {
  sql: string;
  params?: readonly SqlValue[];
}

export interface DbAdapter {
  execute(sql: string, params?: readonly SqlValue[]): Promise<ExecResult>;
  select<T = Record<string, unknown>>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  /**
   * Runs all statements atomically: either every one is applied or none is.
   * Results are returned in order. Throws (after rolling back) on any error.
   */
  transaction(statements: readonly Stmt[]): Promise<ExecResult[]>;
  /**
   * Upper bound on bound parameters per statement. Bulk inserts are chunked
   * to stay below it. SQLite's default since 3.32 is 32766.
   */
  readonly maxVariables: number;
  close(): Promise<void>;
}

/** Convenience: first row or undefined. */
export async function selectOne<T>(db: DbAdapter, sql: string, params?: readonly SqlValue[]): Promise<T | undefined> {
  const rows = await db.select<T>(sql, params);
  return rows[0];
}

/**
 * Builds chunked multi-row INSERT statements that respect the adapter's
 * variable limit. `head` is e.g. "INSERT OR IGNORE INTO t (a,b,c)", `tail`
 * an optional "ON CONFLICT ..." clause.
 */
export function buildInsertMany(
  maxVariables: number,
  head: string,
  columns: number,
  rows: readonly SqlValue[][],
  tail = "",
): Stmt[] {
  const perChunk = Math.max(1, Math.floor(Math.min(maxVariables, 32000) / columns));
  const tuple = `(${new Array(columns).fill("?").join(",")})`;
  const out: Stmt[] = [];
  for (let i = 0; i < rows.length; i += perChunk) {
    const chunk = rows.slice(i, i + perChunk);
    const params: SqlValue[] = [];
    for (const r of chunk) {
      if (r.length !== columns) throw new Error(`insertMany: expected ${columns} values, got ${r.length}`);
      params.push(...r);
    }
    out.push({ sql: `${head} VALUES ${new Array(chunk.length).fill(tuple).join(",")} ${tail}`, params });
  }
  return out;
}

/** Non-atomic multi-row insert, one statement per chunk. For scratch data only. */
export async function insertMany(
  db: DbAdapter,
  head: string,
  columns: number,
  rows: readonly SqlValue[][],
  tail = "",
): Promise<number> {
  let changes = 0;
  for (const st of buildInsertMany(db.maxVariables, head, columns, rows, tail)) changes += (await db.execute(st.sql, st.params)).changes;
  return changes;
}

/** Statement that bumps the data revision; include it in every write transaction. */
export const BUMP_DATA_REV: Stmt = {
  sql: "INSERT INTO kv(key, value) VALUES ('data.rev', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)",
};
