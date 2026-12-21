// Synthetic 300k-play benchmark: `npm run bench`.
import { NodeSqliteAdapter } from "../src/db/node-adapter.js";
import { migrate } from "../src/db/schema.js";
import { importExport, type ExtendedHistoryRow } from "../src/importer/export-importer.js";
import { StatsEngine } from "../src/stats/engine.js";

const N = Number(process.env.PLAYS ?? 300_000);
const TRACKS = 20_000;
const ARTISTS = 3_000;

function rng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const r = rng(42);
const start = Date.UTC(2017, 0, 1);
const span = Date.UTC(2025, 0, 1) - start;
const rows: ExtendedHistoryRow[] = [];
for (let i = 0; i < N; i++) {
  const t = Math.floor(r() ** 2 * TRACKS); // skewed popularity
  rows.push({
    ts: new Date(start + Math.floor((i / N) * span) + Math.floor(r() * 60_000)).toISOString().replace(/\.\d+Z$/, "Z"),
    platform: r() < 0.6 ? "Windows 10 (10.0.19045; x64)" : "iOS 17.1 (iPhone15,2)",
    ms_played: r() < 0.2 ? Math.floor(r() * 30_000) : 120_000 + Math.floor(r() * 120_000),
    conn_country: "GB",
    master_metadata_track_name: `Track ${t}`,
    master_metadata_album_artist_name: `Artist ${t % ARTISTS}`,
    master_metadata_album_album_name: `Album ${Math.floor(t / 10)}`,
    spotify_track_uri: `spotify:track:t${t}`,
    reason_start: "trackdone",
    reason_end: r() < 0.15 ? "fwdbtn" : "trackdone",
    shuffle: r() < 0.5,
    skipped: null,
    offline: false,
    incognito_mode: false,
  });
}

const db = new NodeSqliteAdapter(process.env.DB ?? ":memory:");
await migrate(db);
const files: { name: string; text: string }[] = [];
for (let i = 0; i < rows.length; i += 15_000) files.push({ name: `Streaming_History_Audio_${i}.json`, text: JSON.stringify(rows.slice(i, i + 15_000)) });

const time = async <T>(label: string, fn: () => Promise<T>) => {
  const t0 = performance.now();
  const v = await fn();
  console.log(`${label.padEnd(34)} ${(performance.now() - t0).toFixed(0).padStart(6)} ms`);
  return v;
};

await time(`import ${N} plays`, () => importExport(db, files, { timeZone: "Europe/London" }));
await time("re-import (all duplicates)", () => importExport(db, files, { timeZone: "Europe/London" }));
const s = new StatsEngine(db);
const y = { from: "2023-01-01", to: "2023-12-31" };
await time("totals (all time)", () => s.totals());
await time("top 50 tracks (all time)", () => s.topTracks());
await time("top 50 artists (all time)", () => s.topArtists());
await time("top 50 albums (all time)", () => s.topAlbums());
await time("top 50 tracks (one year)", () => s.topTracks(y));
await time("listening clock (all time)", () => s.listeningClock());
await time("calendar (one year)", () => s.calendar(y));
await time("streaks (all time)", () => s.streaks());
await time("discovery counts (one year)", () => s.discoveryCounts(y));
await time("artist detail", () => s.artistDetail("Artist 7"));
await time("artist facts (all time)", () => s.itemFacts({ kind: "artist", name: "Artist 7" }));
await time("track facts (one year)", () => s.itemFacts({ kind: "track", trackKey: "spotify:track:t7" }, y));
await time("artist year by year", () => s.itemYears({ kind: "artist", name: "Artist 7" }));
await time("track year by year", () => s.itemYears({ kind: "track", trackKey: "spotify:track:t7" }));
await time("played next", () => s.playedNext("spotify:track:t7"));
await time("artist albums", () => s.artistAlbums("Artist 7"));
await time("wrapped 2023", () => s.wrapped(2023));
await db.close();
