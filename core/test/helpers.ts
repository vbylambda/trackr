import { NodeSqliteAdapter } from "../src/db/node-adapter.js";
import { migrate } from "../src/db/schema.js";
import type { ExportFile, ExtendedHistoryRow } from "../src/importer/export-importer.js";
import { TokenManager, MemorySecretStore } from "../src/spotify/auth.js";
import { SpotifyClient, type Track } from "../src/spotify/client.js";

export async function freshDb() {
  const db = new NodeSqliteAdapter(":memory:");
  await migrate(db);
  return db;
}

export function row(over: Partial<ExtendedHistoryRow> & { ts: string }): ExtendedHistoryRow {
  return {
    platform: "Windows 10 (10.0.19045; x64)",
    ms_played: 200_000,
    conn_country: "GB",
    master_metadata_track_name: "Song A",
    master_metadata_album_artist_name: "Artist One",
    master_metadata_album_album_name: "Album X",
    spotify_track_uri: "spotify:track:aaa",
    episode_name: null,
    episode_show_name: null,
    spotify_episode_uri: null,
    reason_start: "trackdone",
    reason_end: "trackdone",
    shuffle: false,
    skipped: false,
    offline: false,
    incognito_mode: false,
    ...over,
  };
}

export function file(name: string, rows: ExtendedHistoryRow[]): ExportFile {
  return { name, text: JSON.stringify(rows) };
}

export function apiTrack(id: string, name: string, artist: { id: string; name: string }, durationMs = 180_000): Track {
  return {
    id,
    uri: `spotify:track:${id}`,
    name,
    duration_ms: durationMs,
    explicit: false,
    type: "track",
    album: {
      id: `alb_${id}`,
      name: `Album of ${name}`,
      album_type: "album",
      release_date: "2020-01-01",
      images: [
        { url: `https://img/${id}/640`, width: 640, height: 640 },
        { url: `https://img/${id}/300`, width: 300, height: 300 },
        { url: `https://img/${id}/64`, width: 64, height: 64 },
      ],
      artists: [{ ...artist, uri: `spotify:artist:${artist.id}` }],
    },
    artists: [{ ...artist, uri: `spotify:artist:${artist.id}` }],
    external_ids: { isrc: `ISRC${id}` },
  };
}

type Handler = (url: URL, init?: RequestInit) => { status: number; body?: unknown; headers?: Record<string, string> };

/** A fetch stand-in that routes by path and records calls. */
export function fakeFetch(handler: Handler) {
  const calls: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    const r = handler(url, init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: { "Content-Type": "application/json", ...(r.headers ?? {}) },
    });
  }) as typeof fetch;
  return { fetch: f, calls };
}

/** A signed-in client whose token endpoint always succeeds. */
export async function clientWith(handler: Handler) {
  const ff = fakeFetch((url, init) => {
    if (url.hostname === "accounts.spotify.com") {
      return { status: 200, body: { access_token: "AT", expires_in: 3600, refresh_token: "RT2", scope: "" } };
    }
    return handler(url, init);
  });
  const cfg = { clientId: "cid", redirectUri: "http://127.0.0.1:43821/callback", fetch: ff.fetch };
  const secrets = new MemorySecretStore();
  await secrets.set("spotify.refresh_token", "RT1");
  const tokens = new TokenManager(cfg, secrets);
  const client = new SpotifyClient(tokens, { fetch: ff.fetch, sleep: async () => {} });
  return { client, tokens, secrets, calls: ff.calls };
}
