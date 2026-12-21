import { test } from "node:test";
import assert from "node:assert/strict";
import { apiTrack, file, freshDb, row } from "./helpers.js";
import { importExport } from "../src/importer/export-importer.js";
import { mergeItems } from "../src/edits/merges.js";
import { deletePlays, editPlay } from "../src/edits/edits.js";
import { SHORTEN_LIVE_PLAYS } from "../src/spotify/live-minutes.js";
import { upsertTrackMetadata } from "../src/spotify/metadata.js";
import { ingestPlayHistory } from "../src/spotify/sync.js";
import type { Track } from "../src/spotify/client.js";
import { StatsEngine } from "../src/stats/engine.js";

const ONE = { id: "ar1", name: "Artist One" };
const TWO = { id: "ar2", name: "Artist Two" };
const at = (hms: string) => `2024-05-01T${hms}.000Z`;
const play = (id: string, end: string, durationMs = 240_000) => ({ track: apiTrack(id, id, ONE, durationMs), played_at: at(end), context: null });
const uri = (id: string) => `spotify:track:${id}`;

type Db = Awaited<ReturnType<typeof freshDb>>;
async function lengths(db: Db) {
  const rows = await db.select<{ k: string; ms: number; e: number }>("SELECT track_key AS k, ms_played AS ms, ms_estimated AS e FROM plays ORDER BY ts, track_key");
  return rows.map((r) => [r.k.replace("spotify:track:", ""), r.ms / 1000]);
}

test("live plays: a track cut off by the next one counts only the time it can have played", async () => {
  const db = await freshDb();
  const items = [
    play("full", "10:04:00"),
    play("cut", "10:05:30"), // 90 s after the previous end
    play("short", "10:05:40"), // 10 s: Spotify lists nothing under 30 s
    play("tiny", "10:05:45", 20_000), // never above the track's own length
    play("later", "12:00:00"), // after a break
  ];
  await ingestPlayHistory(db, [...items].reverse(), { timeZone: "UTC" });
  const want = [["full", 240], ["cut", 90], ["short", 30], ["tiny", 20], ["later", 240]];
  assert.deepEqual(await lengths(db), want);
  const [e] = await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays WHERE ms_estimated = 1");
  assert.equal(e!.n, 5);

  // Same page again: nothing written, so the stats caches stay valid.
  const rev = await db.select("SELECT value FROM kv WHERE key = 'data.rev'");
  await ingestPlayHistory(db, items, { timeZone: "UTC" });
  assert.deepEqual(await lengths(db), want);
  assert.deepEqual(await db.select("SELECT value FROM kv WHERE key = 'data.rev'"), rev);
});

test("live plays: two that end at the same moment don't both count in full", async () => {
  const db = await freshDb();
  await ingestPlayHistory(db, [play("b", "10:10:00"), play("a", "10:10:00")], { timeZone: "UTC" });
  assert.deepEqual(await lengths(db), [["a", 240], ["b", 30]]);
});

test("live plays: older full-length rows are corrected, and an imported play can bound a live one", async () => {
  const db = await freshDb();
  await ingestPlayHistory(db, [play("t1", "10:05:00")], { timeZone: "UTC" });
  assert.deepEqual(await lengths(db), [["t1", 240]]);
  await importExport(db, [file("Streaming_History_Audio_1.json", [row({ ts: at("10:03:00"), ms_played: 60_000, spotify_track_uri: uri("exp") })])], { timeZone: "UTC" });
  assert.deepEqual(await lengths(db), [["exp", 60], ["t1", 120]]);
});

test("live plays: hand edits win, and deleting a play leaves its neighbour alone", async () => {
  const db = await freshDb();
  const items = [play("t1", "10:04:00"), play("t2", "10:05:00"), play("t3", "10:06:00")];
  await ingestPlayHistory(db, items, { timeZone: "UTC" });
  const id = async (k: string) => (await db.select<{ id: number }>("SELECT play_id AS id FROM plays WHERE track_key = ?", [uri(k)]))[0]!.id;
  await editPlay(db, await id("t3"), { msPlayed: 200_000 }, { timeZone: "UTC" });
  await deletePlays(db, [await id("t1")]);
  await ingestPlayHistory(db, [...items, play("t4", "11:00:00")], { timeZone: "UTC" });
  await db.transaction([SHORTEN_LIVE_PLAYS]);
  assert.deepEqual(await lengths(db), [["t2", 60], ["t3", 200], ["t4", 240]]);
});

