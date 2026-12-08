import { AuthError } from "./auth.js";
import { pickImages, RateLimitedError, SpotifyApiError, type AccessTokenSource, type SpotifyClient, type Track } from "./client.js";

export type NowPlayingState = "playing" | "paused" | "idle" | "signed-out" | "offline";

export interface NowPlaying {
  state: NowPlayingState;
  trackKey: string | null;
  name: string | null;
  artistName: string | null;
  albumName: string | null;
  imageUrl: string | null;
  progressMs: number | null;
  durationMs: number | null;
  /** Epoch ms when Spotify answered; progress can be extrapolated from it while playing. */
  fetchedAt: number;
}

export interface NowPlayingOptions {
  /** Poll interval while the window is visible (default 5 s). */
  visibleMs?: number;
  /** Poll interval while hidden / in the tray (default 60 s). */
  hiddenMs?: number;
  /**
   * Poll interval while visible but nothing is playing or playback is
   * paused (default 15 s, never shorter than visibleMs or longer than
   * hiddenMs). Playing is still picked up within this time.
   */
  idleMs?: number;
  /** Called when a different track starts; the app uses it to sync recent plays early. */
  onTrackChange?: (now: NowPlaying, previous: NowPlaying | null) => void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
  now?: () => number;
}

const empty = (state: NowPlayingState, at: number): NowPlaying => ({
  state, trackKey: null, name: null, artistName: null, albumName: null, imageUrl: null, progressMs: null, durationMs: null, fetchedAt: at,
});

/**
 * Polls GET /me/player/currently-playing and pushes changes to subscribers.
 * Read-only: nothing is written to the database (plays arrive through the
 * recently-played sync, which has the authoritative timestamps).
 * Backs off to the Retry-After on 429 and to the hidden interval when
 * offline or signed out.
 */
export class NowPlayingPoller {
  private listeners = new Set<(n: NowPlaying) => void>();
  private last: NowPlaying | null = null;
  private timer: unknown = null;
  private running = false;
  private visible = true;
  private readonly visibleMs: number;
  private readonly hiddenMs: number;
  private readonly idleMs: number;
  /** Since when every answer has been "not playing" (null = unknown or playing). */
  private quietSince: number | null = null;
  private readonly st: (fn: () => void, ms: number) => unknown;
  private readonly ct: (h: unknown) => void;
  private readonly now: () => number;

  constructor(private readonly client: SpotifyClient, private readonly tokens: AccessTokenSource, private readonly opts: NowPlayingOptions = {}) {
    this.visibleMs = opts.visibleMs ?? 5_000;
    this.hiddenMs = opts.hiddenMs ?? 60_000;
    this.idleMs = Math.min(this.hiddenMs, Math.max(this.visibleMs, opts.idleMs ?? 15_000));
    this.st = opts.setTimeout ?? ((f, ms) => setTimeout(f, ms));
    this.ct = opts.clearTimeout ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.now = opts.now ?? Date.now;
  }

  /** Latest value, or null before the first answer. */
  current(): NowPlaying | null {
    return this.last;
  }

  /** Calls `cb` now with the latest value (if any) and on every change. */
  subscribe(cb: (n: NowPlaying) => void): () => void {
    this.listeners.add(cb);
    if (this.last) cb(this.last);
    if (!this.running) this.start();
    return () => {
      this.listeners.delete(cb);
      if (this.listeners.size === 0) this.stop();
    };
  }

  /** Tell the poller whether the window is visible (document.visibilityState / tray). */
  setVisible(visible: boolean): void {
    const wasHidden = !this.visible;
    this.visible = visible;
    if (visible && wasHidden && this.running) this.refreshNow();
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.refreshNow();
  }

  /**
   * When this poller has seen nothing playing on the account (on any device)
   * in every answer since, or null when it doesn't know: not running, an
   * error, or something is playing. The app uses it to skip asking the sync
   * server for an early Spotify poll when nothing can have been played.
   */
  idleSince(): number | null {
    return this.running ? this.quietSince : null;
  }

  stop(): void {
    this.running = false;
    this.quietSince = null;
    if (this.timer !== null) this.ct(this.timer);
    this.timer = null;
  }

  /** Poll immediately (e.g. after sign-in). */
  refreshNow(): void {
    if (this.timer !== null) this.ct(this.timer);
    this.timer = null;
    void this.tick();
  }

  /** One poll; exposed for tests. Returns the value it published. */
  async tick(): Promise<NowPlaying> {
    let next: NowPlaying;
    let delay = this.visible ? this.visibleMs : this.hiddenMs;
    const at = this.now();
    let answered = true;
    try {
      if (!(await this.tokens.isSignedIn())) {
        next = empty("signed-out", at);
        delay = this.hiddenMs;
      } else {
        const r = await this.client.currentlyPlaying();
        const item = r?.item as Track | null | undefined;
        if (!r || !item || (item.type && item.type !== "track")) next = empty("idle", at);
        else {
          next = {
            state: r.is_playing ? "playing" : "paused",
            trackKey: item.uri ?? null,
            name: item.name ?? null,
            artistName: item.artists?.map((a) => a.name).join(", ") || null,
            albumName: item.album?.name ?? null,
            imageUrl: pickImages(item.album?.images).large,
            progressMs: r.progress_ms ?? null,
            durationMs: item.duration_ms ?? null,
            fetchedAt: at,
          };
        }
      }
    } catch (e) {
      if (e instanceof AuthError && (e.code === "not_signed_in" || e.code === "invalid_grant")) {
        next = empty("signed-out", at);
        delay = this.hiddenMs;
      } else if (e instanceof RateLimitedError) {
        answered = false;
        next = this.last ?? empty("idle", at);
        delay = Math.max(delay, e.retryAfterMs);
      } else if (e instanceof SpotifyApiError) {
        answered = false;
        next = this.last ?? empty("idle", at);
        delay = this.hiddenMs;
      } else {
        // fetch() rejects with a TypeError when there is no network.
        next = empty("offline", at);
        delay = this.hiddenMs;
      }
    }
    // Nothing playing (or paused): poll less often while visible.
    if ((next.state === "idle" || next.state === "paused") && delay < this.idleMs) delay = this.idleMs;
    // Episodes and ads also read as idle; they never become track plays.
    // An error keeps the last state but proves nothing, so it resets this.
    this.quietSince = answered && (next.state === "idle" || next.state === "paused") ? (this.quietSince ?? at) : null;
    this.publish(next);
    if (this.running) this.timer = this.st(() => void this.tick(), delay);
    return next;
  }

  private publish(next: NowPlaying): void {
    const prev = this.last;
    this.last = next;
    if (next.trackKey && prev?.trackKey !== next.trackKey) this.opts.onTrackChange?.(next, prev);
    for (const l of this.listeners) l(next);
  }
}
