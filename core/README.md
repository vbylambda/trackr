# stats-app-core

This is the backend for the Spotify stats app, written in TypeScript with no UI. It contains the SQLite schema, the DB adapters for Tauri and Node, the export importer with dedup, the stats engine, and the Spotify sign-in, sync and enrichment code. The same code runs in the Tauri webview and in Node, and it should run in a browser with SQLite-WASM later.

```
npm install
npm test          # 63 tests, Node 22.13+ (uses built-in node:sqlite)
npm run typecheck
npm run bench     # 300k synthetic plays
```

## Layout

| Path | What it does |
|---|---|
| `src/db/adapter.ts` | `DbAdapter` interface (including `transaction()`) and the statement builders |
| `src/db/tauri-adapter.ts` | Desktop adapter: `@tauri-apps/plugin-sql` for reads, the app's Rust commands for transactions, backup and restore |
| `src/db/node-adapter.ts` | Node adapter, built on `node:sqlite` (used by tests, bench and CLI tools) |
| `src/db/schema.ts` | Transactional migrations, integrity checks, `VACUUM INTO` backups and the key/value store |
| `src/settings.ts` | Persisted, validated app settings (`SettingsStore`) and accent-colour helpers |
| `src/importer/export-importer.ts` | Parses `Streaming_History_Audio_*.json`, does a staged idempotent import, recomputes local times on a timezone change |
| `src/importer/dedup.ts` | Matches export plays against API plays |
| `src/stats/engine.ts` | All stats queries |
| `src/spotify/auth.ts` | PKCE, token refresh with rotation, `SecretStore`, sign-in flow |
| `src/spotify/client.ts` | Web API client, with 401 refresh, 429 Retry-After and 5xx backoff. Takes any `AccessTokenSource` (a local `TokenManager` or `CloudTokenSource`) |
| `src/spotify/sync.ts` | Recently-played sync (direct mode), `ingestPlayHistory` (shared by direct and cloud sync), gap detection and a non-overlapping poller |
| `src/cloud/client.ts` | `CloudClient` for the always-on sync server (`../cloud`), and `CloudTokenSource`, which gets Spotify access tokens from the server |
| `src/cloud/sync.ts` | `pullFromCloud` (plays, gaps and shared exports by cursor, crash-safe), `uploadExportFiles` |
| `src/spotify/enrichment.ts` | Metadata queue: artwork first (about one call per album), most-played first |
| `src/spotify/now-playing.ts` | `NowPlayingPoller`: polls every 5 s when visible and 60 s when hidden, with `subscribe(cb)` |
| `src/spotify/tauri-glue.ts` | Credential Manager store and loopback listener for the desktop app (untested, see docs) |
| `../desktop/src/backend.ts` | How the desktop app wires all of this together. This is the reference for the real UI |

## Stats available

- Totals for any date range: plays, minutes, unique tracks, artists and albums, active days.
- Top tracks, artists and albums for any range, ranked by plays or by minutes, with paging.
- Listening clock (24 hours), weekday × hour grid, calendar heatmap, and a timeline by day, week, month or year.
- Longest and current streaks.
- First listens, and new tracks and artists discovered in a range.
- Per-artist and per-track history and a detail view (artist details include genres once enriched).
- Skip rate, most-skipped tracks, platform breakdown, country breakdown and shuffle share.
- Recent plays feed, search, and a Wrapped summary for any year with a list of available years.
- Album detail and history (`albumDetail`, `albumHistory`), a month-of-year profile, day-of-week averages that divide by how often each weekday occurs, and a configurable week start.
- Period summaries with averages per calendar day and per active day, `previousRange`/`presetRange`, and `withRankChange` for up/down/new arrows.
- Enrichment, sync and import status for the settings screens.
- Results are cached until data or settings change. Every write bumps a revision counter, so a repeat all-time query costs nothing.

- Insights (`src/stats/insights.ts`, `engine.insights()`): anniversaries, longest gaps, weeks listened / weeks at #1, tracks per artist, average plays per track, average listen date, average gap between plays, plays-in-a-row streaks, day listened/not-listened streaks, top days/weeks/months/years, top artist on one day, sessions, new and unique items per month, biggest debut months, artists/tracks/albums over time, tracks vs plays per artist, top and most unusual (z-score) artist per month, diversity (exp of Shannon entropy), plays by discovery year, cumulative series, bar-race frames and every play as points. The play log is loaded once per data revision (one `group_concat` string per year, decoded into typed arrays) and each insight is one linear pass in JS, memoised per argument set.

## Stream editing (`src/edits/edits.ts`)

Deletes and edits are stored as records in `play_edits` (migration v2), keyed by the original play's identity (track_key, ts, source), not its row id. `APPLY_EDITS` is a list of static, idempotent SQL statements that the importer merge, `ingestPlayHistory` and the cloud pull all run inside their own transaction, so a deleted play stays deleted when the same play arrives again from an export, the API or another device (matching tolerates 15 s between end and start times across sources). Every call returns an `UndoToken`; reverting queues a revocation in `play_edit_revocations`. Records sync through the server's `/v1/edits` as opaque bodies. Cost: about 0.3 ms per merge with no edits and 0.7 ms with 500 edits on 20k plays.