/** Artist One 3 plays (one with Two featured), Artist Two 1 play of their own. */
async function featuredDb() {
  const db = await freshDb();
  const r = (id: string, artist: string, hms: string) => row({ ts: at(hms), ms_played: 100_000, spotify_track_uri: uri(id), master_metadata_track_name: id, master_metadata_album_artist_name: artist });
  await importExport(db, [file("Streaming_History_Audio_1.json", [
    r("solo", "Artist One", "10:00:00"), r("solo", "Artist One", "10:05:00"), r("collab", "Artist One", "10:10:00"), r("own", "Artist Two", "10:15:00"),
  ])], { timeZone: "UTC" });
  const collab: Track = { ...apiTrack("collab", "collab", ONE), artists: [ONE, TWO].map((a) => ({ ...a, uri: "" })) };
  await upsertTrackMetadata(db, collab);
  return db;
}

test("featured artists: their total includes featured plays, shown separately; overall totals count a play once", async () => {
  const db = await featuredDb();
  const e = new StatsEngine(db, { timeZone: "UTC" });
  const two = await e.artistDetail("artist two");
  assert.deepEqual([two.plays, two.ms, two.tracks, two.featuredPlays, two.featuredMs], [2, 200_000, 2, 1, 100_000]);
  assert.deepEqual(two.topTracks.map((t) => [t.name, t.featured]).sort(), [["collab", 1], ["own", 0]]);
  const one = await e.artistDetail("Artist One");
  assert.deepEqual([one.plays, one.featuredPlays, one.featuredMs], [3, 0, 0]);
  assert.deepEqual((await e.topArtists()).map((a) => [a.name, a.plays, a.featuredPlays, a.featuredMs]), [["Artist One", 3, 0, 0], ["Artist Two", 2, 1, 100_000]]);
  const t = await e.totals();
  assert.deepEqual([t.plays, t.ms, t.artists], [4, 400_000, 2]);
  assert.equal((await e.artistHistory("Artist Two", "year"))[0]!.plays, 2);

  const ins = await e.insights();
  assert.deepEqual(ins.tracksPerArtist().items.map((x) => [x.entity.name, x.tracks, x.plays]).sort(), [["Artist One", 2, 3], ["Artist Two", 2, 2]]);
  assert.equal(ins.playStreaks("artist").items.find((x) => x.entity.name === "Artist Two")!.length, 2);
  // So do milestones and forgotten favourites.
  const lost = ins.forgotten("artist", "2025-06-01", 180, { artist: 1, track: 1, album: 1 }).items.find((x) => x.entity.name === "Artist Two")!;
  assert.deepEqual([lost.plays, lost.bestYearPlays], [2, 2]);
  // Shares are by main artist, so they still add up to one.
  assert.equal(ins.diversity({}, "year")[0]!.topShare, 0.75);
});

test("featured artists: artist and track merges apply, and a renamed main artist is not a feature", async () => {
  const db = await featuredDb();
  const e = new StatsEngine(db, { timeZone: "UTC" });
  await mergeItems(db, { kind: "artist", name: "Second Artist" }, [{ kind: "artist", name: "Artist Two" }]);
  const second = await e.artistDetail("Second Artist");
  assert.deepEqual([second.plays, second.featuredPlays], [2, 1]);
  assert.equal((await e.artistDetail("Artist Two")).plays, 0);

  // A merged-away track takes the credits of the track it counts as.
  await mergeItems(db, { kind: "track", trackKey: uri("collab") }, [{ kind: "track", trackKey: uri("solo") }]);
  assert.equal((await e.artistDetail("Second Artist")).featuredPlays, 3);

  // Spotify now calls Artist One "Uno", on the track and on its album.
  const uno = { id: "ar9", name: "Uno" };
  await upsertTrackMetadata(db, { ...apiTrack("own", "own", uno) });
  assert.deepEqual((await e.topArtists()).map((a) => a.name).sort(), ["Artist One", "Second Artist"]);
});
