import { handleRequest, handleScheduled, type Deps, type Env } from "../src/app.js";
import type { PlayHistory, Track } from "../../core/src/spotify/client.js";
import { ShimD1 } from "./d1-shim.js";

export const API_TOKEN = "test-api-token-123";
export const ORIGIN = "https://sync.example.workers.dev";

export function track(id: string, name = `Song ${id}`, artist = { id: `ar_${id}`, name: `Artist ${id}` }, durationMs = 180_000): Track {
  const a = { ...artist, uri: `spotify:artist:${artist.id}` };
  return {
    id,
    uri: `spotify:track:${id}`,
    name,
    duration_ms: durationMs,
    explicit: false,
    type: "track",
    album: { id: `alb_${id}`, name: `Album ${id}`, album_type: "album", release_date: "2024-01-01", images: [{ url: `https://i/${id}`, width: 640, height: 640 }], artists: [a] },
    artists: [a],
    external_ids: { isrc: `ISRC${id}` },
    // Fields the server should drop:
    ...({ available_markets: ["GB", "US"], popularity: 50 } as object),
  };
}

/** A fake Spotify: accounts (code exchange + rotating refresh) and recently-played. */
export class FakeSpotify {
  /** Newest first, as Spotify returns it. */
  recent: PlayHistory[] = [];
  validRefresh = new Set<string>();
  validAccess = new Set<string>();
  refreshCalls = 0;
  recentCalls = 0;
  private n = 0;
  /** Delay (ms) inside the refresh call, to provoke races. */
  refreshDelayMs = 0;
  /** Spotify user id returned by /v1/me for tokens issued from now on. */
  userId = "alex";
  private tokenUser = new Map<string, string>();
  /** Make recently-played fail with this status. */
  failRecent: number | null = null;
  /** Emails "sent" through the fake Resend. */
  emails: { to: string[]; from: string; subject: string; text: string; html: string }[] = [];
  resendStatus = 200;

  play(t: Track, at: number) {
    this.recent.unshift({ track: t, played_at: new Date(at).toISOString(), context: { type: "playlist", uri: "spotify:playlist:x" } });
  }

  private issue() {
    this.n++;
    const at = `AT${this.n}`;
    const rt = `RT${this.n}`;
    this.validAccess.add(at);
    this.tokenUser.set(at, this.userId);
    this.validRefresh.add(rt);
    return { access_token: at, refresh_token: rt, expires_in: 3600, scope: "user-read-recently-played", token_type: "Bearer" };
  }

  async handle(url: URL, init?: RequestInit): Promise<Response> {
    const j = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.hostname === "accounts.spotify.com" && url.pathname === "/api/token") {
      const p = new URLSearchParams(String(init?.body ?? ""));
      if (p.get("grant_type") === "authorization_code") {
        if (p.get("code") !== "good-code" || !p.get("code_verifier")) return j(400, { error: "invalid_grant", error_description: "bad code" });
        return j(200, this.issue());
      }
      this.refreshCalls++;
      const rt = p.get("refresh_token")!;
      if (this.refreshDelayMs) await new Promise((r) => setTimeout(r, this.refreshDelayMs));
      if (!this.validRefresh.has(rt)) return j(400, { error: "invalid_grant", error_description: "Refresh token revoked" });
      this.validRefresh.delete(rt); // rotation: the old one dies
      return j(200, this.issue());
    }
    if (url.hostname === "api.resend.com" && url.pathname === "/emails") {
      if ((init?.headers as Record<string, string>)?.Authorization !== "Bearer re_test") return j(401, { name: "validation_error", message: "API key is invalid" });
      if (this.resendStatus !== 200) return j(this.resendStatus, { message: "temporarily unavailable" });
      this.emails.push(JSON.parse(String(init?.body)));
      return j(200, { id: `email_${this.emails.length}` });
    }
    if (url.hostname === "api.spotify.com" && url.pathname === "/v1/me") {
      const at = (init?.headers as Record<string, string>)?.Authorization?.replace("Bearer ", "");
      if (!at || !this.validAccess.has(at)) return j(401, { error: { status: 401, message: "expired" } });
      return j(200, { id: this.tokenUser.get(at), display_name: "Alex" });
    }
    if (url.hostname === "api.spotify.com" && url.pathname === "/v1/me/player/recently-played") {
      this.recentCalls++;
      if (this.failRecent) return j(this.failRecent, { error: { status: this.failRecent, message: "Service unavailable" } });
      const at = (init?.headers as Record<string, string>)?.Authorization?.replace("Bearer ", "");
      if (!at || !this.validAccess.has(at)) return j(401, { error: { status: 401, message: "The access token expired" } });
      return j(200, { items: this.recent.slice(0, 50), cursors: null, next: null });
    }
    return j(404, { error: { message: `fake: no route ${url}` } });
  }
}

export function setup(opts: { mail?: boolean; migrations?: string[] } = {}) {
  const db = new ShimD1(opts.migrations);
  const spotify = new FakeSpotify();
  const env: Env = {
    DB: db,
    SPOTIFY_CLIENT_ID: "cid",
    API_TOKEN,
    TOKEN_KEY: "token-key-secret",
    ...(opts.mail ? { RESEND_API_KEY: "re_test", REMINDER_EMAIL: "me@example.com" } : {}),
  };
  const deps: Deps = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return spotify.handle(url, init);
    }) as typeof fetch,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
  };
  /** Calls the Worker like a device would. */
  const call = (path: string, init: RequestInit & { auth?: boolean } = {}) => {
    const headers = new Headers(init.headers);
    if (init.auth !== false) headers.set("Authorization", `Bearer ${API_TOKEN}`);
    return handleRequest(new Request(`${ORIGIN}${path}`, { ...init, headers }), env, deps);
  };
  /** fetch() that routes to the Worker, for CloudClient. */
  const workerFetch = (async (input: string | URL | Request, init?: RequestInit) =>
    handleRequest(new Request(typeof input === "string" || input instanceof URL ? input : input.url, init), env, deps)) as typeof fetch;
  const cron = () => handleScheduled(env, deps);

  async function signIn() {
    const start = (await (await call("/v1/auth/start", { method: "POST" })).json()) as { url: string };
    const state = new URL(start.url).searchParams.get("state")!;
    const res = await call(`/auth/callback?code=good-code&state=${encodeURIComponent(state)}`, { auth: false });
    return { start, res, state };
  }

  return { db, spotify, env, deps, call, workerFetch, cron, signIn };
}
