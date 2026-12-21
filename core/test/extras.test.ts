import { test } from "node:test";
import assert from "node:assert/strict";
import { apiTrack, clientWith, file, freshDb, row } from "./helpers.js";
import { ingestPlayHistory } from "../src/spotify/sync.js";
import { importExport } from "../src/importer/export-importer.js";
import { normaliseContext, refreshPlaylistNames } from "../src/spotify/playlists.js";
import { deletePlays, editPlay } from "../src/edits/edits.js";
import { StatsEngine } from "../src/stats/engine.js";
import { Insights, lastMilestone, nextMilestone, type PlayLogData } from "../src/stats/insights.js";

const T0 = Date.parse("2026-12-10T12:00:00Z");
const MIN = 60_000;
const A = { id: "a1", name: "Artist One" };
const iso = (t: number) => new Date(t).toISOString();
const pl = (id: string) => ({ type: "playlist", uri: `spotify:playlist:${id}` });
const play = (id: string, t: number, context: { type: string; uri: string } | null) => ({ track: apiTrack(id, `Song ${id}`, A), played_at: iso(t), context });

async function live() {
  const db = await freshDb();
  await ingestPlayHistory(db, [
    play("x", T0, pl("p1")),
    play("y", T0 + 10 * MIN, pl("p1")),
    play("x", T0 + 20 * MIN, { type: "playlist", uri: "spotify:user:alex:playlist:p1" }),
    play("z", T0 + 30 * MIN, pl("p2")),
    play("z", T0 + 40 * MIN, { type: "collection", uri: "spotify:user:alex:collection" }),
    play("z", T0 + 50 * MIN, { type: "album", uri: "spotify:album:q" }),
    play("z", T0 + 60 * MIN, null),
  ], { timeZone: "UTC" });
  return { db, stats: new StatsEngine(db, { timeZone: "UTC" }) };
}
const list = async (s: StatsEngine, r = {}) => (await s.topPlaylists(r)).map((p) => [p.id, p.plays, p.tracks]);

test("contexts: old URI styles and Liked Songs become one place, without the user name", () => {
  assert.deepEqual(normaliseContext({ type: "playlist", uri: "spotify:user:alex:playlist:p1" }), { type: "playlist", uri: "spotify:playlist:p1" });
  assert.deepEqual(normaliseContext({ type: "collection", uri: "spotify:user:alex:collection" }), { type: "collection", uri: "spotify:collection" });
  assert.equal(normaliseContext(null), null);
});

test("top playlists, one playlist, its history and where plays started", async () => {
  const { stats } = await live();
  assert.deepEqual(await list(stats), [["p1", 3, 2], ["liked", 1, 1], ["p2", 1, 1]]);
  assert.deepEqual(await list(stats, { to: "2026-12-09" }), []);
  const d = await stats.playlistDetail("p1");
  assert.deepEqual(d.topTracks.map((t) => [t.name, t.plays]), [["Song x", 2], ["Song y", 1]]);
  assert.equal(d.name, null);
  assert.equal(d.imageSmall, "https://img/x/300");
  assert.equal((await stats.playlistDetail("liked")).name, "Liked Songs");
  assert.equal((await stats.playlistDetail("nope")).plays, 0);
  assert.deepEqual((await stats.playlistHistory("p1", "day")).map((b) => [b.key, b.plays]), [["2026-12-10", 3]]);
  assert.deepEqual(Object.fromEntries((await stats.contextBreakdown()).map((c) => [c.type, c.plays])), { playlist: 4, collection: 1, album: 1 });
  assert.equal(await stats.contextsSince(), T0);
});

test("ingesting the same plays again changes nothing", async () => {
  const { db, stats } = await live();
  const rev = await db.select("SELECT value FROM kv WHERE key = 'data.rev'");
  await ingestPlayHistory(db, [play("x", T0, pl("p1"))], { timeZone: "UTC" });
  assert.deepEqual(await db.select("SELECT value FROM kv WHERE key = 'data.rev'"), rev);
  assert.equal((await list(stats))[0]![1], 3);
});

