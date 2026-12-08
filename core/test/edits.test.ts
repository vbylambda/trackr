import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row, apiTrack } from "./helpers.js";
import { importExport } from "../src/importer/export-importer.js";
import { ingestPlayHistory } from "../src/spotify/sync.js";
import { StatsEngine } from "../src/stats/engine.js";
import { deletePlays, editPlay, undoEdits, revertEdit, listEdits, pendingEditUploads, markEditsUploaded, remoteEditStmts, APPLY_EDITS } from "../src/edits/edits.js";
import type { NodeSqliteAdapter } from "../src/db/node-adapter.js";

const TZ = "UTC";
const exportFile = () =>
  file("Streaming_History_Audio_2024.json", [
    row({ ts: "2024-03-01T09:00:00Z" }),
    row({ ts: "2024-03-02T09:00:00Z" }),
    row({ ts: "2024-03-03T09:00:00Z", spotify_track_uri: "spotify:track:bbb", master_metadata_track_name: "Song B" }),
  ]);
const plays = (db: NodeSqliteAdapter) => db.select<{ play_id: number; ts: number; track_key: string; ms_played: number; source: string }>("SELECT play_id, ts, track_key, ms_played, source FROM plays ORDER BY ts");
const idAt = async (db: NodeSqliteAdapter, iso: string) => (await plays(db)).find((p) => p.ts === Date.parse(iso))!.play_id;

test("a deleted export play stays deleted after re-importing the export; undo restores it", async () => {
  const db = await freshDb();
  await importExport(db, [exportFile()], { timeZone: TZ });
  const id = await idAt(db, "2024-03-02T09:00:00Z");
  const before = JSON.stringify(await db.select("SELECT * FROM plays WHERE play_id = ?", [id]));
  const tok = await deletePlays(db, [id]);
  assert.equal(tok.deleted, 1);
  assert.equal((await plays(db)).length, 2);
  await importExport(db, [exportFile()], { timeZone: TZ });
  assert.equal((await plays(db)).length, 2, "re-import must not resurrect it");
  await undoEdits(db, tok);
  const after = await db.select<Record<string, unknown>>("SELECT * FROM plays WHERE ts = ?", [Date.parse("2024-03-02T09:00:00Z")]);
  assert.equal(after.length, 1);
  const { play_id: _a, import_id: _b, ...restA } = JSON.parse(before)[0];
  const { play_id: _c, import_id: _d, ...restB } = after[0]!;
  assert.deepEqual(restB, restA, "undo restores every field");
  assert.equal((await listEdits(db)).length, 0);
  // The undo is queued as a revocation for the sync server.
  const up = await pendingEditUploads(db);
  assert.deepEqual(up.items.map((i) => i.revoked), [true]);
});

test("a deleted API play does not come back when the export copy of it arrives", async () => {
  const db = await freshDb();
  const t = apiTrack("aaa", "Song A", { id: "ar1", name: "Artist One" }, 200_000);
  // API played_at = the export play's start (export ts - ms_played).
  const playedAt = Date.parse("2024-03-02T09:00:00Z") - 200_000;
  await ingestPlayHistory(db, [{ played_at: new Date(playedAt).toISOString(), track: t, context: null }], { timeZone: TZ, detectGap: false });
  const [api] = await plays(db);
  assert.equal(api!.source, "api");
  await deletePlays(db, [api!.play_id]);
  await importExport(db, [exportFile()], { timeZone: TZ });
  const ts = (await plays(db)).map((p) => p.ts);
  assert.ok(!ts.includes(Date.parse("2024-03-02T09:00:00Z")), "export copy of the deleted play is suppressed");
  assert.equal(ts.length, 2);
  // Re-ingesting the API play (e.g. a fresh pull) is suppressed too.
  await ingestPlayHistory(db, [{ played_at: new Date(playedAt).toISOString(), track: t, context: null }], { timeZone: TZ, detectGap: false });
  assert.equal((await plays(db)).length, 2);
});

test("edit track, time and length; edits survive re-import; edit of an edit; delete and undo chain", async () => {
  const db = await freshDb();
  await importExport(db, [exportFile()], { timeZone: TZ });
  const stats = new StatsEngine(db, { timeZone: TZ });
  const id = await idAt(db, "2024-03-01T09:00:00Z");
  const newTs = Date.parse("2024-03-01T15:30:00Z");
  const t1 = await editPlay(db, id, { trackKey: "spotify:track:bbb", ts: newTs, msPlayed: 120_000 }, { timeZone: TZ });
  assert.ok(t1);
  let ps = await plays(db);
  assert.equal(ps.length, 3);
  const edited = ps.find((p) => p.ts === newTs)!;
  assert.equal(edited.track_key, "spotify:track:bbb");
  assert.equal(edited.ms_played, 120_000);
  assert.equal(edited.source, "export");
  const rows = await stats.listPlays({ limit: 10 });
  assert.equal(rows.find((r) => r.ts === newTs)!.edited, 1);

  await importExport(db, [exportFile()], { timeZone: TZ });
  ps = await plays(db);
  assert.equal(ps.length, 3, "original does not come back");
  assert.ok(!ps.some((p) => p.ts === Date.parse("2024-03-01T09:00:00Z")));

  // Edit the edited play again: still one record, one row.
  const t2 = await editPlay(db, edited.play_id, { msPlayed: 60_000 }, { timeZone: TZ });
  assert.equal((await listEdits(db)).length, 1);
  assert.equal((await plays(db)).find((p) => p.ts === newTs)!.ms_played, 60_000);

  // Delete it: record becomes a deletion, row gone; re-import doesn't bring either back.
  const id2 = (await plays(db)).find((p) => p.ts === newTs)!.play_id;
  const t3 = await deletePlays(db, [id2]);
  await importExport(db, [exportFile()], { timeZone: TZ });
  assert.equal((await plays(db)).length, 2);
  assert.equal((await listEdits(db))[0]!.kind, "delete");

  // Undo step by step.
  await undoEdits(db, t3);
  assert.equal((await plays(db)).find((p) => p.ts === newTs)!.ms_played, 60_000);
  await undoEdits(db, t2!);
  assert.equal((await plays(db)).find((p) => p.ts === newTs)!.ms_played, 120_000);
  await undoEdits(db, t1!);
  ps = await plays(db);
  assert.equal(ps.length, 3);
  assert.ok(ps.some((p) => p.ts === Date.parse("2024-03-01T09:00:00Z") && p.track_key === "spotify:track:aaa" && p.ms_played === 200_000));
  assert.ok(!ps.some((p) => p.ts === newTs));
});

