/**
 * The slice of Cloudflare's D1 binding this Worker uses. Declared here so
 * the logic runs unchanged against the node:sqlite shim in the tests; the
 * real `env.DB` satisfies it structurally.
 */
export interface D1Meta {
  changes: number;
  last_row_id: number;
}
export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1Meta;
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  /** Runs the statements in one transaction; counts as one query. */
  batch(statements: D1PreparedStatement[]): Promise<D1Result[]>;
}
