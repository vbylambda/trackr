import { BUMP_DATA_REV, type DbAdapter } from "../db/adapter.js";
import { RateLimitedError, SpotifyApiError, type Album, type SpotifyClient } from "./client.js";
import type { Stmt } from "../db/adapter.js";
import { artistMetadataStatement, trackMetadataStatements } from "./metadata.js";

/**
 * Background metadata enrichment.
 *
 * Spotify's quota counts looked-up items, batched or not (see client.ts), and
 * a long export may hold 10–30k distinct tracks, so the aim is to need fewer
 * lookups:
 * - one track lookup brings the album's art, which is given at once to every
 *   other track with the same artist and album name (`shareAlbumStatement`);
 * - tracks with no art go first, most played first, so artwork costs about
 *   one lookup per album instead of one per track;
 * - the remaining details (length, credits) come from one album lookup when
 *   two or more of its tracks still need them. Album listings have no ISRC,
 *   so those tracks have none stored;
 * - tracks and artists take turns, so artist photos don't wait for every track;
 * - requests are spaced by `minIntervalMs`, widened after each long rate limit;
 * - a 429 pauses the queue for Retry-After, remembered across restarts, and
 *   the run resumes after it;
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

/** kv key: this album's track list has been asked for, so don't ask again. */
const albumKey = (albumId: string) => `enrich.album.${albumId}`;

/**
 * Points tracks without an album at the one found for another track with the
 * same artist and album name. They stay unenriched: this only gives them
 * artwork early, and their own lookup corrects the album if it differs
 * (another edition under the same name).
 */
function shareAlbumStatement(fromTrackKey: string): Stmt {
  return {
    sql: `UPDATE tracks SET album_id = src.album_id
            FROM (SELECT track_key, artist_name, album_name, album_id FROM tracks WHERE track_key = ?) AS src
           WHERE tracks.artist_name = src.artist_name COLLATE NOCASE AND tracks.album_name = src.album_name COLLATE NOCASE
             AND tracks.album_id IS NULL AND src.album_id IS NOT NULL`,
    params: [fromTrackKey],
  };
}
/** The same for the whole library: tracks filled in by a sync or another device bring art too. */
const SHARE_ALL_ALBUMS = `UPDATE tracks SET album_id = src.album_id
    FROM (SELECT lower(artist_name) AS artist, lower(album_name) AS album, MIN(album_id) AS album_id FROM tracks
           WHERE enriched_at IS NOT NULL AND album_id IS NOT NULL AND album_name IS NOT NULL
           GROUP BY 1, 2) AS src
   WHERE tracks.album_id IS NULL AND lower(tracks.artist_name) = src.artist AND lower(tracks.album_name) = src.album`;

/**
 * What the queue remembers between runs and app restarts (kv 'enrich.state'):
 * - holdUntil: Spotify's Retry-After. Development Mode answers a burst with
 *   waits of hours (seen: about 4 h after ~400 lookups in 5 minutes). Asking
 *   again early, for example after a restart, can only make that worse.
 * - intervalMs: the spacing in use. Each long rate limit doubles it (up to
 *   MAX_INTERVAL_MS); each clean run eases it back towards the configured one.
 * - lastError: why the last run stopped, if not a rate limit (offline, signed out).
 */
export interface EnrichmentState {
  holdUntil: number;
  intervalMs: number | null;
  lastError: string | null;
  rateLimits: number;
}
const STATE_KEY = "enrich.state";
export const MAX_INTERVAL_MS = 8000;
const EMPTY_STATE: EnrichmentState = { holdUntil: 0, intervalMs: null, lastError: null, rateLimits: 0 };

export async function readEnrichmentState(db: DbAdapter): Promise<EnrichmentState> {
  const [r] = await db.select<{ value: string }>("SELECT value FROM kv WHERE key = ?", [STATE_KEY]);
  if (!r) return { ...EMPTY_STATE };
  try {
    const v = JSON.parse(r.value) as Partial<EnrichmentState>;
    return {
      holdUntil: typeof v.holdUntil === "number" ? v.holdUntil : 0,
      intervalMs: typeof v.intervalMs === "number" ? v.intervalMs : null,
      lastError: typeof v.lastError === "string" ? v.lastError : null,
      rateLimits: typeof v.rateLimits === "number" ? v.rateLimits : 0,
    };
  } catch {
    return { ...EMPTY_STATE };
  }
}

