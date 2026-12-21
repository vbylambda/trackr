import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row } from "./helpers.js";
import { importExport } from "../src/importer/export-importer.js";
import { StatsEngine } from "../src/stats/engine.js";
import { milestonesFrom } from "../src/stats/items.js";
import { mergeItems } from "../src/edits/merges.js";

const B = { spotify_track_uri: "spotify:track:bbb", master_metadata_track_name: "Song B" };
const C = { spotify_track_uri: "spotify:track:ccc", master_metadata_track_name: "Song C", master_metadata_album_artist_name: "Artist Two", master_metadata_album_album_name: "Album Y" };
const NOW = Date.parse("2024-03-20T12:00:00Z");

async function seeded() {
  const db = await freshDb();
  const rows = [
    row({ ts: "2023-06-01T09:00:00Z" }),
    // Three days in a row, then a break of six empty days.
    row({ ts: "2024-03-01T09:00:00Z" }),
    row({ ts: "2024-03-02T09:00:00Z" }),
    row({ ts: "2024-03-02T09:04:00Z" }), // straight after itself
    row({ ts: "2024-03-02T09:08:00Z", ...B }), // straight after Song A
    row({ ts: "2024-03-03T21:00:00Z" }),
    row({ ts: "2024-03-10T21:00:00Z", ...B }),
    // Under 30 s: a skip, never a stream.
    row({ ts: "2024-03-10T21:01:00Z", ms_played: 4_000, skipped: true, reason_end: "fwdbtn" }),
    row({ ts: "2024-03-11T08:00:00Z", ...C, ms_played: 2_000_000 }),
    row({ ts: "2024-03-12T08:00:00Z", ...C, master_metadata_album_artist_name: "artist two" }),
  ];
  await importExport(db, [file("Streaming_History_Audio_2024.json", rows)], { timeZone: "UTC" });
  return { db, stats: new StatsEngine(db, { timeZone: "UTC" }) };
}

const Y24 = { from: "2024-01-01", to: "2024-12-31" };

test("artist facts: totals, share, rank, best day, streak and break", async () => {
  const { stats } = await seeded();
  const f = await stats.itemFacts({ kind: "artist", name: "artist ONE" }, Y24, NOW);
  assert.equal(f.plays, 6);
  assert.equal(f.totalPlays, 8);
  assert.deepEqual(f.rank, { plays: 1, minutes: 2, of: 2 }); // Artist Two has fewer streams but more minutes
  assert.equal(f.activeDays, 4);
  assert.deepEqual([f.bestDay!.key, f.bestDay!.plays], ["2024-03-02", 3]);
  assert.deepEqual(f.streak, { days: 3, from: "2024-03-01", to: "2024-03-03" });
  assert.deepEqual(f.longestBreak, { days: 6, from: "2024-03-03", to: "2024-03-10" });
  assert.equal(f.hours[9]!.plays, 4);
  assert.equal(f.weekdays[0]!.plays, 2); // 3 and 10 March 2024 were Sundays
  assert.deepEqual([f.skips.plays, f.skips.skips], [7, 1]);
});

test("facts agree with the detail pages and the Top lists", async () => {
  const { stats } = await seeded();
  const d = await stats.artistDetail("Artist Two", {});
  const f = await stats.itemFacts({ kind: "artist", name: "Artist Two" }, {}, NOW);
  assert.deepEqual([f.plays, f.ms], [d.plays, d.ms]);
  for (const by of ["plays", "minutes"] as const) {
    const albums = await stats.topAlbums({}, by);
    for (const [i, a] of albums.entries()) {
      const r = (await stats.itemFacts({ kind: "album", artistName: a.artistName, name: a.name }, {}, NOW)).rank;
      assert.equal(r[by], i + 1);
      assert.equal(r.of, albums.length);
    }
  }
});

