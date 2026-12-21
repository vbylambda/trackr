# Releasing Trackr

Merging to `main` publishes the web app and the Windows update, but only after every test passes on that commit (`.github/workflows/release.yml`). The sync server is updated by hand, from the laptop: see "Updating the live server" in `cloud/README.md`.

## What happens on a merge to main

1. All tests run. If one fails, nothing is published and everyone stays on the previous version.
2. The web app is deployed.
3. If desktop code changed, the Windows installer is built, signed and uploaded as a **draft**, which installed apps can't see.
4. The draft is checked as an installed app would check it (version, download address, signature against the built-in key), then installed and started on a Windows machine.
5. Only then is it made public.

If step 3 or 4 fails, fix the cause and merge, or use "Re-run failed jobs". The leftover draft is replaced automatically.

Pull requests run the same tests and also build, install and start the Windows app, so a build failure shows up before merging. macOS builds don't exist, and the check that the app starts doesn't click through it.

## Version numbers

The version in `desktop/src-tauri/tauri.conf.json` is the starting point. 3.0.0 is released as 3.0.0; later releases become 3.0.1, 3.0.2 and so on by themselves. To start a new series: `npm run set-version 3.1.0`.

## A big release

Collect the work on a `release/x.y` branch (tests run there too, nothing is published), then merge that branch to `main` once:

1. Merge everything into `release/x.y` and wait for its tests.
2. Merge it to `main`. The web app and Windows update publish when the tests pass.
3. If anything under `cloud/` or `core/src/spotify` changed, run `npm run release` in `cloud` on the laptop once the tests on `main` have passed. Until then the apps treat server features they don't find as unavailable.

## A bad release got out

Installed apps never go backwards, so the way back is forwards: revert the merge on `main`, and the old code goes out under the next version number. The app's own database is backed up before upgrades (see `core/README.md`).
