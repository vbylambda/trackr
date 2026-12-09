import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row } from "./helpers.js";
import { importExport } from "../src/importer/export-importer.js";
import { StatsEngine } from "../src/stats/engine.js";
import { APPLY_EDITS, pendingEditUploads, markEditsUploaded, remoteEditStmts } from "../src/edits/edits.js";
import { mergeItems, keepApart, undoMerges, unmerge, listMerges, clearKeptApart, searchMergeable } from "../src/edits/merges.js";
import { loadPlayLog } from "../src/stats/insights.js";
import { analyseTitle, findDuplicates } from "../src/edits/duplicates.js";
import type { NodeSqliteAdapter } from "../src/db/node-adapter.js";

const TZ = "UTC";
let day = 0;
const at = () => new Date(Date.UTC(2024, 0, 1) + day++ * 3_600_000).toISOString();
const play = (track: string, artist: string, album: string, uri: string, ms = 200_000) =>
  row({ ts: at(), master_metadata_track_name: track, master_metadata_album_artist_name: artist, master_metadata_album_album_name: album, spotify_track_uri: uri, ms_played: ms });
const times = (n: number, f: () => ReturnType<typeof row>) => Array.from({ length: n }, f);

async function library() {
  day = 0;
  const db = await freshDb();
  const rows = [
    ...times(5, () => play("Song", "Mara Vale", "Album X", "spotify:track:s1")),
    ...times(3, () => play("Song - Remastered 2011", "Mara Vale", "Album X (Deluxe Edition)", "spotify:track:s2")),
    ...times(2, () => play("Song - Live at Wembley", "Mara Vale", "Live at Wembley", "spotify:track:s3")),
    ...times(4, () => play("Other", "Mara Vale", "Album X", "spotify:track:o1")),
    ...times(2, () => play("Other", "Mara Vale", "Album X (Deluxe Edition)", "spotify:track:o2")),
    ...times(6, () => play("Halo", "Beyoncé", "I Am", "spotify:track:h1")),
    ...times(2, () => play("Halo", "Beyonce", "I Am", "spotify:track:h2")),
    ...times(2, () => play("Run", "Beyonce", "4", "spotify:track:r1")),
  ];
  await importExport(db, [file("Streaming_History_Audio_2024.json", rows)], { timeZone: TZ });
  return db;
}
const tracksOf = async (db: NodeSqliteAdapter) => new StatsEngine(db).topTracks({}, "plays", 50);

test("title analysis strips version tags and flags real variants", () => {
  assert.deepEqual(analyseTitle("Song - Remastered 2011").base, "song");
  assert.equal(analyseTitle("Song - Remastered 2011").tags[0]!.kind, "same");
  assert.equal(analyseTitle("Song (feat. Someone) - 2015 Mix").base, "song");
  assert.equal(analyseTitle("Song (Live at Wembley)").tags[0]!.label, "Live");
  assert.equal(analyseTitle("All Too Well (Taylor's Version)").tags[0]!.label, "Re-recording");
  assert.equal(analyseTitle("Song - Radio Edit").tags[0]!.label, "Radio edit");
  assert.equal(analyseTitle("Album (Super Deluxe Edition)").tags[0]!.kind, "same");
  // Parts and leading brackets are part of the title, not tags.
  assert.equal(analyseTitle("(Don't Fear) The Reaper").base, "dont fear the reaper");
  assert.equal(analyseTitle("Song, Pt. 2").base, "song pt 2");
  assert.equal(analyseTitle("Song (Interlude)").base, "song interlude");
});

test("suggestions: remaster is likely, live is held back, accents and editions are found", async () => {
  const db = await library();
  const r = await findDuplicates(db);
  const likelyTrack = r.suggestions.find((s) => s.kind === "track" && s.confidence === "likely" && s.items.some((i) => i.key === "spotify:track:s2"));
  assert.ok(likelyTrack, "remaster suggested");
  assert.equal(likelyTrack!.keep, "spotify:track:s1", "keeps the plain title");
  assert.ok(!likelyTrack!.items.some((i) => i.key === "spotify:track:s3"), "live version not in the likely group");
  const live = r.suggestions.find((s) => s.confidence === "check" && s.items.some((i) => i.key === "spotify:track:s3"));
  assert.ok(live, "live version offered to check");
  assert.match(live!.reasons.join(" "), /Live/);
  assert.ok(r.suggestions.some((s) => s.kind === "artist" && s.confidence === "likely" && s.items.map((i) => i.name).sort().join() === "Beyonce,Beyoncé"));
  const album = r.suggestions.find((s) => s.kind === "album" && s.confidence === "likely");
  assert.ok(album, "deluxe edition suggested");
  assert.equal(album!.items.find((i) => i.key === album!.keep)!.name, "Album X");
  assert.match(album!.reasons.join(" "), /songs in common/);
});

