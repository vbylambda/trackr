import type { DbAdapter, Stmt } from "../db/adapter.js";

/**
 * Cross-source dedup (export vs API).
 *
 * Export-vs-export duplicates are exact: the same play has the same `ts`
 * and track in every export, so UNIQUE(track_key, ts, source) handles them.
 *
 * Export-vs-API needs a tolerance. The export's `ts` is documented as the
 * time playback stopped; the API's `played_at` is not precisely documented,
 * so an API play is treated as the same play if its timestamp is within
 * `toleranceMs` of either the export play's end (ts) or its start
 * (ts - ms_played). Export data wins because it has real ms_played, skip and
 * platform data.
 */
export const DEFAULT_DEDUP_TOLERANCE_MS = 15_000;

/** SQL predicate: export row `e` matches an API timestamp expression `apiTs`. */
export function exportMatchesApi(e: string, apiTs: string): string {
  return `(${e}.ts BETWEEN ${apiTs} - ? AND ${apiTs} + ?
        OR (${e}.ts - ${e}.ms_played) BETWEEN ${apiTs} - ? AND ${apiTs} + ?)`;
}

/** Statement deleting API plays that an export play now covers. Idempotent. */
export function removeApiPlaysCoveredByExportStmt(toleranceMs = DEFAULT_DEDUP_TOLERANCE_MS, sinceTs?: number): Stmt {
  const t = toleranceMs;
  return {
    sql: `DELETE FROM plays
      WHERE source = 'api'
        ${sinceTs !== undefined ? "AND ts >= ?" : ""}
        AND EXISTS (
          SELECT 1 FROM plays e
           WHERE e.source = 'export'
             AND e.track_key = plays.track_key
             AND ${exportMatchesApi("e", "plays.ts")}
        )`,
    params: [...(sinceTs !== undefined ? [sinceTs] : []), t, t, t, t],
  };
}

export async function removeApiPlaysCoveredByExport(db: DbAdapter, toleranceMs = DEFAULT_DEDUP_TOLERANCE_MS, sinceTs?: number): Promise<number> {
  const [r] = await db.transaction([removeApiPlaysCoveredByExportStmt(toleranceMs, sinceTs)]);
  return r!.changes;
}
