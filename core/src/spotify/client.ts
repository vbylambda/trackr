/**
 * Anything that can hand out a Spotify access token. `TokenManager` (a local
 * sign-in) and `CloudTokenSource` (a token minted by the always-on server)
 * both fit.
 */
export interface AccessTokenSource {
  accessToken(): Promise<string>;
  /** Get a fresh token now (after a 401). */
  forceRefresh(): Promise<unknown>;
  isSignedIn(): Promise<boolean>;
}

/**
 * Minimal Spotify Web API client for the endpoints this app uses.
 *
 * Development Mode status (Spotify changelogs Feb/Mar/Jul 2026):
 * - Still available: GET /me/player/recently-played, /me/top/{type},
 *   /me/player/currently-playing, /tracks/{id}, /artists/{id}, /albums/{id}.
 * - The batch lookups GET /tracks?ids=, /artists?ids=, /albums?ids= were
 *   removed in February and restored in December 2026, but they are not used:
 *   they count one unit of quota per id, and quota is what stops enrichment,
 *   so 50 ids in one request spend it 50 times faster and save nothing.
 *   https://developer.spotify.com/documentation/web-api/concepts/rate-limits
 *   GET /albums/{id} is one item and lists the album's tracks, so enrichment
 *   uses that instead.
 * - Removed fields: track.popularity/available_markets/linked_from,
 *   album.popularity/label/album_group/available_markets,
 *   artist.popularity/followers. external_ids (ISRC) was restored in March.
 *   Nothing here reads the removed fields.
 * - Quota is per developer account (July 2026); exceeding it returns 429 with
 *   reason QUOTA_EXCEEDED. Rate limiting is a rolling window with Retry-After.
 */

export const SPOTIFY_API = "https://api.spotify.com/v1";

export interface SpotifyImage { url: string; width: number | null; height: number | null }
export interface SimplifiedArtist { id: string; name: string; uri: string }
export interface SimplifiedAlbum {
  id: string;
  name: string;
  album_type?: string;
  release_date?: string;
  images?: SpotifyImage[];
  artists?: SimplifiedArtist[];
}
export interface Track {
  id: string;
  uri: string;
  name: string;
  duration_ms: number;
  explicit?: boolean;
  album: SimplifiedAlbum;
  artists: SimplifiedArtist[];
  external_ids?: { isrc?: string };
  is_local?: boolean;
  type?: string;
}
export interface Artist {
  id: string;
  name: string;
  genres?: string[];
  images?: SpotifyImage[];
}
/** A track as listed inside an album: no album and no ISRC. */
export type AlbumTrack = Omit<Track, "album" | "external_ids">;
export interface Album extends SimplifiedAlbum {
  /** First page only (up to 50 tracks). */
  tracks?: { items: AlbumTrack[] };
}
export interface PlayHistory {
  track: Track;
  played_at: string;
  context: { type: string; uri: string } | null;
}
export interface RecentlyPlayedPage {
  items: PlayHistory[];
  cursors: { after: string; before: string } | null;
  next: string | null;
}

export class SpotifyApiError extends Error {
  constructor(message: string, readonly status: number, readonly reason?: string) {
    super(message);
  }
}
/** Thrown when Spotify asks us to back off for longer than the caller allows. */
export class RateLimitedError extends SpotifyApiError {
  constructor(readonly retryAfterMs: number, reason?: string) {
    super(`Rate limited by Spotify; retry after ${Math.ceil(retryAfterMs / 1000)} s`, 429, reason);
  }
}

export interface ClientOptions {
  fetch?: typeof fetch;
  /** Longest Retry-After the client will sleep through itself (default 30 s). */
  maxInlineWaitMs?: number;
  /** Retries for 5xx / network errors (default 3, exponential backoff). */
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SpotifyClient {
  private readonly f: typeof fetch;
  private readonly maxInlineWaitMs: number;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly tokens: AccessTokenSource, opts: ClientOptions = {}) {
    // Wrap the global: browsers (WebView2) throw "Illegal invocation" when
    // fetch is called as a method of another object, e.g. this.f(...).
    this.f = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.maxInlineWaitMs = opts.maxInlineWaitMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 3;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** GET a path under /v1. Returns null for 204 (e.g. nothing playing). */
  async get<T>(path: string, query?: Record<string, string | number | undefined>): Promise<T | null> {
    const qs = query
      ? "?" + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString()
      : "";
    const url = `${SPOTIFY_API}${path}${qs}`;
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.f(url, { headers: { Authorization: `Bearer ${await this.tokens.accessToken()}` } });
      } catch (e) {
        if (attempt < this.maxRetries) {
          await this.sleep(1000 * 2 ** attempt);
          continue;
        }
        throw e;
      }
      if (res.status === 204) return null;
      if (res.ok) return (await res.json()) as T;

      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string; reason?: string } };
      if (res.status === 401 && !refreshed) {
        refreshed = true;
        await this.tokens.forceRefresh();
        continue;
      }
      if (res.status === 429) {
        const retryAfterMs = Math.max(1, Number(res.headers.get("Retry-After") ?? "5")) * 1000;
        if (retryAfterMs <= this.maxInlineWaitMs && attempt < this.maxRetries) {
          await this.sleep(retryAfterMs);
          continue;
        }
        throw new RateLimitedError(retryAfterMs, body.error?.reason);
      }
      if (res.status >= 500 && attempt < this.maxRetries) {
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      throw new SpotifyApiError(`GET ${path} failed (${res.status}): ${body.error?.message ?? res.statusText}`, res.status, body.error?.reason);
    }
  }

  /** Up to the last 50 played tracks. Spotify keeps no deeper history here. */
  async recentlyPlayed(opts: { limit?: number; after?: number; before?: number } = {}): Promise<RecentlyPlayedPage> {
    return (await this.get<RecentlyPlayedPage>("/me/player/recently-played", {
      limit: opts.limit ?? 50,
      after: opts.after,
      before: opts.before,
    }))!;
  }

  track(id: string): Promise<Track | null> {
    return this.get<Track>(`/tracks/${encodeURIComponent(id)}`);
  }

  artist(id: string): Promise<Artist | null> {
    return this.get<Artist>(`/artists/${encodeURIComponent(id)}`);
  }

  album(id: string): Promise<Album | null> {
    return this.get<Album>(`/albums/${encodeURIComponent(id)}`);
  }

  /** Name and owner only. Private playlists need the playlist-read-private permission. */
  playlist(id: string): Promise<{ name: string; owner?: { display_name?: string | null } } | null> {
    return this.get(`/playlists/${encodeURIComponent(id)}`, { fields: "name,owner(display_name)" });
  }

  currentlyPlaying(): Promise<{ is_playing: boolean; progress_ms: number | null; item: Track | null } | null> {
    return this.get("/me/player/currently-playing");
  }

  topItems<T extends "tracks" | "artists">(type: T, timeRange: "short_term" | "medium_term" | "long_term" = "medium_term", limit = 50) {
    return this.get<{ items: (T extends "tracks" ? Track : Artist)[] }>(`/me/top/${type}`, { time_range: timeRange, limit });
  }
}

/** Picks the largest image and the smallest one that is still >= 160 px (list thumbnails on hi-DPI screens). */
export function pickImages(images: SpotifyImage[] | undefined): { large: string | null; small: string | null } {
  if (!images || images.length === 0) return { large: null, small: null };
  const sorted = [...images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const small = [...sorted].reverse().find((i) => (i.width ?? 0) >= 160) ?? sorted[0]!;
  return { large: sorted[0]!.url, small: small.url };
}
