/**
 * Always-on sync server for the stats app (Cloudflare Worker + D1).
 *
 * - A cron trigger polls Spotify's recently-played endpoint every 15 minutes,
 *   whether or not any device is on. Spotify only exposes the last 50 plays,
 *   so polling often is what keeps the history complete.
 * - It is the only place that holds the Spotify refresh token. Devices get
 *   short-lived access tokens from it (for now-playing and enrichment), so
 *   no device signs in to Spotify itself.
 * - Devices pull new plays, gaps and uploaded export files by cursor and
 *   apply them to their own local database with the same code the desktop
 *   app already uses (dedup, local time, stats all stay on the device).
 *
 * Everything is written for the Workers Free plan: no request parses an
 * export (10 ms CPU limit), and a poll writes at most ~150 rows.
 */
import { AuthError, buildAuthorizeUrl, exchangeCode, refreshTokens, DEFAULT_SCOPES } from "../../core/src/spotify/auth.js";
import { SpotifyClient, type AccessTokenSource, type PlayHistory, type Track } from "../../core/src/spotify/client.js";
import { keyForApiTrack } from "../../core/src/spotify/sync.js";
import { open, randomToken, seal, secretEquals, sha256Hex, signLink, verifyLink } from "./crypto.js";
import { authFailedMail, expiryMail, mailConfigured, maskEmail, sendMail, stalledMail, testMail, type Mail, type MailConfig } from "./reminders.js";
import type { D1Database, D1PreparedStatement } from "./d1.js";

export interface Env {
  DB: D1Database;
  /** Spotify app Client ID (a plain var in wrangler.toml). */
  SPOTIFY_CLIENT_ID: string;
  /** Secret: the bearer token devices send. */
  API_TOKEN: string;
  /** Secret: encrypts the Spotify tokens at rest. */
  TOKEN_KEY: string;
  /** Optional override, e.g. when using a custom domain. Defaults to <origin>/auth/callback. */
  REDIRECT_URI?: string;
  /** Secret, optional: Resend API key for reminder emails. */
  RESEND_API_KEY?: string;
  /** Secret, optional: where reminders go (must be the Resend account's address unless you verify a domain there). */
  REMINDER_EMAIL?: string;
  /** Optional sender, default "Trackr <onboarding@resend.dev>". */
  REMINDER_FROM?: string;
  /**
   * Optional comma-separated list of web origins allowed to call the API from
   * a browser (CORS), e.g. "https://you.github.io,http://tauri.localhost".
   * Unset means any origin, as before. Requests without an Origin header
   * (scripts, curl) are unaffected either way.
   */
  ALLOWED_ORIGINS?: string;
  /** Which commit is running; set by scripts/release.ts so it can tell the new version is live. */
  COMMIT?: string;
}

