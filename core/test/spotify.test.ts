import { test } from "node:test";
import assert from "node:assert/strict";
import { apiTrack, clientWith, file, freshDb, row } from "./helpers.js";
import { codeChallengeS256, buildAuthorizeUrl, parseRedirect, AuthError } from "../src/spotify/auth.js";
import { syncRecentlyPlayed, listSyncGaps, PollScheduler } from "../src/spotify/sync.js";
import { EnrichmentQueue } from "../src/spotify/enrichment.js";
import { importExport } from "../src/importer/export-importer.js";
import { StatsEngine } from "../src/stats/engine.js";
import { NodeLoopbackListener } from "../src/spotify/node-loopback.js";

const A1 = { id: "ar1", name: "Artist One" };

test("PKCE S256 matches the RFC 7636 test vector", async () => {
  assert.equal(await codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("authorize URL and redirect validation", async () => {
  const req = await buildAuthorizeUrl({ clientId: "cid", redirectUri: "http://127.0.0.1:43821/callback" });
  const u = new URL(req.url);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(u.searchParams.get("scope"), "user-read-recently-played user-top-read user-read-currently-playing playlist-read-private");
  assert.equal(parseRedirect(`http://127.0.0.1:43821/callback?code=abc&state=${req.state}`, req.state), "abc");
  assert.throws(() => parseRedirect("http://127.0.0.1:43821/callback?code=abc&state=evil", req.state), AuthError);
  assert.throws(() => parseRedirect("http://127.0.0.1:43821/callback?error=access_denied", req.state), AuthError);
});

test("loopback listener receives the redirect", async () => {
  const l = await NodeLoopbackListener.start(0 + 43_999);
  const wait = l.waitForRedirect(2000);
  await fetch("http://127.0.0.1:43999/callback?code=x&state=y");
  assert.match(await wait, /code=x/);
  await l.close();
});

test("sync inserts plays with estimated duration and metadata, and is idempotent", async () => {
  const db = await freshDb();
  const items = [
    { track: apiTrack("t1", "One", A1, 200_000), played_at: "2024-05-01T10:05:00.000Z", context: null },
    { track: apiTrack("t2", "Two", A1, 100_000), played_at: "2024-05-01T10:00:00.000Z", context: null },
  ];
  const { client, secrets } = await clientWith(() => ({ status: 200, body: { items, cursors: null, next: null } }));
  const r1 = await syncRecentlyPlayed(db, client, { timeZone: "UTC" });
  assert.deepEqual([r1.fetched, r1.inserted], [2, 2]);
  const r2 = await syncRecentlyPlayed(db, client, { timeZone: "UTC" });
  assert.equal(r2.inserted, 0);
  const [p] = await db.select<{ ms_played: number; ms_estimated: number }>("SELECT ms_played, ms_estimated FROM plays WHERE track_key='spotify:track:t1'");
  assert.deepEqual({ ...p }, { ms_played: 200_000, ms_estimated: 1 });
  const top = await new StatsEngine(db).topTracks();
  assert.equal(top[0]!.imageSmall, "https://img/t1/300");
  // refresh token rotation was persisted
  assert.equal(await secrets.get("spotify.refresh_token"), "RT2");
});

test("sync skips plays already covered by an export import", async () => {
  const db = await freshDb();
  await importExport(db, [file("Streaming_History_Audio_1.json", [row({ ts: "2024-05-01T10:05:03Z", spotify_track_uri: "spotify:track:t1" })])]);
  const items = [{ track: apiTrack("t1", "One", A1), played_at: "2024-05-01T10:05:00.000Z", context: null }];
  const { client } = await clientWith(() => ({ status: 200, body: { items, cursors: null, next: null } }));
  const r = await syncRecentlyPlayed(db, client);
  assert.equal(r.inserted, 0);
});

test("sync detects a gap when a full page starts after the last known play", async () => {
  const db = await freshDb();
  const mk = (start: number) =>
    Array.from({ length: 50 }, (_, i) => ({ track: apiTrack(`t${start + i}`, `T${i}`, A1), played_at: new Date(Date.UTC(2024, 0, 1) + (start + i) * 240_000).toISOString(), context: null }));
  let page = mk(0);
  const { client } = await clientWith(() => ({ status: 200, body: { items: page, cursors: null, next: null } }));
  await syncRecentlyPlayed(db, client);
  page = mk(100); // 50 plays were never seen
  const r = await syncRecentlyPlayed(db, client);
  assert.ok(r.gap);
  assert.equal((await listSyncGaps(db)).length, 1);
});

test("client refreshes on 401 and waits out a short 429", async () => {
  const db = await freshDb();
  let n = 0;
  const { client, calls } = await clientWith(() => {
    n++;
    if (n === 1) return { status: 401, body: { error: { status: 401, message: "expired" } } };
    if (n === 2) return { status: 429, headers: { "Retry-After": "2" }, body: { error: { status: 429, message: "Too many requests" } } };
    return { status: 200, body: { items: [], cursors: null, next: null } };
  });
  const r = await syncRecentlyPlayed(db, client);
  assert.equal(r.fetched, 0);
  assert.equal(calls.filter((c) => c.startsWith("POST /api/token")).length, 2); // initial + forced refresh
});

test("enrichment fills most-played tracks first, then artists, and pauses on long 429", async () => {
  const db = await freshDb();
  await importExport(db, [
    file("Streaming_History_Audio_1.json", [
      row({ ts: "2024-01-01T00:00:00Z", spotify_track_uri: "spotify:track:rare", master_metadata_album_album_name: "Album rare" }),
      row({ ts: "2024-01-02T00:00:00Z", spotify_track_uri: "spotify:track:hot", master_metadata_album_album_name: "Album hot" }),
      row({ ts: "2024-01-03T00:00:00Z", spotify_track_uri: "spotify:track:hot", master_metadata_album_album_name: "Album hot" }),
      row({ ts: "2024-01-04T00:00:00Z", spotify_track_uri: "spotify:track:gone", master_metadata_album_album_name: "Album gone" }),
    ]),
  ]);
  let limited = false;
  const { client, calls } = await clientWith((url) => {
    if (limited) return { status: 429, headers: { "Retry-After": "3600" }, body: { error: { status: 429, message: "Too many requests", reason: "QUOTA_EXCEEDED" } } };
    const id = url.pathname.split("/").pop()!;
    if (url.pathname.startsWith("/v1/tracks/")) {
      if (id === "gone") return { status: 404, body: { error: { status: 404, message: "Not found" } } };
      return { status: 200, body: apiTrack(id, `Name ${id}`, A1) };
    }
    if (url.pathname.startsWith("/v1/artists/")) return { status: 200, body: { id, name: "Artist One", genres: ["indie"], images: [{ url: "https://a/640", width: 640, height: 640 }] } };
    return { status: 500 };
  });
  const q = new EnrichmentQueue(db, client, { sleep: async () => {} });
  const p = await q.run();
  assert.deepEqual([p.tracksDone, p.artistsDone, p.failed, p.remainingTracks, p.remainingArtists], [2, 1, 1, 0, 0]);
  const trackCalls = calls.filter((c) => c.startsWith("GET /v1/tracks/"));
  assert.equal(trackCalls[0], "GET /v1/tracks/hot");
  // Export names are preserved; metadata attached.
  const [t] = await db.select<{ name: string; album_id: string }>("SELECT name, album_id FROM tracks WHERE track_key='spotify:track:hot'");
  assert.deepEqual({ ...t }, { name: "Song A", album_id: "alb_hot" });
  const detail = await new StatsEngine(db).artistDetail("Artist One");
  assert.deepEqual(detail.genres, ["indie"]);

  // Long rate limit: run stops and reports the pause instead of sleeping an hour.
  await db.execute("UPDATE tracks SET enriched_at = NULL WHERE track_key='spotify:track:hot'");
  limited = true;
  const p2 = await q.run();
  assert.equal(p2.pausedForMs, 3_600_000);
  assert.equal(p2.remainingTracks, 1);
});

test("poll scheduler never overlaps runs", async () => {
  let active = 0;
  let maxActive = 0;
  let runs = 0;
  let tick: () => void = () => {};
  const s = new PollScheduler(
    async () => {
      active++;
      runs++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
    },
    1000,
    undefined,
    { setInterval: (f) => ((tick = f), 1), clearInterval: () => {} },
  );
  s.start();
  tick();
  tick();
  await s.runNow();
  assert.equal(maxActive, 1);
  assert.equal(runs, 1);
  s.stop();
});


test("SpotifyClient calls the global fetch unbound, as browsers require", async () => {
  const { SpotifyClient } = await import("../src/spotify/client.js");
  const real = globalThis.fetch;
  // Mimic WebView2/Chrome: fetch throws "Illegal invocation" unless `this` is the global (or undefined).
  globalThis.fetch = function (this: unknown) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return Promise.resolve(new Response(null, { status: 204 }));
  } as typeof fetch;
  try {
    const c = new SpotifyClient({ accessToken: async () => "t", forceRefresh: async () => {}, isSignedIn: async () => true } as never, { maxRetries: 0 });
    assert.equal(await c.currentlyPlaying(), null);
  } finally {
    globalThis.fetch = real;
  }
});

test("re-syncing the same plays writes nothing that invalidates caches; an empty pull only commits the cursor", async () => {
  const { ingestPlayHistory } = await import("../src/spotify/sync.js");
  const { dataRevision } = await import("../src/db/schema.js");
  const db = await freshDb();
  const items = [
    { track: apiTrack("t1", "One", A1, 200_000), played_at: "2024-05-01T10:05:00.000Z", context: null },
    { track: apiTrack("t2", "Two", A1, 100_000), played_at: "2024-05-01T10:00:00.000Z", context: null },
  ];
  const first = await ingestPlayHistory(db, items, { timeZone: "UTC" });
  assert.equal(first.inserted, 2);
  const rev = await dataRevision(db);
  assert.ok(rev > 0);
  const again = await ingestPlayHistory(db, items, { timeZone: "UTC" });
  assert.equal(again.inserted, 0);
  assert.equal(await dataRevision(db), rev, "no data change, no revision bump");
  // A changed album image is a real change.
  const t1 = apiTrack("t1", "One", A1, 200_000);
  t1.album.images = [{ url: "https://i.scdn.co/new-large", width: 640, height: 640 }];
  await ingestPlayHistory(db, [{ ...items[0]!, track: t1 }], { timeZone: "UTC" });
  assert.ok((await dataRevision(db)) > rev);
  const rev2 = await dataRevision(db);
  const logBefore = (await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM sync_log"))[0]!.n;
  const empty = await ingestPlayHistory(db, [], { timeZone: "UTC", extra: [{ sql: "INSERT INTO kv(key, value) VALUES ('cursor', '7')" }] });
  assert.deepEqual(empty, { fetched: 0, inserted: 0, gap: null });
  assert.equal(await dataRevision(db), rev2);
  assert.equal((await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM sync_log"))[0]!.n, logBefore);
  assert.equal((await db.select<{ value: string }>("SELECT value FROM kv WHERE key = 'cursor'"))[0]!.value, "7");
});

test("enrichment: offline or signed-out errors stop the run without using up attempts; one revision bump per batch", async () => {
  const { dataRevision } = await import("../src/db/schema.js");
  const db = await freshDb();
  await importExport(db, [
    file("Streaming_History_Audio_1.json", [
      row({ ts: "2024-01-01T00:00:00Z", spotify_track_uri: "spotify:track:a", master_metadata_album_album_name: "Album a" }),
      row({ ts: "2024-01-02T00:00:00Z", spotify_track_uri: "spotify:track:b", master_metadata_album_album_name: "Album b" }),
    ]),
  ]);
  let mode: "offline" | "forbidden" | "ok" = "offline";
  const { client } = await clientWith((url) => {
    if (mode === "offline") throw new TypeError("Failed to fetch");
    if (mode === "forbidden") return { status: 403, body: { error: { status: 403, message: "User not registered in the Developer Dashboard" } } };
    const id = url.pathname.split("/").pop()!;
    if (url.pathname.startsWith("/v1/tracks/")) return { status: 200, body: apiTrack(id, `Name ${id}`, A1) };
    return { status: 200, body: { id, name: "Artist One", images: [{ url: "https://a/640", width: 640, height: 640 }] } };
  });
  const q = new EnrichmentQueue(db, client, { sleep: async () => {} });
  for (const m of ["offline", "forbidden"] as const) {
    mode = m;
    const p = await q.run();
    assert.ok(p.stoppedBy, `${m}: run reports why it stopped`);
    assert.equal(p.failed, 0);
    const n = (await db.select<{ n: number }>("SELECT MAX(enrich_attempts) AS n FROM tracks"))[0]!.n;
    assert.equal(n, 0, `${m}: no attempts used`);
  }
  mode = "ok";
  const before = await dataRevision(db);
  const p = await q.run();
  assert.deepEqual([p.tracksDone, p.artistsDone, p.stoppedBy], [2, 1, null]);
  // One batch of tracks + one batch of artists = two bumps, not three.
  assert.equal((await dataRevision(db)) - before, 2);
  const [a] = await db.select<{ image_url: string }>("SELECT image_url FROM artists WHERE artist_id = 'ar1'");
  assert.equal(a!.image_url, "https://a/640");
});

test("enrichment runner: one run at a time, holds through a long rate limit, then resumes", async () => {
  const { EnrichmentRunner } = await import("../src/spotify/enrichment.js");
  const db = await freshDb();
  await importExport(db, [file("Streaming_History_Audio_1.json", [row({ ts: "2024-01-01T00:00:00Z", spotify_track_uri: "spotify:track:a" })])]);
  let limited = true;
  const { client } = await clientWith((url) => {
    if (limited) return { status: 429, headers: { "Retry-After": "600" }, body: { error: { status: 429, message: "Too many" } } };
    const id = url.pathname.split("/").pop()!;
    if (url.pathname.startsWith("/v1/tracks/")) return { status: 200, body: apiTrack(id, `Name ${id}`, A1) };
    return { status: 200, body: { id, name: "Artist One", images: [] } };
  });
  let now = 0;
  const timers: { f: () => void; at: number }[] = [];
  let batches = 0;
  const r = new EnrichmentRunner(() => new EnrichmentQueue(db, client, { sleep: async () => {}, now: () => now }), {
    now: () => now,
    setTimeout: (f, ms) => timers.push({ f, at: now + ms }),
    clearTimeout: () => {},
    onBatch: () => batches++,
  });
  const a = r.kick();
  assert.equal(r.kick(), a, "a second kick joins the running one");
  await a;
  assert.equal(timers.length, 1);
  assert.ok(timers[0]!.at >= 600_000);
  await r.kick(); // still held: no request
  const n = (await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM tracks WHERE enriched_at IS NOT NULL"))[0]!.n;
  assert.equal(n, 0);
  limited = false;
  now = timers[0]!.at;
  timers[0]!.f();
  await r.kick();
  const m = (await db.select<{ m: number }>("SELECT COUNT(*) AS m FROM tracks WHERE enriched_at IS NOT NULL"))[0]!.m;
  assert.equal(m, 1);
  assert.ok(batches > 0);
});

test("enrichment: artist photos don't wait for every track; tracks and artists take turns", async () => {
  const db = await freshDb();
  const ids = ["t1", "t2", "t3", "t4"];
  await importExport(db, [
    file("Streaming_History_Audio_1.json", ids.flatMap((id, i) =>
      // t1 most played, then t2, ...
      Array.from({ length: 4 - i }, (_, k) => row({ ts: `2024-01-0${i + 1}T0${k}:00:00Z`, spotify_track_uri: `spotify:track:${id}`, master_metadata_album_album_name: `Album ${id}` })))),
  ]);
  const { client, calls } = await clientWith((url) => {
    const id = url.pathname.split("/").pop()!;
    if (url.pathname.startsWith("/v1/tracks/")) return { status: 200, body: apiTrack(id, `Name ${id}`, { id: `ar_${id}`, name: `Artist ${id}` }) };
    return { status: 200, body: { id, name: `Artist ${id.slice(3)}`, images: [{ url: `https://a/${id}`, width: 640, height: 640 }] } };
  });
  const p = await new EnrichmentQueue(db, client, { sleep: async () => {}, batchSize: 2 }).run();
  assert.deepEqual([p.tracksDone, p.artistsDone], [4, 4]);
  const api = calls.filter((c) => c.startsWith("GET /v1/")).map((c) => c.replace("GET /v1/", ""));
  assert.deepEqual(api, [
    "tracks/t1", "tracks/t2", "artists/ar_t1", "artists/ar_t2",
    "tracks/t3", "tracks/t4", "artists/ar_t3", "artists/ar_t4",
  ]);
});

test("enrichment: Spotify's long wait is kept across restarts, widens the spacing, and shows in the status", async () => {
  const { readEnrichmentState, MAX_INTERVAL_MS } = await import("../src/spotify/enrichment.js");
  const db = await freshDb();
  await importExport(db, [
    file("Streaming_History_Audio_1.json", [
      row({ ts: "2024-01-01T00:00:00Z", spotify_track_uri: "spotify:track:a" }),
      row({ ts: "2024-01-02T00:00:00Z", spotify_track_uri: "spotify:track:b" }),
    ]),
  ]);
  let mode: "ok-once" | "limited" | "offline" | "ok" = "ok-once";
  const { client, calls } = await clientWith((url) => {
    if (mode === "offline") throw new TypeError("Failed to fetch");
    if (mode === "limited") return { status: 429, headers: { "Retry-After": "14400" }, body: { error: { status: 429, message: "Too many", reason: "QUOTA_EXCEEDED" } } };
    if (mode === "ok-once") mode = "limited";
    const id = url.pathname.split("/").pop()!;
    if (url.pathname.startsWith("/v1/tracks/")) return { status: 200, body: apiTrack(id, `Name ${id}`, A1) };
    return { status: 200, body: { id, name: "Artist One", images: [] } };
  });
  let now = 1_000_000;
  const sleeps: number[] = [];
  const queue = () => new EnrichmentQueue(db, client, { sleep: async (ms) => void sleeps.push(ms), now: () => now, minIntervalMs: 500 });

  const p1 = await queue().run();
  assert.equal(p1.tracksDone, 1);
  assert.equal(p1.pausedForMs, 14_400_000);
  let st = await readEnrichmentState(db);
  assert.equal(st.holdUntil, now + 14_400_000);
  assert.equal(st.intervalMs, 1000, "spacing doubled (at least 1 s)");
  assert.equal(st.rateLimits, 1);

  // "Restart": a new queue asks Spotify nothing until the wait is over.
  const before = calls.length;
  now += 60_000;
  const p2 = await queue().run();
  assert.equal(calls.length, before, "no request during Spotify's wait");
  assert.equal(p2.pausedForMs, 14_400_000 - 60_000);
  const realNow = Date.now;
  Date.now = () => now; // enrichmentStatus reads the wall clock
  try {
    const s = await new StatsEngine(db).enrichmentStatus();
    assert.equal(s.pausedUntil, st.holdUntil);
  } finally {
    Date.now = realNow;
  }

  // Offline after the wait: reported, then cleared by a clean run, which also eases the spacing.
  now = st.holdUntil + 1;
  mode = "offline";
  const p3 = await queue().run();
  assert.ok(p3.stoppedBy);
  st = await readEnrichmentState(db);
  assert.match(st.lastError ?? "", /fetch/i);
  mode = "ok";
  sleeps.length = 0;
  const p4 = await queue().run();
  assert.equal(p4.stoppedBy, null);
  assert.ok(sleeps.length > 0 && sleeps.every((ms) => ms === 1000), "the run used the widened spacing");
  st = await readEnrichmentState(db);
  assert.equal(st.lastError, null);
  assert.equal(st.intervalMs, 850);
  assert.ok(MAX_INTERVAL_MS >= 1000);
});

/** An export of `albums` albums with `per` tracks each, and a Spotify that knows them. */
async function albumLibrary(albums: number, per: number, opts: { listed?: (id: string) => boolean; albumStatus?: number } = {}) {
  const db = await freshDb();
  const rows = [];
  for (let a = 0; a < albums; a++) for (let t = 0; t < per; t++) {
    rows.push(row({
      ts: new Date(Date.UTC(2024, 0, 1, 0, rows.length)).toISOString().replace(".000Z", "Z"),
      spotify_track_uri: `spotify:track:a${a}t${t}`, master_metadata_track_name: `T${a}.${t}`,
      master_metadata_album_artist_name: "Artist One", master_metadata_album_album_name: `Album ${a}`,
    }));
  }
  await importExport(db, [file("Streaming_History_Audio_1.json", rows)]);
  const album = (a: string) => ({ ...apiTrack("x", "x", A1).album, id: `alb${a}`, name: `Album ${a}` });
  const { client, calls } = await clientWith((url) => {
    const id = url.pathname.split("/").pop()!;
    if (url.pathname.startsWith("/v1/tracks/")) return { status: 200, body: { ...apiTrack(id, id, A1), album: album(/^a(\d+)/.exec(id)![1]!) } };
    if (url.pathname.startsWith("/v1/albums/")) {
      if (opts.albumStatus) return { status: opts.albumStatus, body: { error: { message: "no" } } };
      const a = id.slice(3);
      const items = Array.from({ length: per + 2 }, (_, t) => `a${a}t${t}`).filter(opts.listed ?? (() => true))
        .map((tid) => ({ id: tid, uri: `spotify:track:${tid}`, name: tid, duration_ms: 123_000, explicit: true, artists: [{ ...A1, uri: "" }, { id: "feat", name: "Guest", uri: "" }] }));
      return { status: 200, body: { ...album(a), tracks: { items } } };
    }
    return { status: 200, body: { id, name: id === "feat" ? "Guest" : "Artist One", images: [] } };
  });
  const api = (kind: string) => calls.filter((c) => c.startsWith(`GET /v1/${kind}/`)).length;
  const count = async (where: string) => (await db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM tracks WHERE ${where}`))[0]!.n;
  return { db, client, calls, api, count };
}

test("enrichment: one lookup per album brings all the artwork, a second fills in every track", async () => {
  const { db, client, calls, api, count } = await albumLibrary(5, 10);
  const q = new EnrichmentQueue(db, client, { sleep: async () => {} });
  // Artwork for all 50 tracks after 6 requests: 5 albums and the artist's photo.
  await q.run(6);
  assert.equal(calls.filter((c) => c.startsWith("GET /v1/")).length, 6);
  assert.equal(await count("album_id IS NOT NULL"), 50);
  const s = await new StatsEngine(db).enrichmentStatus();
  assert.deepEqual([s.tracks.withArtwork, s.tracks.enriched], [50, 5]);

  const p = await q.run();
  assert.deepEqual([p.remainingTracks, p.remainingArtists, p.failed], [0, 0, 0]);
  assert.deepEqual([api("tracks"), api("albums")], [5, 5]);
  assert.equal(await count("1"), 50, "album tracks that were never played are not added");
  assert.equal(await count("duration_ms = 123000 AND explicit = 1"), 45);
  const [f] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM track_artists WHERE artist_id = 'feat' AND position = 1");
  assert.equal(f!.n, 45, "featured artists are kept");
});

test("enrichment: tracks an album doesn't list, or an album that fails, fall back to single lookups", async () => {
  const other = await albumLibrary(1, 6, { listed: (id) => !["a0t4", "a0t5"].includes(id) });
  await new EnrichmentQueue(other.db, other.client, { sleep: async () => {} }).run();
  assert.equal(await other.count("enriched_at IS NULL"), 0);
  assert.equal(other.api("albums"), 1, "the album is asked for once");
  assert.ok(other.api("tracks") <= 3);

  const gone = await albumLibrary(1, 4, { albumStatus: 404 });
  await new EnrichmentQueue(gone.db, gone.client, { sleep: async () => {} }).run();
  assert.equal(await gone.count("enriched_at IS NULL"), 0);
  assert.deepEqual([gone.api("albums"), gone.api("tracks")], [1, 4]);
});

test("enrichment: a relinked answer is stored under the track that was asked for", async () => {
  const db = await freshDb();
  await importExport(db, [file("Streaming_History_Audio_1.json", [row({ ts: "2024-01-01T00:00:00Z", spotify_track_uri: "spotify:track:old" })])]);
  const { client, calls } = await clientWith((url) =>
    url.pathname.startsWith("/v1/tracks/") ? { status: 200, body: apiTrack("new", "New", A1) } : { status: 200, body: { id: "ar1", name: "Artist One", images: [] } });
  const p = await new EnrichmentQueue(db, client, { sleep: async () => {} }).run(20);
  assert.equal(p.remainingTracks, 0);
  assert.equal(calls.filter((c) => c.startsWith("GET /v1/tracks/")).length, 1);
  assert.deepEqual((await db.select<{ track_key: string }>("SELECT track_key FROM tracks")).map((r) => r.track_key), ["spotify:track:old"]);
});

test("enrichment: art already found by a sync or another device is shared without a request", async () => {
  const { db, client, calls, count } = await albumLibrary(2, 5);
  await new EnrichmentQueue(db, client, { sleep: async () => {} }).run(3);
  await db.execute("UPDATE tracks SET album_id = NULL WHERE enriched_at IS NULL");
  const before = calls.length;
  await new EnrichmentQueue(db, client, { sleep: async () => {} }).run(0);
  assert.equal(calls.length, before);
  assert.equal(await count("album_id IS NULL"), 0);
});