test("merging tracks: one entry in stats, history and insights; survives re-import; undo restores", async () => {
  const db = await library();
  const before = await tracksOf(db);
  const tok = await mergeItems(db, { kind: "track", trackKey: "spotify:track:s1" }, [{ kind: "track", trackKey: "spotify:track:s2" }]);
  assert.equal(tok.merged, 1);
  const after = await tracksOf(db);
  assert.equal(after.length, before.length - 1);
  assert.equal(after.find((t) => t.trackKey === "spotify:track:s1")!.plays, 8);
  const e = new StatsEngine(db);
  // The merged-away track's page shows the kept track and its combined plays.
  const d = await e.trackDetail("spotify:track:s2");
  assert.equal(d.plays, 8);
  assert.equal((d as { name?: string }).name, "Song");
  assert.equal((await e.totals()).tracks, before.length - 1);
  const log = await loadPlayLog(db, "1", []);
  assert.equal(log.tracks.filter((t) => t.name === "Song").length, 1);
  const songIdx = log.tracks.findIndex((t) => t.name === "Song");
  assert.equal([...log.track].filter((i) => i === songIdx).length, 8, "both versions' plays count as one track in Insights");
  // A re-import (and new plays of the old version) stay merged.
  await importExport(db, [file("Streaming_History_Audio_2025.json", [play("Song - Remastered 2011", "Mara Vale", "Album X (Deluxe Edition)", "spotify:track:s2")])], { timeZone: TZ });
  assert.equal((await tracksOf(db)).find((t) => t.trackKey === "spotify:track:s1")!.plays, 9);
  // Search and the picker don't offer the merged-away track.
  assert.ok(!(await e.search("Song")).tracks.some((t) => t.trackKey === "spotify:track:s2"));
  assert.ok(!(await searchMergeable(db, "track", "Song")).some((c) => c.ref.kind === "track" && c.ref.trackKey === "spotify:track:s2"));
  await undoMerges(db, tok);
  assert.equal((await tracksOf(db)).length, before.length);
  const [t] = await db.select<{ name: string; canon_key: string | null; merged: number }>("SELECT name, canon_key, merged FROM tracks WHERE track_key = 'spotify:track:s2'");
  assert.deepEqual({ ...t }, { name: "Song - Remastered 2011", canon_key: null, merged: 0 });
});

test("merging artists and albums renames them everywhere, including tracks that arrive later", async () => {
  const db = await library();
  const e = new StatsEngine(db);
  const n = (await e.topArtists()).length;
  await mergeItems(db, { kind: "artist", name: "Beyoncé" }, [{ kind: "artist", name: "Beyonce" }]);
  const artists = await e.topArtists();
  assert.equal(artists.length, n - 1);
  assert.equal(artists.find((a) => a.name === "Beyoncé")!.plays, 10);
  // A track first seen after the merge is folded in as it arrives.
  await importExport(db, [file("Streaming_History_Audio_2025.json", [play("Crazy", "BEYONCE", "Dangerously", "spotify:track:c1")])], { timeZone: TZ });
  assert.equal((await e.topArtists()).find((a) => a.name === "Beyoncé")!.plays, 11);

  // Albums: only within one artist.
  await assert.rejects(mergeItems(db, { kind: "album", artistName: "Mara Vale", name: "Album X" }, [{ kind: "album", artistName: "Beyoncé", name: "I Am" }]), /same artist/);
  const albums = (await e.topAlbums()).length;
  const tok = await mergeItems(db, { kind: "album", artistName: "Mara Vale", name: "Album X" }, [{ kind: "album", artistName: "Mara Vale", name: "Album X (Deluxe Edition)" }]);
  assert.equal((await e.topAlbums()).length, albums - 1);
  assert.equal((await e.albumDetail("Mara Vale", "Album X")).plays, 14);
  await undoMerges(db, tok);
  assert.equal((await e.topAlbums()).length, albums);

  const list = await listMerges(db);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0]!.from.name, "Beyonce");
  await unmerge(db, list.items[0]!.uid);
  assert.equal((await e.topArtists()).length, n + 0, "Crazy by BEYONCE groups with Beyonce again (case-insensitive)");
});