test("the playlist survives an export import that replaces the live plays", async () => {
  const { db, stats } = await live();
  // played_at is not documented as start or end, so cover both: x ended then, y started then.
  await importExport(db, [file("Streaming_History_Audio_1.json", [
    row({ ts: iso(T0 + 3_000), spotify_track_uri: "spotify:track:x", ms_played: 170_000 }),
    row({ ts: iso(T0 + 10 * MIN + 175_000), spotify_track_uri: "spotify:track:y", ms_played: 175_000 }),
  ])], { timeZone: "UTC" });
  assert.deepEqual((await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays WHERE source = 'export'"))[0]!.n, 2);
  assert.deepEqual((await list(stats))[0], ["p1", 3, 2]);
  assert.equal((await stats.playlistDetail("p1")).ms, 170_000 + 175_000 + 180_000);
});

test("deleted plays leave the playlist, edited ones stay in it", async () => {
  const { db, stats } = await live();
  const id = async (key: string, ts: number) => (await db.select<{ play_id: number }>("SELECT play_id FROM plays WHERE track_key = ? AND ts = ?", [`spotify:track:${key}`, ts]))[0]!.play_id;
  await deletePlays(db, [await id("x", T0)], { timeZone: "UTC" });
  assert.deepEqual((await list(stats))[0], ["p1", 2, 2]);
  await editPlay(db, await id("y", T0 + 10 * MIN), { ts: T0 + 12 * MIN }, { timeZone: "UTC" });
  assert.deepEqual((await list(stats))[0], ["p1", 2, 2]);
});

test("playlist names: looked up once, unavailable ones retried a day later, rate limits respected", async () => {
  const { db, stats } = await live();
  let mode: "ok" | "limit" = "ok";
  let p2 = 404;
  const { client, calls } = await clientWith((u) => {
    if (mode === "limit") return { status: 429, headers: { "Retry-After": "7200" } };
    if (u.pathname.endsWith("/p1")) return { status: 200, body: { name: "Morning", owner: { display_name: "alex" } } };
    return p2 === 200 ? { status: 200, body: { name: "Private one" } } : { status: p2, body: {} };
  });
  let now = T0;
  const run = () => refreshPlaylistNames(db, client, { now: () => now });
  assert.equal(await run(), 1);
  assert.deepEqual((await stats.topPlaylists()).map((p) => p.name), ["Morning", "Liked Songs", null]);
  const n = calls.length;
  assert.equal(await run(), 0);
  assert.equal(calls.length, n, "nothing due");
  now += 25 * 3_600_000;
  p2 = 200;
  assert.equal(await run(), 1);
  assert.ok((await stats.topPlaylists()).some((p) => p.name === "Private one"));
  now += 8 * 86_400_000;
  mode = "limit";
  assert.equal(await run(), 0);
  const m = calls.length;
  now += 3_600_000;
  await run();
  assert.equal(calls.length, m, "waits as long as Spotify asked");
});

test("podcasts by show, and most skipped carries artwork", async () => {
  const db = await freshDb();
  const ep = (ts: string, uri: string, show: string, ms: number) => row({ ts, ms_played: ms, spotify_track_uri: null, master_metadata_track_name: null, master_metadata_album_artist_name: null, master_metadata_album_album_name: null, spotify_episode_uri: uri, episode_name: uri, episode_show_name: show });
  await importExport(db, [file("Streaming_History_Audio_1.json", [
    ep("2024-01-01T10:00:00Z", "spotify:episode:1", "Show A", 600_000),
    ep("2024-01-02T10:00:00Z", "spotify:episode:1", "Show A", 600_000),
    ep("2024-01-03T10:00:00Z", "spotify:episode:2", "Show A", 600_000),
    ep("2024-02-03T10:00:00Z", "spotify:episode:3", "Show B", 900_000),
    ep("2024-02-03T11:00:00Z", "spotify:episode:4", "Show B", 1_000),
    ...Array.from({ length: 6 }, (_, i) => row({ ts: `2024-03-0${i + 1}T10:00:00Z`, ms_played: 3_000, skipped: true })),
  ])], { timeZone: "UTC" });
  const stats = new StatsEngine(db, { timeZone: "UTC" });
  const all = await stats.podcasts();
  assert.deepEqual(all.shows.map((s) => [s.name, s.plays, s.episodes, s.ms]), [["Show A", 3, 2, 1_800_000], ["Show B", 1, 1, 900_000]]);
  assert.deepEqual([all.plays, all.episodes, all.ms], [4, 3, 2_700_000]);
  assert.equal((await stats.podcasts({ from: "2024-02-01" })).shows.length, 1);
  const [s] = await stats.mostSkipped({}, 5);
  assert.deepEqual([s!.rate, s!.imageSmall], [1, null]);
});

/** `n` plays of each track, one a minute from `from`; tracks belong to the artist of the same index. */
function log(plays: [track: number, ts: number, ms?: number][], tracks: number): Insights {
  const data: PlayLogData = {
    ts: Float64Array.from(plays, (p) => p[1]), ms: Int32Array.from(plays, (p) => p[2] ?? 180_000), track: Int32Array.from(plays, (p) => p[0]),
    tracks: Array.from({ length: tracks }, (_, i) => ({ key: `t${i}`, name: `T${i}`, artist: i, album: -1, image: null })),
    artists: Array.from({ length: tracks }, (_, i) => ({ name: `A${i}`, image: null })), albums: [],
  };
  return new Insights(data);
}
const D = 86_400_000;

test("milestone scales", () => {
  const s = { at: [100, 500], step: 250 };
  assert.deepEqual([0, 99, 100, 500, 749, 750].map((v) => nextMilestone(s, v)), [100, 100, 500, 750, 750, 1000]);
  assert.deepEqual([0, 100, 499, 500, 749, 750].map((v) => lastMilestone(s, v)), [0, 100, 100, 500, 500, 750]);
});

test("library milestones: when they were reached, by what, and the pace to the next", () => {
  const start = Date.UTC(2026, 0, 1);
  // 10 plays a day of 3 minutes for 150 days = 1500 plays, 75 hours.
  const ins = log(Array.from({ length: 1500 }, (_, i) => [i % 2, start + Math.floor(i / 10) * D + (i % 10) * MIN]), 2);
  const today = new Date(start + 149 * D).toISOString().slice(0, 10);
  const { reached, next } = ins.milestones(today);
  assert.deepEqual(reached.map((r) => [r.metric, r.value, r.ts, r.entity.key]), [["plays", 1000, start + 99 * D + 9 * MIN, "t1"]]);
  const plays = next.find((n) => n.metric === "plays")!;
  assert.deepEqual([plays.current, plays.previous, plays.next], [1500, 1000, 5000]);
  assert.equal(plays.eta, new Date(start + (149 + 350) * D).toISOString().slice(0, 10)); // 3500 to go at 10 a day
  assert.equal(next.find((n) => n.metric === "artists")!.eta, null, "no new artists lately");
  assert.equal(log([], 0).milestones(today).next[0]!.eta, null);
});

test("item milestones and forgotten favourites", () => {
  const start = Date.UTC(2025, 0, 1);
  const recent = Date.UTC(2026, 11, 1);
  const ins = log([
    ...Array.from({ length: 60 }, (_, i): [number, number] => [0, start + i * D]),
    ...Array.from({ length: 95 }, (_, i): [number, number] => [1, recent + i * MIN]),
  ], 2);
  const m = ins.itemMilestones("track", "2026-12-10");
  assert.deepEqual(m.reached.items.map((r) => [r.entity.key, r.value, r.ts]), [["t1", 50, recent + 49 * MIN], ["t0", 50, start + 49 * D]]);
  assert.deepEqual(m.near.items.map((r) => [r.entity.key, r.next, r.toGo]), [["t1", 100, 5]]);
  const f = ins.forgotten("track", "2026-12-10", 180);
  assert.deepEqual(f.items.map((x) => [x.entity.key, x.plays, x.bestYear, x.bestYearPlays]), [["t0", 60, 2025, 60]]);
  assert.equal(ins.forgotten("track", "2026-12-10", 180, { artist: 1, track: 61, album: 1 }).total, 0);
  assert.deepEqual(ins.latestFinds("artist").items.map((x) => [x.entity.name, x.plays]), [["A1", 95], ["A0", 60]]);
  assert.equal(ins.latestFinds("artist", { from: "2026-01-01" }).total, 1);
});
