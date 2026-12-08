# Frontend review against Alex's design goals

I built this and I'm scoring my own work, so read the scores with that bias in mind. Every check was done in the browser demo with synthetic data. Nothing has run inside the Tauri app, on an iPhone, or on a real export.

## Scores by pass

| Pass | Score | What changed |
|---|---|---|
| First working build | 7.4 | Every page and chart in the brief worked, but there were visible rough edges |
| 1 | 8.0 | Partial last bucket drawn dashed, so "this week" no longer looks like a crash. Search box focus bug fixed. Rank-change "–" noise removed. Share bars changed to thin underlines. Now-playing art matches the library. Clearer "played N× this month". Home gaps fixed. |
| 2 | 8.4 | The ambient glow behind the glass never rendered, because the body background painted over it. With that fixed, the sidebar and header now read as glass. Contrast ramp darkened at the low end. |
| 3 | 8.5 | Day-of-week card balanced against the clock. Phone calendar opens on recent weeks. By-year and month-of-year are hidden when they would repeat By month. |

That stops at the cap of three passes, at 8.5, which is not above the 8.5 target.

## Against each goal

| Goal | Score | Notes |
|---|---|---|
| Dark, with glass/acrylic accents | 8 | Glass is on the sidebar, header, now-playing card, popovers and search, with Off/Subtle/Full. Native Mica is not wired: it needs the Tauri window effect in desktop/. |
| One changeable accent (presets + hex) | 9.5 | 8 presets, hex field and colour picker. Tints, text-on-accent, an OKLCH heatmap ramp and a contrast guard are all derived from the one hex. Optional album-art mode. |
| Sleek, minimal but information-dense | 8.5 | Big light numbers, small labels, tabular figures, tooltips and readouts on every chart. The Stats page is long, and charts can be hidden or reordered. |
| Home (now playing, minutes, top 5s, 4 weeks) | 9 | All above the fold at 1280 px, plus recent plays, streaks and a daily chart. |
| Top (lists, periods, streams/minutes) | 9 | Artists, tracks and albums. Rank change vs the previous period, list/grid view, optional podium, infinite scroll. |
| Stats (totals, clock, averages, cumulative, weekday/month/year) | 9 | All of it, plus the weekday×hour heatmap, calendar, devices, skips and discoveries. |
| Detailed settings | 9 | 7 groups, search, Advanced sections, reset per group, live apply, a warning on stream-counting settings. |
| Phone layout | 7.5 | Bottom tab bar, chip-row periods, 44 px targets. Checked only in a 390 px headless browser. The calendar and heatmap are cramped. |

## Remaining weaknesses, most important first

1. ~~It isn't wired into the desktop app yet.~~ Done: the desktop app shows this UI.
2. ~~Mica needs Tauri window config.~~ Done.
3. It's unproven on real data, where artwork, long names and 300k plays may expose issues.
4. The weekday×hour heatmap and calendar are dense on a phone.
5. ~~"Replay" is a placeholder name.~~ The app is now called Trackr.
6. There's no Wrapped view yet, though the engine already supports one.