/** Test seams. Production uses the globals. */
export interface Deps {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export const API_VERSION = 1;
export const POLL_CRON_MINUTES = 15;
/** Spotify refresh tokens die 6 months after the user authorised (enforced since July 2026). */
export const REFRESH_TOKEN_LIFETIME_MS = 182 * 86_400_000;
const REFRESH_LEASE_MS = 20_000;
const MANUAL_POLL_MIN_INTERVAL_MS = 60_000;
const PENDING_AUTH_TTL_MS = 10 * 60_000;
const POLL_LOG_KEEP = 500;
/** base64 of a ≤1 MB gzip part; D1 rows are capped at 2 MB. */
export const MAX_PART_CHARS = 1_400_000;
const MAX_PARTS = 2000;
const DAY_MS = 86_400_000;
/** The reminder email goes out this many days before Spotify's 6-month expiry. */
export const REMINDER_DAYS_BEFORE = 3;
const RENEW_LINK_TTL_MS = 14 * DAY_MS;
/** A failure email goes out (once per outage) when polling has failed for this long. */
const STALLED_AFTER_MS = 6 * 3_600_000;

class Ctx {
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  constructor(readonly env: Env, deps: Deps = {}) {
    this.fetch = deps.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }
  get db() {
    return this.env.DB;
  }
  get mail(): MailConfig {
    return { apiKey: this.env.RESEND_API_KEY, to: this.env.REMINDER_EMAIL, from: this.env.REMINDER_FROM };
  }
  authConfig(redirectUri = "") {
    return { clientId: this.env.SPOTIFY_CLIENT_ID, redirectUri, scopes: DEFAULT_SCOPES, fetch: this.fetch };
  }
}

// ======================================================================== kv

async function kvGet(db: D1Database, key: string): Promise<string | null> {
  const r = await db.prepare("SELECT value FROM kv WHERE key = ?").bind(key).first<{ value: string }>();
  return r?.value ?? null;
}
function kvSetStmt(db: D1Database, key: string, value: string): D1PreparedStatement {
  return db.prepare("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value);
}

// ======================================================================== tokens

interface AuthRow {
  refresh_enc: string | null;
  access_enc: string | null;
  access_expires_at: number | null;
  scope: string | null;
  authorized_at: number | null;
  lock_until: number | null;
  error: string | null;
  error_at: number | null;
  spotify_user_id: string | null;
}

async function authRow(db: D1Database): Promise<AuthRow | null> {
  return db.prepare("SELECT * FROM auth WHERE id = 1").first<AuthRow>();
}

/**
 * A valid access token, refreshing when needed. Only one refresh runs at a
 * time across all requests and the cron (a lease row in D1), because a
 * refresh can rotate the refresh token and a second refresh racing it with
 * the old token could leave a dead token stored.
 */
async function serverAccessToken(c: Ctx, force = false): Promise<{ token: string; expiresAt: number }> {
  let firstSeen: string | null | undefined;
  for (let attempt = 0; attempt < 15; attempt++) {
    const row = await authRow(c.db);
    if (!row?.refresh_enc) {
      throw new AuthError(row?.error ? `Spotify sign-in needed again: ${row.error}` : "The server is not signed in to Spotify.", 401, "not_signed_in");
    }
    if (firstSeen === undefined) firstSeen = row.access_enc;
    const now = c.now();
    const valid = row.access_enc && (row.access_expires_at ?? 0) > now;
    // When forced (after a 401), a token someone else refreshed meanwhile is fine.
    if (valid && (!force || row.access_enc !== firstSeen)) {
      return { token: await open(c.env.TOKEN_KEY, row.access_enc!), expiresAt: row.access_expires_at! };
    }
    const lease = await c.db
      .prepare("UPDATE auth SET lock_until = ? WHERE id = 1 AND (lock_until IS NULL OR lock_until < ?)")
      .bind(now + REFRESH_LEASE_MS, now)
      .run();
    if (lease.meta.changes === 0) {
      await c.sleep(1000); // another request is refreshing; wait for its result
      continue;
    }
    try {
      const set = await refreshTokens(c.authConfig(), await open(c.env.TOKEN_KEY, row.refresh_enc));
      await c.db
        .prepare(
          `UPDATE auth SET refresh_enc = ?, access_enc = ?, access_expires_at = ?, scope = ?,
             lock_until = NULL, error = NULL, error_at = NULL WHERE id = 1`,
        )
        .bind(await seal(c.env.TOKEN_KEY, set.refreshToken), await seal(c.env.TOKEN_KEY, set.accessToken), set.expiresAt, set.scope)
        .run();
      return { token: set.accessToken, expiresAt: set.expiresAt };
    } catch (e) {
      if (e instanceof AuthError && e.code === "invalid_grant") {
        // Revoked, or past Spotify's 6-month limit: drop it and ask for a new sign-in.
        await c.db
          .prepare("UPDATE auth SET refresh_enc = NULL, access_enc = NULL, access_expires_at = NULL, lock_until = NULL, error = ?, error_at = ? WHERE id = 1")
          .bind(e.message, c.now())
          .run();
      } else {
        await c.db.prepare("UPDATE auth SET lock_until = NULL WHERE id = 1").run();
      }
      throw e;
    }
  }
  throw new Error("Timed out waiting for another Spotify token refresh.");
}

function tokenSource(c: Ctx): AccessTokenSource {
  return {
    accessToken: async () => (await serverAccessToken(c)).token,
    forceRefresh: () => serverAccessToken(c, true),
    isSignedIn: async () => Boolean((await authRow(c.db))?.refresh_enc),
  };
}

// ======================================================================== polling

export interface PollResult {
  skipped?: "not_signed_in" | "too_soon";
  fetched: number;
  inserted: number;
  gap: { from: number; to: number } | null;
}

/** Keeps only what devices need from a Track (drops markets, popularity, etc.). */
export function trimTrack(t: Track): Track {
  const artist = (a: { id: string; name: string; uri: string }) => ({ id: a.id, name: a.name, uri: a.uri });
  return {
    id: t.id,
    uri: t.uri,
    name: t.name,
    duration_ms: t.duration_ms,
    explicit: t.explicit,
    is_local: t.is_local,
    type: t.type ?? "track",
    external_ids: t.external_ids?.isrc ? { isrc: t.external_ids.isrc } : undefined,
    album: {
      id: t.album?.id,
      name: t.album?.name,
      album_type: t.album?.album_type,
      release_date: t.album?.release_date,
      images: t.album?.images,
      artists: t.album?.artists?.map(artist),
    },
    artists: (t.artists ?? []).map(artist),
  };
}

/**
 * Reads the newest 50 plays and stores the new ones in one D1 batch
 * (atomic). Same gap rule as the desktop sync: a full page whose oldest
 * play is newer than the newest one we had means Spotify already dropped
 * plays in between.
 */
export async function pollSpotify(c: Ctx, trigger: "cron" | "manual" | "sign-in"): Promise<PollResult> {
  const db = c.db;
  const now = c.now();
  if (!(await authRow(db))?.refresh_enc) return { skipped: "not_signed_in", fetched: 0, inserted: 0, gap: null };
  if (trigger === "manual") {
    const last = Number((await kvGet(db, "poll.last_at")) ?? 0);
    if (now - last < MANUAL_POLL_MIN_INTERVAL_MS) return { skipped: "too_soon", fetched: 0, inserted: 0, gap: null };
  }
  const client = new SpotifyClient(tokenSource(c), { fetch: c.fetch, sleep: c.sleep, maxInlineWaitMs: 5_000, maxRetries: 2 });
  let items: PlayHistory[];
  try {
    const page = await client.recentlyPlayed({ limit: 50 });
    items = page.items.filter((i) => i.track && (i.track.type ?? "track") === "track" && Number.isFinite(Date.parse(i.played_at)));
  } catch (e) {
    await db.batch([
      db.prepare("INSERT INTO poll_log(at, trigger, error) VALUES (?, ?, ?)").bind(now, trigger, String((e as Error).message ?? e)),
      kvSetStmt(db, "poll.last_at", String(now)),
    ]);
    throw e;
  }

  // Older sign-ins didn't record which Spotify account they were; learn it
  // once, so emailed renew links can be limited to that account.
  const authNow = await authRow(db);
  if (authNow && !authNow.spotify_user_id) {
    const id = await spotifyUserId(c, await tokenSource(c).accessToken()).catch(() => null);
    if (id) await db.prepare("UPDATE auth SET spotify_user_id = ? WHERE id = 1").bind(id).run();
  }

  const lastStr = await kvGet(db, "poll.last_played_at");
  const last = lastStr === null ? null : Number(lastStr);
  let oldest = Infinity;
  let newest = -Infinity;
  const stmts: D1PreparedStatement[] = [];
  const playIdx: number[] = [];
  const seenTracks = new Set<string>();
  // Spotify lists newest first; insert oldest first so seq follows time.
  for (const item of [...items].reverse()) {
    const ts = Date.parse(item.played_at);
    oldest = Math.min(oldest, ts);
    newest = Math.max(newest, ts);
    const key = keyForApiTrack(item.track);
    if (!seenTracks.has(key)) {
      seenTracks.add(key);
      stmts.push(
        db
          .prepare(
            `INSERT INTO tracks(track_key, json, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(track_key) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
             WHERE tracks.json <> excluded.json`,
          )
          .bind(key, JSON.stringify(trimTrack(item.track)), now),
      );
    }
    playIdx.push(stmts.length);
    stmts.push(
      db
        .prepare("INSERT OR IGNORE INTO plays(played_at, track_key, context_type, context_uri, fetched_at) VALUES (?, ?, ?, ?, ?)")
        .bind(ts, key, item.context?.type ?? null, item.context?.uri ?? null, now),
    );
  }
  const gap = last !== null && items.length >= 50 && oldest > last ? { from: last, to: oldest } : null;
  if (gap) stmts.push(db.prepare("INSERT INTO gaps(gap_from, gap_to, detected_at) VALUES (?, ?, ?)").bind(gap.from, gap.to, now));
  if (items.length && (last === null || newest > last)) stmts.push(kvSetStmt(db, "poll.last_played_at", String(newest)));
  stmts.push(kvSetStmt(db, "poll.last_at", String(now)), kvSetStmt(db, "poll.last_success_at", String(now)));
  const results = await db.batch(stmts);
  const inserted = playIdx.reduce((n, i) => n + (results[i]?.meta.changes ?? 0), 0);
  await db.batch([
    db.prepare("INSERT INTO poll_log(at, trigger, fetched, inserted) VALUES (?, ?, ?, ?)").bind(now, trigger, items.length, inserted),
    db.prepare("DELETE FROM poll_log WHERE poll_id <= (SELECT MAX(poll_id) FROM poll_log) - ?").bind(POLL_LOG_KEEP),
  ]);
  return { fetched: items.length, inserted, gap };
}

// ======================================================================== HTTP

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

/** Sent on every response: no MIME sniffing, no framing, no referrer. */
export const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};
/** The sign-in pages are static text: no scripts, no external loads, no framing. */
const HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function json(body: unknown, status = 200): Response {
  return rawJson(JSON.stringify(body), status);
}
function rawJson(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
}
function err(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}
function html(title: string, message: string, status = 200): Response {
  const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>
<body style="font:16px system-ui;background:#111;color:#eee;display:grid;place-items:center;min-height:90vh;margin:0">
<main style="max-width:32rem;padding:2rem"><h1 style="font-size:1.4rem">${esc(title)}</h1><p>${esc(message)}</p></main>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": HTML_CSP } },
  );
}

