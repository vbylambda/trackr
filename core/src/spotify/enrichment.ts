import { BUMP_DATA_REV, type DbAdapter } from "../db/adapter.js";
import { RateLimitedError, SpotifyApiError, type SpotifyClient } from "./client.js";
import { artistMetadataStatement, trackMetadataStatements } from "./metadata.js";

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
 * - failures are retried up to 3 times; 404/400 marks the item done-with-error;
 * - an error that is not about the item (offline, no token, 401/403, the
 *   server can't mint a token) stops the run without counting against any
 *   item, so a run while offline can't use up every item's attempts;
 * - the data revision is bumped once per batch, not per item, so open
 *   screens refresh every ~25 s while artwork arrives instead of twice a second.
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
  /** Set if the run stopped on an error that isn't about one item (offline, signed out). */
  stoppedBy: string | null;
}

/** Errors that say something about this one item, not about the connection or sign-in. */
function isItemError(e: unknown): boolean {
  return e instanceof SpotifyApiError && !(e instanceof RateLimitedError) && e.status !== 401 && e.status !== 403;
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
    const p: EnrichmentProgress = { tracksDone: 0, artistsDone: 0, failed: 0, remainingTracks: 0, remainingArtists: 0, pausedForMs: null, stoppedBy: null };
    let requests = 0;
    let changed = false;

    const step = async <T>(call: () => Promise<T>, onOk: (v: T) => Promise<void>, onFail: (permanent: boolean, msg: string) => Promise<void>) => {
      requests++;
      let v: T;
      try {
        v = await call();
      } catch (e) {
        if (!isItemError(e)) throw e; // rate limit, offline, signed out: stop, count nothing
        const permanent = (e as SpotifyApiError).status === 404 || (e as SpotifyApiError).status === 400;
        p.failed++;
        await onFail(permanent, String((e as Error).message));
        await this.sleep(this.minIntervalMs);
        return;
      }
      try {
        await onOk(v);
        changed = true;
      } catch (e) {
        p.failed++;
        await onFail(false, String((e as Error).message));
      }
      await this.sleep(this.minIntervalMs);
    };
    /** One revision bump per batch, so open screens re-query once for many new images. */
    const flush = async () => {
      if (!changed) return;
      changed = false;
      await this.db.execute(BUMP_DATA_REV.sql);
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
              if (t) await this.db.transaction(trackMetadataStatements(t, this.now()));
              else await this.markTrack(row.track_key, true, "empty response");
              p.tracksDone++;
            },
            (permanent, msg) => this.markTrack(row.track_key, permanent, msg),
          );
        }
        await flush();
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
              if (a) await this.db.transaction([artistMetadataStatement(a, this.now())]);
              else await this.markArtist(row.artist_id, true, "empty response");
              p.artistsDone++;
            },
            (permanent, msg) => this.markArtist(row.artist_id, permanent, msg),
          );
        }
        await flush();
        onProgress?.({ ...p });
      }
    } catch (e) {
      await flush();
      if (e instanceof RateLimitedError) p.pausedForMs = e.retryAfterMs;
      else p.stoppedBy = e instanceof Error ? e.message : String(e);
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

export interface EnrichmentRunnerOptions {
  /** Checked before each run (the Settings switch). */
  enabled?: () => boolean;
  /** Requests per run; the runner starts another run straight away while work remains. */
  requestsPerRun?: number;
  /** After a run stopped on an error (offline, signed out), wait this long before trying again. */
  retryAfterErrorMs?: number;
  /** Called after each batch that may have changed data. */
  onBatch?: () => void;
  onError?: (e: unknown) => void;
  setTimeout?: (f: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
  now?: () => number;
}

/**
 * Keeps enrichment going in the background: `kick()` after start-up and
 * after each sync. Only one run at a time; a long Spotify rate limit or an
 * error (offline, no sign-in) holds further runs until it has passed.
 */
export class EnrichmentRunner {
  private running: Promise<void> | null = null;
  private holdUntil = 0;
  private timer: unknown = null;
  private stopped = false;
  private queue: EnrichmentQueue | null = null;
  private readonly o: Required<Omit<EnrichmentRunnerOptions, "onBatch" | "onError">> & Pick<EnrichmentRunnerOptions, "onBatch" | "onError">;

  constructor(private readonly makeQueue: () => EnrichmentQueue, opts: EnrichmentRunnerOptions = {}) {
    this.o = {
      enabled: opts.enabled ?? (() => true),
      requestsPerRun: opts.requestsPerRun ?? 200,
      retryAfterErrorMs: opts.retryAfterErrorMs ?? 10 * 60_000,
      onBatch: opts.onBatch,
      onError: opts.onError,
      setTimeout: opts.setTimeout ?? ((f, ms) => setTimeout(f, ms)),
      clearTimeout: opts.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)),
      now: opts.now ?? Date.now,
    };
  }

  /** Starts a run unless one is running, enrichment is off, or a back-off is in force. */
  kick(): Promise<void> {
    this.stopped = false;
    if (this.running) return this.running;
    if (!this.o.enabled() || this.o.now() < this.holdUntil) return Promise.resolve();
    this.running = this.loop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  stop(): void {
    this.stopped = true;
    this.queue?.stop();
    if (this.timer !== null) this.o.clearTimeout(this.timer);
    this.timer = null;
  }

  private hold(ms: number) {
    this.holdUntil = this.o.now() + ms;
    if (this.timer !== null) this.o.clearTimeout(this.timer);
    this.timer = this.o.setTimeout(() => {
      this.timer = null;
      void this.kick();
    }, ms + 1000);
  }

  private async loop(): Promise<void> {
    while (!this.stopped && this.o.enabled()) {
      this.queue = this.makeQueue();
      let p: EnrichmentProgress;
      try {
        p = await this.queue.run(this.o.requestsPerRun, () => this.o.onBatch?.());
      } catch (e) {
        // Database errors and the like: report, back off.
        this.o.onError?.(e);
        this.hold(this.o.retryAfterErrorMs);
        return;
      }
      if (p.pausedForMs !== null) return this.hold(p.pausedForMs);
      if (p.stoppedBy !== null) {
        this.o.onError?.(new Error(`Artwork lookup stopped: ${p.stoppedBy}`));
        return this.hold(this.o.retryAfterErrorMs);
      }
      const done = p.tracksDone + p.artistsDone + p.failed;
      if (done === 0 || p.remainingTracks + p.remainingArtists === 0) return;
    }
  }
}
