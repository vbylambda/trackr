/**
 * Spotify Authorization Code + PKCE, with a loopback redirect.
 *
 * Facts this relies on (checked against Spotify's docs, Dec 2026):
 * - `localhost` is rejected; loopback must be an IP literal
 *   (http://127.0.0.1:PORT/... or http://[::1]:PORT/...), and http is
 *   allowed only for loopback.
 * - Docs say a loopback URI may be registered without a port and the port
 *   chosen at runtime, but developers report the dashboard rejecting
 *   portless URIs. So the default is a FIXED port that you register exactly,
 *   e.g. http://127.0.0.1:43821/callback.
 * - The token endpoint allows CORS for PKCE, so this runs in the webview
 *   (and later in a browser) with plain fetch, no client secret.
 * - A refresh may return a new refresh_token; when it does, the old one can
 *   stop working, so it must be persisted immediately.
 */

export const SPOTIFY_ACCOUNTS = "https://accounts.spotify.com";
export const DEFAULT_SCOPES = ["user-read-recently-played", "user-top-read", "user-read-currently-playing", "playlist-read-private"] as const;

export interface AuthConfig {
  clientId: string;
  redirectUri: string;
  scopes?: readonly string[];
  fetch?: typeof fetch;
}

export interface TokenSet {
  accessToken: string;
  /** Epoch ms after which the access token should be refreshed. */
  expiresAt: number;
  refreshToken: string;
  scope: string;
}

/** Where the refresh token lives. Desktop: Windows Credential Manager via a Tauri command. */
export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export class MemorySecretStore implements SecretStore {
  private m = new Map<string, string>();
  async get(k: string) { return this.m.get(k) ?? null; }
  async set(k: string, v: string) { this.m.set(k, v); }
  async delete(k: string) { this.m.delete(k); }
}

export class AuthError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
  }
}

// ---------------------------------------------------------------- PKCE

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 64-char verifier from the unreserved alphabet (RFC 7636 allows 43–128). */
export function createCodeVerifier(length = 64): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

export async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export interface AuthRequest {
  url: string;
  state: string;
  verifier: string;
}

export async function buildAuthorizeUrl(cfg: AuthConfig): Promise<AuthRequest> {
  const verifier = createCodeVerifier();
  const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    redirect_uri: cfg.redirectUri,
    code_challenge_method: "S256",
    code_challenge: await codeChallengeS256(verifier),
    scope: (cfg.scopes ?? DEFAULT_SCOPES).join(" "),
    state,
  });
  return { url: `${SPOTIFY_ACCOUNTS}/authorize?${params}`, state, verifier };
}

/** Validates the redirect the loopback listener received and returns the code. */
export function parseRedirect(redirectedUrl: string, expectedState: string): string {
  const u = new URL(redirectedUrl);
  const err = u.searchParams.get("error");
  if (err) throw new AuthError(`Spotify sign-in failed: ${err}`, undefined, err);
  if (u.searchParams.get("state") !== expectedState) throw new AuthError("State mismatch in redirect; sign-in aborted.");
  const code = u.searchParams.get("code");
  if (!code) throw new AuthError("Redirect has no authorization code.");
  return code;
}

async function tokenRequest(cfg: AuthConfig, body: Record<string, string>, previousRefresh?: string): Promise<TokenSet> {
  const f = cfg.fetch ?? fetch;
  const res = await f(`${SPOTIFY_ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.clientId, ...body }).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new AuthError(
      `Token request failed (${res.status}): ${String(json.error_description ?? json.error ?? res.statusText)}`,
      res.status,
      typeof json.error === "string" ? json.error : undefined,
    );
  }
  const refreshToken = (json.refresh_token as string | undefined) ?? previousRefresh;
  if (!refreshToken) throw new AuthError("Token response had no refresh_token.");
  return {
    accessToken: json.access_token as string,
    // Refresh a minute early to avoid racing the expiry.
    expiresAt: Date.now() + (Number(json.expires_in ?? 3600) - 60) * 1000,
    refreshToken,
    scope: String(json.scope ?? ""),
  };
}

export function exchangeCode(cfg: AuthConfig, code: string, verifier: string): Promise<TokenSet> {
  return tokenRequest(cfg, { grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri, code_verifier: verifier });
}

export function refreshTokens(cfg: AuthConfig, refreshToken: string): Promise<TokenSet> {
  return tokenRequest(cfg, { grant_type: "refresh_token", refresh_token: refreshToken }, refreshToken);
}

// ---------------------------------------------------------------- loopback

/**
 * Receives the browser redirect on 127.0.0.1. Desktop: implement with the
 * tauri-plugin-oauth `start({ ports: [43821] })` + `onUrl` pair or a small
 * Rust command. Node: see NodeLoopbackListener in node-loopback.ts.
 */
export interface LoopbackListener {
  /** Resolves with the full redirected URL (including query string). */
  waitForRedirect(timeoutMs: number): Promise<string>;
  close(): Promise<void>;
}

/** Full interactive sign-in: open browser, wait for redirect, exchange, persist. */
export async function signIn(
  cfg: AuthConfig,
  deps: { openUrl: (url: string) => Promise<void>; listener: LoopbackListener; tokens: TokenManager },
  timeoutMs = 5 * 60_000,
): Promise<TokenSet> {
  const req = await buildAuthorizeUrl(cfg);
  try {
    await deps.openUrl(req.url);
    const redirected = await deps.listener.waitForRedirect(timeoutMs);
    const code = parseRedirect(redirected, req.state);
    const set = await exchangeCode(cfg, code, req.verifier);
    await deps.tokens.adopt(set);
    return set;
  } finally {
    await deps.listener.close();
  }
}

// ---------------------------------------------------------------- token manager

const REFRESH_KEY = "spotify.refresh_token";

/**
 * Holds the access token in memory and the refresh token in the SecretStore.
 * Concurrent callers share one in-flight refresh, so rotation cannot race.
 */
export class TokenManager {
  private current: TokenSet | null = null;
  private inflight: Promise<TokenSet> | null = null;

  constructor(private readonly cfg: AuthConfig, private readonly secrets: SecretStore) {}

  async isSignedIn(): Promise<boolean> {
    return this.current !== null || (await this.secrets.get(REFRESH_KEY)) !== null;
  }

  async adopt(set: TokenSet): Promise<void> {
    this.current = set;
    await this.secrets.set(REFRESH_KEY, set.refreshToken);
  }

  async signOut(): Promise<void> {
    this.current = null;
    await this.secrets.delete(REFRESH_KEY);
  }

  /** A valid access token, refreshing if needed. */
  async accessToken(): Promise<string> {
    if (this.current && Date.now() < this.current.expiresAt) return this.current.accessToken;
    return (await this.forceRefresh()).accessToken;
  }

  /** Refresh now (e.g. after a 401). */
  forceRefresh(): Promise<TokenSet> {
    if (!this.inflight) {
      this.inflight = (async () => {
        const stored = this.current?.refreshToken ?? (await this.secrets.get(REFRESH_KEY));
        if (!stored) throw new AuthError("Not signed in to Spotify.", 401, "not_signed_in");
        try {
          const set = await refreshTokens(this.cfg, stored);
          await this.adopt(set);
          return set;
        } catch (e) {
          // invalid_grant = token revoked or rotated elsewhere: require sign-in again.
          if (e instanceof AuthError && e.code === "invalid_grant") await this.signOut();
          throw e;
        }
      })().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }
}
