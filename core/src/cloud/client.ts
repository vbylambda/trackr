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

/** One shared setting as the server stores it. */
export interface CloudSetting {
  key: string;
  /** JSON text. */
  value: string;
  updated_at: number;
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
  /**
   * The Spotify authorize URL to open. Checked here because the app opens it
   * in a browser: a misconfigured or tampered server must not be able to send
   * the user to any other page (or a non-https scheme).
   */
  async startSignIn(): Promise<{ url: string; redirect_uri: string }> {
    const r = await this.json<{ url: string; redirect_uri: string }>("POST", "/v1/auth/start");
    if (!isSpotifyAuthorizeUrl(r?.url)) throw new Error("The sync server returned an unexpected sign-in address; not opening it.");
    return r;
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

  /** Makes a one-time pairing code (10 minutes) another device can trade for its own token. */
  /** Shared artwork/metadata uploads after a cursor (see cloud/meta-share.ts). */
  metaChanges(after: number): Promise<{ batches: { seq: number; body: string }[]; more: boolean }> {
    return this.json("GET", `/v1/meta?after=${after}`);
  }

  pushMeta(items: readonly unknown[]): Promise<{ stored: number }> {
    return this.json("POST", "/v1/meta", { body: JSON.stringify({ items }), contentType: "application/json" });
  }

  /** Shared settings: every key with its value (JSON text) and when it last changed. */
  getSettings(): Promise<{ items: CloudSetting[] }> {
    return this.json("GET", "/v1/settings");
  }

  /** Stores settings; the server keeps whichever change is newer per key, and returns the result. */
  putSettings(items: readonly CloudSetting[]): Promise<{ items: CloudSetting[] }> {
    return this.json("PUT", "/v1/settings", { body: JSON.stringify({ items }), contentType: "application/json" });
  }

  createPairingCode(): Promise<{ code: string; expires_at: number }> {
    return this.json("POST", "/v1/devices/pairing");
  }

  listDevices(): Promise<{ devices: { id: string; name: string; created_at: number; last_seen_at: number; revoked_at: number | null }[]; migrated: boolean; me?: string }> {
    return this.json("GET", "/v1/devices");
  }

  revokeDevice(id: string): Promise<{ revoked: boolean }> {
    return this.json("DELETE", `/v1/devices/${encodeURIComponent(id)}`);
  }

  /** Trades a pairing code for a token for this device. No existing token needed. */
  static async pair(url: string, code: string, name: string, fetchImpl: typeof fetch = fetch): Promise<{ token: string; device_id: string }> {
    const res = await fetchImpl(`${url.replace(/\/+$/, "")}/v1/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, name }) });
    const body = (await res.json().catch(() => ({}))) as { token?: string; device_id?: string; error?: { code?: string; message?: string } };
    if (!res.ok || !body.token) throw new CloudError(body.error?.message ?? `Sync server returned ${res.status}`, res.status, body.error?.code);
    return { token: body.token, device_id: body.device_id! };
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

/** True only for https://accounts.spotify.com/authorize?... */
export function isSpotifyAuthorizeUrl(url: unknown): url is string {
  if (typeof url !== "string") return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === "accounts.spotify.com" && u.port === "" && u.username === "" && u.pathname === "/authorize";
  } catch {
    return false;
  }
}
