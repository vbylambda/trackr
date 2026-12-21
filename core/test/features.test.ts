import { test } from "node:test";
import assert from "node:assert/strict";
import { freshDb, file, row, apiTrack, clientWith } from "./helpers.js";
import { importExport, importHistory } from "../src/importer/export-importer.js";
import { StatsEngine, previousRange, presetRange, withRankChange } from "../src/stats/engine.js";
import { NowPlayingPoller, type NowPlaying } from "../src/spotify/now-playing.js";
import { syncRecentlyPlayed, syncStatus } from "../src/spotify/sync.js";
import { contrastRatio, textOnAccent } from "../src/settings.js";

async function seeded() {
  const db = await freshDb();
  const r = (ts: string, uri: string, track: string, album: string, ms = 200_000) =>
    row({ ts, spotify_track_uri: uri, master_metadata_track_name: track, master_metadata_album_album_name: album, ms_played: ms });
  await importExport(
    db,
    [
      file("Streaming_History_Audio_1.json", [
        r("2024-01-05T10:00:00Z", "spotify:track:a", "A", "Album X"), // Friday
        r("2024-01-06T10:00:00Z", "spotify:track:b", "B", "Album X"), // Saturday
        r("2024-01-06T11:00:00Z", "spotify:track:b", "B", "album x"), // same album, other case
        r("2024-02-07T10:00:00Z", "spotify:track:c", "C", "Album Y"),
        r("2025-01-10T10:00:00Z", "spotify:track:a", "A", "Album X"),
      ]),
    ],
    { timeZone: "UTC" },
  );
  return { db, stats: new StatsEngine(db, { timeZone: "UTC" }) };
}

test("album detail and history group by artist + album name", async () => {
  const { stats } = await seeded();
  const d = await stats.albumDetail("artist one", "ALBUM X");
  assert.equal(d.plays, 4);
  assert.equal(d.tracks, 2);
  assert.deepEqual(d.topTracks.map((t) => `${t.name}:${t.plays}`).sort(), ["A:2", "B:2"]);
  const h = await stats.albumHistory("Artist One", "Album X", "year");
  assert.deepEqual(h.map((b) => [b.key, b.plays]), [["2024", 3], ["2025", 1]]);
  const none = await stats.albumDetail("Nobody", "Nothing");
  assert.equal(none.plays, 0);
  assert.equal(none.name, "Nothing");
});

test("month of year, week start, day of week averages", async () => {
  const { stats } = await seeded();
  const m = await stats.monthOfYear();
  assert.equal(m.length, 12);
  assert.equal(m[0]!.plays, 4);
  assert.equal(m[1]!.plays, 1);
  // 2024-01-06 is a Saturday: Monday-start week is 2024-01-01, Sunday-start is 2023-12-31.
  const mon = await stats.timeline({ from: "2024-01-06", to: "2024-01-06" }, "week");
  const sun = await stats.timeline({ from: "2024-01-06", to: "2024-01-06" }, "week", { weekStart: 0 });
  assert.equal(mon[0]!.key, "2024-01-01");
  assert.equal(sun[0]!.key, "2023-12-31");
  // 2024-01-01..2024-01-14 has two of every weekday.
  const dow = await stats.dayOfWeek({ from: "2024-01-01", to: "2024-01-14" }, { nowUtcMs: Date.UTC(2026, 0, 1) });
  assert.deepEqual(dow.map((d) => d.weekday), [1, 2, 3, 4, 5, 6, 0]);
  const sat = dow.find((d) => d.weekday === 6)!;
  assert.deepEqual([sat.plays, sat.occurrences, sat.avgPlays], [2, 2, 1]);
});

test("period summary averages over calendar days, capped at today", async () => {
  const { stats } = await seeded();
  const s = await stats.periodSummary({ from: "2024-01-01", to: "2024-01-31" }, Date.UTC(2026, 0, 1));
  assert.equal(s.calendarDays, 31);
  assert.equal(s.activeDays, 2);
  assert.equal(s.avgPlaysPerDay, 3 / 31);
  assert.equal(s.avgPlaysPerActiveDay, 1.5);
  // A range reaching into the future only counts days up to today.
  const capped = await stats.periodSummary({ from: "2025-01-01", to: "2025-12-31" }, Date.UTC(2025, 0, 10, 12));
  assert.equal(capped.calendarDays, 10);
  // All time starts at the first play.
  const all = await stats.periodSummary({}, Date.UTC(2024, 0, 6, 12));
  assert.equal(all.from, "2024-01-05");
  assert.equal(all.calendarDays, 2);
});

test("previous range, presets and rank change", () => {
  assert.deepEqual(previousRange({ from: "2024-03-01", to: "2024-03-28" }), { from: "2024-02-02", to: "2024-02-29" });
  assert.equal(previousRange({}), null);
  assert.deepEqual(presetRange("4w", "2026-12-03"), { from: "2026-11-06", to: "2026-12-03" });
  assert.deepEqual(presetRange("6m", "2026-12-03"), { from: "2026-06-04", to: "2026-12-03" });
  assert.deepEqual(presetRange({ year: 2025 }, "2026-12-03"), { from: "2025-01-01", to: "2025-12-31" });
  const cur = [{ k: "a" }, { k: "b" }, { k: "c" }];
  const prev = [{ k: "b" }, { k: "a" }, { k: "z" }];
  const r = withRankChange(cur, prev, (x) => x.k);
  assert.deepEqual(r.map((x) => [x.k, x.change, x.delta]), [["a", "up", 1], ["b", "down", -1], ["c", "new", null]]);
});

