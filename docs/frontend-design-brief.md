# Spotify Stats App: Frontend Design Brief

Dec 3, 2026 · Alex

Living version: https://claude.ai/artifact/WMyqegZfPEeYtp8MbLfkTx

## Summary

The app gets four destinations (Home, Top, Stats, Settings) on a dark, glass-accented shell with one user-chosen accent colour. Almost every requested view maps onto an existing `StatsEngine` method. Three things need new work: a live now-playing poller, album history, and a month-of-year breakdown. One global period selector and one plays/minutes toggle drive every screen, so "lots of information" stays navigable without extra chrome.

The desktop app (Tauri 2, Windows 11) comes first. Every layout decision below also has to hold at iPhone width, because the same React build later ships as the phone web app.

**Where data comes from (updated Dec 6, 2026).** Live sync is not tied to the desktop app being open. An always-on sync server (a Cloudflare Worker, `cloud/`) polls Spotify every 15 minutes and holds the only Spotify sign-in. Every device keeps its own full local database and pulls new plays, detected gaps and uploaded exports from the server, so stats still render offline and every device shows the same history. The UI should therefore treat "Spotify connection" as a property of the server, show the server's health (last check, Spotify sign-in, the 6-month re-sign-in date) in Settings, and never imply that closing the app stops recording. Direct mode (the app polls Spotify itself while open) remains as a fallback when no server is set up.

## Look and feel

Dark by default, near-black neutrals, glass used only on surfaces that float, and a single accent colour that is the only saturated hue in the chrome.

