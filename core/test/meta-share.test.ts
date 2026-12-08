import { test } from "node:test";
import assert from "node:assert/strict";
import { ingestPlayHistory } from "../src/spotify/sync.js";
import { importExport } from "../src/importer/export-importer.js";
import { artistMetadataStatement } from "../src/spotify/metadata.js";
import { applySharedMeta, unsharedMeta } from "../src/cloud/meta-share.js";
import { apiTrack, freshDb } from "./helpers.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const ARTIST = { id: "a1", name: "Artist One" };

test("shared artwork: what one device looked up fills in another, and nothing echoes back", async () => {
  // Device A: plays with full Spotify metadata, plus an enriched artist.
  const a = await freshDb();
  const tracks = [apiTrack("t1", "Song 1", ARTIST), apiTrack("t2", "Song 2", ARTIST)];
  await ingestPlayHistory(a, tracks.map((t, i) => ({ track: t, played_at: new Date(T0 + i * 300_000).toISOString(), context: null })), { timeZone: "UTC" });
  await a.transaction([artistMetadataStatement({ id: "a1", name: "Artist One", genres: ["indie"], images: [{ url: "https://img/a1/640", width: 640, height: 640 }, { url: "https://img/a1/320", width: 320, height: 320 }] })]);

  // Device B: the same plays from an export only (names, no artwork).
  const b = await freshDb();
  const rows = tracks.map((t, i) => ({
    ts: new Date(T0 + i * 300_000 + 180_000).toISOString(), ms_played: 180_000, platform: "x", conn_country: "GB",
    master_metadata_track_name: t.name, master_metadata_album_artist_name: ARTIST.name, master_metadata_album_album_name: t.album.name,
    spotify_track_uri: t.uri, reason_start: "trackdone", reason_end: "trackdone", shuffle: false, skipped: false, offline: false, incognito_mode: false,
  }));
  await importExport(b, [{ name: "Streaming_History_Audio_2026.json", text: JSON.stringify(rows) }], { timeZone: "UTC" });
  const before = await b.select<{ n: number }>("SELECT COUNT(*) AS n FROM tracks WHERE enriched_at IS NULL");
  assert.equal(before[0]!.n, 2);

  const sent = await unsharedMeta(a);
  assert.equal(sent.filter((m) => m.kind === "track").length, 2);
  assert.ok(sent.some((m) => m.kind === "artist"));
  const applied = await applySharedMeta(b, JSON.parse(JSON.stringify(sent)) as unknown[]);
  assert.ok(applied >= 2);

  const t = await b.select<{ image_url: string; image_small: string; enriched_at: number | null }>(
    "SELECT al.image_url, al.image_small, t.enriched_at FROM tracks t JOIN albums al ON al.album_id = t.album_id WHERE t.track_key = 'spotify:track:t1'");
  assert.equal(t[0]!.image_url, "https://img/t1/640");
  assert.equal(t[0]!.image_small, "https://img/t1/300");
  assert.ok(t[0]!.enriched_at);
  const ar = await b.select<{ image_url: string; genres: string }>("SELECT image_url, genres FROM artists WHERE artist_id = 'a1'");
  assert.equal(ar[0]!.image_url, "https://img/a1/640");
  assert.deepEqual(JSON.parse(ar[0]!.genres), ["indie"]);
  // Names from the export are kept (stats grouping must not shift).
  assert.equal((await b.select<{ name: string }>("SELECT name FROM tracks WHERE track_key = 'spotify:track:t1'"))[0]!.name, "Song 1");

  // B received everything, so it has nothing new to send back.
  assert.equal((await unsharedMeta(b)).length, 0);
  // Junk from the server is ignored, not written.
  assert.equal(await applySharedMeta(b, [{ kind: "track", item: { uri: "nope" } }, { kind: "artist", item: { id: "x y" } }, null, 5]), 0);
});
