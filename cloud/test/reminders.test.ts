import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, ORIGIN } from "./helpers.js";
import { REFRESH_TOKEN_LIFETIME_MS } from "../src/app.js";

const DAY = 86_400_000;

/** Pretend the current sign-in happened `daysAgo` days ago. */
function age(s: ReturnType<typeof setup>, daysAgo: number) {
  s.db.raw.prepare("UPDATE auth SET authorized_at = ?").run(Date.now() - daysAgo * DAY);
}

test("no email setup: nothing is sent and status says so", async () => {
  const s = setup();
  await s.signIn();
  age(s, 181);
  await s.cron();
  assert.equal(s.spotify.emails.length, 0);
  const st = (await (await s.call("/v1/status")).json()) as { reminders: { configured: boolean; to: string | null } };
  assert.deepEqual(st.reminders, { configured: false, to: null, days_before: 3 });
});

test("one reminder 3 days before expiry, with a renew link; renewing re-arms it for the next cycle", async () => {
  const s = setup({ mail: true });
  await s.signIn();
  age(s, 170); // 12 days left: too early
  await s.cron();
  assert.equal(s.spotify.emails.length, 0);
  age(s, 180); // 2 days left
  await s.cron();
  await s.cron();
  assert.equal(s.spotify.emails.length, 1, "sent once, not every 15 minutes");
  const mail = s.spotify.emails[0]!;
  assert.deepEqual(mail.to, ["me@example.com"]);
  assert.equal(mail.from, "Trackr <onboarding@resend.dev>");
  assert.match(mail.subject, /Renew Trackr's Spotify sign-in by/);
  assert.match(mail.text, new RegExp(`${ORIGIN}/auth/renew\\?t=`));
  const st = (await (await s.call("/v1/status")).json()) as { reminders: { to: string } };
  assert.equal(st.reminders.to, "m***e@example.com", "status never shows the full address");

  // Renew through the emailed link.
  const link = new URL(mail.text.match(/https:\/\/\S+\/auth\/renew\?t=\S+/)![0]);
  const go = await s.call(link.pathname + link.search, { auth: false });
  assert.equal(go.status, 302);
  const authorize = new URL(go.headers.get("Location")!);
  assert.equal(authorize.host, "accounts.spotify.com");
  const done = await s.call(`/auth/callback?code=good-code&state=${authorize.searchParams.get("state")}`, { auth: false });
  assert.equal(done.status, 200);
  const st2 = (await (await s.call("/v1/status")).json()) as { reauth_by: number };
  assert.ok(st2.reauth_by > Date.now() + 180 * DAY, "a fresh 6 months");
  await s.cron();
  assert.equal(s.spotify.emails.length, 1, "no reminder right after renewing");
  age(s, 180);
  await s.cron();
  assert.equal(s.spotify.emails.length, 2, "the next cycle gets its own reminder");
});

test("renew links only accept the same Spotify account, and reject tampered or expired tokens", async () => {
  const s = setup({ mail: true });
  await s.signIn();
  age(s, 180);
  await s.cron();
  const link = new URL(s.spotify.emails[0]!.text.match(/https:\/\/\S+\/auth\/renew\?t=\S+/)![0]);
  const before = s.db.raw.prepare("SELECT refresh_enc, authorized_at FROM auth").get();

  s.spotify.userId = "someone-else";
  const go = await s.call(link.pathname + link.search, { auth: false });
  const state = new URL(go.headers.get("Location")!).searchParams.get("state");
  const res = await s.call(`/auth/callback?code=good-code&state=${state}`, { auth: false });
  assert.equal(res.status, 403);
  assert.match(await res.text(), /Wrong Spotify account/);
  assert.deepEqual(s.db.raw.prepare("SELECT refresh_enc, authorized_at FROM auth").get(), before, "nothing changed");

  const t = link.searchParams.get("t")!;
  const tampered = t.replace(/^\d+/, String(Date.now() + 400 * DAY));
  assert.equal((await s.call(`/auth/renew?t=${encodeURIComponent(tampered)}`, { auth: false })).status, 400);
  assert.equal((await s.call("/auth/renew?t=garbage", { auth: false })).status, 400);
  assert.equal((await s.call("/auth/renew", { auth: false })).status, 400);
});

test("one email when the sign-in is lost", async () => {
  const s = setup({ mail: true });
  await s.signIn();
  s.spotify.validRefresh.clear();
  s.db.raw.exec("UPDATE auth SET access_expires_at = 0");
  await s.cron();
  await s.cron();
  await s.cron();
  assert.equal(s.spotify.emails.length, 1);
  assert.match(s.spotify.emails[0]!.subject, /stopped recording/);
  assert.match(s.spotify.emails[0]!.text, /revoked/);
  assert.match(s.spotify.emails[0]!.text, /\/auth\/renew\?t=/);
});

test("one email when polling has failed for 6 hours, once per outage", async () => {
  const s = setup({ mail: true });
  await s.signIn();
  age(s, 30);
  s.spotify.failRecent = 503;
  s.db.raw.prepare("UPDATE kv SET value = ? WHERE key = 'poll.last_success_at'").run(String(Date.now() - 2 * 3_600_000));
  await s.cron();
  assert.equal(s.spotify.emails.length, 0, "2 hours of failures: not yet");
  s.db.raw.prepare("UPDATE kv SET value = ? WHERE key = 'poll.last_success_at'").run(String(Date.now() - 7 * 3_600_000));
  await s.cron();
  await s.cron();
  assert.equal(s.spotify.emails.length, 1);
  assert.match(s.spotify.emails[0]!.subject, /having trouble/);
  // Recovery, then a new outage later, emails again.
  s.spotify.failRecent = null;
  await s.cron();
  s.spotify.failRecent = 503;
  s.db.raw.prepare("UPDATE kv SET value = ? WHERE key = 'poll.last_success_at'").run(String(Date.now() - 8 * 3_600_000 + 1));
  await s.cron();
  assert.equal(s.spotify.emails.length, 2);
});

test("a failed send is retried on the next cron; the test endpoint reports errors plainly", async () => {
  const s = setup({ mail: true });
  await s.signIn();
  age(s, 181);
  s.spotify.resendStatus = 503;
  await s.cron();
  assert.equal(s.spotify.emails.length, 0);
  s.spotify.resendStatus = 200;
  await s.cron();
  assert.equal(s.spotify.emails.length, 1);

  const ok = (await (await s.call("/v1/reminders/test", { method: "POST" })).json()) as { ok: boolean };
  assert.equal(ok.ok, true);
  assert.match(s.spotify.emails[1]!.subject, /working/);
  s.env.RESEND_API_KEY = "re_wrong";
  const bad = await s.call("/v1/reminders/test", { method: "POST" });
  assert.equal(bad.status, 502);
  assert.match(((await bad.json()) as { detail: string }).detail, /API key is invalid/);
});

test("older sign-ins learn their Spotify account id on the next poll", async () => {
  const s = setup();
  await s.signIn();
  s.db.raw.exec("UPDATE auth SET spotify_user_id = NULL");
  await s.cron();
  assert.equal((s.db.raw.prepare("SELECT spotify_user_id AS u FROM auth").get() as { u: string }).u, "alex");
  assert.ok(REFRESH_TOKEN_LIFETIME_MS > 0);
});