test("stats cache invalidates on new data and on settings changes", async () => {
  const { db, stats } = await seeded();
  const t1 = await stats.totals();
  assert.equal(await stats.totals(), t1, "second call is served from cache (same object)");
  await importExport(db, [file("Streaming_History_Audio_2.json", [row({ ts: "2025-06-01T00:00:00Z" })])], { timeZone: "UTC" });
  const t2 = await stats.totals();
  assert.equal(t2.plays, t1.plays + 1);
  stats.updateSettings({ minPlayMs: 10_000_000 });
  assert.equal((await stats.totals()).plays, 0);
});

test("enrichment, sync and import status for the settings screens", async () => {
  const { db, stats } = await seeded();
  const e = await stats.enrichmentStatus();
  assert.deepEqual(e.tracks, { total: 3, enriched: 0, withArtwork: 0, failed: 0, notOnSpotify: 0, remaining: 3 });
  const h = await importHistory(db);
  assert.equal(h.length, 1);
  assert.equal(h[0]!.inserted, 5);
  assert.ok(h[0]!.finishedAt);
  const { client } = await clientWith(() => ({ status: 200, body: { items: [{ track: apiTrack("n1", "N", { id: "x", name: "X" }), played_at: "2025-02-01T00:00:00Z", context: null }], cursors: null, next: null } }));
  await syncRecentlyPlayed(db, client);
  const s = await syncStatus(db);
  assert.equal(s.lastInserted, 1);
  assert.equal(s.lastError, null);
});

test("now playing poller states, track-change callback and hidden interval", async () => {
  let response: { status: number; body?: unknown } = { status: 204 };
  const { client, tokens } = await clientWith(() => response);
  const delays: number[] = [];
  const changes: string[] = [];
  const p = new NowPlayingPoller(client, tokens, {
    setTimeout: (_f, ms) => (delays.push(ms), 0),
    clearTimeout: () => {},
    onTrackChange: (n) => changes.push(n.trackKey!),
  });
  const seen: NowPlaying[] = [];
  const unsub = p.subscribe((n) => seen.push(n));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.at(-1)!.state, "idle");

  response = { status: 200, body: { is_playing: true, progress_ms: 1000, item: apiTrack("np", "Now", { id: "a", name: "Art" }) } };
  const playing = await p.tick();
  assert.equal(playing.state, "playing");
  assert.equal(playing.imageUrl, "https://img/np/640");
  assert.deepEqual(changes, ["spotify:track:np"]);

  response = { status: 200, body: { is_playing: false, progress_ms: 2000, item: apiTrack("np", "Now", { id: "a", name: "Art" }) } };
  assert.equal((await p.tick()).state, "paused");
  assert.deepEqual(changes, ["spotify:track:np"], "same track does not fire again");

  p.setVisible(false);
  await p.tick();
  assert.equal(delays.at(-1), 60_000);

  await tokens.signOut();
  assert.equal((await p.tick()).state, "signed-out");
  unsub();
});

test("accent helpers", () => {
  assert.equal(textOnAccent("#1DB954"), "#000000");
  assert.equal(textOnAccent("#2A2A8F"), "#FFFFFF");
  assert.ok(contrastRatio("#000000", "#FFFFFF") > 20);
});

test("now playing polls less often while idle or paused and reports how long it has been quiet", async () => {
  let response: { status: number; body?: unknown } = { status: 204 };
  const { client, tokens } = await clientWith(() => response);
  const delays: number[] = [];
  let clock = 1_000_000;
  const p = new NowPlayingPoller(client, tokens, { setTimeout: (_f, ms) => (delays.push(ms), 0), clearTimeout: () => {}, now: () => clock });
  assert.equal(p.idleSince(), null, "unknown before it runs");
  const unsub = p.subscribe(() => {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delays.at(-1), 15_000, "idle while visible");
  assert.equal(p.idleSince(), 1_000_000);
  clock += 15_000;
  await p.tick();
  assert.equal(p.idleSince(), 1_000_000, "stays quiet from the first idle answer");
  response = { status: 200, body: { is_playing: true, progress_ms: 1000, item: apiTrack("np", "Now", { id: "a", name: "Art" }) } };
  clock += 15_000;
  await p.tick();
  assert.equal(delays.at(-1), 5_000, "playing polls at the visible interval");
  assert.equal(p.idleSince(), null);
  response = { status: 200, body: { is_playing: false, progress_ms: 2000, item: apiTrack("np", "Now", { id: "a", name: "Art" }) } };
  clock += 5_000;
  await p.tick();
  assert.equal(delays.at(-1), 15_000, "paused");
  assert.equal(p.idleSince(), clock);
  response = { status: 500 };
  await p.tick();
  assert.equal(p.idleSince(), null, "an error proves nothing");
  unsub();
  assert.equal(p.idleSince(), null);
});
