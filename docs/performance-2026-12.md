# Resource optimisation, December 2026

All numbers were measured in the project copy on a Linux cloud machine, not on Alex's PC. Absolute times will differ on Windows. The before/after ratios are the useful part.

## How it was checked

- Core tests: 63 before, 65 after (2 new). All pass. Sync-server tests: 26/26 pass, and no cloud code changed.
- Stats engine: an old-vs-new harness ran 573 calls (every stats method × 5 date ranges × 3 counting settings) against a 300k-play database. All 573 results were identical. Total time fell from 55.0 s to 34.8 s.
- Time zones: the new offset cache was checked against the old one every 7.5 minutes from 2008 to 2026 in 10 zones, including Lord Howe, Apia, Casablanca, Chatham and Kathmandu. That is 13.3 million checks, with 0 differences.
- UI: the browser demo build (real engine and sql.js) loaded every page with no new console errors. It has the same two 404s as before. Paint and main-thread time were measured with Chrome tracing.

## Changes and measured gains

| Area | Change | Before → after |
|---|---|---|
| Home while music plays | The progress bar tween and the "Live" pulse were animating `width`/`box-shadow`. Each frame re-laid out and repainted the glass card and the page. Both now use compositor-only transforms. | 2,400 paints per 10 s → 20. Main-thread time 668 ms → 86 ms per 10 s (−87%). |
| Background sync | Every 5-minute pull from the sync server, and every direct-mode poll that found nothing new, wrote a log row and bumped `data.rev`. That threw away every cached stat and the Insights play log. Now an empty pull only commits the cursor. Metadata upserts skip identical rows, and the revision only moves when data really changed. `sync_log` is capped at 500 ordinary rows (gap rows are kept). | Empty cloud pull: a write transaction of about 8 statements plus a full cache flush → 1 small kv write and no flush. A direct poll that only finds known plays still logs, but no longer flushes caches. |
| Early server polls | In cloud mode each pull also asked the Worker to poll Spotify. Now that is skipped when the now-playing poller has seen nothing playing on the account since a minute before the last early poll. The 15-minute cron is unchanged, and it still always asks when Home isn't open. | Fewer Worker requests, Spotify calls and D1 writes while idle. |
| Now playing | While visible, it polls every 15 s instead of 5 s when nothing is playing or playback is paused. | 3× fewer Spotify calls while idle. Playing is still noticed within 15 s. |
| Stats queries | Artist and album rankings, totals and discovery now group plays per track first, from the covering index, then join tracks. Time charts sum per day with integer maths before bucketing. Album pages use the artist index (same matching as before). Concurrent stats share one `data.rev` read. | Totals −78%, top albums −78%, top artists −66%, discovery −65%, listening clock −29%, Wrapped −26%. Album detail ≈160 ms → <1 ms. |
| Import | The local-time cache was per quarter-hour, so nearly every play called `Intl`. It is now per day, falling back to quarter-hours only on days with a clock change. | Import of 300k plays −25%, re-import −33%. |
| Start-up bundle | Stats, Insights, Streams, Settings and the detail pages, plus the Insights engine, load on first visit. | Initial JS 503 kB → 411 kB (gzip 151 → 125 kB). |
| Memory | The UI query cache was unbounded for a session. It is now LRU-capped at 150 results. The cover-art background only touches the root style when the cover changes. | Bounded memory over long sessions. |

Medians of 3 benchmark runs (`npm run bench -w core`, 300k plays). "Top 50 tracks" was not changed: its 24 → 35 ms is run-to-run noise.

## Not changed, on purpose

- Sync server (Worker/D1): it writes about 5 rows per poll, roughly 1–2k a day against a 100k limit. That gain wasn't worth a redeploy, so nothing in `cloud/` changed.
- Database size: a fresh 300k-play import is 111 MB, of which 34 MB is free pages left by the import's staging table. SQLite reuses them on the next import. Shrinking the file needs a VACUUM or schema changes, which carry more risk to real data than they save.
- Glass blur (`backdrop-filter`) is the most expensive style left, but it is a design choice. Turning "Glass" down in Settings removes most of its GPU cost.
- The UI doesn't refresh when a background sync adds plays. It only refreshes after an import, "Sync now" or an edit. This was already the case before these changes. Now that no-op syncs no longer flush caches, emitting a change only when plays were inserted would be cheap. This is left for a follow-up.
