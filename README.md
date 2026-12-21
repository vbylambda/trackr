# Trackr

| Folder | What it is |
|---|---|
| `core/` | The backend: database, importer, stats engine, Spotify sync, and the device side of cloud sync. See `core/README.md`. |
| `cloud/` | The always-on sync server (Cloudflare Worker + D1). It polls Spotify every 15 minutes even when your devices are off and every device syncs from it. See `cloud/README.md` for the 15-minute free setup. |
| `desktop/` | The Tauri 2 desktop app: a frameless window that hosts the UI from `frontend/`. Ctrl+Shift+D opens a backend diagnostics screen. |
| `frontend/` | The UI (React). Also runs on its own as a browser demo with synthetic data: `cd frontend && npm run dev`. |
| `docs/` | The frontend design brief, and `releasing.md`: how updates are published. |

## One-time setup on Windows

1. Node.js 22.13 or newer, from `winget install OpenJS.NodeJS.LTS`.
2. Rust, from `winget install Rustlang.Rustup`.
3. The Microsoft C++ Build Tools with the "Desktop development with C++" workload:
   `winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"`
4. WebView2 ships with Windows 11, so it needs nothing.

## Everyday commands (run from this folder)

```
npm install      # once, and whenever dependencies change
npm test         # backend and release-script tests; the sync server has its own: cd cloud && npm test
npm run dev      # opens the app with live reload
npm run build    # builds the installer: desktop/src-tauri/target/release/bundle/nsis/Trackr_<version>_x64-setup.exe
```

The first `npm run dev` or `npm run build` compiles every Rust dependency, which takes 5 to 10 minutes. Later runs take seconds.

Trackr is installed for your user only (`%LOCALAPPDATA%\Trackr`), with Start menu and desktop shortcuts. To update it, run `npm run install-app`: it builds, upgrades the install in place (your data is kept), deletes the build's own copies of the exe so Start menu search shows only the installed app, and starts Trackr. Close the installed Trackr before `npm run dev`, because only one copy can run at a time. The Spotify Client ID in `desktop/.env.local` is baked in at build time, so rebuild after changing it.

## How syncing works

There are two modes.

- **With the sync server (recommended).** Your own free Cloudflare Worker (`cloud/`) polls Spotify every 15 minutes around the clock and holds the master copy of every play it has seen. Each device keeps its own full database (so stats work offline) and pulls new plays, gaps and shared exports from the server every 5 minutes while it's open, and when you press Sync now. An export imported on any device is uploaded once and imported by every other device. Set it up with `cloud/README.md`, then Settings → Sync and devices.
- **Direct (fallback).** The desktop app polls Spotify itself every 30 minutes, only while it is open. Spotify only keeps your last 50 plays, so time with the app closed can lose plays; those periods show up as sync gaps, and re-importing a fresh export fills them.

Either way, Spotify's Extended Streaming History export is the complete record; the API only fills in plays newer than your latest export.

## Spotify sign-in for direct mode

1. Go to https://developer.spotify.com/dashboard and create an app using a Premium account. Choose "Web API".
2. Add the redirect URI `http://127.0.0.1:43821/callback`, typed exactly like that.
3. Copy `desktop/.env.example` to `desktop/.env.local` and paste in the Client ID.
4. Restart `npm run dev`. The "Sign in to Spotify" button then works.

Your sign-in token is stored in Windows Credential Manager under "trackr", not in a file.

## Where your data lives

`stats.db` sits in the app's data folder (`%APPDATA%\com.trackr.desktop\`), and automatic backups go in its `backups` subfolder. The app keeps the newest 10 and takes them weekly, before every import and before upgrades. Don't put that folder under OneDrive or Dropbox. `core/README.md` → "Storage safety" lists what protects the data and what risks remain.