test("length-only edit keeps the play's identity; revertEdit restores; clash and no-op are handled", async () => {
  const db = await freshDb();
  await importExport(db, [exportFile()], { timeZone: TZ });
  const id = await idAt(db, "2024-03-02T09:00:00Z");
  await editPlay(db, id, { msPlayed: 45_000 });
  await importExport(db, [exportFile()], { timeZone: TZ });
  assert.equal((await plays(db)).find((p) => p.play_id === id)!.ms_played, 45_000);
  assert.equal(await editPlay(db, id, { msPlayed: 45_000 }), null);
  await assert.rejects(editPlay(db, id, { ts: Date.parse("2024-03-01T09:00:00Z") }), /already a stream/);
  const [e] = await listEdits(db);
  await revertEdit(db, e!.uid);
  assert.equal((await plays(db)).find((p) => p.ts === Date.parse("2024-03-02T09:00:00Z"))!.ms_played, 200_000);
});

test("edits travel between devices as records; newer local changes win; revocations reverse", async () => {
  const a = await freshDb();
  const b = await freshDb();
  for (const db of [a, b]) await importExport(db, [exportFile()], { timeZone: TZ });
  await deletePlays(a, [await idAt(a, "2024-03-02T09:00:00Z")]);
  const tok = await editPlay(a, await idAt(a, "2024-03-03T09:00:00Z"), { msPlayed: 1_000 });
  const up = await pendingEditUploads(a);
  assert.equal(up.items.length, 2);
  // "Server" relays them to B.
  await b.transaction([...(await remoteEditStmts(b, up.items)), ...APPLY_EDITS]);
  assert.deepEqual(JSON.stringify(await plays(b).then((p) => p.map((x) => [x.ts, x.ms_played]))), JSON.stringify(await plays(a).then((p) => p.map((x) => [x.ts, x.ms_played]))));
  await markEditsUploaded(a, up.items, up.versions);
  assert.equal((await pendingEditUploads(a)).items.length, 0);
  // A undoes the edit: B gets a revocation and restores the original length.
  await undoEdits(a, tok!);
  const up2 = await pendingEditUploads(a);
  await b.transaction([...(await remoteEditStmts(b, up2.items)), ...APPLY_EDITS]);
  assert.equal((await plays(b)).find((p) => p.ts === Date.parse("2024-03-03T09:00:00Z"))!.ms_played, 200_000);
  // Applying the same items twice changes nothing.
  await b.transaction([...(await remoteEditStmts(b, up.items.filter((i) => i.revoked))), ...APPLY_EDITS]);
  assert.equal((await plays(b)).length, 2);
});

test("APPLY_EDITS is cheap with no edits and with many", async () => {
  const db = await freshDb();
  const rows = Array.from({ length: 20_000 }, (_, i) => row({ ts: new Date(Date.UTC(2023, 0, 1) + i * 600_000).toISOString().replace(/\.\d{3}Z$/, "Z"), spotify_track_uri: `spotify:track:t${i % 500}`, master_metadata_track_name: `T${i % 500}` }));
  await importExport(db, [file("Streaming_History_Audio_2023.json", rows)], { timeZone: TZ });
  let t = performance.now();
  await db.transaction([...APPLY_EDITS]);
  const empty = performance.now() - t;
  const ids = (await db.select<{ play_id: number }>("SELECT play_id FROM plays WHERE play_id % 40 = 0")).map((r) => r.play_id);
  await deletePlays(db, ids);
  t = performance.now();
  await db.transaction([...APPLY_EDITS]);
  const many = performance.now() - t;
  assert.equal((await db.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays"))[0]!.n, 20_000 - ids.length);
  assert.ok(empty < 50, `empty apply ${empty} ms`);
  assert.ok(many < 500, `apply with ${ids.length} edits ${many} ms`);
  console.log(`APPLY_EDITS: ${empty.toFixed(1)} ms with 0 edits, ${many.toFixed(1)} ms with ${ids.length} edits on 20k plays`);
});