function redirectUri(c: Ctx, req: Request): string {
  return c.env.REDIRECT_URI || `${new URL(req.url).origin}/auth/callback`;
}

async function status(c: Ctx, req: Request) {
  const db = c.db;
  const [auth, lastPoll, latest, lastSuccess] = await Promise.all([
    authRow(db),
    db.prepare("SELECT at, trigger, fetched, inserted, error FROM poll_log ORDER BY poll_id DESC LIMIT 1").first(),
    db.prepare("SELECT MAX(seq) AS seq FROM plays").first<{ seq: number | null }>(),
    kvGet(db, "poll.last_success_at"),
  ]);
  const authorizedAt = auth?.refresh_enc ? auth.authorized_at : null;
  return {
    api_version: API_VERSION,
    server_time: c.now(),
    signed_in: Boolean(auth?.refresh_enc),
    authorized_at: authorizedAt,
    /** After this, Spotify rejects the refresh token and someone must sign in again. */
    reauth_by: authorizedAt ? authorizedAt + REFRESH_TOKEN_LIFETIME_MS : null,
    auth_error: auth?.error ? { message: auth.error, at: auth.error_at } : null,
    last_poll: lastPoll,
    last_success_at: lastSuccess ? Number(lastSuccess) : null,
    latest_seq: latest?.seq ?? 0,
    poll_every_minutes: POLL_CRON_MINUTES,
    redirect_uri: redirectUri(c, req),
    reminders: { configured: mailConfigured(c.mail), to: maskEmail(c.env.REMINDER_EMAIL), days_before: REMINDER_DAYS_BEFORE },
  };
}

function intParam(u: URL, name: string, def: number, min: number, max: number): number {
  const v = Number(u.searchParams.get(name) ?? def);
  return Number.isFinite(v) ? Math.min(max, Math.max(min, Math.trunc(v))) : def;
}

/**
 * One request gives a device everything new since its cursors: plays (paged),
 * gaps and completed export uploads, plus server status.
 */
