// End-to-end test of the web app against a LOCAL sync server (wrangler dev,
// local D1, test secrets). Never touches the real server or real data.
//
//   node test-browser/e2e.mjs [--executable /path/to/chrome]
//
// 1. Starts the Worker locally and the Vite dev server (proxying /v1 to it).
// 2. Uploads a synthetic export to the local server from Node, as the
//    desktop app would.
// 3. Makes a pairing code, opens the web app with the QR-code link, pairs,
//    and waits for the first sync to import the export.
// 4. Checks totals match a direct import, reloads, checks the device stays
//    connected, revokes it and checks the server refuses it.
import { spawn } from "node:child_process";
import { writeFileSync, rmSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { chromium } from "playwright";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const root = fileURLToPath(new URL("..", import.meta.url));
const cloudDir = fileURLToPath(new URL("../../cloud", import.meta.url));
const API_TOKEN = "e2e-master-token-" + Math.random().toString(36).slice(2);
const WPORT = 8799, VPORT = 5198;

if (existsSync(`${cloudDir}/.dev.vars`)) throw new Error("cloud/.dev.vars exists; refusing to overwrite it.");
writeFileSync(`${cloudDir}/.dev.vars`, `API_TOKEN=${API_TOKEN}\nTOKEN_KEY=e2e-token-key\n`);
const persist = `/tmp/trackr-e2e-${process.pid}`;
const sh = (cmd, args) => new Promise((res, rej) => { const p = spawn(cmd, args, { cwd: cloudDir, stdio: "inherit" }); p.on("exit", (c) => (c ? rej(new Error(`${cmd} ${args.join(" ")} → ${c}`)) : res())); });
let wrangler, server, browser, failed = false;
try {
  await sh("npx", ["wrangler", "d1", "migrations", "apply", "trackr-sync", "--local", "--persist-to", persist]);
  wrangler = spawn("npx", ["wrangler", "dev", "--port", String(WPORT), "--persist-to", persist, "--var", "ALLOWED_ORIGINS:"], { cwd: cloudDir, stdio: ["ignore", "pipe", "pipe"], detached: true });
  for (let i = 0; ; i++) {
    try { if ((await fetch(`http://127.0.0.1:${WPORT}/health`)).ok) break; } catch {}
    if (i > 120) throw new Error("wrangler dev did not start");
    await new Promise((r) => setTimeout(r, 500));
  }

  server = await createServer({ root, configFile: `${root}/vite.config.ts`, logLevel: "error",
    server: { port: VPORT, strictPort: true, proxy: { "/v1": `http://127.0.0.1:${WPORT}` } } });
  await server.listen();
  const BASE = `http://localhost:${VPORT}`;

  // Upload a synthetic export through the real client code, as the desktop app does.
  const core = await server.ssrLoadModule("/../core/src/cloud/sync.ts");
  const { CloudClient } = await server.ssrLoadModule("/../core/src/cloud/client.ts");
  const synth = await server.ssrLoadModule("/src/data/synth.ts");
  const rows = synth.generateHistory(synth.buildLibrary(), Date.UTC(2026, 10, 30), 200);
  rows.forEach((r, i) => { if (i % 3 === 0) r.ip_addr = "203.0.113.7"; });
  const files = [{ name: "Streaming_History_Audio_2026_0.json", text: JSON.stringify(rows) }];
  const master = new CloudClient({ url: `http://127.0.0.1:${WPORT}`, apiToken: API_TOKEN });
  const up = await core.uploadExportFiles(master, files);
  console.log("uploaded", up);
  const part = await master.getExportPart((await master.changes({ plays: 0, gaps: 0, exports: 0 }, 1)).exports[0].sha256, 0);
  const text = new TextDecoder().decode(await core.gunzip(Uint8Array.from(atob(part), (c) => c.charCodeAt(0))));
  const ipOnServer = text.includes("ip_addr");

  const { code } = await master.createPairingCode();
  const exe = arg("executable", process.env.CHROME_PATH);
  browser = await chromium.launch(exe ? { executablePath: exe } : {});
  const page = await browser.newPage();
  const errors = [];
  // 409s are now playing asking for a Spotify token: the local server is never signed in to Spotify.
  page.on("console", (m) => m.type() === "error" && !/favicon|404|409 \(Conflict\)/.test(m.text()) && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${BASE}/index.html#pair=${encodeURIComponent(code)}&server=${encodeURIComponent(BASE)}`);
  await page.waitForSelector("#code");
  // A cold Vite start can reload the page once (dependency optimisation),
  // after the hash was already read and cleared; fill the code in that case.
  // Never let the test fall back to the default (real) server.
  if ((await page.inputValue("#srv")) !== BASE) await page.fill("#srv", BASE);
  if (!(await page.inputValue("#code"))) await page.fill("#code", code);
  await page.getByRole("button", { name: "Connect" }).click();
  // First sync, then the page reloads into the app.
  await page.waitForFunction(() => window.__trackr && document.querySelector(".app"), null, { timeout: 180_000 });
  await page.waitForFunction(async () => (await window.__trackr.worker.hasData()) === true, null, { timeout: 180_000 });
  const webTotals = await page.evaluate(() => window.__trackr.source.stats.totals({}));
  const conn = await page.evaluate(() => window.__trackr.worker.connection());

  // Reference: the same export imported directly (sql.js in Node is not needed; compare plays count of rows ≥ 30 s).
  const expected = rows.filter((r) => r.ms_played >= 30_000 && (r.spotify_track_uri || r.master_metadata_track_name)).length;

  await page.reload();
  await page.waitForFunction(() => window.__trackr && document.querySelector(".app"), null, { timeout: 60_000 });
  const stillConnected = await page.evaluate(() => window.__trackr.worker.connection());

  // Second device: a stream deleted and a setting changed on the first must reach it.
  const page2 = await (await browser.newContext()).newPage();
  page2.on("pageerror", (e) => errors.push(String(e)));
  const { code: code2 } = await master.createPairingCode();
  await page2.goto(`${BASE}/index.html`);
  await page2.waitForSelector("#code");
  await page2.fill("#srv", BASE);
  await page2.fill("#code", code2);
  await page2.getByRole("button", { name: "Connect" }).click();
  await page2.waitForFunction(() => window.__trackr && document.querySelector(".app") && window.__settings, null, { timeout: 180_000 });
  await page2.waitForFunction(async () => (await window.__trackr.worker.hasData()) === true, null, { timeout: 180_000 });

  const [{ play_id: victim }] = await page.evaluate(() => window.__trackr.worker.query("SELECT play_id FROM plays ORDER BY ts DESC LIMIT 1"));
  await page.evaluate((id) => window.__trackr.source.edits.deletePlays([id]), victim);
  // Bulk edits: more records than one upload (100) holds, so several rounds.
  const bulkIds = (await page.evaluate(() => window.__trackr.worker.query("SELECT play_id FROM plays ORDER BY ts DESC LIMIT 600 OFFSET 1"))).map((r) => r.play_id);
  const bulk = await page.evaluate(async (ids) => {
    const e = window.__trackr.source.edits;
    const del = await e.deletePlays(ids.slice(0, 250));
    const shift = await e.editPlays(ids.slice(250, 450), { shiftMs: 3_600_000 + 17 });
    const full = await e.editPlays(ids.slice(450, 600), { fullLength: true });
    return { deleted: del.deleted, shifted: shift.edited, shiftSkipped: shift.skipped, full: full.edited };
  }, bulkIds);
  const BULK_DELETED = 250;
  // A merge (two artists into one) travels the same way as stream edits.
  const artistsBefore = await page2.evaluate(() => window.__trackr.source.stats.topArtists({}, "plays", 5000).then((a) => a.length));
  const [keepA, dropA] = await page.evaluate(() => window.__trackr.source.stats.topArtists({}, "plays", 2).then((a) => a.map((x) => x.name)));
  await page.evaluate(([k, d]) => window.__trackr.source.edits.merge({ kind: "artist", name: k }, [{ kind: "artist", name: d }]), [keepA, dropA]);
  await page.evaluate(() => window.__settings.patch({ notableArtist: 77, accent: "#3b82f6", fontScale: 120 }));
  await page.waitForTimeout(2500); // settings are sent after a 1.5 s pause
  await page.evaluate(() => window.__trackr.syncNow());
  await page2.evaluate(() => window.__trackr.syncNow());
  const editSynced = await page2.waitForFunction(async (n) => (await window.__trackr.source.stats.totals({})).plays === n - 1, webTotals.plays - BULK_DELETED, { timeout: 30_000 }).then(() => true, () => false);
  // Every bulk change landed identically: same plays, times and lengths on both devices.
  const fp = (pg) => pg.evaluate(() => window.__trackr.worker.query("SELECT COUNT(*) AS n, SUM(ts % 1000003) AS t, SUM(ts_local % 1000003) AS l, SUM(ms_played) AS m, COUNT(DISTINCT track_key) AS k FROM plays").then((r) => JSON.stringify(r[0])));
  const bulkSynced = editSynced && (await fp(page)) === (await fp(page2));
  const mergeSynced = await page2.waitForFunction(async (n) => (await window.__trackr.source.stats.topArtists({}, "plays", 5000)).length === n - 1, artistsBefore, { timeout: 30_000 }).then(() => true, () => false);
  // Settings are pulled at start and when the app comes back to the front: reload to force it.
  await page2.reload();
  await page2.waitForFunction(() => window.__settings, null, { timeout: 60_000 });
  const settingsSynced = await page2.waitForFunction(() => window.__settings.get().notableArtist === 77 && window.__settings.get().accent === "#3b82f6", null, { timeout: 15_000 }).then(() => true, () => false);
  const deviceOnlyKept = await page2.evaluate(() => window.__settings.get().fontScale !== 120);

  // Backup and restore: a downloaded copy restores into the same browser intact.
  const restoreOk = await page2.evaluate(async () => {
    const before = (await window.__trackr.source.stats.totals({})).plays;
    const bytes = await window.__trackr.worker.exportDatabase();
    const bad = await window.__trackr.worker.restoreDatabase(new Uint8Array([1, 2, 3])).then(() => "accepted", (e) => e.message);
    await window.__trackr.worker.restoreDatabase(bytes);
    return { before, bad };
  });
  await page2.reload();
  await page2.waitForFunction(() => window.__trackr && document.querySelector(".app"), null, { timeout: 60_000 });
  const afterRestore = await page2.evaluate(() => window.__trackr.source.stats.totals({}).then((t) => t.plays));
  const restored = restoreOk.bad !== "accepted" && afterRestore === restoreOk.before;

  const devices = await master.listDevices();
  await master.revokeDevice(conn.deviceId);
  const afterRevoke = await page.evaluate(async () => { try { await window.__trackr.worker.cloudStatus(); return "ok"; } catch (e) { return String(e.message); } });

  const result = {
    ipStrippedOnServer: !ipOnServer,
    paired: !!conn?.paired,
    webPlays: webTotals.plays,
    expectedPlays: expected,
    stillConnectedAfterReload: !!stillConnected,
    deviceListed: devices.devices.some((d) => d.id === conn.deviceId),
    refusedAfterRevoke: /revoked|wrong|Missing/i.test(afterRevoke),
    editSyncedToSecondDevice: editSynced,
    bulk,
    bulkEditsIdenticalOnSecondDevice: bulkSynced,
    mergeSyncedToSecondDevice: mergeSynced,
    settingsSyncedToSecondDevice: settingsSynced,
    deviceOnlySettingStayedLocal: deviceOnlyKept,
    restoreRoundTrip: restored,
    pageErrors: errors,
  };
  console.log(JSON.stringify(result, null, 2));
  failed = !(result.ipStrippedOnServer && result.paired && result.webPlays === expected && result.stillConnectedAfterReload && result.deviceListed && result.refusedAfterRevoke && editSynced && bulkSynced && mergeSynced && settingsSynced && deviceOnlyKept && restored && errors.length === 0);
} catch (e) {
  console.error(e);
  failed = true;
} finally {
  await browser?.close();
  await server?.close();
  if (wrangler) try { process.kill(-wrangler.pid, "SIGTERM"); } catch {}
  rmSync(`${cloudDir}/.dev.vars`, { force: true });
  rmSync(persist, { recursive: true, force: true });
}
console.log(failed ? "FAILED" : "PASSED");
process.exit(failed ? 1 : 0);
