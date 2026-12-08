import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row } from "./helpers.js";
import { importExport } from "../src/importer/export-importer.js";
import { StatsEngine } from "../src/stats/engine.js";

async function seeded() {
  const db = await freshDb();
  const rows = [
    // Artist One: Song A x3 (one under 30 s), Song B x1 long
    row({ ts: "2024-03-01T09:00:00Z" }),
    row({ ts: "2024-03-02T09:00:00Z" }),
    row({ ts: "2024-03-02T09:10:00Z", ms_played: 5_000, skipped: true, reason_end: "fwdbtn" }),
    row({ ts: "2024-03-03T21:00:00Z", spotify_track_uri: "spotify:track:bbb", master_metadata_track_name: "Song B", ms_played: 900_000 }),
    // Artist Two: Song C x2 (same artist, different case in export)
    row({ ts: "2024-03-05T22:00:00Z", spotify_track_uri: "spotify:track:ccc", master_metadata_track_name: "Song C", master_metadata_album_artist_name: "Artist Two", master_metadata_album_album_name: "Album Y", platform: "iOS 17.1 (iPhone15,2)" }),
    row({ ts: "2024-03-06T22:00:00Z", spotify_track_uri: "spotify:track:ccc", master_metadata_track_name: "Song C", master_metadata_album_artist_name: "artist two", master_metadata_album_album_name: "Album Y", platform: "iOS 17.1 (iPhone15,2)" }),
    // Previous year
    row({ ts: "2023-12-31T12:00:00Z", spotify_track_uri: "spotify:track:old", master_metadata_track_name: "Old", master_metadata_album_artist_name: "Artist Two" }),
  ];
  await importExport(db, [file("Streaming_History_Audio_2024.json", rows)], { timeZone: "UTC" });
  return { db, stats: new StatsEngine(db, { timeZone: "UTC" }) };
}

test("top tracks by plays vs minutes, honouring the 30 s rule", async () => {
  const { stats } = await seeded();
  const byPlays = await stats.topTracks({ from: "2024-01-01", to: "2024-12-31" }, "plays");
  assert.deepEqual(byPlays.map((t) => [t.name, t.plays]), [["Song A", 2], ["Song C", 2], ["Song B", 1]]);
  const byMinutes = await stats.topTracks({ from: "2024-01-01", to: "2024-12-31" }, "minutes");
  assert.equal(byMinutes[0]!.name, "Song B");
});

test("top artists merge case variants; top albums group by name", async () => {
  const { stats } = await seeded();
  const artists = await stats.topArtists({}, "plays");
  assert.deepEqual(artists.map((a) => [a.name.toLowerCase(), a.plays]), [["artist one", 3], ["artist two", 3]]);
  const albums = await stats.topAlbums({ from: "2024-01-01" });
  assert.equal(albums.length, 2);
});

test("totals, clock, weekday grid, timeline", async () => {
  const { stats } = await seeded();
  const t = await stats.totals({ from: "2024-03-01", to: "2024-03-31" });
  assert.equal(t.plays, 5);
  assert.equal(t.artists, 2);
  assert.equal(t.activeDays, 5);
  const clock = await stats.listeningClock();
  assert.equal(clock.length, 24);
  assert.equal(clock[22]!.plays, 2);
  const grid = await stats.weekdayHourGrid();
  assert.equal(grid.length, 168);
  const months = await stats.timeline({}, "month");
  assert.deepEqual(months.map((m) => m.key), ["2023-12", "2024-03"]);
  const weeks = await stats.timeline({ from: "2024-03-01", to: "2024-03-10" }, "week");
  // 2024-03-01 is a Friday: its week starts Monday 2024-02-26.
  assert.equal(weeks[0]!.key, "2024-02-26");
});

test("streaks", async () => {
  const { stats } = await seeded();
  const s = await stats.streaks({}, Date.parse("2024-03-07T08:00:00Z"));
  assert.deepEqual(s.longest, { days: 3, from: "2024-03-01", to: "2024-03-03" });
  assert.deepEqual(s.current, { days: 2, from: "2024-03-05" });
});

test("first listens and discoveries respect history before the range", async () => {
  const { stats } = await seeded();
  const d = await stats.discoveryCounts({ from: "2024-01-01", to: "2024-12-31" });
  // Artist Two was first heard in 2023, so only Artist One is new in 2024.
  assert.deepEqual(d, { tracks: 3, artists: 1 });
  const fl = await stats.firstListens("artist", { from: "2024-01-01" });
  assert.deepEqual(fl.map((x) => x.key), ["artist one"]);
});

test("skip rate, platforms, wrapped", async () => {
  const { stats } = await seeded();
  const s = await stats.skipRate();
  assert.equal(s.skips, 1);
  assert.equal(s.plays, 7);
  const p = await stats.platformBreakdown();
  assert.deepEqual(p.map((x) => x.platform).sort(), ["ios", "windows"]);
  const w = await stats.wrapped(2024);
  assert.equal(w.totals.plays, 5);
  assert.equal(w.peakHour, 21); // by minutes: Song B's 15 min at 21:00
  assert.equal(w.newArtists, 1);
  assert.deepEqual(await stats.years(), [2023, 2024]);
});

test("settings: excluding estimated plays and changing the minimum", async () => {
  const { db } = await seeded();
  await db.execute("INSERT INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source) VALUES (?, ?, 180000, 1, 'spotify:track:aaa', 'api')", [Date.parse("2024-04-01T00:00:00Z"), Date.parse("2024-04-01T00:00:00Z")]);
  assert.equal((await new StatsEngine(db).totals()).plays, 7);
  assert.equal((await new StatsEngine(db, { includeEstimated: false }).totals()).plays, 6);
  assert.equal((await new StatsEngine(db, { minPlayMs: 0 }).totals()).plays, 8);
});

test("artist and track detail, search, recent", async () => {
  const { stats } = await seeded();
  const a = await stats.artistDetail("ARTIST TWO");
  assert.equal(a.plays, 3);
  assert.equal(a.topTracks[0]!.name, "Song C");
  const t = await stats.trackDetail("spotify:track:aaa");
  assert.equal(t.plays, 2);
  assert.equal(t.skipRate, 1 / 3);
  const s = await stats.search("song");
  assert.equal(s.tracks.length, 3);
  const r = await stats.recentPlays(2);
  assert.equal(r[0]!.name, "Song C");
});
