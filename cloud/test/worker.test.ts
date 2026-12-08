import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, track, ORIGIN } from "./helpers.js";
import { REFRESH_TOKEN_LIFETIME_MS } from "../src/app.js";

const T0 = Date.parse("2026-12-01T12:00:00Z");

test("rejects requests without the API token and is inert before sign-in", async () => {
  const s = setup();
  assert.equal((await s.call("/v1/status", { auth: false })).status, 401);
  assert.equal((await s.call("/v1/status", { headers: { Authorization: "Bearer wrong" }, auth: false })).status, 401);
  assert.equal((await s.call("/health", { auth: false })).status, 200);
  const st = (await (await s.call("/v1/status")).json()) as { signed_in: boolean; redirect_uri: string };
  assert.equal(st.signed_in, false);
  assert.equal(st.redirect_uri, `${ORIGIN}/auth/callback`);
  assert.deepEqual(await s.cron(), { skipped: "not_signed_in", fetched: 0, inserted: 0, gap: null });
  assert.equal(s.spotify.recentCalls, 0);
  const tok = await s.call("/v1/spotify/token");
  assert.equal(tok.status, 409);
});

test("sign-in stores encrypted tokens, polls at once, and reports the 6-month re-auth date", async () => {
  const s = setup();
  s.spotify.play(track("a"), T0);
  const { start, res, state } = await s.signIn();
  const u = new URL(start.url);
  assert.equal(u.searchParams.get("redirect_uri"), `${ORIGIN}/auth/callback`);
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Connected to Spotify/);
  // The state is single-use.
  const again = await s.call(`/auth/callback?code=good-code&state=${state}`, { auth: false });
  assert.equal(again.status, 400);

  const row = s.db.raw.prepare("SELECT * FROM auth").get() as Record<string, string>;
  assert.ok(row.refresh_enc && !row.refresh_enc.includes("RT1"), "refresh token is encrypted at rest");
  const st = (await (await s.call("/v1/status")).json()) as { signed_in: boolean; authorized_at: number; reauth_by: number; latest_seq: number; last_poll: { trigger: string } };
  assert.equal(st.signed_in, true);
  assert.equal(st.reauth_by - st.authorized_at, REFRESH_TOKEN_LIFETIME_MS);
  assert.equal(st.latest_seq, 1);
  assert.equal(st.last_poll.trigger, "sign-in");
});

test("polls are idempotent, oldest-first, and changes() pages through plays with trimmed tracks", async () => {
  const s = setup();
  await s.signIn();
  for (let i = 0; i < 30; i++) s.spotify.play(track(`t${i % 7}`), T0 + i * 200_000);
  const p1 = (await s.cron()) as { fetched: number; inserted: number };
  assert.deepEqual([p1.fetched, p1.inserted], [30, 30]);
  const p2 = (await s.cron()) as { inserted: number };
  assert.equal(p2.inserted, 0);
  // The tracks table holds one row per distinct track.
  assert.equal((s.db.raw.prepare("SELECT COUNT(*) AS n FROM tracks").get() as { n: number }).n, 7);

  const page1 = (await (await s.call("/v1/changes?plays=0&gaps=0&exports=0&limit=20")).json()) as {
    plays: { items: { seq: number; played_at: string; track: Record<string, unknown> }[]; next: number; more: boolean };
  };
  assert.equal(page1.plays.items.length, 20);
  assert.equal(page1.plays.more, true);
  assert.equal(page1.plays.items[0]!.played_at, new Date(T0).toISOString(), "oldest play has the lowest seq");
  assert.equal(page1.plays.items[0]!.track.available_markets, undefined, "server drops fields devices don't use");
  assert.equal(page1.plays.items[0]!.track.uri, "spotify:track:t0");
  const page2 = (await (await s.call(`/v1/changes?plays=${page1.plays.next}&limit=20`)).json()) as { plays: { items: unknown[]; more: boolean } };
  assert.equal(page2.plays.items.length, 10);
  assert.equal(page2.plays.more, false);
});

test("detects a gap when a full page skips past the newest stored play", async () => {
  const s = setup();
  await s.signIn();
  s.spotify.play(track("old"), T0);
  await s.cron();
  // 60 plays while the server was somehow not polling: only the newest 50 are visible.
  for (let i = 1; i <= 60; i++) s.spotify.play(track(`n${i}`), T0 + i * 180_000);
  const r = (await s.cron()) as { gap: { from: number; to: number } | null; inserted: number };
  assert.equal(r.inserted, 50);
  assert.deepEqual(r.gap, { from: T0, to: T0 + 11 * 180_000 });
  const ch = (await (await s.call("/v1/changes?plays=0&gaps=0")).json()) as { gaps: { from: number; to: number }[] };
  assert.equal(ch.gaps.length, 1);
  // A normal follow-up poll adds no gap.
  s.spotify.play(track("next"), T0 + 61 * 180_000);
  assert.equal(((await s.cron()) as { gap: unknown }).gap, null);
});

