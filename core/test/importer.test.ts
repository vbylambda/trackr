import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row } from "./helpers.js";
import { importExport, ExportFormatError, recomputeLocalTimes } from "../src/importer/export-importer.js";
import { migrate, SCHEMA_VERSION } from "../src/db/schema.js";

const count = async (db: Awaited<ReturnType<typeof freshDb>>, sql: string, p: (string | number)[] = []) =>
  (await db.select<{ n: number }>(sql, p))[0]!.n;

test("migrations are idempotent", async () => {
  const db = await freshDb();
  assert.equal(await migrate(db), SCHEMA_VERSION);
  assert.equal(await migrate(db), SCHEMA_VERSION);
});

test("imports tracks, episodes and local files; skips audiobooks and video files", async () => {
  const db = await freshDb();
  const res = await importExport(
    db,
    [
      file("Streaming_History_Audio_2023.json", [
        row({ ts: "2023-05-01T10:00:00Z" }),
        row({ ts: "2023-05-01T10:04:00Z", spotify_track_uri: "spotify:track:bbb", master_metadata_track_name: "Song B" }),
        row({ ts: "2023-05-01T11:00:00Z", spotify_track_uri: null, master_metadata_track_name: "My Local", master_metadata_album_artist_name: "Me" }),
        row({ ts: "2023-05-01T12:00:00Z", spotify_track_uri: null, master_metadata_track_name: null, spotify_episode_uri: "spotify:episode:e1", episode_name: "Ep 1", episode_show_name: "Show" }),
        row({ ts: "2023-05-01T13:00:00Z", spotify_track_uri: null, master_metadata_track_name: null, audiobook_uri: "spotify:audiobook:x" }),
      ]),
      file("Streaming_History_Video_2023.json", []),
      file("ReadMeFirst.pdf.json", []),
    ],
    { timeZone: "Europe/London" },
  );
  assert.equal(res.inserted, 3);
  assert.equal(res.episodes, 1);
  assert.equal(res.skipped, 1);
  assert.equal(res.filesIgnored.length, 2);
  assert.equal(await count(db, "SELECT COUNT(*) n FROM tracks"), 3);
  assert.equal(await count(db, "SELECT COUNT(*) n FROM tracks WHERE track_key = 'local:me|my local'"), 1);
  assert.equal(await count(db, "SELECT COUNT(*) n FROM import_staging"), 0);
  // BST: 10:00Z is 11:00 local.
  const [p] = await db.select<{ h: string; fam: string }>(
    "SELECT strftime('%H', ts_local/1000, 'unixepoch') h, platform_family fam FROM plays WHERE track_key='spotify:track:aaa'",
  );
  assert.equal(p!.h, "11");
  assert.equal(p!.fam, "windows");
});

test("re-importing the same and overlapping exports adds nothing twice", async () => {
  const db = await freshDb();
  const a = [row({ ts: "2023-01-01T00:00:00Z" }), row({ ts: "2023-01-02T00:00:00Z" })];
  const b = [row({ ts: "2023-01-02T00:00:00Z" }), row({ ts: "2023-01-03T00:00:00Z" })];
  const r1 = await importExport(db, [file("Streaming_History_Audio_1.json", a)]);
  const r2 = await importExport(db, [file("Streaming_History_Audio_1.json", a), file("Streaming_History_Audio_2.json", b)]);
  assert.equal(r1.inserted, 2);
  assert.equal(r2.inserted, 1);
  assert.equal(r2.duplicates, 3);
  assert.equal(await count(db, "SELECT COUNT(*) n FROM plays"), 3);
});

test("rejects the basic account-data export with a clear message", async () => {
  const db = await freshDb();
  await assert.rejects(
    importExport(db, [{ name: "StreamingHistory_music_0.json", text: "[]" }]),
    (e: unknown) => e instanceof ExportFormatError && /Extended streaming history/.test((e as Error).message),
  );
});

test("export plays replace matching API plays (end-time or start-time match)", async () => {
  const db = await freshDb();
  await db.execute("INSERT INTO tracks(track_key, name, artist_name) VALUES ('spotify:track:aaa','Song A','Artist One')");
  const end = Date.parse("2023-06-01T12:03:20Z");
  // API play stamped near the end of playback
  await db.execute("INSERT INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source) VALUES (?, ?, 200000, 1, 'spotify:track:aaa', 'api')", [end + 4000, end]);
  // API play stamped at the start of a different playback
  const end2 = Date.parse("2023-06-01T15:03:20Z");
  await db.execute("INSERT INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source) VALUES (?, ?, 200000, 1, 'spotify:track:aaa', 'api')", [end2 - 200_000 + 2000, end2]);
  // Unrelated API play that must survive
  await db.execute("INSERT INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source) VALUES (?, ?, 200000, 1, 'spotify:track:aaa', 'api')", [end + 3_600_000 * 24, end]);

  const r = await importExport(db, [
    file("Streaming_History_Audio_x.json", [row({ ts: "2023-06-01T12:03:20Z" }), row({ ts: "2023-06-01T15:03:20Z" })]),
  ]);
  assert.equal(r.replacedApiPlays, 2);
  assert.equal(await count(db, "SELECT COUNT(*) n FROM plays WHERE source='api'"), 1);
  assert.equal(await count(db, "SELECT COUNT(*) n FROM plays WHERE source='export'"), 2);
});

test("recomputeLocalTimes moves local hours when the timezone changes", async () => {
  const db = await freshDb();
  await importExport(db, [file("Streaming_History_Audio_1.json", [row({ ts: "2023-01-15T12:00:00Z" }), row({ ts: "2023-07-15T12:00:00Z", spotify_track_uri: "spotify:track:b" })])], { timeZone: "UTC" });
  await recomputeLocalTimes(db, "America/New_York");
  const hours = (await db.select<{ h: string }>("SELECT strftime('%H', ts_local/1000, 'unixepoch') h FROM plays ORDER BY ts")).map((r) => r.h);
  assert.deepEqual(hours, ["07", "08"]); // EST in January, EDT in July
});

test("stripExportText drops IP addresses and user agents but keeps every field the importer reads", async () => {
  const { stripExportText, exportTextHasPrivateFields, parseExportFiles } = await import("../src/importer/export-importer.js");
  const row = { ts: "2024-05-01T12:00:00Z", platform: "ios", ms_played: 200000, conn_country: "GB", ip_addr: "203.0.113.9", user_agent_decrypted: "x",
    master_metadata_track_name: "Song", master_metadata_album_artist_name: "Artist", master_metadata_album_album_name: "Album", spotify_track_uri: "spotify:track:1",
    reason_start: "trackdone", reason_end: "trackdone", shuffle: false, skipped: null, offline: false, incognito_mode: false };
  const raw = JSON.stringify([row]);
  assert.equal(exportTextHasPrivateFields(raw), true);
  const out = stripExportText(raw);
  assert.equal(exportTextHasPrivateFields(out), false);
  assert.equal(stripExportText(out), out, "stripping is idempotent, so the SHA is stable");
  const { ip_addr: _ip, user_agent_decrypted: _ua, ...kept } = row;
  assert.deepEqual(parseExportFiles([{ name: "Streaming_History_Audio_2024.json", text: out }]).rows, [kept]);
  assert.equal(stripExportText("not json"), "not json");
});
