import { DatabaseSync } from "node:sqlite";
import type { DbAdapter, ExecResult, SqlValue, Stmt } from "./adapter.js";

export interface NodeAdapterOptions {
  /**
   * Test hook: called before each statement; throwing simulates a crash or
   * I/O error at that point. Inside a transaction the whole transaction is
   * rolled back, exactly as a real failure would be.
   */
  faultInjector?: (sql: string) => void;
}

/**
 * node:sqlite implementation (Node 22.13+, no native build step).
 * Used by the tests and the benchmark, and usable for CLI tools.
 * Like the Tauri SQL plugin, node:sqlite binds JS numbers as REAL, so the
 * tests exercise the same type behaviour as the desktop app.
 */
export class NodeSqliteAdapter implements DbAdapter {
  readonly maxVariables = 32766;
  private readonly db: DatabaseSync;
  private readonly fault?: (sql: string) => void;

  constructor(readonly path = ":memory:", opts: NodeAdapterOptions = {}) {
    this.db = new DatabaseSync(path);
    this.fault = opts.faultInjector;
    // Same settings the desktop app runs with: WAL, FULL sync (SQLite's
    // default and what sqlx leaves in place), FK enforcement, busy timeout.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  }

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<ExecResult> {
    this.fault?.(sql);
    const r = this.db.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertId: Number(r.lastInsertRowid) };
  }

  async select<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...params) as T[];
  }

  async transaction(statements: readonly Stmt[]): Promise<ExecResult[]> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out: ExecResult[] = [];
      for (const st of statements) {
        this.fault?.(st.sql);
        const r = this.db.prepare(st.sql).run(...(st.params ?? []));
        out.push({ changes: Number(r.changes), lastInsertId: Number(r.lastInsertRowid) });
      }
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