test("refreshes an expired access token once, stores the rotated refresh token, and serialises concurrent refreshes", async () => {
  const s = setup();
  await s.signIn();
  s.db.raw.exec("UPDATE auth SET access_expires_at = 0");
  s.spotify.refreshDelayMs = 50;
  const results = await Promise.all([s.call("/v1/spotify/token"), s.call("/v1/spotify/token"), s.cron()]);
  assert.equal(s.spotify.refreshCalls, 1, "only one refresh despite three concurrent callers");
  const tokens = await Promise.all(results.slice(0, 2).map(async (r) => ((await (r as Response).json()) as { access_token: string }).access_token));
  assert.deepEqual(tokens, ["AT2", "AT2"]);
  // The rotated refresh token works next time; the old one is dead in the fake.
  s.db.raw.exec("UPDATE auth SET access_expires_at = 0");
  const r = (await (await s.call("/v1/spotify/token")).json()) as { access_token: string };
  assert.equal(r.access_token, "AT3");
});

test("a 401 from Spotify forces a refresh; a revoked or expired refresh token signs the server out with a reason", async () => {
  const s = setup();
  await s.signIn();
  s.spotify.validAccess.clear(); // Spotify invalidated the access token early
  s.spotify.play(track("x"), T0);
  const r = (await s.cron()) as { inserted: number };
  assert.equal(r.inserted, 1);
  assert.equal(s.spotify.refreshCalls, 1);

  s.spotify.validRefresh.clear();
  s.spotify.validAccess.clear();
  s.db.raw.exec("UPDATE auth SET access_expires_at = 0");
  const failed = (await s.cron()) as { error: string };
  assert.match(failed.error, /revoked/);
  const st = (await (await s.call("/v1/status")).json()) as { signed_in: boolean; auth_error: { message: string }; last_poll: { error: string } };
  assert.equal(st.signed_in, false);
  assert.match(st.auth_error.message, /revoked/);
  assert.match(st.last_poll.error, /revoked/);
  // Later crons stay quiet until someone signs in again.
  assert.deepEqual(await s.cron(), { skipped: "not_signed_in", fetched: 0, inserted: 0, gap: null });
});

test("manual polls are throttled to one a minute", async () => {
  const s = setup();
  await s.signIn(); // polls once
  const r = (await (await s.call("/v1/poll", { method: "POST" })).json()) as { skipped?: string };
  assert.equal(r.skipped, "too_soon");
  s.db.raw.exec("UPDATE kv SET value = '0' WHERE key = 'poll.last_at'");
  const r2 = (await (await s.call("/v1/poll", { method: "POST" })).json()) as { skipped?: string; fetched: number };
  assert.equal(r2.skipped, undefined);
});

test("export uploads: parts, completion, listing, download, idempotent re-upload, validation", async () => {
  const s = setup();
  const sha = "a".repeat(64);
  const put = (n: number, body: string, parts = 2) =>
    s.call(`/v1/exports/${sha}/parts/${n}?parts=${parts}&name=Streaming_History_Audio_2024.json&raw_bytes=10`, { method: "PUT", body });
  assert.equal((await put(0, "QUJD")).status, 200);
  const early = await s.call(`/v1/exports/${sha}/complete`, { method: "POST" });
  assert.equal(early.status, 409);
  assert.equal((await put(1, "REVG")).status, 200);
  const done = (await (await s.call(`/v1/exports/${sha}/complete`, { method: "POST" })).json()) as { seq: number };
  assert.equal(done.seq, 1);
  const ch = (await (await s.call("/v1/changes?exports=0")).json()) as { exports: { sha256: string; parts: number }[] };
  assert.deepEqual(ch.exports.map((e) => [e.sha256, e.parts]), [[sha, 2]]);
  assert.equal(await (await s.call(`/v1/exports/${sha}/parts/1`)).text(), "REVG");
  const again = (await (await put(0, "QUJD")).json()) as { already: boolean };
  assert.equal(again.already, true);
  assert.equal((await s.call("/v1/exports/nothex/parts/0?parts=1&name=x&raw_bytes=1", { method: "PUT", body: "QQ==" })).status, 400);
  const sha2 = "b".repeat(64);
  const big = await s.call(`/v1/exports/${sha2}/parts/0?parts=1&name=x.json&raw_bytes=1`, { method: "PUT", body: "A".repeat(1_400_001) });
  assert.equal(big.status, 413);
});

test("a cron poll stays well inside the Workers Free limit of 50 D1 queries per invocation", async () => {
  const s = setup();
  await s.signIn();
  for (let i = 0; i < 50; i++) s.spotify.play(track(`q${i}`), T0 + i * 200_000);
  s.db.queries = 0;
  await s.cron();
  assert.ok(s.db.queries <= 10, `used ${s.db.queries} queries`);
});
