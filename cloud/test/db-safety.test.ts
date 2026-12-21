// The rules that protect the live database: what a migration may do, and
// that a backup or a trip back in time gives back everything it should.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterTimeTravelSql, checkMigrationFiles, cursorNumbers, D1_MAX_STATEMENT_BYTES, lostRows, migrationHash, readMigrations, rebuildSql, rehearse, rowCounts, type Migration } from "../scripts/db-safety.js";
import { ShimD1 } from "./d1-shim.js";
import { LONG, seed } from "./seed.js";
import { ORIGIN, setup } from "./helpers.js";
import { handleRequest } from "../src/app.js";

const dir = fileURLToPath(new URL("../migrations", import.meta.url));
const migrations = readMigrations(dir);
const lock = JSON.parse(readFileSync(new URL("../migrations/checksums.json", import.meta.url), "utf8")) as Record<string, string>;
/** What the live server had when these checks were added. */
const DEPLOYED = 6;

function seeded(upTo?: number): DatabaseSync {
  const db = new ShimD1(migrations.slice(0, upTo).map((m) => m.name)).raw;
  seed(db);
  return db;
}
const mig = (sql: string, name = "0007_x.sql"): Migration => ({ name, sql });

test("the migration files are numbered in order, unchanged, and not destructive", () => {
  assert.deepEqual(checkMigrationFiles(migrations, lock), []);
});

test("migrations after the deployed ones leave every stored row as it was", () => {
  assert.deepEqual(rehearse(seeded(DEPLOYED), migrations.slice(DEPLOYED)), []);
});

test("clashing numbers, edited files, missing checksums and destructive SQL are caught", () => {
  const with7 = (m: Migration[]) => checkMigrationFiles([...migrations.slice(0, 6), ...m], { ...lock, ...Object.fromEntries(m.map((x) => [x.name, migrationHash(x.sql)])) });
  const only = (p: string[]) => p.filter((x) => !x.includes("the file is gone"));
  assert.deepEqual(only(with7([mig("CREATE TABLE x (a);")])), []);
  assert.match(only(with7([mig("SELECT 1;", "0007_a.sql"), mig("SELECT 1;", "0007_b.sql")]))[0]!, /0007_b\.sql: expected number 0008/);
  assert.match(only(with7([mig("DROP TABLE plays;")]))[0]!, /DROP TABLE/);
  assert.deepEqual(only(with7([mig("-- data-change: old logs are never read again\nDROP TABLE poll_log;")])), []);
  const edited = migrations.map((m, i) => (i === 0 ? { ...m, sql: `${m.sql}\n-- x` } : m));
  assert.match(checkMigrationFiles(edited, lock)[0]!, /changed since it was recorded/);
  assert.equal(migrationHash("a\r\nb"), migrationHash("a\nb"));
});

test("the rehearsal catches lost rows, changed values and dropped columns, and allows additions", () => {
  const problems = (sql: string) => rehearse(seeded(DEPLOYED), [mig(sql)]);
  assert.deepEqual(problems("ALTER TABLE plays ADD COLUMN device TEXT; CREATE TABLE extra (a); CREATE INDEX i ON plays(played_at);"), []);
  assert.match(problems("DELETE FROM plays WHERE seq = 1;")[0]!, /changes stored data in plays \(2 rows before, 1 after\)/);
  assert.match(problems("UPDATE plays SET played_at = played_at + 1;")[0]!, /changes stored data in plays/);
  assert.match(problems("ALTER TABLE plays DROP COLUMN context_uri;")[0]!, /removes a column from plays/);
  assert.match(problems("DROP TABLE edits;")[0]!, /removes table edits/);
  assert.match(problems("CREATE TABLE plays (a);")[0]!, /fails on this database/);
});

test("lost rows are reported per table; log tables may shrink", () => {
  assert.deepEqual(lostRows({ plays: 5, poll_log: 500 }, { plays: 6, poll_log: 1 }), []);
  assert.equal(lostRows({ plays: 5, edits: 2 }, { plays: 4 }).length, 2);
});

test("a database rebuilt from a backup is identical, in statements D1 accepts", () => {
  const db = seeded();
  const sql = [...rebuildSql(db)];
  assert.ok(Math.max(...sql.map((s) => Buffer.byteLength(s))) < D1_MAX_STATEMENT_BYTES);
  const copy = new DatabaseSync(":memory:");
  for (const s of sql) copy.exec(s);
  assert.deepEqual(rowCounts(copy), rowCounts(db));
  assert.equal(copy.prepare("SELECT data FROM export_parts").get()!.data, LONG);
  assert.deepEqual(cursorNumbers(copy), cursorNumbers(db));
});

test("going back in time keeps the sign-in, revoked devices and new plays, and devices still get what follows", () => {
  const latest = seeded();
  latest.exec(`UPDATE auth SET refresh_enc = 'current-token';
    UPDATE devices SET revoked_at = 9;
    INSERT INTO tracks VALUES ('spotify:track:b', '{}', 2);
    INSERT INTO plays(played_at, track_key, fetched_at) VALUES (300, 'spotify:track:b', 2);`);
  const deviceCursor = Number(latest.prepare("SELECT MAX(seq) AS s FROM plays").get()!.s);

  const live = seeded(); // Time Travel put this older state back
  for (const s of afterTimeTravelSql(latest)) live.exec(s);
  assert.equal(live.prepare("SELECT refresh_enc FROM auth").get()!.refresh_enc, "current-token");
  assert.equal(live.prepare("SELECT revoked_at FROM devices").get()!.revoked_at, 9);
  assert.deepEqual(live.prepare("SELECT played_at FROM plays ORDER BY seq").all().map((r) => r.played_at), [100, 200, 300]);
  live.exec("INSERT INTO plays(played_at, track_key, fetched_at) VALUES (400, 'spotify:track:a', 3)");
  const pulled = live.prepare("SELECT played_at FROM plays WHERE seq > ? ORDER BY seq").all(deviceCursor).map((r) => r.played_at);
  assert.deepEqual(pulled, [300, 400]);
});

test("a paired device can't delete uploaded history; the main token can", async () => {
  const s = setup();
  const path = `/v1/exports/${"a".repeat(64)}`;
  const { code } = (await (await s.call("/v1/devices/pairing", { method: "POST" })).json()) as { code: string };
  const { token } = (await (await s.call("/v1/pair", { method: "POST", auth: false, body: JSON.stringify({ code }) })).json()) as { token: string };
  assert.equal((await s.call(path, { method: "DELETE", auth: false, headers: { Authorization: `Bearer ${token}` } })).status, 403);
  assert.equal((await s.call(path, { method: "DELETE" })).status, 200);
});

test("the two addresses the release check uses: running version, and a database read", async () => {
  const s = setup();
  s.env.COMMIT = "abc123";
  assert.equal(((await (await s.call("/health", { auth: false })).json()) as { commit: string }).commit, "abc123");
  const check = () => handleRequest(new Request(`${ORIGIN}/auth/callback?state=release-check`), s.env, s.deps);
  assert.equal((await check()).status, 400);
  s.db.raw.exec("DROP TABLE auth_pending");
  assert.equal((await check()).status, 500);
});
