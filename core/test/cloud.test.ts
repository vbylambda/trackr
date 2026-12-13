// Device-side pieces of cloud sync that don't need the server. The full
// device <-> Worker round trip is tested in ../cloud/test/e2e.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NodeSqliteAdapter } from "../src/db/node-adapter.js";
import { migrate, kvGet } from "../src/db/schema.js";
import { sanitizeSettings, DEFAULT_APP_SETTINGS } from "../src/settings.js";
import { ingestPlayHistory, listSyncGaps } from "../src/spotify/sync.js";
import { CloudTokenSource, CloudClient, isSpotifyAuthorizeUrl } from "../src/cloud/client.js";
import { apiTrack, freshDb } from "./helpers.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const items = (n: number, from: number) =>
  Array.from({ length: n }, (_, i) => ({ track: apiTrack(`c${i}`, `S${i}`, { id: "a1", name: "A" }), played_at: new Date(from + i * 200_000).toISOString(), context: null })).reverse();

test("cloud settings: off by default, URL validated and normalised", () => {
  assert.deepEqual(DEFAULT_APP_SETTINGS.cloud, { enabled: false, url: "", pullMinutes: 5, downloadExports: true });
  const ok = sanitizeSettings({ cloud: { enabled: true, url: "https://trackr-sync.alex.workers.dev/some/path", pullMinutes: 999 } });
  assert.equal(ok.cloud.url, "https://trackr-sync.alex.workers.dev");
  assert.equal(ok.cloud.pullMinutes, 60);
  assert.equal(sanitizeSettings({ cloud: { url: "http://evil.example.com" } }).cloud.url, "", "plain http only for loopback");
  assert.equal(sanitizeSettings({ cloud: { url: "http://127.0.0.1:8787" } }).cloud.url, "http://127.0.0.1:8787");
  assert.equal(sanitizeSettings({ cloud: { url: 42 } }).cloud.url, "");
  // Old settings blobs without the group still load.
  assert.equal(sanitizeSettings({ spotify: { pollMinutes: 10 } }).cloud.enabled, false);
});

test("ingestPlayHistory: gap detection can be turned off, and extra statements commit with the plays", async () => {
  const db = await freshDb();
  await ingestPlayHistory(db, items(1, T0), { timeZone: "UTC" });
  const r = await ingestPlayHistory(db, items(60, T0 + 10 * 86_400_000), {
    timeZone: "UTC",
    detectGap: false,
    extra: [{ sql: "INSERT INTO kv(key, value) VALUES ('cursor', '60')" }],
  });
  assert.equal(r.gap, null);
  assert.equal((await listSyncGaps(db)).length, 0);
  assert.equal(await kvGet(db, "cursor"), "60");

  // A failure anywhere rolls back the plays AND the cursor.
  let armed = false;
  const faulty = new NodeSqliteAdapter(":memory:", { faultInjector: (sql) => { if (armed && sql.includes("cursor")) throw new Error("boom"); } });
  await migrate(faulty);
  armed = true;
  await assert.rejects(ingestPlayHistory(faulty, items(3, T0), { extra: [{ sql: "INSERT INTO kv(key, value) VALUES ('cursor', '3')" }] }));
  const rows = await faulty.select<{ n: number }>("SELECT COUNT(*) AS n FROM plays");
  assert.equal(rows[0]!.n, 0);
  assert.equal(await kvGet(faulty, "cursor"), undefined);
});

test("CloudTokenSource caches until a minute before expiry and shares one request", async () => {
  let calls = 0;
  let now = 1_000_000;
  const fetchFn = (async () => {
    calls++;
    return new Response(JSON.stringify({ access_token: `AT${calls}`, expires_at: now + 3_600_000 }), { status: 200 });
  }) as typeof fetch;
  const src = new CloudTokenSource(new CloudClient({ url: "https://x.example", apiToken: "t", fetch: fetchFn }), () => now);
  const [a, b] = await Promise.all([src.accessToken(), src.accessToken()]);
  assert.deepEqual([a, b, calls], ["AT1", "AT1", 1]);
  now += 3_600_000 - 30_000;
  assert.equal(await src.accessToken(), "AT2");
  await src.forceRefresh();
  assert.equal(await src.accessToken(), "AT3");
});

test("the time zone is fixed to UK time, whatever is stored", async () => {
  const { sanitizeSettings, DEFAULT_APP_SETTINGS } = await import("../src/settings.js");
  assert.equal(DEFAULT_APP_SETTINGS.time.timeZone, "Europe/London");
  assert.equal(sanitizeSettings({ time: { timeZone: "America/New_York" } }).time.timeZone, "Europe/London");
  const { LocalTimeConverter } = await import("../src/util/time.js");
  const c = new LocalTimeConverter();
  assert.equal(c.toLocal(Date.UTC(2026, 6, 1, 0, 30)), Date.UTC(2026, 6, 1, 1, 30), "BST: UTC+1 in summer");
  assert.equal(c.toLocal(Date.UTC(2026, 0, 1, 0, 30)), Date.UTC(2026, 0, 1, 0, 30), "GMT in winter");
});

test("sign-in: only Spotify's https authorize page is ever opened", () => {
  assert.ok(isSpotifyAuthorizeUrl("https://accounts.spotify.com/authorize?client_id=x&state=y"));
  for (const bad of [
    "javascript:alert(1)",
    "http://accounts.spotify.com/authorize?x=1",
    "https://accounts.spotify.com.evil.example/authorize",
    "https://evil.example/?https://accounts.spotify.com/authorize",
    "https://user@accounts.spotify.com/authorize",
    "https://accounts.spotify.com:444/authorize",
    "https://accounts.spotify.com/logout",
    "file:///C:/Windows/System32/calc.exe",
    "",
    null,
    42,
  ]) assert.equal(isSpotifyAuthorizeUrl(bad), false, String(bad));
});
