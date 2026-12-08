import type Database from "@tauri-apps/plugin-sql";
import { invoke } from "@tauri-apps/api/core";
import type { DbAdapter, ExecResult, SqlValue, Stmt } from "./adapter.js";

/**
 * Tauri implementation (desktop).
 *
 *   import Database from "@tauri-apps/plugin-sql";
 *   const db = await TauriSqlAdapter.open("sqlite:stats.db");
 *
 * Reads and single writes go through tauri-plugin-sql. `transaction()` goes
 * through the app's own `db_transaction` Rust command (src-tauri/src/db.rs),
 * which pins one pooled connection for BEGIN IMMEDIATE … COMMIT and rolls
 * back on any error; the plugin itself has no transaction support.
 *
 * Connection settings: sqlx turns foreign keys on and leaves `synchronous`
 * at SQLite's default (FULL); WAL is set once here and persists in the file.
 */
export class TauriSqlAdapter implements DbAdapter {
  readonly maxVariables = 32766;

  constructor(
    private readonly db: Database,
    /** The connection string the database was loaded with, e.g. "sqlite:stats.db". */
    readonly url: string,
  ) {}

  static async open(url: string, load: (url: string) => Promise<Database>): Promise<TauriSqlAdapter> {
    const adapter = new TauriSqlAdapter(await load(url), url);
    await adapter.select("PRAGMA journal_mode = WAL");
    return adapter;
  }

  async execute(sql: string, params: readonly SqlValue[] = []): Promise<ExecResult> {
    const r = await this.db.execute(sql, params as unknown[]);
    return { changes: r.rowsAffected, lastInsertId: r.lastInsertId };
  }

  async select<T = Record<string, unknown>>(sql: string, params: readonly SqlValue[] = []): Promise<T[]> {
    return this.db.select<T[]>(sql, params as unknown[]);
  }

  async transaction(statements: readonly Stmt[]): Promise<ExecResult[]> {
    if (statements.length === 0) return [];
    return invoke<ExecResult[]>("db_transaction", {
      db: this.url,
      statements: statements.map((s) => ({ sql: s.sql, params: s.params ?? [] })),
    });
  }

  /** Consistent snapshot into the app's backups folder (keeps the newest 10). */
  backup(label: string): Promise<BackupInfo> {
    return invoke<BackupInfo>("db_backup", { db: this.url, label });
  }

  static listBackups(): Promise<BackupInfo[]> {
    return invoke<BackupInfo[]>("db_list_backups");
  }

  /**
   * Replaces the database file with a backup (after checking the backup's
   * integrity). This adapter is unusable afterwards: open a new one.
   */
  restore(backupPath: string): Promise<void> {
    return invoke("db_restore", { db: this.url, backupPath });
  }

  async close(): Promise<void> {
    await this.db.close();
  }
}

export interface BackupInfo {
  path: string;
  bytes: number;
  modifiedMs: number;
}
