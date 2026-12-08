import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row } from "./helpers.js";
import { importExport, type ExtendedHistoryRow } from "../src/importer/export-importer.js";
import { StatsEngine } from "../src/stats/engine.js";
import { weekIndex } from "../src/stats/insights.js";

const H = 3_600_000;
const D = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function play(id: string, artist: string, endMs: number, over: Partial<ExtendedHistoryRow> = {}) {
  return row({
    ts: iso(endMs),
    spotify_track_uri: `spotify:track:${id}`,
    master_metadata_track_name: `Song ${id}`,
    master_metadata_album_artist_name: artist,
    master_metadata_album_album_name: `${artist} LP`,
    ms_played: 180_000,
    ...over,
  });
}

/** A small, fully known history (UTC). */
async function seeded() {
  const db = await freshDb();
  const t0 = Date.UTC(2024, 0, 1, 10); // Mon 1 Jan 2024
  const rows: ExtendedHistoryRow[] = [
    // Day 1: a 5-play streak of track a1, then b1 x2 (session 1: 7 plays back to back)
    ...[0, 1, 2, 3, 4].map((i) => play("a1", "Alpha", t0 + i * 180_000)),
    play("b1", "Beta", t0 + 5 * 180_000),
    play("b1", "Beta", t0 + 6 * 180_000),
    // Day 1 evening: separate session (gap > 20 min)
    play("a2", "Alpha", t0 + 8 * H),
    // Day 2 and 3: listened; day 4-9 silent; day 10 listened
    play("a1", "Alpha", t0 + 1 * D),
    play("c1", "Gamma", t0 + 2 * D),
    play("a1", "Alpha", t0 + 9 * D),
    // February: three new artists, Gamma again
    play("d1", "Delta", Date.UTC(2024, 1, 3, 12)),
    play("e1", "Epsilon", Date.UTC(2024, 1, 4, 12)),
    play("e1", "Epsilon", Date.UTC(2024, 1, 5, 12)),
    play("c1", "Gamma", Date.UTC(2024, 1, 6, 12)),
  ];
  await importExport(db, [file("Streaming_History_Audio_2024.json", rows)], { timeZone: "UTC" });
  const stats = new StatsEngine(db, { timeZone: "UTC" });
  return { db, stats, t0, ins: await stats.insights() };
}

const none = { artist: 0, track: 0, album: 0 };

test("insights load every counted play in order", async () => {
  const { ins } = await seeded();
  assert.equal(ins.n, 15);
  for (let i = 1; i < ins.n; i++) assert.ok(ins.log.ts[i]! >= ins.log.ts[i - 1]!);
});

test("play streaks: most streams in a row, best run per item", async () => {
  const { ins } = await seeded();
  const tr = ins.playStreaks("track").items;
  assert.equal(tr[0]!.entity.name, "Song a1");
  assert.equal(tr[0]!.length, 5);
  assert.equal(tr[1]!.entity.name, "Song b1");
  assert.equal(tr[1]!.length, 2);
  // Artist Alpha: the 5 a1 plays in a row (a2 later is separated by Beta).
  assert.equal(ins.playStreaks("artist").items[0]!.length, 5);
});

test("longest gaps and average delta respect notability", async () => {
  const { ins, t0 } = await seeded();
  const gaps = ins.longestGaps("track", {}, none).items;
  const a1 = gaps.find((g) => g.entity.name === "Song a1")!;
  assert.equal(a1.gapMs, 9 * D - (1 * D)); // day 1 -> day 9
  assert.equal(a1.fromTs, t0 + 1 * D);
  // With the default thresholds (track 25) nothing qualifies.
  assert.equal(ins.longestGaps("track").items.length, 0);
  const delta = ins.avgDelta("artist", {}, "shortest", none).items;
  assert.equal(delta[0]!.entity.name, "Beta"); // 2 plays 3 min apart
  assert.equal(delta[0]!.avgGapMs, 180_000);
});

test("day streaks: listened and not-listened runs with dates", async () => {
  const { ins } = await seeded();
  const s = ins.dayStreaks({}, "2024-02-06");
  assert.deepEqual(s.listened.items[0], { days: 4, from: "2024-02-03", to: "2024-02-06", ongoing: true });
  assert.deepEqual(s.listened.items[1], { days: 3, from: "2024-01-01", to: "2024-01-03", ongoing: false });
  const silent = s.notListened.items[0]!;
  assert.equal(silent.from, "2024-01-11");
  assert.equal(silent.to, "2024-02-02");
  assert.ok(s.notListened.items.some((x) => x.from === "2024-01-04" && x.to === "2024-01-09" && x.days === 6));
  // Feb 3-6 is ongoing as of Feb 6.
  assert.ok(s.listened.items.some((x) => x.from === "2024-02-03" && x.ongoing));
});

test("sessions split on silence and report the top artist", async () => {
  const { ins } = await seeded();
  const s = ins.sessions({}, 20);
  assert.equal(s.items[0]!.plays, 7);
  assert.equal(s.items[0]!.topArtist?.name, "Alpha");
  assert.equal(s.items[0]!.durationMs, 7 * 180_000);
  assert.equal(s.count, 9);
});

