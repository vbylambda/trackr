// End to end: two "devices" (core + node:sqlite) syncing through the real
// Worker code, which polls a fake Spotify.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, track, API_TOKEN, ORIGIN } from "./helpers.js";
import { NodeSqliteAdapter } from "../../core/src/db/node-adapter.js";
import { migrate } from "../../core/src/db/schema.js";
import { CloudClient, CloudTokenSource, CloudError } from "../../core/src/cloud/client.js";
import { pullFromCloud, uploadExportFiles, gzip, EXPORT_PART_BYTES } from "../../core/src/cloud/sync.js";
import { importExport, type ExtendedHistoryRow } from "../../core/src/importer/export-importer.js";
import { listSyncGaps, syncStatus } from "../../core/src/spotify/sync.js";
import { StatsEngine } from "../../core/src/stats/engine.js";
import { SpotifyClient } from "../../core/src/spotify/client.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const TZ = "Europe/London";

async function device() {
  const db = new NodeSqliteAdapter(":memory:");
  await migrate(db);
  return db;
}
const count = async (db: NodeSqliteAdapter, where = "1=1") => (await db.select<{ n: number }>(`SELECT COUNT(*) AS n FROM plays WHERE ${where}`))[0]!.n;

function exportRow(id: string, endTs: number, msPlayed = 180_000): ExtendedHistoryRow {
  return {
    ts: new Date(endTs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    platform: "windows",
    ms_played: msPlayed,
    conn_country: "GB",
    master_metadata_track_name: `Song ${id}`,
    master_metadata_album_artist_name: `Artist ${id}`,
    master_metadata_album_album_name: `Album ${id}`,
    spotify_track_uri: `spotify:track:${id}`,
    reason_start: "trackdone",
    reason_end: "trackdone",
    shuffle: false,
    skipped: false,
    offline: false,
    incognito_mode: false,
  };
}

test("two devices pull the same history from the server, idempotently", async () => {
  const s = setup();
  await s.signIn();
  for (let i = 0; i < 120; i++) {
    s.spotify.play(track(`t${i % 9}`), T0 + i * 200_000);
    if (i % 10 === 9) await s.cron(); // server polls while devices are off
  }
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const a = await device();
  const b = await device();
  const ra = await pullFromCloud(a, cloud, { timeZone: TZ });
  assert.equal(ra.playsInserted, 120);
  assert.equal(ra.status?.signed_in, true);
  // Smaller pages for device B: same result.
  const smallPages = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const origChanges = smallPages.changes.bind(smallPages);
  smallPages.changes = (cur) => origChanges(cur, 25);
  const rb = await pullFromCloud(b, smallPages, { timeZone: TZ });
  assert.equal(rb.playsInserted, 120);
  assert.equal(await count(a), 120);
  assert.equal(await count(b), 120);
  // Same rows on both.
  const rows = async (db: NodeSqliteAdapter) => JSON.stringify(await db.select("SELECT ts, ts_local, track_key, ms_played, source FROM plays ORDER BY ts"));
  assert.equal(await rows(a), await rows(b));
  // Pulling again changes nothing; new plays arrive incrementally.
  assert.equal((await pullFromCloud(a, cloud, { timeZone: TZ })).playsInserted, 0);
  s.spotify.play(track("new"), T0 + 500 * 200_000);
  await s.cron();
  assert.equal((await pullFromCloud(a, cloud, { timeZone: TZ })).playsInserted, 1);
  // The device's sync status reflects cloud pulls.
  const st = await syncStatus(a);
  assert.ok(st.lastSuccessAt);
});

test("server-detected gaps reach the device's gap list, and device-side gap detection stays off for pulls", async () => {
  const s = setup();
  await s.signIn();
  s.spotify.play(track("old"), T0);
  await s.cron();
  for (let i = 1; i <= 60; i++) s.spotify.play(track(`g${i}`), T0 + i * 180_000);
  await s.cron();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const a = await device();
  const r = await pullFromCloud(a, cloud, { timeZone: TZ });
  assert.equal(r.gapsAdded, 1);
  const gaps = await listSyncGaps(a);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0]!.from, T0);
  await pullFromCloud(a, cloud, { timeZone: TZ });
  assert.equal((await listSyncGaps(a)).length, 1, "gaps are not duplicated on re-pull");
});