**Surfaces.** Three elevation levels, each a slightly lighter neutral: app background (about #0B0B0D), cards (about #141417), raised elements and popovers (about #1C1C20). Cards get a 1 px hairline border at roughly 6% white instead of drop shadows, which read poorly on dark backgrounds.

**Glass.** On Windows 11 the window background uses native Mica through Tauri, so the desktop wallpaper tints the shell. Inside the window, `backdrop-filter: blur()` acrylic goes only on things that sit over content: the sidebar or tab bar, the sticky period selector, the now-playing card, tooltips and modals. Cards that hold charts stay opaque, because text and thin chart lines over a blurred, shifting background lose contrast.

**Accent colour.** One token, `--accent`, drives active tabs, the toggle, focused controls, chart primary series, rank numbers and progress bars. Settings offers about eight presets plus a hex field. From that one hex the app derives:

- a hover/pressed tint and a 12–16% alpha fill for selected rows and chart areas;
- a text-on-accent colour (black or white, whichever passes WCAG AA);
- a 5–7 step ramp for heatmaps and the listening clock, interpolated in OKLCH so it stays even;
- a contrast guard: if the chosen hex is below 3:1 against the card background, the app lightens it for text and thin lines and says so in Settings.

Optionally, an "Album art" accent mode picks the accent from the now-playing cover. It is off by default because it breaks the "one consistent colour" request.

**Typography.** One variable sans (Inter or Segoe UI Variable on Windows) with tabular figures for every number, so ranked lists and counters don't jitter. Big numbers are large and light (about 40–56 px, weight 300–400); labels are small, uppercase or muted. This contrast in size is what lets a screen carry a lot of numbers while still looking minimal.

**Imagery.** Square artwork with 6–8 px radius for tracks and albums, circles for artists. Missing art gets a generated placeholder (initials on an accent-tinted gradient), since enrichment of a large history takes hours and many items will have no image at first.

**Motion.** 150–250 ms ease-out for hovers, tab changes and period changes; numbers count up when they change; charts morph between periods rather than redraw. Everything respects "reduce motion" in Windows and iOS.

**Detail checklist.** Consistent 4 px spacing grid; skeleton loaders shaped like the final content; hover tooltips on every chart point with exact plays and minutes; thousands separators and locale-aware dates; truncation with a full-name tooltip; keyboard focus rings in the accent colour.

## Navigation and global controls

Four destinations, one period selector and one plays/minutes toggle; both controls live in a sticky glass header and are shared across Top and Stats.

**Destinations.** Home, Top, Stats, Settings. Desktop: a narrow left sidebar (icons plus labels, collapsible to icons only). Phone: a bottom tab bar with the same four items. Artist, track and album detail pages open from any row and push onto the current tab with a back button, rather than being a fifth tab.

**Period selector.** A segmented control with presets plus a custom range:

| Preset | Range sent to the engine | Notes |
| --- | --- | --- |
| 4 weeks | today minus 27 days to today | Matches Home |
| 6 months | today minus 6 months to today | |
| 1 year | today minus 12 months to today | |
| This year / a chosen year | 1 Jan to 31 Dec, picked from `years()` | Doubles as the entry point for a Wrapped view later |
| All time | no bounds | Slowest queries; needs skeletons (see Loading) |
| Custom | date-range picker, local dates | |

The selected period is remembered per tab and stored in the URL, so a link or a back button restores it. The engine already takes `{from, to}` as local `YYYY-MM-DD` dates with `to` inclusive, so presets are pure frontend.

**Plays/minutes toggle.** A two-option segmented control labelled "Streams" and "Minutes". It maps directly to the engine's `RankBy` (`plays` or `minutes`). It changes the sort on Top and the primary measure on Stats charts; the other measure is always shown as a secondary number, so switching never hides data.

**Comparison.** Where a ranked list or total is shown for a preset period, the app also queries the previous equal-length period and shows a rank-change arrow or a +/- percentage. This is two engine calls, not new backend work.

## Home

Above the fold, always fixed to the last 4 weeks: now playing, minutes streamed, top 5 artists and top 5 tracks. Home does not use the global period selector, so it always answers "what am I into right now".

**Desktop layout (about 1280 px wide).** Row 1: a wide now-playing card (about two-thirds) and a minutes card (one-third). Row 2: Top 5 artists and Top 5 tracks side by side, each with a "See all" link into Top with 4 weeks preselected.

**Below the fold (scroll).** Recent plays feed (last 20, live-updating), current and longest streak, and a small 4-week daily bar chart. Each module can be hidden or reordered in Settings.

| Module | Content | Engine source | Status |
| --- | --- | --- | --- |
| Now playing | Cover art, track, artist, progress bar, "paused" state, played-this-month count for the track | `SpotifyClient.currentlyPlaying()` plus `trackDetail()` | Client call exists; no poller or UI event yet (see Data gaps) |
| Minutes, 4 weeks | Big number, change vs previous 4 weeks, sparkline by day, streams as secondary figure | `totals(range)`, `timeline(range, "day")` | Ready |
| Top 5 artists | Rank, circular image, name, streams and minutes, rank-change arrow | `topArtists(range, by, 5)` | Ready; images only after enrichment |
| Top 5 tracks | Rank, cover, title, artist, streams and minutes, rank-change arrow | `topTracks(range, by, 5)` | Ready |
| Recent plays | Cover, title, artist, relative time; "estimated" badge on API plays | `recentPlays(20)` | Ready |
| Streaks | Current and longest streak with dates | `streaks()` | Ready |

**Now-playing states.** Playing, paused, nothing playing (show the last play from `recentPlays(1)` with "Last played 2 h ago"), not signed in to Spotify (a muted card with a "Connect Spotify" button), and offline. The card is the one place a larger glass treatment and a soft blurred-cover backdrop are appropriate.

**Ranking on Home.** Top 5 lists follow the global plays/minutes toggle preference, but Home shows a small inline toggle too, since it has no header selector.

## Top (artists, tracks, albums)

One page with three sub-tabs (Artists, Tracks, Albums), driven by the global period selector and the Streams/Minutes toggle, showing a ranked, paged list.

**Row anatomy.** Rank (accent colour for 1–3), image, name and secondary line (artist for tracks and albums, track count for artists), then right-aligned streams and minutes with the active measure emphasised. A thin bar behind each row shows its share of the #1 value, which gives the list a visual shape without adding a chart. A rank-change marker (up, down, new) compares against the previous equal period.

**Views.** List view by default; an optional grid view (large artwork, rank overlay) for the top 50. A podium treatment for the top 3 is available as a Settings option, not the default, to keep the page calm.

**Paging.** 50 rows per page with infinite scroll. The engine takes `limit` and `offset`, so this needs no new backend work.

**Detail pages.** Clicking a row opens a detail page with the same period selector:

| Detail | Shows | Engine source | Status |
| --- | --- | --- | --- |
| Artist | Header image, genres, streams, minutes, track count, first and last listen, top 20 tracks, history chart | `artistDetail()`, `artistHistory()` | Ready; genres and images need enrichment |
| Track | Cover, album, duration, streams, minutes, first and last listen, skip rate, history chart | `trackDetail()`, `trackHistory()` | Ready |
| Album | Cover, streams, minutes, tracks on the album ranked, history chart | None | Missing: no `albumDetail()` or `albumHistory()` (see Data gaps) |

**Search.** A search field in the header (Ctrl+K on desktop) jumps straight to a detail page, using the engine's `search()`.

## Stats

A dashboard for the selected period: a row of headline numbers, then charts, with the Streams/Minutes toggle choosing each chart's primary measure.

**Headline tiles (one row of six on desktop, a 2×3 grid on phone).** Streams, minutes (shown as hours above 6,000 minutes, with exact minutes in the tooltip), distinct artists, distinct tracks, distinct albums, and average per day (minutes and streams).

**Charts, in page order.**

| Chart | Form | Engine source | Status |
| --- | --- | --- | --- |
| Over time | Area/line, with a Cumulative / Per-period switch; bucket size picked automatically (day up to 3 months, week up to 1 year, month beyond) and overridable | `timeline(range, granularity)`; cumulative is a running sum in the UI | Ready |
| Listening clock | 24-segment radial chart (D3), accent ramp by volume, peak hour labelled | `listeningClock(range)` | Ready |
| Day of week | 7 bars, Monday first, average per weekday rather than raw totals | `weekdayHourGrid(range)` summed per weekday, divided by occurrences of that weekday in the range | Ready (UI-side aggregation) |
| Weekday × hour heatmap | 7×24 grid | `weekdayHourGrid(range)` | Ready |
| By month | Bars per calendar month in the range; shown when the range spans 2 months or more | `timeline(range, "month")` | Ready |
| Month-of-year profile | 12 bars (all Januaries together, etc.); shown for All time | None | Missing (see Data gaps) |
| By year | Bars per year; shown when the range spans 2 years or more | `timeline(range, "year")` | Ready |
| Calendar heatmap | GitHub-style day grid; one year at a time | `calendar(range)` | Ready |

"Where appropriate" is applied by hiding a chart when its bucket count would be 1 (for example By year on a 4-week range), rather than showing a single bar.

**Average per day.** Divided by calendar days in the range, not active days, so a week off lowers the average. For All time, the range runs from the first play to today. Active days are shown beside it as "listened on 312 of 365 days". This is a judgement call and is listed in Open questions.

**Secondary row (optional, can be hidden).** Streaks, new artists and tracks discovered (`discoveryCounts`), skip rate (export plays only), platform breakdown and shuffle share. All are ready in the engine; they were not in your list, so they sit at the bottom and are off-by-default candidates.

## Settings

Settings is a full page with grouped sections and a search box, every change applies live with no Save button, and each section has "Reset to default".

| Group | Controls | Backed by |
| --- | --- | --- |
| Appearance | Accent: presets, hex field, eyedropper, optional album-art mode; glass intensity (Off / Subtle / Full); background (Mica / solid / blurred cover art); density (Comfortable / Compact); corner radius; font size; reduce motion; number format (1,234 vs 1 234; minutes vs hours) | Frontend only |
| Layout | Show, hide and reorder Home modules; choose Home's period (default 4 weeks) and list length (5 or 10); show, hide and reorder Stats charts; default tab on launch; default ranking (Streams or Minutes); list or grid on Top; podium on or off | Frontend only |
| What counts as a stream | Minimum play length (default 30 s, slider 0–60 s); include API plays with estimated length; include private-session plays | Engine `StatsSettings` (all three exist) |
| Time | Time zone (re-runs `recomputeLocalTimes`); week starts Monday or Sunday; 12 or 24 hour clock | Time zone exists; week start is new (see Data gaps) |
| Data | Import export folder, import history, sync gaps list with "re-import to fill", enrichment progress ("8,214 of 20,031 tracks have artwork") with pause, database backup and restore | Importer, `listSyncGaps()`, enrichment queue; backup is phase 3 |
| Sync server | Server URL and API token (connect / disconnect this device); server health: Spotify connected or not, last check and last success, plays recorded, a warning two weeks before Spotify's 6-month sign-in expiry with a "Renew Spotify sign-in" button | `CloudClient.status()`, `connectCloud()` in the desktop backend; built Dec 6 (basic version in Settings) |
| Spotify | Connect or disconnect (opens the server's Spotify sign-in when a server is connected), last sync time, sync now, poll interval (direct mode only), now-playing refresh rate | Auth, sync and cloud modules |
| System (desktop) | Start with Windows, minimise to tray, close to tray | Tauri plugins, phase 3 |

**Fine-tuning without clutter.** Each group shows its five most-used controls; the rest sit under an "Advanced" disclosure. Changes to stream-counting settings show a short note that every number in the app will change, since that is the setting most likely to cause confusion.

## Responsive, loading and empty states

One React layout with three breakpoints; the phone layout is designed now, not retrofitted, because it is the harder constraint.

| Width | Navigation | Grid | Notes |
| --- | --- | --- | --- |
| 1100 px and up (desktop window) | Left sidebar | 12 columns; Home row 1 at 8 + 4, Top 5 lists side by side | Minimum window size about 900 × 600 |
| 700–1099 px | Collapsed icon sidebar | 8 columns; lists side by side, charts full width | Narrow desktop window, iPad |
| Under 700 px (iPhone) | Bottom tab bar, safe-area padding | 1 column; Home order: now playing, minutes, top 5 artists, top 5 tracks | Period selector becomes a horizontally scrolling chip row; detail pages are full-screen |

**Touch.** Every hit target is at least 44 px on phone. Chart tooltips open on tap and stay until the next tap, since there is no hover. The listening clock and heatmaps get a tap-to-inspect readout below them instead of floating tooltips.

**Glass on the phone.** Mica does not exist on iOS or in Safari. The phone uses CSS `backdrop-filter` on the tab bar, header and now-playing card only, over a dark solid background; this matches iOS's own look and costs little GPU. The Settings glass-intensity option also covers this.

**Loading.** Every card has a skeleton in its final shape. Queries for 4 weeks return in under 20 ms, so no spinner shows. All-time totals take about 450 ms and all-time top artists or albums about 120–170 ms on 300k plays (README bench), so All time shows skeletons, keeps the previous numbers dimmed while loading, and caches all-time totals after each import or sync. Charts animate from old to new values rather than blanking.

**Empty and partial data.** First launch with no data shows a single "Import your Spotify history" screen with the steps to request the extended export. Missing artwork uses generated placeholders. Plays from the API carry an "estimated" marker where minutes are shown. Sync gaps appear as a hatched band on the over-time chart with a "re-import to fill" link. With the sync server running, gaps should only appear if the server was down or signed out, or you got through more than 50 tracks in 15 minutes.

## Data gaps

Five items need backend work before the UI can show them; the rest are display limits worth designing around.

| Gap | Affects | What is missing | Proposed fix | Size |
| --- | --- | --- | --- | --- |
| Now playing | Home | `currentlyPlaying()` exists on the client, but nothing polls it or pushes updates to the UI, and it is never stored | A separate lightweight poller (every 5–10 s while the window is visible, 60 s when hidden or in tray) emitting an event the UI subscribes to | Small |
| Now playing on the phone | Home | ~~Only one holder of the refresh token~~ Resolved Dec 6: the server holds the refresh token and hands devices short-lived access tokens (`GET /v1/spotify/token`, `CloudTokenSource` in core), so the phone calls `currently-playing` directly. Each device's polling still counts against the one Spotify developer quota | None needed | Done |
| Album detail and history | Top → album page | No `albumDetail()` or `albumHistory()`; only artist and track versions exist | Add both, mirroring the artist and track queries grouped by album name and artist | Small |
| Month-of-year profile | Stats, All time | `timeline` buckets by calendar month (2024-01, 2025-01), not by month of year | Add a `monthOfYear(range)` query, or sum `timeline("month")` by month in the UI | Trivial |
| Week start setting | Stats over-time chart | Weekly buckets are hard-coded to start on Monday | Make it a parameter; day-of-week charts can already be reordered in the UI | Trivial |

**Display limits to design around (no fix planned):**

- **Estimated minutes.** API plays have `ms_played` estimated as the track length, or the time since the previous play ended if that is shorter (`core/src/spotify/live-minutes.ts`), so minutes since the last export are still slightly high. Mark them, and let Settings exclude them.
- **Featured artists.** Artists are grouped by name, so two artists with the same name merge. Once Spotify's track details are in, a play also counts for each featured artist (`core/src/stats/credits.ts`), and an artist's page can show the featured part on its own.
- **Artwork arrives slowly.** Enrichment is one API call per item, about 3 hours for 20k tracks, most-played first. Top lists fill in quickly; long tails stay on placeholders for a while.
- **Skip rate.** Export plays only; the API carries no skip data.
- **Rank-change arrows** need two queries per list. That is cheap for presets but doubles the cost on All time, where there is no previous period, so arrows are hidden there.

## Conflicts and proposed resolutions

Five pairs of requests pull against each other; each has a resolution below rather than a compromise that half-satisfies both.

| Tension | Why it conflicts | Resolution |
| --- | --- | --- |
| "Sleek and minimal" vs "lots of information" | Minimal usually means fewer elements; you asked for dense stats on every page | Minimal applies to chrome, not data: no decorative gradients, borders or icons that carry no meaning, one accent colour, one type family. Density comes from big-number/small-label hierarchy, tables with tabular figures, and progressive disclosure (tooltips, detail pages, "Advanced" in Settings) |
| Acrylic or liquid glass vs readability | Blur behind text and thin chart lines reduces contrast, and varies with whatever is behind the window | Glass only on floating layers (navigation, header, now-playing card, popovers); data cards stay opaque. A glass-intensity setting includes Off |
| Native Mica vs the phone web app | Mica is a Windows compositor effect; Safari has nothing equivalent, and `backdrop-filter` is costly on long scrolling pages on older iPhones | Desktop uses Mica for the window background; phone uses a solid dark background plus CSS blur on the tab bar and header only. The design must look finished with glass Off, so it doesn't depend on it |
| One consistent accent vs charts that need several colours | A single hue can't distinguish many series, and a user-picked colour may be too dark or too close to grey | Charts mostly show one series at a time, coloured with the accent; heatmaps use a lightness ramp of the accent. Where several categories must be told apart (platform breakdown), use the accent plus neutral greys, labelled directly. A contrast guard adjusts accents that fail 3:1 |
| "Lots of fine-tuning control" vs a settings page that stays usable | Each option doubles the states to design and test | Group settings, show the common five per group, hide the rest under Advanced, and give every group a reset. Layout changes are toggles and drag-to-reorder of fixed modules, not free-form widget placement |

"Liquid glass" here means the general translucent look, not a copy of Apple's iOS 26 material, which has no web equivalent and would cost a lot to fake convincingly.

## Open questions

The brief uses the defaults below; each can change without reworking the layout.

- [ ] **Date ranges.** Defaulted to presets (4 weeks, 6 months, 1 year, a chosen year, all time) plus a custom range. Do you want rolling periods (last 6 months) or calendar periods (this month, this year), or both?
- [ ] **Reference apps.** Is there anything in stats.fm, last.fm, Spotify Wrapped or elsewhere you want copied or avoided? Without one, the brief leans on stats.fm's list density and Windows 11's materials.
- [ ] **Average per day.** Calendar days (default) or only days you listened?
- [ ] **Top lists on Home.** Top 5 as asked, or a setting for 5 or 10? The brief includes the setting.
- [ ] **Album detail page.** Worth adding the two album queries now, or are album rankings enough for the first version?
- [ ] **Extras not in your list.** Streaks, discoveries, skip rate, platforms and a yearly Wrapped are ready in the engine. Should they appear as an optional bottom section on Stats (default) or a separate tab later?
- [ ] **Accent from album art.** Keep it as an off-by-default option, or drop it to keep one consistent colour?
