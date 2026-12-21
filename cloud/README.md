# stats-app-cloud: the always-on sync server

A Cloudflare Worker with a D1 (SQLite) database. It is the part of the app that keeps recording while every one of your devices is off, and the place every device syncs from.

```
            every 15 min                     whenever a device is on
Spotify  <───────────────  Worker + D1  <──────────────────────────  Desktop app (Windows)
recently-played (last 50)  (master copy)  ── new plays, gaps, ────>  iPhone / web app (later)
                                             exports, tokens         each keeps a full local DB
```

## How it works

- **Always-on polling.** A cron trigger reads Spotify's recently-played list every 15 minutes. Spotify only ever exposes your last 50 plays, so a 15-minute poll misses plays only if you get through more than 50 tracks in 15 minutes, which in practice means rapid skipping.
- **One poller, one sign-in.** The server holds the only Spotify refresh token (encrypted at rest with AES-GCM). Devices never poll recently-played themselves; they ask the server for short-lived access tokens when they need Spotify directly (now playing, artwork enrichment). Since July 2026 Spotify counts quota per developer account, so this keeps one poller instead of one per device.
- **Devices pull by cursor.** `GET /v1/changes` returns everything newer than the device's cursors: plays (paged), gaps the server detected, and export files other devices uploaded. Devices apply them with the same code as before (`ingestPlayHistory`, `importExport`), so dedup and local-time handling are unchanged, and pulling twice changes nothing. Stats are still computed on each device, so they work offline.
- **Exports reach every device.** When you import an Extended Streaming History export on one device, the app uploads the raw `Streaming_History_Audio_*.json` files (gzip, split into ≤1 MB parts, identified by SHA-256). Every other device downloads, verifies and imports them on its next pull. The Worker never parses them, which keeps it inside the free plan's 10 ms CPU limit and its 100,000-rows-written-per-day D1 limit.
- **Export data still wins over API data.** The existing rule is untouched: an export play replaces any API play within 15 seconds of its start or end. It runs on each device.
- **Gaps.** If a poll's full page of 50 starts after the newest stored play, plays were lost; the server records a gap and devices show it in Settings → Library as "re-import your export to fill".

## Deploy it (about 15 minutes, free)

