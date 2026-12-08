import type { DbAdapter } from "../db/adapter.js";
import { RateLimitedError, SpotifyApiError, type SpotifyClient } from "./client.js";
import { upsertArtistMetadata, upsertTrackMetadata } from "./metadata.js";

/**
 * Background metadata enrichment.
 *
 * Since Feb 2026, Development Mode has no batch lookups, so this costs one
 * request per unknown track and one per unknown artist. Album art comes free
 * with each track response (no album calls). A long export may hold 10–30k
 * distinct tracks, i.e. hours of requests at a polite pace, so:
 * - most-played tracks go first, so top lists get artwork early;
 * - requests are spaced by `minIntervalMs`;
 * - a 429 pauses the queue for Retry-After and the run resumes later;
 * - failures are retried up to 3 times; 404/400 marks the item done-with-error.
 * Progress is entirely in the DB, so stopping and restarting loses nothing.
 */
export interface EnrichmentOptions {
  minIntervalMs?: number;
  batchSize?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface EnrichmentProgress {
  tracksDone: number;
  artistsDone: number;
  failed: number;
  remainingTracks: number;
  remainingArtists: number;
  /** Set if the run stopped because of a long rate-limit wait. */
  pausedForMs: number | null;
}

const MAX_ATTEMPTS = 3;
const PERMANENT = 99;

export class EnrichmentQueue {
  private readonly minIntervalMs: number;
  private readonly batchSize: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private stopped = false;

  constructor(private readonly db: DbAdapter, private readonly client: SpotifyClient, opts: EnrichmentOptions = {}) {
    this.minIntervalMs = opts.minIntervalMs ?? 500;
    this.batchSize = opts.batchSize ?? 50;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? Date.now;
  }

  stop(): void {
    this.stopped = true;
  }

  async remaining(): Promise<{ tracks: number; artists: number }> {
    const [t] = await this.db.select<{ n: number }>(
      `SELECT COUNT(*) AS n FROM tracks WHERE enriched_at IS NULL AND spotify_id IS NOT NULL AND enrich_attempts < ${MAX_ATTEMPTS}`,
    );
    const [a] = await this.db.select<{ n: number }>(
      `SELECT COUNT(*) AS n FROM artists WHERE enriched_at IS NULL AND enrich_attempts < ${MAX_ATTEMPTS}`,
    );
    return { tracks: t!.n, artists: a!.n };
  }

  /**
   * Works until the queue is empty, `stop()` is called, `maxRequests` is
   * reached, or Spotify asks for a long back-off.
   */
  async run(maxRequests = Infinity, onProgress?: (p: EnrichmentProgress) => void): Promise<EnrichmentProgress> {
    this.stopped = false;
    const p: EnrichmentProgress = { tracksDone: 0, artistsDone: 0, failed: 0, remainingTracks: 0, remainingArtists: 0, pausedForMs: null };
    let requests = 0;

    const step = async <T>(call: () => Promise<T>, onOk: (v: T) => Promise<void>, onFail: (permanent: boolean, msg: string) => Promise<void>) => {
      requests++;
      try {
        await onOk(await call());
      } catch (e) {
        if (e instanceof RateLimitedError) throw e;
        const permanent = e instanceof SpotifyApiError && (e.status === 404 || e.status === 400);
        p.failed++;
        await onFail(permanent, String((e as Error).message));
      }
      await this.sleep(this.minIntervalMs);
    };

    try {
      // Tracks first (they also reveal artist ids), most played first.
      while (!this.stopped && requests < maxRequests) {
        const batch = await this.db.select<{ track_key: string; spotify_id: string }>(
          `SELECT t.track_key, t.spotify_id FROM tracks t
            WHERE t.enriched_at IS NULL AND t.spotify_id IS NOT NULL AND t.enrich_attempts < ${MAX_ATTEMPTS}
            ORDER BY (SELECT COUNT(*) FROM plays p WHERE p.track_key = t.track_key) DESC
            LIMIT ?`,
          [Math.min(this.batchSize, maxRequests - requests)],
        );
        if (batch.length === 0) break;
        for (const row of batch) {
          if (this.stopped || requests >= maxRequests) break;
          await step(
            () => this.client.track(row.spotify_id),
            async (t) => {
              if (t) await upsertTrackMetadata(this.db, t, this.now());
              else await this.markTrack(row.track_key, true, "empty response");
              p.tracksDone++;
            },
            (permanent, msg) => this.markTrack(row.track_key, permanent, msg),
          );
        }
        onProgress?.({ ...p });
      }

      while (!this.stopped && requests < maxRequests) {
        const batch = await this.db.select<{ artist_id: string }>(
          `SELECT a.artist_id FROM artists a
            WHERE a.enriched_at IS NULL AND a.enrich_attempts < ${MAX_ATTEMPTS}
            ORDER BY (SELECT COUNT(*) FROM track_artists ta JOIN plays p ON p.track_key = ta.track_key
                       WHERE ta.artist_id = a.artist_id) DESC
            LIMIT ?`,
          [Math.min(this.batchSize, maxRequests - requests)],
        );
        if (batch.length === 0) break;
        for (const row of batch) {
          if (this.stopped || requests >= maxRequests) break;
          await step(
            () => this.client.artist(row.artist_id),
            async (a) => {
              if (a) await upsertArtistMetadata(this.db, a, this.now());
              else await this.markArtist(row.artist_id, true, "empty response");
              p.artistsDone++;
            },
            (permanent, msg) => this.markArtist(row.artist_id, permanent, msg),
          );
        }
        onProgress?.({ ...p });
      }
    } catch (e) {
      if (!(e instanceof RateLimitedError)) throw e;
      p.pausedForMs = e.retryAfterMs;
    }
    const rem = await this.remaining();
    p.remainingTracks = rem.tracks;
    p.remainingArtists = rem.artists;
    onProgress?.({ ...p });
    return p;
  }

  private async markTrack(key: string, permanent: boolean, msg: string) {
    await this.db.execute(
      `UPDATE tracks SET enrich_attempts = ${permanent ? PERMANENT : "enrich_attempts + 1"}, enrich_error = ? WHERE track_key = ?`,
      [msg, key],
    );
  }

  private async markArtist(id: string, permanent: boolean, msg: string) {
    await this.db.execute(
      `UPDATE artists SET enrich_attempts = ${permanent ? PERMANENT : "enrich_attempts + 1"}, enrich_error = ? WHERE artist_id = ?`,
      [msg, id],
    );
  }
}