The settings are the minimum play length (30 s by default), whether to include API plays with an estimated length, and whether to include private-session plays.


## Merging duplicates (`src/edits/merges.ts`, `src/edits/duplicates.ts`)

A merge is a rule in `merges` (migration v4), never a rewrite of plays, so dedup, re-imports and stream edits are unaffected. Artist rules map `lower(original artist)` to a kept name, album rules map `lower(album)` within one artist, and track rules map a merged-away `track_key` to the kept one. `APPLY_MERGES` (part of `APPLY_EDITS`, so it runs wherever plays or tracks can arrive) folds the rules into `tracks`: `name`/`artist_name`/`album_name` become the values stats show, `src_*` keep the originals, and a merged-away track gets `canon_key` plus the kept track's names. Per-track stats group by `coalesce(canon_key, track_key)`; artist and album stats need no change. With nothing to do it writes nothing (about 0.5 ms on 20k tracks). Rules are kept flat (merging B into C re-points rules that pointed at B). "Apart" records remember suggestions the user rejected. Records travel through `/v1/edits` with `m-` uids, so the server needed no change; older apps ignore them.

`findDuplicates` suggests merges without changing anything: tracks by ISRC, or by artist plus title with version tags stripped ("- Remastered 2011", "(Deluxe Edition)", "(feat. X)") and lengths compared; albums by edition tags plus songs in common; artists by Spotify id, spelling (accents, "&", "The") and near spellings backed by shared songs. Live, remix, acoustic, demo, re-recording and similar tags never produce a "likely" suggestion; they are offered one pair at a time as "check".
## Storage safety

The goal is that no crash, power cut or bug in this app can leave the database corrupted or half-updated. Here is what does that, and what each part has been tested against.

