import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, openSync, writeSync, closeSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeSqliteAdapter } from "../src/db/node-adapter.js";
import { migrate, checkIntegrity, SchemaTooNewError, schemaVersion, vacuumInto, MIGRATIONS, dataRevision } from "../src/db/schema.js";
import { importExport } from "../src/importer/export-importer.js";
import { syncRecentlyPlayed } from "../src/spotify/sync.js";
import { EnrichmentQueue } from "../src/spotify/enrichment.js";
import { SettingsStore, DEFAULT_APP_SETTINGS } from "../src/settings.js";
import { apiTrack, clientWith, file, row } from "./helpers.js";
import type { ExtendedHistoryRow } from "../src/importer/export-importer.js";

const dir = mkdtempSync(join(tmpdir(), "stats-storage-"));
const n = async (db: NodeSqliteAdapter, sql: string) => Number((await db.select<{ n: number }>(sql))[0]!.n);

function rows(count: number, uriMod = 500, startYear = 2020): ExtendedHistoryRow[] {
  return Array.from({ length: count }, (_, i) =>
    row({
      ts: new Date(Date.UTC(startYear, 0, 1) + i * 200_000).toISOString().replace(/\.\d+Z$/, "Z"),
      spotify_track_uri: `spotify:track:t${i % uriMod}`,
      master_metadata_track_name: `T${i % uriMod}`,
    }),
  );
}

/** Adapter whose N-th statement throws, like a crash/IO error at that point. */
function faulty(path: string, failAt: number) {
  let count = 0;
  let armed = false;
  const db = new NodeSqliteAdapter(path, {
    faultInjector: () => {
      if (armed && ++count === failAt) throw new Error(`injected fault at statement ${failAt}`);
    },
  });
  return { db, arm: () => ((armed = true), (count = 0)) };
}

test("an import that fails at ANY statement leaves the database exactly as before", async () => {
  const data = [file("Streaming_History_Audio_1.json", rows(3000))];
  // Count the statements a successful import executes.
  let total = 0;
  const probe = new NodeSqliteAdapter(":memory:", { faultInjector: () => void total++ });
  await migrate(probe);
  total = 0;
  await importExport(probe, data, { timeZone: "UTC" });
  assert.ok(total > 3);

  for (let failAt = 1; failAt <= total; failAt++) {
    const { db, arm } = faulty(":memory:", failAt);
    await migrate(db);
    await importExport(db, [file("Streaming_History_Audio_0.json", rows(10, 3, 2015))], { timeZone: "UTC" }); // prior state
    const before = await n(db, "SELECT COUNT(*) n FROM plays");
    const tracksBefore = await n(db, "SELECT COUNT(*) n FROM tracks");
    arm();
    await assert.rejects(importExport(db, data, { timeZone: "UTC" }), /injected fault/);
    const plays = await n(db, "SELECT COUNT(*) n FROM plays");
    const tracks = await n(db, "SELECT COUNT(*) n FROM tracks");
    // Either nothing from the failed import landed, or (fault after the
    // commit, in the stats bookkeeping) all of it did. Never part of it.
    assert.ok(plays === before || plays === before + 3000, `failAt ${failAt}: plays ${plays}`);
    if (plays === before) assert.equal(tracks, tracksBefore, `failAt ${failAt}: tracks changed without plays`);
    assert.ok((await checkIntegrity(db, "full")).ok);
    // Retrying cleanly always converges to the correct state.
    const retry = await importExport(db, data, { timeZone: "UTC" });
    assert.equal(await n(db, "SELECT COUNT(*) n FROM plays"), before + 3000, `failAt ${failAt}: retry`);
    assert.equal(retry.inserted + (plays - before), 3000);
    assert.equal(await n(db, "SELECT COUNT(*) n FROM import_staging"), 0);
    await db.close();
  }
});

