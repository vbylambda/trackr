# Spotify Stats App — Technical Plan

A personal stats.fm-style app, built first as a Windows 11 desktop app. It uses web technology so the same interface and stats code can later become an iPhone web app without a rewrite.

## Stack

| Layer | Choice | Why |
|---|---|---|
| Shell | **Tauri 2** | Small native Windows app (about 10 MB, against Electron's 150 MB+). Built-in Mica/Acrylic window effects, tray, autostart and file dialogs. |
| UI | **React + TypeScript + Vite** | The same code later deploys unchanged as the web app for the phone. |
| Charts | ECharts or Recharts, plus D3 for custom visuals (clock, heatmap) | |
| Storage | **SQLite** (Tauri SQL plugin) | The same SQL runs in the browser later via SQLite-WASM. |
| Secrets | Windows Credential Manager | Refresh token never sits in a plain file. |

Nearly all logic lives in TypeScript and Rust is used only for the shell. That way the stats engine can be reused on mobile, and no Rust knowledge is needed. C#/WPF would work on the desktop, but phase 4 would then mean rebuilding everything.

## Architecture

```
UI (React)  →  Stats engine (TS, SQL queries)  →  DB adapter interface
                                                    ├─ desktop: Tauri SQLite
                                                    └─ later: SQLite-WASM / Worker API
Importer (TS)  ─┐
Spotify sync (TS) ─┴→ same DB
```

The DB adapter is the only part that changes between desktop and phone.

## Data model (core tables)

- `plays`: timestamp (UTC), ms_played, track_uri, source (`export`/`api`), platform, reason_start/end, skipped, shuffle, offline
- `tracks`, `albums`, `artists`, `track_artists`: metadata, filled in from the API
- `sync_state`: last poll cursor, import history

## Pipelines

### 1. Export importer
- Point it at the folder of `Streaming_History_Audio_*.json` files (from Spotify's Extended Streaming History request), parse them, and bulk-insert inside a transaction.
- Podcasts/video are skipped or stored separately.
- Re-importing is safe because plays are deduplicated on track URI plus timestamp within a small tolerance. Re-importing a fresh export later also fills any gaps.

### 2. Spotify sync
- Sign-in uses Authorization Code + PKCE with a loopback redirect (`http://127.0.0.1:<port>/callback`). Spotify no longer accepts `localhost`.
- Scopes: `user-read-recently-played`, `user-top-read`, `user-read-currently-playing`, `playlist-read-private` (names of private playlists).
- Every 30 minutes, while the app is running (including minimised to tray), fetch recently-played using the `after` cursor.
- API plays don't include ms_played, so the app estimates it as the track's full duration, as stats.fm does. They're flagged so they can be filtered.

### 3. Metadata enrichment
- A background queue fetches artwork and artist links for unknown tracks, with rate-limit backoff.
- Development Mode lost some endpoints and fields in February 2026 (popularity, follower counts, and possibly batch lookups). Before writing this code, check the current endpoint list and design around single-item calls if needed.

## Stats engine

Plain SQL aggregations, with a setting for what counts as a play (default ≥30 s):
- Top tracks, artists and albums for any date range, ranked by plays or by minutes
- Listening clock, calendar heatmap, streaks, first listens, per-artist and per-track history
- Skip rate, platform breakdown, and a "Wrapped"-style summary for any year

Add indexes on timestamp and track_uri. Even 300k plays will query in milliseconds.

## Build phases

1. **Scaffold, importer and core stats.** No Spotify account or API needed, and it gives the biggest payoff first.
2. **Spotify auth, polling and enrichment.** Needs a Development Mode app on a Premium account.
3. **Polish:** tray, autostart, translucent theme, backup/export of the database.
4. **Mobile:** deploy the UI as a web app on Cloudflare Pages and move polling to a Cloudflare Worker (cron trigger, D1 for new plays). The desktop app then pulls new plays from the Worker instead of polling Spotify itself. Only one poller may hold the refresh token, because Spotify can rotate it and invalidate the other copy. Stats are computed on-device so heavy queries don't hit D1's free-tier daily read limits.

## Known limits

- **Polling gaps:** while the laptop is asleep or the app is closed, plays older than the last 50 are lost, which takes roughly 2.5–3 hours of listening. Phase 4 fixes this, and periodic re-imports of the export fill gaps in the meantime.
- **Spotify policy:** Development Mode requires Premium and allows at most five authorised users. The API terms have tightened twice in two years and could change again. Imported data stays yours regardless.