test("an export imported on one device reaches the other, and export plays replace the API plays they cover", async () => {
  const s = setup();
  await s.signIn();
  // Two plays that the server saw through the API...
  s.spotify.play(track("e1"), T0 + 180_000);
  s.spotify.play(track("e2"), T0 + 400_000);
  await s.cron();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const a = await device();
  const b = await device();
  await pullFromCloud(a, cloud, { timeZone: TZ });
  await pullFromCloud(b, cloud, { timeZone: TZ });
  assert.equal(await count(b, "source = 'api'"), 2);

  // ...and an export (on device A) that covers them, plus older history.
  const rows = [exportRow("old1", T0 - 10_000_000), exportRow("old2", T0 - 9_000_000), exportRow("e1", T0 + 180_000 + 3_000), exportRow("e2", T0 + 400_000 - 2_000)];
  const files = [
    { name: "Spotify Extended Streaming History/Streaming_History_Audio_2026.json", text: JSON.stringify(rows) },
    { name: "Spotify Extended Streaming History/ReadMeFirst_ExtendedStreamingHistory.pdf.json", text: "{}" },
  ];
  await importExport(a, files, { timeZone: TZ });
  const up = await uploadExportFiles(cloud, files, { db: a });
  assert.deepEqual(up.uploaded, ["Streaming_History_Audio_2026.json"]);
  assert.equal(up.ignored.length, 1, "non-history files are not uploaded");
  // Uploading again (e.g. from another device) is free.
  assert.deepEqual((await uploadExportFiles(cloud, files)).alreadyOnServer, ["Streaming_History_Audio_2026.json"]);

  // Device A already has it, so it does not import it again.
  const ra = await pullFromCloud(a, cloud, { timeZone: TZ });
  assert.equal(ra.exportsImported.length, 0);

  let backups = 0;
  const rb = await pullFromCloud(b, cloud, { timeZone: TZ, beforeImport: async () => void backups++ });
  assert.equal(rb.exportsImported.length, 1);
  assert.equal(backups, 1);
  assert.equal(await count(b), 4, "2 old export plays + 2 export plays that replaced the 2 API plays");
  assert.equal(await count(b, "source = 'api'"), 0);
  // Both devices agree.
  const sig = async (db: NodeSqliteAdapter) => JSON.stringify(await db.select("SELECT ts, track_key, source, ms_played FROM plays ORDER BY ts"));
  assert.equal(await sig(a), await sig(b));
  // Re-pull: nothing new.
  assert.equal((await pullFromCloud(b, cloud, { timeZone: TZ })).exportsImported.length, 0);
});

test("large export files are split into parts under D1's row limit and reassemble exactly", async () => {
  const s = setup();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  // Random-ish text compresses poorly, forcing several parts.
  const rows: ExtendedHistoryRow[] = [];
  let x = 12345;
  for (let i = 0; i < 20_000; i++) {
    let noise = "";
    for (let k = 0; k < 12; k++) {
      x = (x * 1103515245 + 12345) % 2 ** 31;
      noise += x.toString(36);
    }
    rows.push({ ...exportRow(`r${x.toString(36)}${i}`, T0 - i * 1000 - (x % 997)), platform: noise });
  }
  const text = JSON.stringify(rows);
  const files = [{ name: "Streaming_History_Audio_2020-2021_0.json", text }];
  await uploadExportFiles(cloud, files);
  const parts = (s.db.raw.prepare("SELECT parts FROM exports").get() as { parts: number }).parts;
  const maxLen = (s.db.raw.prepare("SELECT MAX(LENGTH(data)) AS m FROM export_parts").get() as { m: number }).m;
  assert.ok(parts >= 2, `expected several parts, got ${parts}`);
  assert.ok(maxLen <= Math.ceil(EXPORT_PART_BYTES / 3) * 4 && maxLen < 2_000_000);
  const b = await device();
  const r = await pullFromCloud(b, cloud, { timeZone: TZ });
  assert.equal(r.exportsImported.length, 1);
  assert.equal(await count(b), 20_000);
});

