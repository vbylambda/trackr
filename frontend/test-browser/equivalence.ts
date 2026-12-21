/**
 * Browser test for the web app's storage layer (Phase 1).
 *
 * The same synthetic export is imported twice: into sql.js (in memory, the
 * engine the demo already runs on) and into the real data worker
 * (SQLite wasm + OPFS). Every StatsApi method is then called on both with
 * several date ranges, and the results must be identical. A second visit
 * with ?phase=reopen checks the OPFS database survived a page reload.
 *
 * Results land in window.__result for the Playwright runner (run.mjs).
 */
import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { migrate } from "@core/db/schema";
import { importExport } from "@core/importer/export-importer";
import { SqlJsAdapter } from "../src/data/sqljs-adapter";
import { EngineStats } from "../src/data/engine-source";
import { buildLibrary, generateHistory } from "../src/data/synth";
import { createWebSource } from "../src/web/web-source";
import type { StatsApi } from "../src/data/types";

const out = document.getElementById("out")!;
const log = (s: string) => (out.textContent += "\n" + s);
const params = new URLSearchParams(location.search);
const phase = params.get("phase") ?? "full";
const days = Number(params.get("days") ?? 900);
const FILE = "/equivalence-test.db";
const END = Date.UTC(2026, 10, 30, 21, 0);

function canon(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (x instanceof Map ? [...x.entries()] : x instanceof Set ? [...x] : x));
}

function filesFor() {
  const rows = generateHistory(buildLibrary(), END, days);
  const byYear = new Map<string, typeof rows>();
  for (const r of rows) {
    const y = r.ts.slice(0, 4);
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y)!.push(r);
  }
  return { rows: rows.length, files: [...byYear].map(([y, rs], i) => ({ name: `Streaming_History_Audio_${y}_${i}.json`, text: JSON.stringify(rs) })) };
}

const RANGES = [{}, { from: "2025-01-01", to: "2026-01-01" }, { from: "2026-11-01", to: "2026-12-01" }];

async function calls(s: StatsApi): Promise<[string, unknown][]> {
  const out: [string, unknown][] = [];
  const add = async (name: string, p: Promise<unknown>) => out.push([name, await p]);
  for (const [i, r] of RANGES.entries()) {
    await add(`totals#${i}`, s.totals(r));
    await add(`topTracks plays#${i}`, s.topTracks(r, "plays", 50));
    await add(`topTracks minutes#${i}`, s.topTracks(r, "minutes", 50, 10));
    await add(`topArtists#${i}`, s.topArtists(r, "plays", 50));
    await add(`topAlbums#${i}`, s.topAlbums(r, "minutes", 50));
    await add(`clock#${i}`, s.listeningClock(r));
    await add(`grid#${i}`, s.weekdayHourGrid(r));
    for (const g of ["day", "week", "month", "year"] as const) await add(`timeline ${g}#${i}`, s.timeline(r, g, 1));
    await add(`monthOfYear#${i}`, s.monthOfYear(r));
    await add(`dayOfWeek#${i}`, s.dayOfWeek(r, 0));
    await add(`periodSummary#${i}`, s.periodSummary(r));
    await add(`streaks#${i}`, s.streaks(r));
    await add(`discovery#${i}`, s.discoveryCounts(r));
    await add(`skipRate#${i}`, s.skipRate(r));
    await add(`platforms#${i}`, s.platformBreakdown(r));
    await add(`shuffle#${i}`, s.shuffleShare(r));
    await add(`countries#${i}`, s.countryBreakdown(r));
    await add(`mostSkipped#${i}`, s.mostSkipped(r, 10, 50));
    await add(`podcasts#${i}`, s.podcasts(r));
    await add(`playlists#${i}`, s.topPlaylists(r, "minutes"));
    await add(`contexts#${i}`, s.contextBreakdown(r));
  }
  const top = (await s.topArtists({}, "plays", 3)) as { name: string }[];
  const tt = (await s.topTracks({}, "plays", 3)) as { trackKey: string }[];
  const al = (await s.topAlbums({}, "plays", 2)) as { name: string; artistName: string }[];
  for (const a of top) {
    await add(`artistDetail ${a.name}`, s.artistDetail(a.name, {}));
    await add(`itemFacts ${a.name}`, s.itemFacts({ kind: "artist", name: a.name }, RANGES[1]!));
    await add(`itemYears ${a.name}`, s.itemYears({ kind: "artist", name: a.name }));
    await add(`artistAlbums ${a.name}`, s.artistAlbums(a.name, {}, 10));
    await add(`artistHistory ${a.name}`, s.artistHistory(a.name, "month", {}, 1));
  }
  for (const t of tt) {
    await add(`trackDetail ${t.trackKey}`, s.trackDetail(t.trackKey, {}));
    await add(`itemFacts ${t.trackKey}`, s.itemFacts({ kind: "track", trackKey: t.trackKey }, {}));
    await add(`playedNext ${t.trackKey}`, s.playedNext(t.trackKey, {}, 5));
    await add(`trackHistory ${t.trackKey}`, s.trackHistory(t.trackKey, "week", {}, 1));
  }
  for (const a of al) {
    await add(`albumDetail ${a.name}`, s.albumDetail(a.artistName, a.name, {}));
    await add(`itemFacts ${a.name}`, s.itemFacts({ kind: "album", artistName: a.artistName, name: a.name }, {}));
    await add(`albumHistory ${a.name}`, s.albumHistory(a.artistName, a.name, "month", {}, 1));
  }
  await add("playlistDetail", s.playlistDetail("liked", {}));
  await add("playlistHistory", s.playlistHistory("liked", "week", {}, 1));
  await add("contextsSince", s.contextsSince());
  await add("years", s.years());
  await add("recentPlays", s.recentPlays(30));
  await add("search", s.search("a"));
  await add("listPlays", s.listPlays({ limit: 100 }));
  // Insights: the page calls its methods directly, so they must work on what
  // stats.insights() returns (a cloned plain object silently passed before).
  const ins = await s.insights();
  for (const [i, r] of RANGES.entries()) {
    for (const k of ["artist", "track", "album"] as const) {
      await add(`ins anniversaries ${k}#${i}`, Promise.resolve(ins.anniversaries(k, "2026-11-30", undefined, 7)));
      await add(`ins race ${k}#${i}`, Promise.resolve(ins.race(k, r, "month", "minutes", 10, 1)));
      await add(`ins weeks ${k}#${i}`, Promise.resolve(ins.weeks(k, r, "top", 1)));
      await add(`ins gaps ${k}#${i}`, Promise.resolve(ins.longestGaps(k, r)));
      await add(`ins latestFinds ${k}#${i}`, Promise.resolve(ins.latestFinds(k, r)));
      await add(`ins forgotten ${k}#${i}`, Promise.resolve(ins.forgotten(k, "2026-11-30", 90)));
      await add(`ins itemMilestones ${k}#${i}`, Promise.resolve(ins.itemMilestones(k, "2026-11-30")));
    }
    for (const g of ["day", "week", "month", "year"] as const) await add(`ins topPeriods ${g}#${i}`, Promise.resolve(ins.topPeriods(g, r, "minutes", 1)));
    await add(`ins sessions#${i}`, Promise.resolve(ins.sessions(r, 20)));
    await add(`ins dayStreaks#${i}`, Promise.resolve(ins.dayStreaks(r, "2026-11-30")));
    await add(`ins metrics#${i}`, Promise.resolve(ins.metricsOverTime(r, "month", 1)));
    await add(`ins diversity#${i}`, Promise.resolve(ins.diversity(r, "month", "artist", 1)));
    await add(`ins topPerMonth#${i}`, Promise.resolve(ins.topArtistPerMonth(r, "plays")));
    await add(`ins points#${i}`, Promise.resolve(ins.points(r)));
  }
  await add("ins milestones", Promise.resolve(ins.milestones("2026-11-30")));
  await add("ins itemSeries", Promise.resolve(ins.itemSeries("artist", top.map((a) => a.name.toLowerCase()), {}, "week", 1)));
  return out;
}