async function changes(c: Ctx, req: Request): Promise<Response> {
  const u = new URL(req.url);
  const db = c.db;
  const afterSeq = intParam(u, "plays", 0, 0, Number.MAX_SAFE_INTEGER);
  const afterGap = intParam(u, "gaps", 0, 0, Number.MAX_SAFE_INTEGER);
  const afterExport = intParam(u, "exports", 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = intParam(u, "limit", 500, 1, 1000);
  const afterEdit = intParam(u, "edits", 0, 0, Number.MAX_SAFE_INTEGER);
  const [plays, gaps, exports, st, edits] = await Promise.all([
    db
      .prepare(
        `SELECT p.seq, p.played_at, p.context_type, p.context_uri, t.json
           FROM plays p JOIN tracks t ON t.track_key = p.track_key
          WHERE p.seq > ? ORDER BY p.seq LIMIT ?`,
      )
      .bind(afterSeq, limit)
      .all<{ seq: number; played_at: number; context_type: string | null; context_uri: string | null; json: string }>(),
    db.prepare("SELECT gap_id AS id, gap_from AS \"from\", gap_to AS \"to\", detected_at FROM gaps WHERE gap_id > ? ORDER BY gap_id LIMIT 1000").bind(afterGap).all(),
    db
      .prepare("SELECT export_seq AS seq, sha256, name, raw_bytes, parts, created_at FROM exports WHERE export_seq > ? ORDER BY export_seq LIMIT 1000")
      .bind(afterExport)
      .all(),
    status(c, req),
    // Missing table = migration 0003 not applied yet: leave edits out rather than fail the pull.
    db
      .prepare("SELECT seq, uid, revoked, body FROM edits WHERE seq > ? ORDER BY seq LIMIT ?")
      .bind(afterEdit, limit)
      .all<{ seq: number; uid: string; revoked: number; body: string | null }>()
      .catch(() => null),
  ]);
  const rows = plays.results;
  // Track JSON is spliced in as stored rather than parsed and re-serialised (CPU budget).
  const items = rows
    .map(
      (r) =>
        `{"seq":${r.seq},"played_at":${JSON.stringify(new Date(r.played_at).toISOString())},"context":${
          r.context_uri ? JSON.stringify({ type: r.context_type, uri: r.context_uri }) : "null"
        },"track":${r.json}}`,
    )
    .join(",");
  const next = rows.length ? rows[rows.length - 1]!.seq : afterSeq;
  let editsJson = "";
  if (edits) {
    const er = edits.results;
    const items = er.map((r) => ({ seq: r.seq, uid: r.uid, revoked: !!r.revoked, body: r.body }));
    editsJson = `"edits":{"items":${JSON.stringify(items)},"next":${er.length ? er[er.length - 1]!.seq : afterEdit},"more":${er.length === limit}},`;
  }
  return rawJson(
    `{"plays":{"items":[${items}],"next":${next},"more":${rows.length === limit}},${editsJson}"gaps":${JSON.stringify(gaps.results)},"exports":${JSON.stringify(
      exports.results,
    )},"status":${JSON.stringify(st)}}`,
  );
}

const MAX_EDITS_PER_PUSH = 100;
const MAX_EDIT_BODY_CHARS = 16_000;

/**
 * Stores manual stream edits from a device (see migrations/0003_edits.sql).
 * Bodies are opaque; only the latest row per uid is kept.
 */
async function pushEdits(c: Ctx, req: Request): Promise<Response> {
  const text = await req.text();
  if (text.length > MAX_EDITS_PER_PUSH * (MAX_EDIT_BODY_CHARS + 200)) return err(413, "too_large", "Too many edits in one request.");
  let parsed: { items?: unknown };
  try {
    parsed = JSON.parse(text) as { items?: unknown };
  } catch {
    return err(400, "bad_request", "Body must be JSON.");
  }
  const items = parsed.items;
  if (!Array.isArray(items) || items.length > MAX_EDITS_PER_PUSH) return err(400, "bad_request", `Send 0-${MAX_EDITS_PER_PUSH} items.`);
  const now = c.now();
  const stmts: D1PreparedStatement[] = [];
  for (const it of items as { uid?: unknown; revoked?: unknown; body?: unknown }[]) {
    if (typeof it?.uid !== "string" || !/^[\w-]{1,64}$/.test(it.uid)) return err(400, "bad_request", "Each item needs a uid.");
    const revoked = it.revoked === true;
    const body = revoked ? null : it.body;
    if (!revoked && (typeof body !== "string" || body.length > MAX_EDIT_BODY_CHARS)) return err(400, "bad_request", "Each item needs a body.");
    stmts.push(c.db.prepare("DELETE FROM edits WHERE uid = ?").bind(it.uid));
    stmts.push(c.db.prepare("INSERT INTO edits(uid, revoked, body, created_at) VALUES (?, ?, ?, ?)").bind(it.uid, revoked ? 1 : 0, body as string | null, now));
  }
  try {
    if (stmts.length) await c.db.batch(stmts);
  } catch (e) {
    if (/no such table/i.test(String((e as Error).message ?? e))) {
      return err(404, "not_migrated", "The server's database needs migration 0003 (npm run release).");
    }
    throw e;
  }
  const last = await c.db.prepare("SELECT MAX(seq) AS s FROM edits").first<{ s: number | null }>();
  return json({ stored: items.length, latest_seq: last?.s ?? 0 });
}

const MAX_META_BODY_CHARS = 1_500_000; // under D1's 2 MB row limit
const MAX_META_ITEMS = 1000;
const META_PAGE_BATCHES = 8;

/** Stores one upload of shared artwork/metadata as a single row. */
async function pushMeta(c: Ctx, req: Request): Promise<Response> {
  const text = await req.text();
  if (text.length > MAX_META_BODY_CHARS) return err(413, "too_large", "Send fewer items per request.");
  let items: unknown;
  try {
    items = (JSON.parse(text) as { items?: unknown }).items;
  } catch {
    return err(400, "bad_request", "Body must be JSON.");
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_META_ITEMS) return err(400, "bad_request", `Send 1-${MAX_META_ITEMS} items.`);
  try {
    await c.db.prepare("INSERT INTO meta_batches(body, items, created_at) VALUES (?, ?, ?)").bind(text, items.length, c.now()).run();
  } catch (e) {
    if (/no such table/i.test(String((e as Error).message ?? e))) return err(404, "not_migrated", "The server's database needs migration 0006 (npm run release).");
    throw e;
  }
  return json({ stored: items.length });
}

/** Uploads after a cursor, a few at a time; bodies are passed through as text. */
async function metaChanges(c: Ctx, req: Request): Promise<Response> {
  const after = intParam(new URL(req.url), "after", 0, 0, Number.MAX_SAFE_INTEGER);
  let rows: { seq: number; body: string }[];
  try {
    rows = (await c.db.prepare("SELECT seq, body FROM meta_batches WHERE seq > ? ORDER BY seq LIMIT ?").bind(after, META_PAGE_BATCHES).all<{ seq: number; body: string }>()).results;
  } catch (e) {
    if (/no such table/i.test(String((e as Error).message ?? e))) return err(404, "not_migrated", "The server's database needs migration 0006 (npm run release).");
    throw e;
  }
  const batches = rows.map((r) => `{"seq":${r.seq},"body":${JSON.stringify(r.body)}}`).join(",");
  return rawJson(`{"batches":[${batches}],"more":${rows.length === META_PAGE_BATCHES}}`);
}

const MAX_SETTINGS = 200;
const MAX_SETTING_CHARS = 4_000;

/** All shared settings with their timestamps (a small table: under 200 rows). */
async function getSettings(c: Ctx): Promise<Response> {
  try {
    const r = await c.db.prepare("SELECT key, value, updated_at FROM settings").all<{ key: string; value: string; updated_at: number }>();
    return json({ items: r.results });
  } catch (e) {
    if (/no such table/i.test(String((e as Error).message ?? e))) return err(404, "not_migrated", "The server's database needs migration 0005 (npm run release).");
    throw e;
  }
}

/** Stores settings; each key only if newer than what the server has. */
async function putSettings(c: Ctx, req: Request): Promise<Response> {
  const text = await req.text();
  if (text.length > MAX_SETTINGS * (MAX_SETTING_CHARS + 200)) return err(413, "too_large", "Too many settings in one request.");
  let items: unknown;
  try {
    items = (JSON.parse(text) as { items?: unknown }).items;
  } catch {
    return err(400, "bad_request", "Body must be JSON.");
  }
  if (!Array.isArray(items) || items.length > MAX_SETTINGS) return err(400, "bad_request", `Send 0-${MAX_SETTINGS} items.`);
  const now = c.now();
  const stmts: D1PreparedStatement[] = [];
  for (const it of items as { key?: unknown; value?: unknown; updated_at?: unknown }[]) {
    if (typeof it?.key !== "string" || !/^[A-Za-z][\w.]{0,63}$/.test(it.key)) return err(400, "bad_request", "Each item needs a key.");
    if (typeof it.value !== "string" || it.value.length > MAX_SETTING_CHARS) return err(400, "bad_request", "Each item needs a JSON value.");
    const at = Number(it.updated_at);
    // A device clock far in the future would win every later change.
    if (!Number.isSafeInteger(at) || at <= 0 || at > now + 5 * 60_000) return err(400, "bad_request", "updated_at must be a time in ms, not in the future.");
    stmts.push(c.db.prepare(
      "INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE excluded.updated_at > settings.updated_at",
    ).bind(it.key, it.value, at));
  }
  try {
    if (stmts.length) await c.db.batch(stmts);
  } catch (e) {
    if (/no such table/i.test(String((e as Error).message ?? e))) return err(404, "not_migrated", "The server's database needs migration 0005 (npm run release).");
    throw e;
  }
  return getSettings(c);
}

/** Creates a pending PKCE sign-in and returns Spotify's authorize URL. */
async function beginAuth(c: Ctx, req: Request, requireUser: string | null): Promise<string> {
  const r = await buildAuthorizeUrl(c.authConfig(redirectUri(c, req)));
  const now = c.now();
  await c.db.batch([
    c.db.prepare("DELETE FROM auth_pending WHERE created_at < ?").bind(now - PENDING_AUTH_TTL_MS),
    c.db.prepare("INSERT INTO auth_pending(state, verifier, created_at, require_user) VALUES (?, ?, ?, ?)").bind(r.state, r.verifier, now, requireUser),
    // Remember the public address so cron-sent emails can link back here.
    kvSetStmt(c.db, "public_origin", new URL(redirectUri(c, req)).origin),
  ]);
  return r.url;
}

async function startAuth(c: Ctx, req: Request): Promise<Response> {
  if (!c.env.SPOTIFY_CLIENT_ID) return err(500, "not_configured", "SPOTIFY_CLIENT_ID is not set in wrangler.toml.");
  const url = await beginAuth(c, req, null);
  return json({ url, redirect_uri: redirectUri(c, req), expires_in: PENDING_AUTH_TTL_MS / 1000 });
}

/**
 * The one-click link in reminder emails. It needs no API token, so it is
 * deliberately narrow: it is signed and expires, and the sign-in it starts
 * is only accepted for the Spotify account the server already uses. Someone
 * holding the link still needs that account's Spotify login.
 */
async function renewFromLink(c: Ctx, req: Request): Promise<Response> {
  const token = new URL(req.url).searchParams.get("t") ?? "";
  if (!(await verifyLink(c.env.TOKEN_KEY, "renew", token, c.now()))) {
    return html("Link expired", "This renew link is invalid or older than 14 days. Open Trackr → Settings → Sync and devices and click “Renew Spotify sign-in”.", 400);
  }
  const user = (await authRow(c.db))?.spotify_user_id;
  if (!user) return html("Use the app instead", "The server doesn't know which Spotify account it belongs to yet, so it can't check this link. Open Trackr → Settings → Sync and devices and click “Renew Spotify sign-in”.", 409);
  return Response.redirect(await beginAuth(c, req, user), 302);
}

/** The signed-in Spotify user's id, or null if Spotify won't say. */
async function spotifyUserId(c: Ctx, accessToken: string): Promise<string | null> {
  try {
    const res = await c.fetch("https://api.spotify.com/v1/me", { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return null;
    const me = (await res.json()) as { id?: unknown };
    return typeof me.id === "string" ? me.id : null;
  } catch {
    return null;
  }
}

async function authCallback(c: Ctx, req: Request): Promise<Response> {
  const u = new URL(req.url);
  const state = u.searchParams.get("state") ?? "";
  if (u.searchParams.get("error")) return html("Sign-in cancelled", `Spotify said: ${u.searchParams.get("error")}. Start again from the app.`, 400);
  const pending = state
    ? await c.db
        .prepare("SELECT verifier, created_at, require_user FROM auth_pending WHERE state = ?")
        .bind(state)
        .first<{ verifier: string; created_at: number; require_user: string | null }>()
    : null;
  if (!pending || c.now() - pending.created_at > PENDING_AUTH_TTL_MS) {
    return html("Sign-in link expired", "This sign-in link is unknown or older than 10 minutes. Start again from the app.", 400);
  }
  await c.db.prepare("DELETE FROM auth_pending WHERE state = ?").bind(state).run();
  const code = u.searchParams.get("code");
  if (!code) return html("Sign-in failed", "Spotify did not return an authorization code.", 400);
  let set;
  try {
    set = await exchangeCode(c.authConfig(redirectUri(c, req)), code, pending.verifier);
  } catch (e) {
    return html("Sign-in failed", (e as Error).message, 502);
  }
  const now = c.now();
  const userId = await spotifyUserId(c, set.accessToken);
  if (pending.require_user && userId !== pending.require_user) {
    return html(
      "Wrong Spotify account",
      "This renew link only works for the Spotify account the server already uses. Nothing was changed. Log out of Spotify in this browser and try again with that account, or use Trackr → Settings → Sync and devices.",
      403,
    );
  }
  await c.db
    .prepare(
      `INSERT INTO auth(id, refresh_enc, access_enc, access_expires_at, scope, authorized_at, lock_until, error, error_at, spotify_user_id)
       VALUES (1, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)
       ON CONFLICT(id) DO UPDATE SET refresh_enc = excluded.refresh_enc, access_enc = excluded.access_enc,
         access_expires_at = excluded.access_expires_at, scope = excluded.scope, authorized_at = excluded.authorized_at,
         lock_until = NULL, error = NULL, error_at = NULL,
         spotify_user_id = coalesce(excluded.spotify_user_id, auth.spotify_user_id)`,
    )
    .bind(await seal(c.env.TOKEN_KEY, set.refreshToken), await seal(c.env.TOKEN_KEY, set.accessToken), set.expiresAt, set.scope, now, userId)
    .run();
  let note = "";
  try {
    const p = await pollSpotify(c, "sign-in");
    note = ` First sync fetched ${p.fetched} recent plays.`;
  } catch (e) {
    note = ` The first sync failed (${(e as Error).message}); the next scheduled one will retry.`;
  }
  return html("Connected to Spotify", `The sync server now records your plays every ${POLL_CRON_MINUTES} minutes, even when your devices are off.${note} You can close this tab.`);
}

const SHA = /^[0-9a-f]{64}$/;

async function putExportPart(c: Ctx, req: Request, sha: string, n: number): Promise<Response> {
  const u = new URL(req.url);
  const parts = intParam(u, "parts", 0, 0, MAX_PARTS + 1);
  const rawBytes = intParam(u, "raw_bytes", -1, -1, Number.MAX_SAFE_INTEGER);
  const name = (u.searchParams.get("name") ?? "").slice(0, 200);
  if (!SHA.test(sha) || parts < 1 || parts > MAX_PARTS || n < 0 || n >= parts || rawBytes < 0 || !name) {
    return err(400, "bad_request", "Need a lowercase hex sha256, name, raw_bytes and parts, with 0 <= part < parts <= 2000.");
  }
  const body = await req.text();
  if (body.length === 0 || body.length > MAX_PART_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.slice(-64))) {
    return err(413, "bad_part", `A part must be non-empty base64 of at most ${MAX_PART_CHARS} characters.`);
  }
  const existing = await c.db.prepare("SELECT parts, export_seq FROM exports WHERE sha256 = ?").bind(sha).first<{ parts: number; export_seq: number | null }>();
  if (existing?.export_seq) return json({ complete: true, seq: existing.export_seq, already: true });
  if (existing && existing.parts !== parts) {
    // A previous attempt chose a different split: start that file over.
    await c.db.batch([c.db.prepare("DELETE FROM export_parts WHERE sha256 = ?").bind(sha), c.db.prepare("DELETE FROM exports WHERE sha256 = ?").bind(sha)]);
  }
  await c.db.batch([
    c.db
      .prepare("INSERT INTO exports(sha256, name, raw_bytes, parts, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING")
      .bind(sha, name, rawBytes, parts, c.now()),
    c.db.prepare("INSERT OR REPLACE INTO export_parts(sha256, n, data) VALUES (?, ?, ?)").bind(sha, n, body),
  ]);
  return json({ complete: false, stored: n });
}

async function completeExport(c: Ctx, sha: string): Promise<Response> {
  if (!SHA.test(sha)) return err(400, "bad_request", "Bad sha256.");
  const ex = await c.db.prepare("SELECT parts, export_seq FROM exports WHERE sha256 = ?").bind(sha).first<{ parts: number; export_seq: number | null }>();
  if (!ex) return err(404, "not_found", "No upload with that sha256.");
  if (ex.export_seq) return json({ complete: true, seq: ex.export_seq, already: true });
  const have = await c.db.prepare("SELECT COUNT(*) AS n FROM export_parts WHERE sha256 = ?").bind(sha).first<{ n: number }>();
  if ((have?.n ?? 0) !== ex.parts) return err(409, "incomplete", `Have ${have?.n ?? 0} of ${ex.parts} parts.`);
  await c.db
    .prepare("UPDATE exports SET export_seq = (SELECT COALESCE(MAX(export_seq), 0) + 1 FROM exports) WHERE sha256 = ? AND export_seq IS NULL")
    .bind(sha)
    .run();
  const done = await c.db.prepare("SELECT export_seq FROM exports WHERE sha256 = ?").bind(sha).first<{ export_seq: number }>();
  return json({ complete: true, seq: done!.export_seq });
}

async function getExportPart(c: Ctx, sha: string, n: number): Promise<Response> {
  const r = await c.db.prepare("SELECT data FROM export_parts WHERE sha256 = ? AND n = ?").bind(sha, n).first<{ data: string }>();
  if (!r) return err(404, "not_found", "No such part.");
  return new Response(r.data, { headers: { "Content-Type": "text/plain", "Cache-Control": "private, max-age=31536000, immutable", ...CORS } });
}

async function deleteExport(c: Ctx, sha: string): Promise<Response> {
  await c.db.batch([c.db.prepare("DELETE FROM export_parts WHERE sha256 = ?").bind(sha), c.db.prepare("DELETE FROM exports WHERE sha256 = ?").bind(sha)]);
  return json({ deleted: true });
}

function errorResponse(e: unknown): Response {
  if (e instanceof AuthError) return err(e.code === "not_signed_in" ? 409 : 502, e.code ?? "auth_error", e.message);
  const status = (e as { status?: number }).status;
  if (status === 429) return err(503, "rate_limited", (e as Error).message);
  // Details go to the log (wrangler tail), not to the caller: database and
  // runtime errors can describe the schema or internals.
  console.error(e);
  return err(500, "internal", "Something went wrong on the server. Details are in its log (wrangler tail).");
}

/** Applies the CORS allowlist to a response (see Env.ALLOWED_ORIGINS). */
export function applyCors(req: Request, env: Env, res: Response): Response {
  const list = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!h.has(k)) h.set(k, v);
  if (list.length) {
    const origin = req.headers.get("Origin");
    if (origin && list.includes(origin)) h.set("Access-Control-Allow-Origin", origin);
    else h.delete("Access-Control-Allow-Origin");
    h.append("Vary", "Origin");
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

export async function handleRequest(req: Request, env: Env, deps: Deps = {}): Promise<Response> {
  return applyCors(req, env, await route(req, env, deps));
}

/** The authenticated caller: the shared API token, or one paired device. */
type Caller = { kind: "master" } | { kind: "device"; id: string };

const PAIRING_TTL_MS = 10 * 60_000;
const DEVICE_SEEN_RESOLUTION_MS = 60 * 60_000;

async function authenticate(c: Ctx, given: string): Promise<Caller | null> {
  if (!given) return null;
  if (await secretEquals(given, c.env.API_TOKEN)) return { kind: "master" };
  if (!given.startsWith("dev_")) return null;
  try {
    const hash = await sha256Hex(given);
    const d = await c.db.prepare("SELECT id FROM devices WHERE token_hash = ? AND revoked_at IS NULL").bind(hash).first<{ id: string }>();
    if (!d) return null;
    // At most one write per device per hour (D1 free plan: 100k rows written a day).
    await c.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ? AND last_seen_at < ?").bind(c.now(), d.id, c.now() - DEVICE_SEEN_RESOLUTION_MS).run();
    return { kind: "device", id: d.id };
  } catch {
    return null; // devices table not migrated yet
  }
}

async function devicesMigrated(c: Ctx): Promise<boolean> {
  return !!(await c.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'devices'").first());
}

async function createPairingCode(c: Ctx, by: Caller): Promise<Response> {
  if (!(await devicesMigrated(c))) return err(404, "not_migrated", "The server's database needs migration 0004 (npm run release).");
  const code = randomToken(18);
  await c.db.batch([
    c.db.prepare("DELETE FROM pairing_codes WHERE expires_at < ?").bind(c.now()),
    c.db.prepare("INSERT INTO pairing_codes(code_hash, expires_at, created_by) VALUES (?, ?, ?)").bind(await sha256Hex(code), c.now() + PAIRING_TTL_MS, by.kind === "master" ? "master" : by.id),
  ]);
  return json({ code, expires_at: c.now() + PAIRING_TTL_MS });
}

async function claimPairingCode(c: Ctx, req: Request): Promise<Response> {
  if (!(await devicesMigrated(c))) return err(404, "not_migrated", "The server's database needs migration 0004 (npm run release).");
  const body = (await req.json().catch(() => null)) as { code?: unknown; name?: unknown } | null;
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : "Device";
  if (!code) return err(400, "bad_request", "Missing pairing code.");
  const hash = await sha256Hex(code);
  // Single use: delete first; only the request that deleted the row gets a token.
  const del = await c.db.prepare("DELETE FROM pairing_codes WHERE code_hash = ? AND expires_at >= ?").bind(hash, c.now()).run();
  if (!del.meta?.changes) return err(401, "invalid_code", "This pairing code is wrong, already used, or older than 10 minutes. Make a new one.");
  const token = `dev_${randomToken(32)}`;
  const id = randomToken(9);
  await c.db.prepare("INSERT INTO devices(id, name, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)").bind(id, name, await sha256Hex(token), c.now(), c.now()).run();
  return json({ token, device_id: id, name });
}

async function listDevices(c: Ctx, me: Caller): Promise<Response> {
  if (!(await devicesMigrated(c))) return json({ devices: [], migrated: false });
  const r = await c.db.prepare("SELECT id, name, created_at, last_seen_at, revoked_at FROM devices ORDER BY created_at DESC").all();
  return json({ devices: r.results, migrated: true, me: me.kind === "device" ? me.id : "master" });
}

async function revokeDevice(c: Ctx, me: Caller, id: string): Promise<Response> {
  // A device may revoke itself (sign out); revoking others needs the main API token.
  if (me.kind === "device" && me.id !== id) return err(403, "forbidden", "Only the main API token can revoke other devices.");
  const r = await c.db.prepare("UPDATE devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").bind(c.now(), id).run();
  return json({ revoked: !!r.meta?.changes });
}

async function route(req: Request, env: Env, deps: Deps): Promise<Response> {
  const c = new Ctx(env, deps);
  const u = new URL(req.url);
  const path = u.pathname.replace(/\/+$/, "") || "/";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    if (path === "/" || path === "/health") return json({ ok: true, service: "trackr-sync", api_version: API_VERSION, commit: env.COMMIT });
    if (path === "/auth/callback" && req.method === "GET") return await authCallback(c, req);
    if (path === "/auth/renew" && req.method === "GET") {
      if (!env.TOKEN_KEY) return err(500, "not_configured", "TOKEN_KEY is not set.");
      return await renewFromLink(c, req);
    }
    if (!path.startsWith("/v1/")) return err(404, "not_found", "Not found.");

    if (!env.API_TOKEN || !env.TOKEN_KEY) return err(500, "not_configured", "Set the API_TOKEN and TOKEN_KEY secrets with `wrangler secret put`.");
    // Pairing: a one-time code (made on a paired device) buys a device token. No bearer.
    if (path === "/v1/pair" && req.method === "POST") return await claimPairingCode(c, req);
    const given = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const me = await authenticate(c, given);
    if (!me) return err(401, "unauthorized", "Missing, wrong or revoked token.");

    const m = req.method;
    if (path === "/v1/devices/pairing" && m === "POST") return await createPairingCode(c, me);
    if (path === "/v1/devices" && m === "GET") return await listDevices(c, me);
    const dev = path.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)$/);
    if (dev && m === "DELETE") return await revokeDevice(c, me, dev[1]!);
    if (path === "/v1/status" && m === "GET") return json(await status(c, req));
    if (path === "/v1/changes" && m === "GET") return await changes(c, req);
    if (path === "/v1/poll" && m === "POST") return json(await pollSpotify(c, "manual"));
    if (path === "/v1/edits" && m === "POST") return await pushEdits(c, req);
    if (path === "/v1/settings" && m === "GET") return await getSettings(c);
    if (path === "/v1/meta" && m === "GET") return await metaChanges(c, req);
    if (path === "/v1/meta" && m === "POST") return await pushMeta(c, req);
    if (path === "/v1/settings" && m === "PUT") return await putSettings(c, req);
    if (path === "/v1/reminders/test" && m === "POST") {
      const a = await authRow(c.db);
      const r = await sendMail(c.fetch, c.mail, testMail(a?.refresh_enc && a.authorized_at ? a.authorized_at + REFRESH_TOKEN_LIFETIME_MS : null));
      return json(r, r.ok ? 200 : 502);
    }
    if (path === "/v1/auth/start" && m === "POST") return await startAuth(c, req);
    if (path === "/v1/auth/sign-out" && m === "POST") {
      await c.db.prepare("DELETE FROM auth WHERE id = 1").run();
      return json({ signed_in: false });
    }
    if (path === "/v1/spotify/token" && m === "GET") {
      const t = await serverAccessToken(c, u.searchParams.get("force") === "1");
      return json({ access_token: t.token, expires_at: t.expiresAt });
    }
    const part = path.match(/^\/v1\/exports\/([^/]+)\/parts\/(\d+)$/);
    if (part && m === "PUT") return await putExportPart(c, req, part[1]!, Number(part[2]));
    if (part && m === "GET") return await getExportPart(c, part[1]!, Number(part[2]));
    const complete = path.match(/^\/v1\/exports\/([^/]+)\/complete$/);
    if (complete && m === "POST") return await completeExport(c, complete[1]!);
    const one = path.match(/^\/v1\/exports\/([^/]+)$/);
    // Uploaded history is the hardest data to replace, and no app deletes it: a lost or
    // stolen device must not be able to.
    if (one && m === "DELETE" && me.kind !== "master") return err(403, "forbidden", "Only the main API token can delete uploaded history.");
    if (one && m === "DELETE") return await deleteExport(c, one[1]!);
    return err(404, "not_found", "Not found.");
  } catch (e) {
    return errorResponse(e);
  }
}

/** Cron entry point. Errors are logged (visible in `wrangler tail` and poll_log), never thrown. */
export async function handleScheduled(env: Env, deps: Deps = {}): Promise<PollResult | { error: string }> {
  const c = new Ctx(env, deps);
  let out: PollResult | { error: string };
  try {
    out = await pollSpotify(c, "cron");
  } catch (e) {
    console.error("poll failed", e);
    out = { error: String((e as Error).message ?? e) };
  }
  try {
    await checkReminders(c);
  } catch (e) {
    console.error("reminder check failed", e);
  }
  return out;
}

// ======================================================================== reminders

async function renewLink(c: Ctx): Promise<string | null> {
  const origin = c.env.REDIRECT_URI ? new URL(c.env.REDIRECT_URI).origin : await kvGet(c.db, "public_origin");
  if (!origin) return null;
  const t = await signLink(c.env.TOKEN_KEY, "renew", c.now() + RENEW_LINK_TTL_MS);
  return `${origin}/auth/renew?t=${encodeURIComponent(t)}`;
}

/** Sends `mail` once per `key`. A failed send isn't recorded, so the next cron retries it. */
async function sendOnce(c: Ctx, key: string, build: () => Promise<Mail>): Promise<boolean> {
  if (await c.db.prepare("SELECT 1 AS x FROM reminders_sent WHERE key = ?").bind(key).first()) return false;
  const r = await sendMail(c.fetch, c.mail, await build());
  if (!r.ok) {
    console.error(`reminder ${key} not sent: ${r.detail}`);
    return false;
  }
  await c.db.prepare("INSERT OR IGNORE INTO reminders_sent(key, sent_at, ok, detail) VALUES (?, ?, 1, ?)").bind(key, c.now(), r.detail).run();
  return true;
}

/**
 * Runs after each cron poll. Two kinds of email, each sent once:
 * - 3 days before Spotify's 6-month sign-in expiry (keyed by the sign-in time,
 *   so renewing re-arms it for the next cycle);
 * - on failure: the sign-in was lost (revoked or expired), or polling has
 *   failed for 6 hours (once per outage).
 * Spotify only issues a new refresh token after an interactive login, so
 * the server cannot renew by itself; it can only make renewing one click.
 */
export async function checkReminders(c: Ctx): Promise<string[]> {
  if (!mailConfigured(c.mail)) return [];
  const sent: string[] = [];
  const now = c.now();
  const auth = await authRow(c.db);
  if (auth?.refresh_enc && auth.authorized_at) {
    const reauthBy = auth.authorized_at + REFRESH_TOKEN_LIFETIME_MS;
    if (reauthBy - now <= REMINDER_DAYS_BEFORE * DAY_MS) {
      const key = `expiry:${auth.authorized_at}`;
      if (await sendOnce(c, key, async () => expiryMail(reauthBy, now, await renewLink(c)))) sent.push(key);
    }
    const lastSuccess = Number((await kvGet(c.db, "poll.last_success_at")) ?? 0);
    const since = Math.max(lastSuccess, auth.authorized_at);
    if (now - since >= STALLED_AFTER_MS) {
      const last = await c.db.prepare("SELECT error FROM poll_log ORDER BY poll_id DESC LIMIT 1").first<{ error: string | null }>();
      if (last?.error) {
        const key = `stalled:${since}`;
        if (await sendOnce(c, key, async () => stalledMail(lastSuccess || null, last.error!))) sent.push(key);
      }
    }
  } else if (auth?.error && auth.error_at) {
    const key = `auth-failed:${auth.error_at}`;
    if (await sendOnce(c, key, async () => authFailedMail(auth.error!, await renewLink(c)))) sent.push(key);
  }
  return sent;
}

export { randomToken };