test("a corrupted upload is reported and skipped instead of blocking sync forever", async () => {
  const s = setup();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const files = [{ name: "Streaming_History_Audio_2024.json", text: JSON.stringify([exportRow("z", T0)]) }];
  await uploadExportFiles(cloud, files);
  const other = Buffer.from(await gzip(new TextEncoder().encode("[]"))).toString("base64");
  s.db.raw.prepare("UPDATE export_parts SET data = ?").run(other); // valid gzip, wrong content
  const b = await device();
  const r = await pullFromCloud(b, cloud, { timeZone: TZ });
  assert.equal(r.exportsFailed.length, 1);
  assert.match(r.exportsFailed[0]!.reason, /checksum/);
  assert.equal((await pullFromCloud(b, cloud, { timeZone: TZ })).exportsFailed.length, 0, "cursor moved past it");
});

test("devices use server-minted Spotify tokens, and an unreachable server is a clear error", async () => {
  const s = setup();
  await s.signIn();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const tokens = new CloudTokenSource(cloud);
  assert.equal(await tokens.isSignedIn(), true);
  s.spotify.play(track("p"), T0);
  const spotify = new SpotifyClient(tokens, { fetch: s.deps.fetch, sleep: async () => {} });
  const page = await spotify.recentlyPlayed();
  assert.equal(page.items.length, 1);
  // After the server signs out, devices see "signed out", not an error.
  await s.call("/v1/auth/sign-out", { method: "POST" });
  assert.equal(await new CloudTokenSource(cloud).isSignedIn(), false);

  const down = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
  const a = await device();
  await assert.rejects(pullFromCloud(a, down), (e: unknown) => e instanceof CloudError && e.code === "offline");
  const st = await syncStatus(a);
  assert.match(st.lastError!.message, /Sync server/);
  const wrongKey = new CloudClient({ url: ORIGIN, apiToken: "nope", fetch: s.workerFetch });
  await assert.rejects(wrongKey.status(), (e: unknown) => e instanceof CloudError && e.status === 401);
});

test("pointing a device at a different server restarts its cursors safely", async () => {
  const s1 = setup();
  await s1.signIn();
  s1.spotify.play(track("one"), T0);
  await s1.cron();
  const a = await device();
  await pullFromCloud(a, new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s1.workerFetch }), { timeZone: TZ });
  const s2 = setup();
  await s2.signIn();
  s2.spotify.play(track("one"), T0);
  s2.spotify.play(track("two"), T0 + 200_000);
  await s2.cron();
  const r = await pullFromCloud(a, new CloudClient({ url: "https://other.example.workers.dev", apiToken: API_TOKEN, fetch: s2.workerFetch }), { timeZone: TZ });
  assert.equal(r.playsFetched, 2);
  assert.equal(r.playsInserted, 1);
  assert.equal(await count(a), 2);
});

test("stream edits: a deletion on one device reaches the others (including a fresh one) and undo reverses it", async () => {
  const { deletePlays, undoEdits } = await import("../../core/src/edits/edits.js");
  const s = setup();
  await s.signIn();
  for (let i = 0; i < 6; i++) s.spotify.play(track(`t${i}`), T0 + i * 200_000);
  await s.cron();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const a = await device();
  const b = await device();
  await pullFromCloud(a, cloud, { timeZone: TZ });
  await pullFromCloud(b, cloud, { timeZone: TZ });
  const [victim] = await a.select<{ play_id: number; track_key: string }>("SELECT play_id, track_key FROM plays ORDER BY ts LIMIT 1");
  const tok = await deletePlays(a, [victim!.play_id]);
  const ra = await pullFromCloud(a, cloud, { timeZone: TZ });
  assert.equal(ra.editsUploaded, 1);
  assert.equal(await count(a), 5);
  const rb = await pullFromCloud(b, cloud, { timeZone: TZ });
  assert.equal(rb.editsApplied, 1);
  assert.equal(await count(b), 5);
  assert.equal(await count(b, `track_key = '${victim!.track_key}'`), 0);
  // A new device pulls every play AND the deletion: the play never shows up.
  const c = await device();
  await pullFromCloud(c, cloud, { timeZone: TZ });
  assert.equal(await count(c), 5);
  // Undo on A: revocation travels; B gets the play back; C too.
  await undoEdits(a, tok);
  assert.equal(await count(a), 6);
  await pullFromCloud(a, cloud, { timeZone: TZ });
  await pullFromCloud(b, cloud, { timeZone: TZ });
  await pullFromCloud(c, cloud, { timeZone: TZ });
  assert.equal(await count(b), 6);
  assert.equal(await count(c), 6);
  // The server keeps only the latest row per edit.
  assert.equal((s.db.raw.prepare("SELECT COUNT(*) AS n FROM edits").get() as { n: number }).n, 1);
});

