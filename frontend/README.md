# stats-app-frontend

The UI for the Spotify stats app: React 19 + TypeScript + Vite. One build serves
the Tauri desktop app and, later, the iPhone web app.

``
cd frontend
npm install
npm run dev        # browser demo at http://localhost:5173
npm run build      # static build in dist/
npm run typecheck
``

The browser demo needs no Spotify data. It runs the **real** core migrations,
importer and stats engine on sql.js (SQLite in WebAssembly), fed about 3 years
of synthetic export rows. All names and artwork are generated. A fake player
drives "Now playing" and writes an API-style play each time a track ends, so
the live-update path is exercised. Settings → Library → "Add play" does the same on demand.

## Layout

| Path | What it is |
|---|---|
| `src/App.tsx` | The whole UI: `<App source={…} persistence={…} />` |
| `src/data/types.ts` | `DataSource` / `StatsApi`, the only interface screens use |
| `src/data/engine-source.ts` | `StatsApi` over core's `StatsEngine` |
| `src/data/demo.ts`, `synth.ts`, `sqljs-adapter.ts` | Browser demo |
| `src/data/tauri-source.ts` | Desktop wiring over `desktop/src/backend.ts` (see the comment at its top) |
| `src/state/` | Settings (accent maths, persistence), data/query cache, hash router |
| `src/charts/kit.tsx` | The shared chart kit: y ticks, gridlines, bar shapes, area wash, crosshair, hover dots, x labels, colour keys. Every chart draws through it, so change the look here |
| `src/charts/charts.tsx` | Hand-written SVG charts: time series, bars, radial clock, weekday×hour, calendar, sparkline |
| `src/charts/insight-charts.tsx` | Categorical-colour charts: coloured bars, multi-line, stacked area, log-log scatter, canvas scatter of every stream, bar chart race |
| `src/pages/` | Home, Top, Stats, Insights (Records/Habits/Months/Charts/Race), Streams (edit/delete with undo), Artist/Track/Album detail, Settings, Onboarding |

Core is imported by relative path (`@core/...` → `../core/src`), never through
`core/src/index.ts`, which pulls in Tauri modules.

## Desktop wiring

`desktop/src/main.tsx` renders this UI with `createTauriSource` over
`desktop/src/backend.ts` and adds the `tauri` class to `<html>`, which turns
on the native Mica background. The window is frameless; `desktop/src/TitleBar.tsx`
draws the title bar. Ctrl+Shift+D switches to the backend diagnostics screen.

## Not verified

- Never run on a real iPhone or against a real export.
- Checked inside Tauri/WebView2 on Windows 11 (Dec 6, 2026) with an empty database only.