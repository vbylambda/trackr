import type { Stmt } from "../db/adapter.js";

/**
 * Better lengths for live plays.
 *
 * Spotify's recently-played list says when a play ended but not how long it
 * lasted, so a live play is stored with the track's full length. But a play
 * can't have started before the previous one ended. When the time since the
 * previous play's end is shorter than the track, the track was cut short,
 * and that time is the better estimate.
 *
 * Checked on a real library (12k plays of 2026, whose true lengths are known
 * from the export): total minutes were 12% too high with full lengths and 4%
 * too high with this rule. What is left is tracks cut short before a pause,
 * which nothing in Spotify's list reveals.
 *
 * - Spotify lists only plays of 30 seconds or more, so no estimate goes
 *   below that (or below the track's length, if shorter). A live play
 *   therefore never drops out of the default count because of this.
 * - Lengths are only ever shortened, and this must run BEFORE stream edits
 *   are applied, so deleting a play by hand never changes its neighbour.
 * - Plays whose length was set by hand, and the results of other hand
 *   edits, are left alone.
 * - The play stays flagged as an estimate and an export still replaces it.
 *
 * Static and idempotent: it writes nothing when there is nothing to
 * shorten. It looks at every live play still held, each through the
 * plays_ts index, which also corrects plays stored by older versions.
 */
export const MIN_LISTED_PLAY_MS = 30_000;

const CORRECTED = `MIN(d.duration_ms, MAX(${MIN_LISTED_PLAY_MS},
  CASE WHEN EXISTS (SELECT 1 FROM plays s WHERE s.ts = plays.ts AND s.track_key < plays.track_key) THEN 0
       ELSE plays.ts - coalesce((SELECT MAX(b.ts) FROM plays b WHERE b.ts < plays.ts), 0) END))`;

export const SHORTEN_LIVE_PLAYS: Stmt = {
  sql: `UPDATE plays SET ms_played = c.ms
          FROM (SELECT play_id, ${CORRECTED} AS ms
                  FROM plays JOIN tracks d ON d.track_key = plays.track_key
                 WHERE plays.source = 'api' AND plays.ms_estimated = 1 AND d.duration_ms > 0
                   AND NOT EXISTS (SELECT 1 FROM play_edits e WHERE e.kind = 'edit' AND e.new_track_key = plays.track_key AND e.new_ts = plays.ts AND e.source = plays.source)) c
         WHERE plays.play_id = c.play_id AND c.ms < plays.ms_played`,
};
