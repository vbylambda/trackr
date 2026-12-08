import type { AccessTokenSource, PlayHistory } from "../spotify/client.js";

/**
 * HTTP client for the always-on sync server (../../cloud). Uses only fetch,
 * so it runs in the Tauri webview, a browser and Node alike.
 */

export interface CloudConfig {
  /** e.g. https://trackr-sync.<you>.workers.dev */
  url: string;
  /** The API_TOKEN secret set on the Worker. */
  apiToken: string;
  fetch?: typeof fetch;
}

export interface CloudStatus {
  api_version: number;
  server_time: number;
  signed_in: boolean;
  authorized_at: number | null;
  /** Spotify refresh tokens expire 6 months after sign-in; sign in again before this. */
  reauth_by: number | null;
  auth_error: { message: string; at: number } | null;
  last_poll: { at: number; trigger: string; fetched: number; inserted: number; error: string | null } | null;
  last_success_at: number | null;
  latest_seq: number;
  poll_every_minutes: number;
  redirect_uri: string;
  /** Reminder emails (server version 2+); `to` is masked. */
  reminders?: { configured: boolean; to: string | null; days_before: number };
}

export interface CloudPlay extends PlayHistory {
  seq: number;
}
export interface CloudGap {
  id: number;
  from: number;
  to: number;
  detected_at: number;
}
export interface CloudExport {
  seq: number;
  sha256: string;
  name: string;
  raw_bytes: number;
  parts: number;
  created_at: number;
}
/** A manual stream edit/deletion as the server relays it (body is opaque to the server). */
export interface CloudEdit {
  seq: number;
  uid: string;
  revoked: boolean;
  body: string | null;
}
export interface CloudChanges {
  plays: { items: CloudPlay[]; next: number; more: boolean };
  /** Absent on servers older than the edits feature. */
  edits?: { items: CloudEdit[]; next: number; more: boolean };
  gaps: CloudGap[];
  exports: CloudExport[];
  status: CloudStatus;
}

export class CloudError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

export class CloudClient {
  private readonly base: string;
  private readonly f: typeof fetch;

  constructor(private readonly cfg: CloudConfig) {
    this.base = cfg.url.replace(/\/+$/, "");
    this.f = cfg.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  }

  get url(): string {
    return this.base;
  }

  private async request(method: string, path: string, opts: { query?: Record<string, string | number>; body?: string; contentType?: string } = {}): Promise<Response> {
    const qs = opts.query ? "?" + new URLSearchParams(Object.entries(opts.query).map(([k, v]) => [k, String(v)])) : "";
    let res: Response;
    try {
      res = await this.f(`${this.base}${path}${qs}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.cfg.apiToken}`,
          ...(opts.contentType ? { "Content-Type": opts.contentType } : {}),
        },
        body: opts.body,
      });
    } catch (e) {
      throw new CloudError(`Can't reach the sync server (${(e as Error).message ?? e}).`, 0, "offline");
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
      throw new CloudError(body.error?.message ?? `Sync server returned ${res.status}`, res.status, body.error?.code);
    }
    return res;
  }

  private async json<T>(method: string, path: string, opts?: Parameters<CloudClient["request"]>[2]): Promise<T> {
    return (await (await this.request(method, path, opts)).json()) as T;
  }

  status(): Promise<CloudStatus> {
    return this.json("GET", "/v1/status");
  }

  changes(cursor: { plays: number; gaps: number; exports: number; edits?: number }, limit = 500): Promise<CloudChanges> {
    return this.json("GET", "/v1/changes", { query: { ...cursor, limit } });
  }

  /** Uploads manual stream edits/deletions (and undos) so other devices apply them. */
  pushEdits(items: readonly { uid: string; revoked: boolean; body: string | null }[]): Promise<{ stored: number; latest_seq: number }> {
    return this.json("POST", "/v1/edits", { body: JSON.stringify({ items }), contentType: "application/json" });
  }

  /** Ask the server to poll Spotify now (it ignores this if it polled in the last minute). */
  pollNow(): Promise<{ skipped?: string; fetched: number; inserted: number }> {
    return this.json("POST", "/v1/poll");
  }

  /** Returns the Spotify authorize URL to open in a browser; Spotify redirects back to the server. */
  startSignIn(): Promise<{ url: string; redirect_uri: string }> {
    return this.json("POST", "/v1/auth/start");
  }

  signOut(): Promise<unknown> {
    return this.json("POST", "/v1/auth/sign-out");
  }

  spotifyToken(force = false): Promise<{ access_token: string; expires_at: number }> {
    return this.json("GET", "/v1/spotify/token", force ? { query: { force: 1 } } : undefined);
  }

  putExportPart(sha256: string, n: number, meta: { parts: number; name: string; rawBytes: number }, base64: string): Promise<{ complete: boolean; already?: boolean }> {
    return this.json("PUT", `/v1/exports/${sha256}/parts/${n}`, {
      query: { parts: meta.parts, name: meta.name, raw_bytes: meta.rawBytes },
      body: base64,
      contentType: "text/plain",
    });
  }

  completeExport(sha256: string): Promise<{ complete: boolean; seq: number }> {
    return this.json("POST", `/v1/exports/${sha256}/complete`);
  }

  async getExportPart(sha256: string, n: number): Promise<string> {
    return (await this.request("GET", `/v1/exports/${sha256}/parts/${n}`)).text();
  }

  deleteExport(sha256: string): Promise<unknown> {
    return this.json("DELETE", `/v1/exports/${sha256}`);
  }
}

/**
 * Spotify access tokens minted by the server, which holds the only refresh
 * token. Lets a device call Spotify (now playing, enrichment) without its
 * own sign-in. Note that these calls still count against the same Spotify
 * developer-account quota as the server's polling.
 */
export class CloudTokenSource implements AccessTokenSource {
  private cached: { token: string; expiresAt: number } | null = null;
  private inflight: Promise<{ token: string; expiresAt: number }> | null = null;

  constructor(private readonly cloud: CloudClient, private readonly now: () => number = Date.now) {}

  private fetchToken(force: boolean) {
    this.inflight ??= this.cloud
      .spotifyToken(force)
      .then((r) => (this.cached = { token: r.access_token, expiresAt: r.expires_at }))
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  async accessToken(): Promise<string> {
    if (this.cached && this.cached.expiresAt - 60_000 > this.now()) return this.cached.token;
    return (await this.fetchToken(false)).token;
  }

  forceRefresh(): Promise<unknown> {
    this.cached = null;
    return this.fetchToken(true);
  }

  /** False when the server has no Spotify sign-in; throws CloudError when the server can't be reached. */
  async isSignedIn(): Promise<boolean> {
    try {
      await this.accessToken();
      return true;
    } catch (e) {
      if (e instanceof CloudError && e.code === "not_signed_in") return false;
      throw e;
    }
  }
}