test("milestones ignore the period on screen and estimate the next one", async () => {
  const { stats } = await seeded();
  const f = await stats.itemFacts({ kind: "artist", name: "Artist One" }, { from: "2023-01-01", to: "2023-12-31" }, NOW);
  assert.equal(f.plays, 1);
  assert.equal(f.milestones.total, 7);
  assert.deepEqual(f.milestones.reached, []);
  // 6 streams in the last 90 days: 3 more take 45 days.
  assert.deepEqual(f.milestones.next, { count: 10, remaining: 3, expected: "2024-05-04" });
  const m = milestonesFrom([{ d: 0, plays: 9, ms: 0 }, { d: 5, plays: 20, ms: 0 }], 10_000);
  assert.deepEqual(m.reached, [{ count: 10, date: "1970-01-06" }, { count: 25, date: "1970-01-06" }]);
  assert.equal(m.next!.expected, null); // nothing recent, so no guess
});

test("an item with no plays in the period has no rank and empty facts", async () => {
  const { stats } = await seeded();
  const f = await stats.itemFacts({ kind: "artist", name: "Artist Two" }, { from: "2023-01-01", to: "2023-12-31" }, NOW);
  assert.deepEqual([f.plays, f.rank.plays, f.bestDay, f.streak, f.longestBreak], [0, null, null, null, null]);
});

test("years run from the first play to now, with ranks", async () => {
  const { stats } = await seeded();
  const y = await stats.itemYears({ kind: "artist", name: "Artist One" }, NOW);
  assert.deepEqual(y.map((r) => [r.year, r.plays, r.rank.plays]), [[2023, 1, 1], [2024, 6, 1]]);
  assert.deepEqual(await stats.itemYears({ kind: "artist", name: "Nobody" }, NOW), []);
});

test("played next counts the following track within 15 minutes, and repeats", async () => {
  const { stats } = await seeded();
  const [a] = await stats.topTracks({}, "plays", 1);
  const n = await stats.playedNext(a!.trackKey);
  assert.equal(n.repeats, 1);
  assert.deepEqual(n.next.map((t) => [t.name, t.times]), [["Song B", 1]]);
});

test("a merged track shares facts with the track it was merged into", async () => {
  const { db, stats } = await seeded();
  const [a, b] = await stats.topTracks({}, "plays", 2);
  await mergeItems(db, { kind: "track", trackKey: a!.trackKey }, [{ kind: "track", trackKey: b!.trackKey }]);
  const f1 = await stats.itemFacts({ kind: "track", trackKey: a!.trackKey }, {}, NOW);
  const f2 = await stats.itemFacts({ kind: "track", trackKey: b!.trackKey }, {}, NOW);
  assert.deepEqual(f1, f2);
  assert.equal(f1.plays, 7);
});

test("artist albums", async () => {
  const { stats } = await seeded();
  assert.deepEqual((await stats.artistAlbums("Artist One")).map((a) => [a.name, a.plays, a.tracks]), [["Album X", 7, 2]]);
});

test("featured plays count in an artist's facts, rank and years, matching the page and the Top list", async () => {
  const { db, stats } = await seeded();
  const [a] = await stats.topTracks({}, "plays", 1); // Song A by Artist One, 5 streams
  await db.execute("INSERT INTO artists (artist_id, name) VALUES ('one', 'Artist One'), ('two', 'Artist Two')");
  await db.execute("INSERT INTO track_artists (track_key, artist_id, position) VALUES (?, 'one', 0), (?, 'two', 1)", [a!.trackKey, a!.trackKey]);
  stats.clearCache();
  const top = await stats.topArtists();
  assert.deepEqual(top.map((x) => x.plays), [7, 7]);
  for (const x of top) {
    const ref = { kind: "artist", name: x.name } as const;
    const d = await stats.artistDetail(x.name);
    const f = await stats.itemFacts(ref, {}, NOW);
    assert.deepEqual([f.plays, f.ms], [d.plays, d.ms]);
    assert.equal(f.rank[ "minutes" ], 1 + top.filter((y) => y.ms > x.ms).length);
    assert.equal((await stats.itemYears(ref, NOW)).reduce((n, y) => n + y.plays, 0), d.plays);
  }
  // Albums stay with their own artist.
  assert.deepEqual((await stats.artistAlbums("Artist Two")).map((x) => x.name), ["Album Y"]);
});