You need a free Cloudflare account and the Spotify app you already created for the desktop app (its owner must have Premium, which Spotify's Development Mode requires). Run everything in PowerShell from the `stats-app\cloud` folder.

1. **Install.** `npm install`
2. **Log in to Cloudflare.** `npx wrangler login` and approve in the browser. (No account yet? Sign up at https://dash.cloudflare.com/sign-up first; the free Workers plan is enough.)
3. **Create the database.** `npx wrangler d1 create trackr-sync`. It prints a `database_id`. Open `wrangler.toml` and paste it over the `00000000-…` placeholder.
4. **Add your Spotify Client ID.** In `wrangler.toml`, set `SPOTIFY_CLIENT_ID = "…"` to the same Client ID as in `desktop/.env.local`.
5. **Create the tables.** `npx wrangler d1 migrations apply trackr-sync --remote` and answer yes.
6. **Deploy.** `npx wrangler deploy`. (These two are for a brand-new server only; from then on use `npm run release`, below.) The first time, Wrangler may ask you to pick a `workers.dev` subdomain. It prints your server's address, like `https://trackr-sync.<you>.workers.dev`.
7. **Set the two secrets.** `npm run secrets` prints two random values. Run `npx wrangler secret put API_TOKEN` and paste the first, then `npx wrangler secret put TOKEN_KEY` and paste the second. Keep the API_TOKEN somewhere safe (a password manager): every device needs it.
8. **Register the redirect address with Spotify.** In https://developer.spotify.com/dashboard, open your app, choose Edit, and under Redirect URIs add `https://trackr-sync.<you>.workers.dev/auth/callback` exactly. Keep the existing `http://127.0.0.1:43821/callback` entry. Save.
9. **Connect the desktop app.** In the app, open Settings → Sync and devices, paste the address and the API token, and click Connect. The window reloads in cloud mode. Then click **Connect Spotify**, approve in the browser, and close the tab when it says "Connected to Spotify". (Without the app: set `$env:STATS_SYNC_URL` and `$env:STATS_SYNC_TOKEN`, then `npm run connect`.)
10. **Check it.** `npm run status` (with the same two variables set), or Settings → Sync and devices. `npx wrangler tail` shows each cron run live.
11. **Share your export.** Import your Extended Streaming History folder again in the app (Settings → Library). Locally it's all duplicates, so nothing changes, but this time it is uploaded to the server so other devices get it.

Moving from direct mode loses nothing: local data stays, and the server's plays merge in on the first pull.

## Things you have to know

- **Re-sign-in every 6 months.** Since July 2026 Spotify expires refresh tokens 6 months after you authorise, and refreshing doesn't extend that. It can't be automated: only a real Spotify login issues a new token. The server reports the date (`reauth_by`), Settings warns two weeks ahead, and with email reminders set up (below) you get an email 3 days before with a one-click renew link. If you miss it, polling stops; after you sign in again the server records the gap, and a fresh export import fills it.
- **One shared password.** All devices use the same API_TOKEN. Anyone holding it can read your listening history and get a read-only Spotify access token (scopes: recently played, top items, currently playing). To change it: `npx wrangler secret put API_TOKEN` with a new value, then reconnect each device.
- **Free-plan fit.** 96 polls a day, at most about 150 rows written per poll, a few rows per export part, well under D1's 100k writes and 5M reads a day. A full multi-year export is roughly 0.5–1.5 MB per file after compression, against a 500 MB database limit. The 10 ms CPU limit is the tightest constraint: the Worker was designed for it (no parsing of exports, track JSON spliced rather than re-serialised), but CPU time has only been checked on the local Workers runtime, not measured on Cloudflare. If `wrangler tail` ever shows "exceeded CPU", the $5/month Workers Paid plan removes the problem.
- **Quota is still shared.** Server polling is cheap (96 calls a day). The expensive callers are on the devices: now playing (every 5 s while the window is visible) and artwork enrichment (roughly one or two calls per album). Both now use server-issued tokens but count against the same developer quota, and each device enriches separately.
- **Still possible gaps:** more than 50 tracks within 15 minutes, a Cloudflare or Spotify outage longer than it takes to play 50 tracks, or the sign-in lapsing.

## Email reminders (optional, free, about 5 minutes)

The server emails you once, 3 days before Spotify's 6-month sign-in runs out, and once if something fails: the Spotify sign-in is lost, or the server hasn't managed to fetch plays for 6 hours. Emails go through [Resend](https://resend.com). Cloudflare's own email sending needs a domain you own; Resend's free plan (100 emails a day) doesn't, but without a domain it can only send to the address your Resend account uses. So sign up with the address you want the reminders at.

1. **Create a Resend account** at https://resend.com/signup with the address you want reminders sent to, and confirm it.
2. **Create an API key.** Resend dashboard → API Keys → Create API key. Give it "Sending access" and copy the key (it starts with `re_`).
3. **Give both to the server.** From the `cloud` folder: `npx wrangler secret put RESEND_API_KEY` and paste the key, then `npx wrangler secret put REMINDER_EMAIL` and type the same address you signed up with. Both are secrets, so the address never goes in a file.
4. **Update the database and redeploy.** `npm run release`.
5. **Send a test.** With `STATS_SYNC_URL` and `STATS_SYNC_TOKEN` set (see step 9 above), run `npm run test-email`. It arrives from `onboarding@resend.dev`; if it lands in spam, mark it "not spam" so the real reminder doesn't.

**The renew link.** Reminder emails contain a link that renews the sign-in without opening the app. It's signed, expires after 14 days, and the server only accepts it for the Spotify account it already uses, so someone who got hold of the email would still need your Spotify password, and couldn't swap in their own account.

## Develop and test

```
npm test              # Worker logic on a node:sqlite D1 stand-in, plus two-device end-to-end sync through core
npm run test:wrangler # backup and rebuild through the real D1 runtime, on a temporary local database
npm run typecheck
npm run db:migrate:local && npm run dev    # real Workers runtime + local D1 on http://127.0.0.1:8787
```

For `npm run dev`, put `API_TOKEN=…` and `TOKEN_KEY=…` lines in a `.dev.vars` file (git-ignored). `curl "http://127.0.0.1:8787/__scheduled?cron=*/15+*+*+*+*"` runs the cron once.

## API

Everything under `/v1/` needs `Authorization: Bearer <API_TOKEN>`. CORS is open (`*`) because auth is a bearer token, not a cookie, so the phone web app can call it from any origin.

| Route | What it does |
|---|---|
| `GET /health` | No auth. `{ ok: true, commit }` |
| `GET /v1/status` | Spotify sign-in state, `reauth_by`, last poll, last success, plays stored, redirect URI |
| `GET /v1/changes?plays=&gaps=&exports=&limit=` | Plays after a seq (PlayHistory shape plus `seq`, up to 1000 per page, `more` flag), gaps after an id, completed exports after a seq, and status |
| `POST /v1/edits` | Up to 100 stream edits/deletes `{uid, revoked, body}`; the server keeps only the latest per uid and hands them out in `/v1/changes?edits=`. Returns 404 `not_migrated` until migration 0003 is applied |
| `POST /v1/poll` | Poll Spotify now; ignored if a poll ran in the last minute |
| `POST /v1/reminders/test` | Send a test reminder email; returns Resend's error if it fails |
| `GET /auth/renew?t=` | No bearer. The signed renew link from reminder emails (same Spotify account only) |
| `POST /v1/auth/start` | Returns a Spotify authorize URL (PKCE); Spotify redirects to `/auth/callback` |
| `GET /auth/callback` | No bearer (checked by single-use state, 10 min). Stores the tokens and runs a first poll |
| `POST /v1/auth/sign-out` | Forget the Spotify sign-in |
| `GET /v1/spotify/token[?force=1]` | A current Spotify access token for devices |
| `PUT /v1/exports/{sha256}/parts/{n}?parts=&name=&raw_bytes=` | Upload one base64 part (≤1.4 M chars) |
| `POST /v1/exports/{sha256}/complete` | Publish an upload once all parts are there |
| `GET /v1/exports/{sha256}/parts/{n}` | Download a part |
| `DELETE /v1/exports/{sha256}` | Main API token only, not paired devices. Remove an upload (devices that imported it keep their data) |

## Updating the live server

```
git checkout main
git pull
cd cloud
npm install
npm run release            # or: npm run release -- --check   to try everything without changing the server
```

`npm run release` is the only supported way to change the live server (`npm run deploy` and `npm run db:migrate` now run it too). It stops at the first problem:

1. **Only tested code.** This folder must be exactly the latest `main`, with GitHub's tests passed on that commit.
2. **Backup.** It downloads the whole database, checks the file loads, is intact and has every row, and keeps it in `Trackr Backups\server` in your user folder (the newest 10).
3. **Rehearsal.** New database changes run on that copy first. If any stored row would change or disappear, it stops, unless that change says it is meant to.
4. **Your OK.** It asks before touching the server, then applies the changes and checks no rows went missing.
5. **Health check.** It deploys, checks the new version answers and can read the database, and puts the previous code back if not.

Update the server before the apps when a release changes both: the apps cope with a newer server.

## Backups and going back

| What protects the data | Covers |
|---|---|
| Cloudflare Time Travel (automatic) | Any moment in the last 7 days (30 on the paid plan) |
| `npm run backup`, and one before every release and restore | Older than 7 days, or losing the Cloudflare account. Only as recent as the last one you made |
| Each device's own database | Your plays, edits and imported exports, as of its last sync |

- **Go back to a moment in the last 7 days:** `npm run restore -- --at 2026-12-20T18:00:00Z`. It backs up the current state first and prints how to undo itself. It keeps the current Spotify sign-in (an old one would be dead), keeps revoked devices revoked, keeps plays recorded since, and moves the numbering forward so devices don't miss anything. Plain `wrangler d1 time-travel restore` does none of that, so don't use it directly.
- **Use a backup file:** `npx wrangler d1 create trackr-sync-restored`, then `npm run restore -- --file <backup> --into trackr-sync-restored`. It never writes over the live database. Cloudflare can't load its own export of this database, because uploaded history files exceed its 100 KB limit per statement; this command splits them.
- Backups contain your listening history, and the Spotify sign-in in encrypted form. Don't put them in the repository, which is public.

## Adding a database change

Add `migrations/NNNN_name.sql` with the next number, and its checksum in `migrations/checksums.json` (`npm test` prints the line to add). Never edit a migration that has been deployed: the live database won't run it again. Tests fail on clashing numbers, edited files, and changes that delete or rewrite stored rows. If one really must, explain why on a line starting `-- data-change:`.

## Files

| Path | What it is |
|---|---|
| `src/app.ts` | All Worker logic: token lease and refresh, polling, routes |
| `src/index.ts` | Worker entry (fetch + scheduled) |
| `src/crypto.ts` | AES-GCM token sealing, constant-time token check |
| `migrations/0001_init.sql` | D1 schema |
| `migrations/0002_reminders.sql` | Reminder bookkeeping table |
| `migrations/0003_edits.sql` | Stream edits/deletes table |
| `migrations/checksums.json` | Proof that published migrations haven't been edited |
| `src/reminders.ts` | Reminder email text and the Resend call |
| `scripts/release.ts`, `backup.ts`, `restore.ts` | Safe updates, backups and going back |
| `scripts/db-safety.ts` | The checks they share |
| `scripts/` | `secrets`, `connect`, `status` and `test-email` helpers |
| `../core/src/cloud/` | Device side: `CloudClient`, `CloudTokenSource`, `pullFromCloud`, `uploadExportFiles` |

The Worker imports `core/src/spotify/{auth,client,sync}.ts` directly, so PKCE, token refresh, the Spotify client and track keys are the same code the desktop app uses.
