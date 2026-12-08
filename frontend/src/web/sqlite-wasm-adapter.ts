import type { Database } from "@sqlite.org/sqlite-wasm";
import type { DbAdapter, ExecResult, SqlValue, Stmt } from "@core/db/adapter";

/**
 * DbAdapter over the official SQLite WebAssembly build (`@sqlite.org/sqlite-wasm`),
 * used by the web app inside its data worker with the `opfs-sahpool` storage
 * backend. One connection, synchronous calls, so `transaction` is a real
 * BEGIN IMMEDIATE … COMMIT. Callers still follow the adapter rules (no BEGIN
 * through `execute`, no TEMP tables) so the same core code runs on desktop.
 */
export class SqliteWasmAdapter implements DbAdapter {
  readonly maxVariables = 32766;
  constructor(readonly db: Database) {}

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<ExecResult> {
    this.db.exec({ sql, bind: params.length ? (params as SqlValue[]) : undefined });
    return { changes: this.db.changes(), lastInsertId: Number(this.db.selectValue("SELECT last_insert_rowid()")) };
  }

  async select<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> {
    return this.db.exec({
      sql,
      bind: params.length ? (params as SqlValue[]) : undefined,
      rowMode: "object",
      returnValue: "resultRows",
    }) as unknown as T[];
  }

  async transaction(statements: readonly Stmt[]): Promise<ExecResult[]> {
    const out: ExecResult[] = [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const s of statements) {
        this.db.exec({ sql: s.sql, bind: s.params?.length ? (s.params as SqlValue[]) : undefined });
        out.push({ changes: this.db.changes() });
      }
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* already rolled back by SQLite */
      }
      throw e;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