async function run() {
  const settings = { timeZone: "Europe/London" };
  if (phase === "reopen") {
    const web = await createWebSource({ file: FILE, settings });
    const t = (await web.source.stats.totals({})) as { plays: number };
    const expected = Number(params.get("expectPlays"));
    const ok = t.plays === expected && expected > 0;
    log(`reopen: ${t.plays} plays (expected ${expected})`);
    await web.worker.destroy(FILE);
    return { ok, phase, plays: t.plays };
  }

  const { rows, files } = filesFor();
  log(`${rows} synthetic plays in ${files.length} files`);

  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const ref = new SqlJsAdapter(new SQL.Database());
  await migrate(ref);
  let t0 = performance.now();
  await importExport(ref, files, { timeZone: settings.timeZone });
  const refImportMs = performance.now() - t0;
  const refStats = new EngineStats(ref, settings);

  // Start from an empty OPFS file.
  {
    const old = await createWebSource({ file: FILE, settings });
    await old.worker.destroy(FILE);
    old.close();
  }
  const web = await createWebSource({ file: FILE, settings });
  t0 = performance.now();
  await web.importFiles(files);
  const webImportMs = performance.now() - t0;

  t0 = performance.now();
  const a = await calls(refStats);
  const refQueryMs = performance.now() - t0;
  t0 = performance.now();
  const b = await calls(web.source.stats);
  const webQueryMs = performance.now() - t0;

  const mismatches: string[] = [];
  for (let i = 0; i < a.length; i++) {
    if (canon(a[i]![1]) !== canon(b[i]![1])) mismatches.push(a[i]![0]);
  }
  // Edits go through the worker and must persist.
  const count = async () => Number(((await web.worker.query("SELECT COUNT(*) AS n FROM plays")) as { n: number }[])[0]!.n);
  const before = await count();
  const plays = (await web.source.stats.listPlays({ limit: 2 })) as { playId: number }[];
  await web.source.edits!.deletePlays([plays[0]!.playId]);
  const afterCount = await count();
  const afterDelete = (await web.source.stats.totals({})) as { plays: number };
  const editOk = afterCount === before - 1;

  const info = await web.worker.storageInfo();
  const integrity = await web.worker.integrity();
  log(`calls compared: ${a.length}, mismatches: ${mismatches.length}${mismatches.length ? " → " + mismatches.join(", ") : ""}`);
  log(`import: sql.js ${refImportMs.toFixed(0)} ms, OPFS worker ${webImportMs.toFixed(0)} ms`);
  log(`queries: sql.js ${refQueryMs.toFixed(0)} ms, OPFS worker ${webQueryMs.toFixed(0)} ms`);
  log(`edit through worker: ${editOk ? "ok" : "FAILED"}; db ${(info.dbBytes / 1e6).toFixed(1)} MB; integrity ${JSON.stringify(integrity)}`);
  return { ok: mismatches.length === 0 && editOk, phase, rows, compared: a.length, mismatches, refImportMs, webImportMs, refQueryMs, webQueryMs, dbBytes: info.dbBytes, playsAfterDelete: afterDelete.plays, integrity };
}

run().then(
  (r) => ((window as unknown as { __result: unknown }).__result = r),
  (e) => {
    log("ERROR " + (e?.stack ?? e));
    (window as unknown as { __result: unknown }).__result = { ok: false, error: String(e?.message ?? e) };
  },
);
