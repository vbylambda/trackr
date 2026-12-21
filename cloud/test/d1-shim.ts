// node:sqlite stand-in for the D1 binding, close enough to run app.ts in tests.
// Like D1, batch() is one transaction and statements see the same database.
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { D1Database, D1PreparedStatement, D1Result } from "../src/d1.js";

const ALL_MIGRATIONS = readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort();

export class ShimD1 implements D1Database {
  readonly raw: DatabaseSync;
  /** Counts top-level queries (a batch is one), like D1's per-invocation limit. */
  queries = 0;
  constructor(migrations = ALL_MIGRATIONS) {
    this.raw = new DatabaseSync(":memory:");
    for (const m of migrations) this.raw.exec(readFileSync(new URL(`../migrations/${m}`, import.meta.url), "utf8"));
  }
  prepare(sql: string): D1PreparedStatement {
    return new ShimStmt(this, sql, []);
  }
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    this.queries++;
    this.raw.exec("BEGIN");
    try {
      const out = statements.map((s) => (s as ShimStmt).exec());
      this.raw.exec("COMMIT");
      return out;
    } catch (e) {
      this.raw.exec("ROLLBACK");
      throw e;
    }
  }
}

class ShimStmt implements D1PreparedStatement {
  constructor(private readonly db: ShimD1, private readonly sql: string, private readonly params: unknown[]) {}
  bind(...values: unknown[]): D1PreparedStatement {
    return new ShimStmt(this.db, this.sql, values);
  }
  exec(): D1Result {
    const st = this.db.raw.prepare(this.sql);
    const p = this.params.map((v) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v)) as never[];
    if (st.columns().length > 0) {
      return { results: st.all(...p) as Record<string, unknown>[], success: true, meta: { changes: 0, last_row_id: 0 } };
    }
    const r = st.run(...p);
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async first<T>(): Promise<T | null> {
    this.db.queries++;
    return ((this.exec().results[0] as T) ?? null);
  }
  async all<T>(): Promise<D1Result<T>> {
    this.db.queries++;
    return this.exec() as unknown as D1Result<T>;
  }
  async run(): Promise<D1Result> {
    this.db.queries++;
    return this.exec();
  }
}