| Protection | How | Tested by |
|---|---|---|
| Atomic writes | Every multi-statement write (import merge, each sync, each enrichment write, each migration, timezone recompute) runs in one `BEGIN IMMEDIATE … COMMIT` and rolls back on any error. On desktop this goes through the `db_transaction` Rust command, because the SQL plugin's connection pool can't hold a transaction. | A fault is injected at every single statement of an import, and the database always ends up either fully before or fully after. The same check runs for sync, enrichment and migrations. Rust tests cover rollback, and check that the pool is never left mid-transaction. |
| Crash safety | WAL journal with `synchronous=FULL` (SQLite's default, which sqlx keeps), so a committed write survives power loss. | The import process is hard-killed (`SIGKILL`) at 8 different points. The file passes `integrity_check` every time, and plays are either all there or none. A re-import always converges. |
| Safe migrations | Each migration commits together with its `user_version` bump. A backup is taken before migrating an existing database. A database from a newer app version is refused rather than modified. | A fault is injected at the start, middle and end of a migration, and both the schema and the version stay untouched. |
| Bad input can't get in | Imports drop rows with impossible dates or durations. Settings are validated field by field, and an unreadable settings blob falls back to defaults. | Tests with garbage settings and malformed exports. |
| Detecting damage | `quick_check` and `foreign_key_check` run at every start-up, and a full `integrity_check` is available on demand. | Bytes in a database file are overwritten on purpose, and the check catches it. |
| Backups | `VACUUM INTO` snapshots taken automatically every 7 days, before each import, before migrations, before a restore, and on demand. The newest 10 are kept. Restore checks the backup's integrity first, swaps the file in atomically and deletes the stale WAL/SHM files. | A backup is shown to be consistent and openable. The Rust restore path compiles but hasn't been run on Windows yet. |
| One writer | Single-instance plugin, so a second launch focuses the running app instead of starting a second poller. | Not tested; this is plugin behaviour. |

**Remaining risks, honestly:**
- **Lying hardware.** A drive or virtual machine that acknowledges writes it hasn't made can still lose or damage data on power loss. No software can fully prevent that, which is why backups exist.
- **Cloud-synced folders.** OneDrive or Dropbox syncing `%APPDATA%\com.trackr.desktop` while the app is open could copy a half-written file. The database lives in AppData, which these tools don't sync by default.
- **Unrecoverable API data.** API plays newer than your latest export exist only in your databases and backups. Spotify doesn't keep them beyond the last 50. With the sync server, the server's D1 database is a second copy (Cloudflare's Time Travel keeps 7 days of point-in-time restores on the free plan); without it, this database and its backups are the only copy.
- **Untested on Windows.** The Windows build of the Rust commands (transaction, backup, restore) has only been compiled and tested on Linux so far.

## Changes from the plan, and why

The plan holds up overall. I didn't rewrite it, but these points were wrong or missing, and the code follows the corrected version.

1. **The plan's "bulk-insert inside a transaction" doesn't work with the Tauri SQL plugin alone.** The plugin runs every `execute` on an sqlx connection pool and has no transaction API, so a `BEGIN` and its `COMMIT` can land on different connections. The app adds its own `db_transaction` Rust command for this. The importer copies rows into a staging table first, which is scratch space, then merges everything in one transaction.
2. **Phase 1 doesn't need the API for names.** Export rows already carry track, primary artist and album names. Phase 1 therefore gives complete stats with no Spotify app, and enrichment only adds artwork, genres, durations and multi-artist credits. The trade-off is that artists are grouped by name, so two different artists with the same name would merge. Featured artists come from `track_artists`, which enrichment fills: a play counts in full for the main artist and for each featured one, while overall totals count it once (`stats/credits.ts`). Charts that split plays into shares use the main artist only, and so does the stream editor's artist filter, so a bulk edit never sweeps in other artists' tracks.
3. **Local time needed its own column.** A listening clock or heatmap built from UTC is wrong for you, and wrong in a different way on each side of a DST change. Each play stores `ts_local`, the local wall-clock time computed in JS with your IANA timezone, so the SQL stays identical on desktop and in WASM. Changing the timezone runs `recomputeLocalTimes`.
4. **I confirmed the API restrictions.** Spotify's February 2026 changelog removed `GET /tracks?ids=`, `/artists?ids=` and `/albums?ids=` for Development Mode. It also removed popularity, followers, label and available_markets. `external_ids` was restored in March. Recently-played, top items, currently-playing and the single-item lookups still work. The batch lookups came back in December 2026, but Spotify counts one unit of quota per id in them, so they would not get more artwork out of the same quota and are not used. Instead, one track lookup gives its album art to every track with the same artist and album name, and one `/albums/{id}` lookup fills in the details of all that album's tracks. Most-played tracks go first. Tracks filled in from an album listing have no ISRC, so duplicate detection falls back to title, artist and length for them. In July 2026 the quota changed to count per developer account, so the sync server and every device share one quota. That is why, with the server configured, only the server polls recently-played.
5. **Cross-source dedup is asymmetric, and one part of it is a guess.** Export-to-export duplicates are exact matches on track and timestamp. Export-to-API matching uses a 15-second tolerance against either the end or the start of the export play, because Spotify doesn't document whether `played_at` marks the start or the end. Export data always replaces API data. **This needs checking against your real data:** after your first export import with some API sync overlap, look for near-duplicate plays.
6. **Sync doesn't use the `after` cursor.** The endpoint only exposes the last 50 plays, so the sync always reads the newest 50 and relies on a unique constraint. The last seen play is stored only to detect gaps. `listSyncGaps()` gives the UI a list of "plays may be missing here, re-import your export" periods.
7. **The redirect port is fixed.** Spotify's docs say a portless loopback URI is allowed, but developers report the dashboard rejects it. Register `http://127.0.0.1:43821/callback`.
8. **"300k plays in milliseconds" is true for a single year, not for all time.** Results from the bench in this cloud container (your PC is probably faster):

   | Query on 300k plays | Time |
   |---|---|
   | Import / re-import | 3.7 s / 3.0 s |
   | Top 50 tracks, one year / all time | 13 ms / 19 ms |
   | Top 50 artists / albums, all time | 123 ms / 172 ms |
   | All-time totals (five distinct counts) | about 450 ms |
   | Wrapped for one year | about 300 ms |

   If the all-time totals tile feels slow, the fix is to cache it after each import or sync rather than change the schema.
9. **The basic 1-year "Account data" export is refused with a clear message.** It has no track IDs and only minute precision, so it can't be deduplicated safely.

## What isn't done

- The desktop shell lives in `../desktop`. Its Rust code compiles and its transaction logic passes tests on Linux, but it hasn't run on Windows yet.
- Nothing has been tested against the real Spotify API or a real export. Every API test uses mocked responses shaped like the documented objects.
- Tray and autostart aren't built. Settings for them exist, but nothing acts on them yet.
- Phase 4, the sync server, is built (`../cloud`, Dec 6 2026) and tested with a D1 stand-in and on the local Workers runtime, but not yet deployed to Cloudflare or run against the real Spotify API. Artwork enrichment still runs on each device separately; moving it to the server would save quota once there is a second device.

## Cloud sync (device side)

With a server configured (`settings.cloud`, token in the OS secret store), the desktop backend:

- builds `CloudClient` and uses `CloudTokenSource` instead of `TokenManager`, so this device needs no Spotify sign-in;
- runs `pullFromCloud` every `cloud.pullMinutes` (default 5) after asking the server to poll (`POST /v1/poll`, ignored if it polled in the last minute), instead of `syncRecentlyPlayed`;
- uploads export files after each local import (`uploadExportFiles`).

`pullFromCloud` commits each page of plays together with its cursor in one transaction, records server gaps in `sync_log` (so `listSyncGaps` shows them), and imports exports from other devices in one `importExport` run after verifying their SHA-256. The export cursor only advances after that import, so a crash re-imports, which is a no-op. Cursors are tied to the server URL; pointing at another server starts from zero, which is safe for the same reason. Device-side gap detection is off for pulls, because a page from the server is not Spotify's 50-play window.