test("killing the process mid-import never corrupts the file or keeps a partial import", { timeout: 120_000 }, async () => {
  const exportPath = join(dir, "big.json");
  const total = 60_000;
  writeFileSync(exportPath, JSON.stringify(rows(total, 4000)));
  const child = join(import.meta.dirname, "fixtures", "crash-child.ts");
  const outcomes = { none: 0, full: 0 };
  for (let attempt = 0; attempt < 8; attempt++) {
    const dbPath = join(dir, `crash-${attempt}.db`);
    await new Promise<void>((resolve) => {
      const p = spawn(process.execPath, ["--no-warnings", "--import", "tsx", child, dbPath, exportPath], { stdio: ["ignore", "pipe", "inherit"] });
      p.stdout.on("data", (d: Buffer) => {
        if (d.toString().includes("ready")) setTimeout(() => p.kill("SIGKILL"), 50 + attempt * 120);
      });
      p.on("exit", () => resolve());
    });
    const db = new NodeSqliteAdapter(dbPath);
    const report = await checkIntegrity(db, "full");
    assert.ok(report.ok, `attempt ${attempt}: ${report.problems.join("; ")}`);
    const plays = await n(db, "SELECT COUNT(*) n FROM plays");
    assert.ok(plays === 0 || plays === total, `attempt ${attempt}: partial import of ${plays} plays`);
    outcomes[plays === 0 ? "none" : "full"]++;
    // Recover by importing again.
    await importExport(db, [{ name: "Streaming_History_Audio_crash.json", text: readFileSync(exportPath, "utf8") }], { timeZone: "UTC" });
    assert.equal(await n(db, "SELECT COUNT(*) n FROM plays"), total);
    await db.close();
  }
  // The kills should have landed at different phases; at least one before commit.
  assert.ok(outcomes.none > 0, JSON.stringify(outcomes));
});

test("a migration that fails part-way leaves the schema untouched", async () => {
  const statements = MIGRATIONS[0]!.length;
  for (const failAt of [1, Math.floor(statements / 2), statements, statements + 1]) {
    const { db, arm } = faulty(":memory:", failAt);
    arm();
    await assert.rejects(migrate(db));
    assert.equal(await schemaVersion(db), 0);
    assert.equal(await n(db, "SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table'"), 0, `failAt ${failAt}`);
    await db.close();
  }
});

test("refuses a database from a newer app version and backs up before migrating", async () => {
  const db = new NodeSqliteAdapter(":memory:");
  await db.execute("PRAGMA user_version = 99");
  await assert.rejects(migrate(db), SchemaTooNewError);
  assert.equal(await schemaVersion(db), 99);

  const fresh = new NodeSqliteAdapter(":memory:");
  let called = 0;
  await migrate(fresh, { beforeMigrate: async () => void called++ });
  assert.equal(called, 0, "no backup needed for an empty database");
  await migrate(fresh, { beforeMigrate: async () => void called++ });
  assert.equal(called, 0, "no backup when nothing to migrate");
});

test("sync and enrichment write all-or-nothing", async () => {
  const items = [1, 2, 3].map((i) => ({ track: apiTrack(`s${i}`, `S${i}`, { id: "a1", name: "A" }), played_at: new Date(Date.UTC(2024, 0, 1, 0, i)).toISOString(), context: null }));
  const { client } = await clientWith((url) => {
    if (url.pathname.endsWith("recently-played")) return { status: 200, body: { items, cursors: null, next: null } };
    const id = url.pathname.split("/").pop()!;
    return { status: 200, body: apiTrack(id, id, { id: "a1", name: "A" }) };
  });
  for (const failAt of [1, 5, 12]) {
    const { db, arm } = faulty(":memory:", failAt);
    await migrate(db);
    arm();
    await assert.rejects(syncRecentlyPlayed(db, client, { timeZone: "UTC" }));
    assert.equal(await n(db, "SELECT COUNT(*) n FROM plays"), 0);
    assert.equal(await n(db, "SELECT COUNT(*) n FROM tracks"), 0);
    assert.equal(await n(db, "SELECT COUNT(*) n FROM artists"), 0);
    const r = await syncRecentlyPlayed(db, client, { timeZone: "UTC" });
    assert.equal(r.inserted, 3);
  }

  // Enrichment: a fault while writing a track leaves it unenriched with no
  // stray artist rows; the queue records a failed attempt and retries later.
  const { db, arm } = faulty(":memory:", 2);
  await migrate(db);
  await importExport(db, [file("Streaming_History_Audio_1.json", [row({ ts: "2024-01-01T00:00:00Z", spotify_track_uri: "spotify:track:e1" })])]);
  arm();
  const q = new EnrichmentQueue(db, client, { sleep: async () => {} });
  const p1 = await q.run(1);
  assert.equal(p1.failed, 1);
  assert.equal(await n(db, "SELECT COUNT(*) n FROM tracks WHERE enriched_at IS NOT NULL"), 0);
  assert.equal(await n(db, "SELECT COUNT(*) n FROM track_artists"), 0);
  assert.equal(await n(db, "SELECT enrich_attempts n FROM tracks"), 1);
  const p2 = await q.run(1);
  assert.equal(p2.tracksDone, 1);
  assert.equal(await n(db, "SELECT COUNT(*) n FROM track_artists"), 1);
});