test("records: top periods, top artist days", async () => {
  const { ins } = await seeded();
  const days = ins.topPeriods("day").items;
  assert.equal(days[0]!.key, "2024-01-01");
  assert.equal(days[0]!.plays, 8);
  assert.equal(days[0]!.topArtist?.name, "Alpha");
  const months = ins.topPeriods("month").items;
  assert.deepEqual(months.map((m) => [m.key, m.plays]), [["2024-01", 11], ["2024-02", 4]]);
  const ad = ins.topArtistDays().items;
  assert.equal(ad[0]!.entity.name, "Alpha");
  assert.equal(ad[0]!.plays, 6);
});

test("monthly new / unique / debuts", async () => {
  const { ins } = await seeded();
  const newArtists = ins.monthlyNew("artist").items;
  assert.deepEqual(newArtists.map((m) => [m.month, m.count]), [["2024-01", 3], ["2024-02", 2]]);
  assert.equal(newArtists[1]!.examples[0]!.entity.name, "Epsilon");
  const uniq = ins.monthlyUnique("artist").items;
  assert.deepEqual(uniq.map((m) => [m.month, m.count]), [["2024-01", 3], ["2024-02", 3]]);
  const debuts = ins.biggestDebuts("artist").items;
  assert.equal(debuts[0]!.entity.name, "Alpha");
  assert.equal(debuts[0]!.plays, 8);
});

test("weeks listened, weeks at #1, tracks per artist, avg per track", async () => {
  const { ins } = await seeded();
  const w = ins.weeks("artist").items;
  assert.equal(w[0]!.entity.name, "Alpha");
  assert.equal(w[0]!.weeks, 2); // week of 1 Jan, week of 8 Jan (day 10)
  const top = ins.weeks("artist", {}, "top").items;
  assert.equal(top.find((x) => x.entity.name === "Alpha")!.weeks, 2);
  const tpa = ins.tracksPerArtist().items;
  assert.deepEqual([tpa[0]!.entity.name, tpa[0]!.tracks], ["Alpha", 2]);
  const apt = ins.avgPerTrack({}, "plays", none).items;
  assert.equal(apt[0]!.entity.name, "Alpha");
  assert.equal(apt[0]!.avgPlays, 4);
});

test("z-score per month only considers artists averaging > 1 stream/month", async () => {
  const { ins } = await seeded();
  const z = ins.unlikelyArtistPerMonth();
  assert.equal(z.length, 2);
  // Alpha averages 4/month (8, 0); Beta averages 1/month (not > 1), Epsilon 1/month.
  assert.equal(z[0]!.entity?.name, "Alpha");
  assert.ok(Math.abs(z[0]!.z - 1) < 1e-9);
  assert.equal(z[1]!.entity, null);
});

test("chart series: metrics, diversity, discovery year, race, item series, scatter", async () => {
  const { ins } = await seeded();
  const m = ins.metricsOverTime({}, "month");
  assert.deepEqual(m.map((b) => [b.key, b.plays, b.artists, b.tracks]), [["2024-01", 11, 3, 4], ["2024-02", 4, 3, 3]]);
  const div = ins.diversity({}, "month");
  assert.ok(div[1]!.effective > 2.5 && div[1]!.effective < 3); // 1,2,1 split
  const disc = ins.byDiscoveryYear({}, "month");
  assert.deepEqual(disc.years, [2024]);
  const race = ins.race("artist", {}, "month", "plays", 2);
  assert.equal(race.frames.length, 2);
  assert.deepEqual(race.frames[1]!.values, [8, 2]);
  assert.equal(race.entities[race.frames[1]!.ids[0]!]!.name, "Alpha");
  const series = ins.itemSeries("artist", ["alpha"], {}, "month");
  assert.deepEqual(series.series[0]!.plays, [8, 0]);
  const pts = ins.points({ from: "2024-02-01" });
  assert.equal(pts.ts.length, 4);
  const top = ins.topArtistPerMonth();
  assert.equal(top[0]!.entity?.name, "Alpha");
  assert.equal(top[0]!.plays, 8);
});

test("anniversaries: first listens on today's date in earlier years, notable only", async () => {
  const { ins } = await seeded();
  const a = ins.anniversaries("artist", "2026-01-01", none, 0);
  assert.deepEqual(a.map((x) => [x.entity.name, x.years]), [["Alpha", 2], ["Beta", 2]]);
  assert.equal(ins.anniversaries("artist", "2026-01-01").length, 0); // thresholds
  const soon = ins.anniversaries("artist", "2025-12-31", none, 7);
  assert.equal(soon[0]!.daysAway, 1);
});

test("range bounds and week index", async () => {
  const { ins } = await seeded();
  const [lo, hi] = ins.bounds({ from: "2024-02-01", to: "2024-02-04" });
  assert.equal(hi - lo, 2);
  assert.equal(weekIndex(Math.floor(Date.UTC(2024, 0, 1) / D), 1), weekIndex(Math.floor(Date.UTC(2024, 0, 7) / D), 1)); // Mon..Sun
  assert.notEqual(weekIndex(Math.floor(Date.UTC(2024, 0, 7) / D), 1), weekIndex(Math.floor(Date.UTC(2024, 0, 8) / D), 1));
});

test("insights reload after new data and are cached otherwise", async () => {
  const { db, stats } = await seeded();
  const a = await stats.insights();
  assert.equal(await stats.insights(), a);
  await importExport(db, [file("Streaming_History_Audio_2025.json", [play("z1", "Zeta", Date.UTC(2025, 0, 1))])], { timeZone: "UTC" });
  const b = await stats.insights();
  assert.notEqual(b, a);
  assert.equal(b.n, 16);
});