export class EnrichmentQueue {
  private readonly minIntervalMs: number;
  private readonly batchSize: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private stopped = false;
  /** Spacing for this run: the configured one, or wider after rate limits. */
  private interval = 0;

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
    const state = await readEnrichmentState(this.db);
    this.interval = Math.max(this.minIntervalMs, state.intervalMs ?? 0);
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
        await this.sleep(this.interval);
        return;
      }
      try {
        await onOk(v);
        changed = true;
      } catch (e) {
        p.failed++;
        await onFail(false, String((e as Error).message));
      }
      await this.sleep(this.interval);
    };
    /** One revision bump per batch, so open screens re-query once for many new images. */
    const flush = async () => {
      if (!changed) return;
      changed = false;
      await this.db.execute(BUMP_DATA_REV.sql);
    };

    const trackBatch = async (): Promise<number> => {
      const batch = await this.db.select<{ track_key: string; spotify_id: string; album_id: string | null }>(
        `SELECT t.track_key, t.spotify_id, t.album_id FROM tracks t
          WHERE t.enriched_at IS NULL AND t.spotify_id IS NOT NULL AND t.enrich_attempts < ${MAX_ATTEMPTS}
          ORDER BY t.album_id IS NOT NULL, (SELECT COUNT(*) FROM plays p WHERE p.track_key = t.track_key) DESC
          LIMIT ?`,
        [Math.min(this.batchSize, maxRequests - requests)],
      );
      let n = 0;
      for (const row of batch) {
        if (this.stopped || requests >= maxRequests) break;
        n++;
        // An earlier lookup in this batch may have covered this track.
        const [cur] = await this.db.select<{ enriched_at: number | null; album_id: string | null }>(
          "SELECT enriched_at, album_id FROM tracks WHERE track_key = ?", [row.track_key],
        );
        if (!cur || cur.enriched_at !== null) continue;
        if (row.album_id === null && cur.album_id !== null) continue; // has art now: its details can wait
        if (cur.album_id !== null && (await this.albumWorthAsking(cur.album_id))) {
          const albumId = cur.album_id;
          await step(
            () => this.client.album(albumId),
            async (a) => void (p.tracksDone += await this.saveAlbum(albumId, a)),
            () => this.markAlbumAsked(albumId), // fall back to one lookup per track
          );
          continue; // tracks the album didn't list are picked up by a later batch
        }
        await step(
          () => this.client.track(row.spotify_id),
          async (t) => {
            // Stored under the id asked for: Spotify may answer with a
            // relinked copy, and this row would then be asked for forever.
            if (t) {
              await this.db.transaction([
                ...trackMetadataStatements({ ...t, id: row.spotify_id, uri: row.track_key }, this.now()),
                shareAlbumStatement(row.track_key),
              ]);
            }
            else await this.markTrack(row.track_key, true, "empty response");
            p.tracksDone++;
          },
          (permanent, msg) => this.markTrack(row.track_key, permanent, msg),
        );
      }
      return n;
    };
    const artistBatch = async (): Promise<number> => {
      const batch = await this.db.select<{ artist_id: string }>(
        `SELECT a.artist_id FROM artists a
          WHERE a.enriched_at IS NULL AND a.enrich_attempts < ${MAX_ATTEMPTS}
          ORDER BY (SELECT COUNT(*) FROM track_artists ta JOIN plays p ON p.track_key = ta.track_key
                     WHERE ta.artist_id = a.artist_id) DESC
          LIMIT ?`,
        [Math.min(this.batchSize, maxRequests - requests)],
      );
      let n = 0;
      for (const row of batch) {
        if (this.stopped || requests >= maxRequests) break;
        n++;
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
      return n;
    };

    try {
      const holdMs = (await this.holdUntil()) - this.now();
      if (holdMs > 0) throw new RateLimitedError(holdMs); // Spotify's wait outlives an app restart
      changed = (await this.db.execute(SHARE_ALL_ALBUMS)).changes > 0;
      await flush();
      // Tracks and artists take turns, a batch each. Artist ids are only known
      // once one of the artist's tracks has been looked up, and the most-played
      // tracks go first, so the most-played artists get their photos within
      // minutes instead of after every track in the library.
      while (!this.stopped && requests < maxRequests) {
        let did = await trackBatch();
        await flush();
        onProgress?.({ ...p });
        if (!this.stopped && requests < maxRequests) {
          did += await artistBatch();
          await flush();
          onProgress?.({ ...p });
        }
        if (did === 0) break;
      }
      if (requests > 0) {
        // A clean run: ease the spacing back towards the configured one.
        const eased = Math.round(this.interval * 0.85);
        await this.setState({ lastError: null, intervalMs: eased <= this.minIntervalMs ? null : eased });
      }
    } catch (e) {
      await flush();
      if (e instanceof RateLimitedError) {
        p.pausedForMs = e.retryAfterMs;
        if (requests > 0) await this.onRateLimited(e);
      } else {
        p.stoppedBy = e instanceof Error ? e.message : String(e);
        await this.setState({ lastError: p.stoppedBy });
      }
    }
    const rem = await this.remaining();
    p.remainingTracks = rem.tracks;
    p.remainingArtists = rem.artists;
    onProgress?.({ ...p });
    return p;
  }

  /** One album lookup beats track lookups once two of its tracks are waiting. */
  private async albumWorthAsking(albumId: string): Promise<boolean> {
    const [r] = await this.db.select<{ n: number; asked: number }>(
      `SELECT COUNT(*) AS n, EXISTS (SELECT 1 FROM kv WHERE key = ?) AS asked FROM tracks
        WHERE album_id = ? AND enriched_at IS NULL AND spotify_id IS NOT NULL AND enrich_attempts < ${MAX_ATTEMPTS}`,
      [albumKey(albumId), albumId],
    );
    return r!.n >= 2 && !r!.asked;
  }

  private albumAskedStatement(albumId: string): Stmt {
    return { sql: "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", params: [albumKey(albumId), String(this.now())] };
  }

  private async markAlbumAsked(albumId: string): Promise<void> {
    await this.db.transaction([this.albumAskedStatement(albumId)]);
  }

  /** Fills in the library's waiting tracks from an album's track list. Returns how many. */
  private async saveAlbum(albumId: string, a: Album | null): Promise<number> {
    const listed = new Map((a?.tracks?.items ?? []).filter((t) => t?.id).map((t) => [t.id, t]));
    const waiting = await this.db.select<{ track_key: string; spotify_id: string }>(
      "SELECT track_key, spotify_id FROM tracks WHERE album_id = ? AND enriched_at IS NULL AND spotify_id IS NOT NULL",
      [albumId],
    );
    const stmts: Stmt[] = [];
    let found = 0;
    for (const w of waiting) {
      const t = listed.get(w.spotify_id);
      if (!a || !t) continue;
      stmts.push(...trackMetadataStatements({ ...t, uri: w.track_key, album: a }, this.now()));
      found++;
    }
    await this.db.transaction([...stmts, this.albumAskedStatement(albumId)]);
    return found;
  }

  private async holdUntil(): Promise<number> {
    return (await readEnrichmentState(this.db)).holdUntil;
  }

  private async setState(patch: Partial<EnrichmentState>): Promise<void> {
    const next = { ...(await readEnrichmentState(this.db)), ...patch };
    // kv only: no data revision bump, so open screens don't re-query for this.
    await this.db.execute(
      "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE kv.value IS NOT excluded.value",
      [STATE_KEY, JSON.stringify(next)],
    );
  }

  private async onRateLimited(e: RateLimitedError): Promise<void> {
    const s = await readEnrichmentState(this.db);
    await this.setState({
      holdUntil: this.now() + e.retryAfterMs,
      intervalMs: Math.min(MAX_INTERVAL_MS, Math.max(1000, this.interval * 2)),
      rateLimits: s.rateLimits + 1,
      lastError: null,
    });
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
