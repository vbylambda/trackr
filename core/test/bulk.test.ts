import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row } from "./helpers.js";
import { importExport } from "../src/importer/export-importer.js";
import { StatsEngine } from "../src/stats/engine.js";
import { APPLY_EDITS, MAX_BULK, deletePlays, editPlay, editPlays, listEdits, markEditsUploaded, pendingEditUploads, remoteEditStmts, revertEdits, undoEdits } from "../src/edits/edits.js";
import type { NodeSqliteAdapter } from "../src/db/node-adapter.js";

const TZ = "Europe/London";
const H = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const T0 = Date.UTC(2024, 5, 1, 12);

/** 30 plays: track aaa every 2 hours, with a few short ones and one of track bbb. */
const seedRows = () =>
  Array.from({ length: 30 }, (_, i) =>
    row({
      ts: iso(T0 + i * 2 * H),
      ms_played: i % 10 === 0 ? 4_000 : 200_000,
      ...(i === 29 ? { spotify_track_uri: "spotify:track:bbb", master_metadata_track_name: "Song B" } : {}),
    }),
  );
async function seeded() {
  const db = await freshDb();
  await importExport(db, [file("Streaming_History_Audio_2024.json", seedRows())], { timeZone: TZ });
  await db.transaction([{ sql: "UPDATE tracks SET duration_ms = 210000 WHERE track_key = 'spotify:track:aaa'" }]);
  return db;
}
const plays = (db: NodeSqliteAdapter) =>
  db.select<{ play_id: number; ts: number; ts_local: number; track_key: string; ms_played: number }>("SELECT play_id, ts, ts_local, track_key, ms_played FROM plays ORDER BY ts");
const changesDuringApply = async (db: NodeSqliteAdapter) => {
  const [a] = await db.select<{ n: number }>("SELECT total_changes() AS n");
  await db.transaction([...APPLY_EDITS]);
  const [b] = await db.select<{ n: number }>("SELECT total_changes() AS n");
  return b!.n - a!.n;
};

test("matchPlays finds every play matching the editor's filters, beyond one page", async () => {
  const db = await seeded();
  const stats = new StatsEngine(db, { timeZone: TZ });
  const all = await stats.matchPlays({}, 10);
  assert.equal(all.total, 30);
  assert.equal(all.ids.length, 10, "ids capped at the limit, total still true");
  const short = await stats.matchPlays({ maxMs: 30_000 }, 100);
  assert.equal(short.total, 3);
  assert.deepEqual((await stats.listPlays({ maxMs: 30_000 })).map((p) => p.playId).sort(), [...short.ids].sort());
  assert.equal((await stats.matchPlays({ q: "Song B" }, 100)).total, 1);
  assert.equal((await stats.matchPlays({ source: "api" }, 100)).total, 0);
  assert.equal((await stats.matchPlays({ edited: true }, 100)).total, 0);
  await editPlay(db, all.ids[0]!, { msPlayed: 1000 });
  assert.equal((await stats.matchPlays({ edited: true }, 100)).total, 1);
});

test("bulk time shift moves every selected play, recomputes local time, survives re-import and undoes in one go", async () => {
  const db = await seeded();
  const before = await plays(db);
  const ids = before.slice(0, 10).map((p) => p.play_id);
  const r = await editPlays(db, ids, { shiftMs: H }, { timeZone: TZ });
  assert.equal(r.edited, 10);
  assert.equal(r.skipped, 0);
  const after = await plays(db);
  assert.equal(after.length, 30);
  for (const p of before.slice(0, 10)) {
    const moved = after.find((x) => x.ts === p.ts + H);
    assert.ok(moved, "shifted play exists");
    assert.equal(moved.ts_local, p.ts_local + H, "BST offset unchanged mid-June, so local moves by an hour too");
    assert.equal(moved.ms_played, p.ms_played);
  }
  assert.equal(await changesDuringApply(db), 0, "re-applying is a no-op");
  await importExport(db, [file("Streaming_History_Audio_2024.json", seedRows())], { timeZone: TZ });
  assert.equal((await plays(db)).length, 30, "re-import doesn't bring originals back");
  await undoEdits(db, r);
  assert.deepEqual((await plays(db)).map((p) => [p.ts, p.ms_played]), before.map((p) => [p.ts, p.ms_played]));
  assert.equal((await listEdits(db)).length, 0);
});

test("bulk full length, set length and move to another track; unchanged plays are left alone", async () => {
  const db = await seeded();
  const ps = await plays(db);
  const aaa = ps.filter((p) => p.track_key === "spotify:track:aaa").map((p) => p.play_id);
  const full = await editPlays(db, aaa, { fullLength: true }, { timeZone: TZ });
  assert.equal(full.edited, aaa.length);
  assert.ok((await plays(db)).filter((p) => p.track_key === "spotify:track:aaa").every((p) => p.ms_played === 210_000));
  // Again: nothing to change.
  const again = await editPlays(db, aaa, { fullLength: true }, { timeZone: TZ });
  assert.equal(again.edited, 0);
  assert.equal(again.unchanged, aaa.length);
  // Edit of edits keeps one record per play.
  await editPlays(db, aaa, { msPlayed: 60_000 }, { timeZone: TZ });
  assert.equal((await listEdits(db)).length, aaa.length);
  // Setting the original length back drops the records and queues revocations.
  const firstFew = (await plays(db)).filter((p) => p.track_key === "spotify:track:aaa").slice(1, 4).map((p) => p.play_id);
  await editPlays(db, firstFew, { msPlayed: 200_000 }, { timeZone: TZ });
  assert.equal((await listEdits(db)).length, aaa.length - 3);
  assert.equal((await pendingEditUploads(db)).items.filter((i) => i.revoked).length, 3);
  // Move two plays to track bbb.
  const two = (await plays(db)).filter((p) => p.track_key === "spotify:track:aaa").slice(0, 2).map((p) => p.play_id);
  const mv = await editPlays(db, two, { trackKey: "spotify:track:bbb" }, { timeZone: TZ });
  assert.equal(mv.edited, 2);
  assert.equal((await plays(db)).filter((p) => p.track_key === "spotify:track:bbb").length, 3);
  assert.equal(await changesDuringApply(db), 0);
  await assert.rejects(editPlays(db, two, { trackKey: "spotify:track:nope" }), /Unknown track/);
});