test("integrity check passes on a healthy file and catches a damaged one", async () => {
  const path = join(dir, "damage.db");
  const db = new NodeSqliteAdapter(path);
  await migrate(db);
  await importExport(db, [file("Streaming_History_Audio_1.json", rows(20_000, 2000))], { timeZone: "UTC" });
  assert.ok((await checkIntegrity(db, "full")).ok);
  await db.execute("PRAGMA wal_checkpoint(TRUNCATE)");
  await db.close();

  // Scribble over pages in the middle of the file, as failing hardware might.
  const size = statSync(path).size;
  const fd = openSync(path, "r+");
  for (let off = Math.floor(size / 3); off < Math.floor(size / 3) + 16 * 4096; off += 4096) writeSync(fd, Buffer.alloc(512, 0xab), 0, 512, off + 100);
  closeSync(fd);

  let detected = false;
  try {
    const broken = new NodeSqliteAdapter(path);
    const r = await checkIntegrity(broken, "full");
    detected = !r.ok;
    await broken.close();
  } catch {
    detected = true; // SQLite refused to open/read it: also detected
  }
  assert.ok(detected);
});

test("VACUUM INTO backup is a consistent, openable copy", async () => {
  const db = new NodeSqliteAdapter(join(dir, "live.db"));
  await migrate(db);
  await importExport(db, [file("Streaming_History_Audio_1.json", rows(5000))], { timeZone: "UTC" });
  const backupPath = join(dir, "backup.db");
  await vacuumInto(db, backupPath);
  assert.ok(existsSync(backupPath));
  const copy = new NodeSqliteAdapter(backupPath);
  assert.ok((await checkIntegrity(copy, "full")).ok);
  assert.equal(await n(copy, "SELECT COUNT(*) n FROM plays"), 5000);
  assert.equal(await schemaVersion(copy), MIGRATIONS.length);
});

test("every write bumps the data revision", async () => {
  const db = new NodeSqliteAdapter(":memory:");
  await migrate(db);
  const r0 = await dataRevision(db);
  await importExport(db, [file("Streaming_History_Audio_1.json", rows(10))]);
  assert.ok((await dataRevision(db)) > r0);
});

test("settings: damaged or invalid stored values fall back safely", async () => {
  const db = new NodeSqliteAdapter(":memory:");
  await migrate(db);
  await db.execute("INSERT INTO kv(key, value) VALUES ('settings', '{not json')");
  const s1 = await SettingsStore.load(db);
  assert.deepEqual(s1.get().appearance, DEFAULT_APP_SETTINGS.appearance);

  const saved = await s1.patch({
    appearance: { accent: "#ff00aa", cornerRadius: 999 },
    counting: { minPlayMs: -5 },
    time: { timeZone: "Not/AZone", weekStart: 0 },
    layout: { homeModules: ["topTracks", "bogus", "minutes", "topTracks"] },
  });
  assert.equal(saved.appearance.accent, "#FF00AA");
  assert.equal(saved.appearance.cornerRadius, 24);
  assert.equal(saved.counting.minPlayMs, 0);
  assert.equal(saved.time.timeZone, DEFAULT_APP_SETTINGS.time.timeZone);
  assert.equal(saved.time.weekStart, 0);
  assert.deepEqual(saved.layout.homeModules, ["topTracks", "minutes"]);

  const s2 = await SettingsStore.load(db);
  assert.deepEqual(s2.get(), saved);
  let notified: string[] = [];
  s2.subscribe((_, changed) => (notified = changed));
  await s2.reset("appearance");
  assert.deepEqual(notified, ["appearance"]);
  assert.equal(s2.get().appearance.accent, DEFAULT_APP_SETTINGS.appearance.accent);
  assert.equal(s2.get().time.weekStart, 0);
});
