import type { Database, SqlValue as SqlJsValue } from "sql.js";
import type { DbAdapter, ExecResult, SqlValue, Stmt } from "@core/db/adapter";

/**
 * DbAdapter over sql.js (SQLite compiled to WASM), used by the in-browser demo
 * and, later, the phone web app. sql.js is synchronous and single-connection,
 * so `transaction` can be a real BEGIN/COMMIT.
 */
export class SqlJsAdapter implements DbAdapter {
  readonly maxVariables = 32766;
  constructor(private readonly db: Database) {}

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<ExecResult> {
    this.db.run(sql, params as SqlJsValue[]);
    const changes = this.db.getRowsModified();
    const id = this.db.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0];
    return { changes, lastInsertId: typeof id === "number" ? id : undefined };
  }

  async select<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    try {
      stmt.bind(params as SqlJsValue[]);
      const out: T[] = [];
      while (stmt.step()) out.push(stmt.getAsObject() as T);
      return out;
    } finally {
      stmt.free();
    }
  }

  /** Runs statements atomically: BEGIN IMMEDIATE … COMMIT, ROLLBACK on error. */
  async transaction(statements: readonly Stmt[]): Promise<ExecResult[]> {
    const out: ExecResult[] = [];
    this.db.run("BEGIN IMMEDIATE");
    try {
      for (const s of statements) {
        this.db.run(s.sql, (s.params ?? []) as SqlJsValue[]);
        out.push({ changes: this.db.getRowsModified() });
      }
      this.db.run("COMMIT");
      return out;
    } catch (e) {
      this.db.run("ROLLBACK");
      throw e;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