test("bulk edits skip plays that would land on another stream instead of fighting over them", async () => {
  const db = await seeded();
  const ps = await plays(db);
  // Shifting by exactly the 2 h spacing lands each play on the next one.
  const ids = ps.slice(0, 4).map((p) => p.play_id);
  const r = await editPlays(db, ids, { shiftMs: 2 * H }, { timeZone: TZ });
  assert.equal(r.skipped, 4, "every one would hit an existing play");
  assert.equal(r.edited, 0);
  // The last of the 28 aaa plays has nothing 2 h later of the same track.
  const last = ps.filter((p) => p.track_key === "spotify:track:aaa").at(-1)!;
  const ok = await editPlays(db, [last.play_id], { shiftMs: 2 * H }, { timeZone: TZ });
  assert.equal(ok.edited, 1);
  assert.equal(await changesDuringApply(db), 0);
});

test("bulk delete and Restore all; one action is capped", async () => {
  const db = await seeded();
  const ids = (await plays(db)).map((p) => p.play_id);
  const d = await deletePlays(db, ids.slice(0, 20));
  assert.equal(d.deleted, 20);
  assert.equal((await plays(db)).length, 10);
  const uids = (await listEdits(db)).map((e) => e.uid);
  await revertEdits(db, uids);
  assert.equal((await plays(db)).length, 30);
  await assert.rejects(deletePlays(db, Array.from({ length: MAX_BULK + 1 }, (_, i) => i + 1)), /up to 5,000/);
  await assert.rejects(editPlays(db, Array.from({ length: MAX_BULK + 1 }, (_, i) => i + 1), { shiftMs: H }), /up to 5,000/);
});

test("a bulk edit syncs to another device exactly", async () => {
  const a = await seeded();
  const b = await seeded();
  const ids = (await plays(a)).slice(5, 25).map((p) => p.play_id);
  await editPlays(a, ids.slice(0, 10), { shiftMs: -30 * 60_000 }, { timeZone: TZ });
  await editPlays(a, ids.slice(10), { fullLength: true }, { timeZone: TZ });
  await deletePlays(a, ids.slice(15));
  const up = await pendingEditUploads(a, 1000);
  assert.equal(up.items.length, 20);
  await b.transaction([...(await remoteEditStmts(b, up.items)), ...APPLY_EDITS]);
  const shape = async (db: NodeSqliteAdapter) => (await plays(db)).map((p) => [p.ts, p.ts_local, p.track_key, p.ms_played]);
  assert.deepEqual(await shape(b), await shape(a));
  await markEditsUploaded(a, up.items, up.versions);
  // Restore all on A reaches B as revocations.
  await revertEdits(a, (await listEdits(a)).map((e) => e.uid));
  const up2 = await pendingEditUploads(a, 1000);
  assert.ok(up2.items.every((i) => i.revoked));
  await b.transaction([...(await remoteEditStmts(b, up2.items)), ...APPLY_EDITS]);
  assert.deepEqual(await shape(b), await shape(a));
  assert.equal((await plays(b)).length, 30);
});

test("bulk delete of 5,000 plays stays quick", async () => {
  const db = await freshDb();
  const rows = Array.from({ length: 12_000 }, (_, i) => row({ ts: iso(Date.UTC(2023, 0, 1) + i * 600_000), spotify_track_uri: `spotify:track:t${i % 400}`, master_metadata_track_name: `T${i % 400}` }));
  await importExport(db, [file("Streaming_History_Audio_2023.json", rows)], { timeZone: TZ });
  const ids = (await db.select<{ play_id: number }>("SELECT play_id FROM plays ORDER BY ts LIMIT 5000")).map((r) => r.play_id);
  let t = performance.now();
  const d = await deletePlays(db, ids);
  const del = performance.now() - t;
  t = performance.now();
  await undoEdits(db, d);
  const und = performance.now() - t;
  const left = (await db.select<{ play_id: number }>("SELECT play_id FROM plays ORDER BY ts LIMIT 5000")).map((r) => r.play_id);
  t = performance.now();
  const e = await editPlays(db, left, { shiftMs: 60_000 }, { timeZone: TZ });
  const shift = performance.now() - t;
  assert.equal(e.edited, 5000);
  console.log(`bulk 5,000: delete ${del.toFixed(0)} ms, undo ${und.toFixed(0)} ms, shift ${shift.toFixed(0)} ms`);
  assert.ok(del < 3000 && und < 3000 && shift < 3000);
});