test("rules stay flat: merging into a merged item, and swapping which one is kept", async () => {
  const db = await library();
  const T = (k: string) => ({ kind: "track" as const, trackKey: `spotify:track:${k}` });
  await mergeItems(db, T("s2"), [T("s3")]);
  await mergeItems(db, T("s1"), [T("s2")]);
  const rules = await db.select<{ from_key: string; to_key: string }>("SELECT from_key, to_key FROM merges WHERE op = 'merge' ORDER BY from_key");
  assert.deepEqual(rules.map((r) => [r.from_key.slice(-2), r.to_key.slice(-2)]), [["s2", "s1"], ["s3", "s1"]]);
  assert.equal((await tracksOf(db)).find((t) => t.trackKey === "spotify:track:s1")!.plays, 10);
  // Now keep s3 instead: s3 stops being merged away and the rest point at it.
  await mergeItems(db, T("s3"), [T("s1")]);
  const r2 = await db.select<{ from_key: string; to_key: string }>("SELECT from_key, to_key FROM merges WHERE op = 'merge' ORDER BY from_key");
  assert.deepEqual(r2.map((r) => [r.from_key.slice(-2), r.to_key.slice(-2)]), [["s1", "s3"], ["s2", "s3"]]);
  const top = await tracksOf(db);
  assert.equal(top.find((t) => t.trackKey === "spotify:track:s3")!.plays, 10);
  assert.equal(top.find((t) => t.trackKey === "spotify:track:s3")!.name, "Song - Live at Wembley");
});

test("not duplicates: the suggestion goes away and can be brought back", async () => {
  const db = await library();
  const r = await findDuplicates(db, { kinds: ["track"] });
  const live = r.suggestions.find((s) => s.confidence === "check")!;
  await keepApart(db, live.items.map((i) => i.ref));
  const r2 = await findDuplicates(db, { kinds: ["track"] });
  assert.ok(!r2.suggestions.some((s) => s.id === live.id));
  assert.equal((await listMerges(db)).keptApart, 1);
  await clearKeptApart(db);
  assert.ok((await findDuplicates(db, { kinds: ["track"] })).suggestions.some((s) => s.id === live.id));
});

test("applying merges with nothing to do writes nothing", async () => {
  const db = await library();
  await mergeItems(db, { kind: "artist", name: "Beyoncé" }, [{ kind: "artist", name: "Beyonce" }]);
  await mergeItems(db, { kind: "track", trackKey: "spotify:track:s1" }, [{ kind: "track", trackKey: "spotify:track:s2" }]);
  const res = await db.transaction([...APPLY_EDITS]);
  assert.equal(res.reduce((n, r) => n + r.changes, 0), 0);
});

test("merges sync to another device through the edits channel; newer wins; undo travels as a revocation", async () => {
  const a = await library();
  const b = await library();
  await mergeItems(a, { kind: "artist", name: "Beyoncé" }, [{ kind: "artist", name: "Beyonce" }], { now: 1000 });
  await mergeItems(a, { kind: "track", trackKey: "spotify:track:s1" }, [{ kind: "track", trackKey: "spotify:track:s2" }], { now: 1001 });
  const up = await pendingEditUploads(a);
  assert.equal(up.items.length, 2);
  assert.ok(up.items.every((i) => i.uid.startsWith("m-")));
  await markEditsUploaded(a, up.items, up.versions);
  assert.equal((await pendingEditUploads(a)).items.length, 0);
  await b.transaction([...(await remoteEditStmts(b, up.items)), ...APPLY_EDITS]);
  assert.deepEqual(await tracksOf(b), await tracksOf(a));
  // Device B merged the same artist the other way round, later: B's choice wins on both.
  const tokB = await mergeItems(b, { kind: "artist", name: "Beyonce" }, [{ kind: "artist", name: "Beyoncé" }], { now: 2000 });
  const upB = await pendingEditUploads(b);
  await a.transaction([...(await remoteEditStmts(a, upB.items)), ...APPLY_EDITS]);
  const names = async (db: NodeSqliteAdapter) => (await new StatsEngine(db).topArtists()).map((x) => x.name).sort();
  assert.deepEqual(await names(a), await names(b));
  assert.ok((await names(a)).includes("Beyonce"));
  // Undo on B goes to A as a revocation.
  await undoMerges(b, tokB);
  const upB2 = await pendingEditUploads(b);
  assert.ok(upB2.items.some((i) => i.revoked));
  await a.transaction([...(await remoteEditStmts(a, upB2.items)), ...APPLY_EDITS]);
  assert.deepEqual(await names(a), await names(b));
});

test("titles keep a leading 'The'; artist names don't need it", () => {
  assert.notEqual(analyseTitle("The Lost").base, analyseTitle("Lost (Demo)").base);
});