test("stream edits: a server without migration 0003 still serves pulls; edits stay pending on the device", async () => {
  const { deletePlays, pendingEditUploads } = await import("../../core/src/edits/edits.js");
  const s = setup({ migrations: ["0001_init.sql", "0002_reminders.sql"] });
  await s.signIn();
  s.spotify.play(track("x"), T0);
  s.spotify.play(track("y"), T0 + 200_000);
  await s.cron();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  const a = await device();
  await pullFromCloud(a, cloud, { timeZone: TZ });
  const [p] = await a.select<{ play_id: number }>("SELECT play_id FROM plays LIMIT 1");
  await deletePlays(a, [p!.play_id]);
  const r = await pullFromCloud(a, cloud, { timeZone: TZ });
  assert.equal(r.editsUnsupported, true);
  assert.equal(await count(a), 1);
  assert.equal((await pendingEditUploads(a)).items.length, 1);
});

test("POST /v1/edits validates input", async () => {
  const s = setup();
  const bad = await s.call("/v1/edits", { method: "POST", body: JSON.stringify({ items: [{ uid: "../x", body: "{}" }] }) });
  assert.equal(bad.status, 400);
  const noBody = await s.call("/v1/edits", { method: "POST", body: JSON.stringify({ items: [{ uid: "abc" }] }) });
  assert.equal(noBody.status, 400);
  const tooMany = await s.call("/v1/edits", { method: "POST", body: JSON.stringify({ items: Array.from({ length: 101 }, (_, i) => ({ uid: `u${i}`, body: "{}" })) }) });
  assert.equal(tooMany.status, 400);
  const unauth = await s.call("/v1/edits", { method: "POST", auth: false, body: "{}" });
  assert.equal(unauth.status, 401);
  const ok = await s.call("/v1/edits", { method: "POST", body: JSON.stringify({ items: [{ uid: "abc", body: "{\"x\":1}" }, { uid: "abc", revoked: true }] }) });
  assert.equal(ok.status, 200);
  const rows = s.db.raw.prepare("SELECT uid, revoked, body FROM edits").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ uid: "abc", revoked: 1, body: null }]);
});

test("playlist of each play reaches devices, and a device that synced before this existed catches up once", async () => {
  const s = setup();
  await s.signIn();
  for (let i = 0; i < 12; i++) s.spotify.play(track(`t${i % 3}`), T0 + i * 200_000);
  s.spotify.recent.forEach((p, i) => { p.context = i < 8 ? { type: "playlist", uri: "spotify:playlist:p1" } : null; });
  await s.cron();
  const cloud = new CloudClient({ url: ORIGIN, apiToken: API_TOKEN, fetch: s.workerFetch });
  let requests: number[] = [];
  const changes = cloud.changes.bind(cloud);
  cloud.changes = (cur) => { requests.push(cur.plays); return changes(cur, 5); };
  const fresh = await device();
  await pullFromCloud(fresh, cloud, { timeZone: TZ });
  const playlists = async (db: NodeSqliteAdapter) => (await new StatsEngine(db, { timeZone: TZ }).topPlaylists()).map((p) => [p.id, p.plays]);
  assert.deepEqual(await playlists(fresh), [["p1", 8]]);
  assert.equal(requests.filter((c) => c === 0).length, 1, "a new device doesn't read everything twice");

  // An older version kept the plays but not where they were started.
  const old = await device();
  await pullFromCloud(old, cloud, { timeZone: TZ });
  await old.transaction([{ sql: "DELETE FROM play_contexts" }, { sql: "DELETE FROM kv WHERE key = 'cloud.contexts_backfilled'" }]);
  const before = JSON.stringify(await old.select("SELECT * FROM plays ORDER BY play_id"));
  await pullFromCloud(old, cloud, { timeZone: TZ });
  assert.deepEqual(await playlists(old), [["p1", 8]]);
  assert.equal(JSON.stringify(await old.select("SELECT * FROM plays ORDER BY play_id")), before, "plays are not touched");
  requests = [];
  await pullFromCloud(old, cloud, { timeZone: TZ });
  assert.equal(requests.length, 1, "only once");
});
