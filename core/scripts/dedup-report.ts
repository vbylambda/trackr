// Checks the export-vs-API dedup window (15 s) against real data.
//
// It reads a COPY of the Trackr database, opened read-only, and the raw API
// plays the sync server has kept since it started polling (the server never
// deletes them, unlike the local database, where matched API plays are
// removed). For every API play inside the export's date range it finds the
// export play of the same track whose start or end is nearest, and prints
// how far apart they are.
//
// Never point it at the live database:
//   1. Close Trackr.
//   2. Copy %APPDATA%\com.trackr.desktop\stats.db somewhere, e.g. Desktop\stats-copy.db
//   3. $env:STATS_SYNC_URL="https://..."; $env:STATS_SYNC_TOKEN="..."   (optional, see below)
//   4. npm run dedup-report -w core -- "C:\Users\<you>\Desktop\stats-copy.db"
//
// Without STATS_SYNC_URL/TOKEN it can only look at API plays still in the
// copy, i.e. the ones the current window did NOT match.
import { DatabaseSync } from "node:sqlite";
import { CloudClient } from "../src/cloud/client.js";
import { keyForApiTrack } from "../src/spotify/sync.js";
import { DEFAULT_DEDUP_TOLERANCE_MS } from "../src/importer/dedup.js";

const path = process.argv[2];
if (!path) {
  console.error("Usage: npm run dedup-report -w core -- <path to a COPY of stats.db>");
  process.exit(1);
}
if (/com\.trackr\.desktop[\\/]+stats\.db$/i.test(path)) {
  console.error("That looks like the live database. Copy it first and pass the copy.");
  process.exit(1);
}
const db = new DatabaseSync(path, { readOnly: true });

type Exp = { ts: number; ms: number };
const exportsByTrack = new Map<string, Exp[]>();
for (const r of db.prepare("SELECT track_key AS k, ts, ms_played AS ms FROM plays WHERE source = 'export' ORDER BY ts").all() as { k: string; ts: number; ms: number }[]) {
  let a = exportsByTrack.get(r.k);
  if (!a) exportsByTrack.set(r.k, (a = []));
  a.push({ ts: Number(r.ts), ms: Number(r.ms) });
}
const range = db.prepare("SELECT MIN(ts) AS lo, MAX(ts) AS hi, COUNT(*) AS n FROM plays WHERE source = 'export'").get() as { lo: number; hi: number; n: number };
if (!range.n) {
  console.error("No export plays in this database; import your export first.");
  process.exit(1);
}

// API plays: from the server if configured (complete), else what's left locally.
let api: { k: string; ts: number }[] = [];
let origin: string;
if (process.env.STATS_SYNC_URL && process.env.STATS_SYNC_TOKEN) {
  const cloud = new CloudClient({ url: process.env.STATS_SYNC_URL, apiToken: process.env.STATS_SYNC_TOKEN });
  let cursor = 0;
  for (;;) {
    const ch = await cloud.changes({ plays: cursor, gaps: Number.MAX_SAFE_INTEGER, exports: Number.MAX_SAFE_INTEGER }, 1000);
    for (const p of ch.plays.items) api.push({ k: keyForApiTrack(p.track), ts: Date.parse(p.played_at) });
    cursor = ch.plays.next;
    if (!ch.plays.more) break;
  }
  origin = "sync server (all API plays it has recorded)";
} else {
  api = (db.prepare("SELECT track_key AS k, ts FROM plays WHERE source = 'api'").all() as { k: string; ts: number }[]).map((r) => ({ k: r.k, ts: Number(r.ts) }));
  origin = "local copy only (API plays the current window did NOT match)";
}
const inRange = api.filter((p) => p.ts >= range.lo - 60_000 && p.ts <= range.hi + 60_000);

// Nearest export play of the same track, measured to its start or its end.
const bins = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300];
const counts = new Array(bins.length + 1).fill(0) as number[];
let byEnd = 0, byStart = 0, noTrack = 0;
const deltas: number[] = [];
for (const p of inRange) {
  const list = exportsByTrack.get(p.k);
  if (!list) {
    noTrack++;
    continue;
  }
  let best = Infinity, end = true;
  for (const e of list) {
    const dEnd = Math.abs(e.ts - p.ts), dStart = Math.abs(e.ts - e.ms - p.ts);
    if (dEnd < best) (best = dEnd), (end = true);
    if (dStart < best) (best = dStart), (end = false);
  }
  deltas.push(best);
  end ? byEnd++ : byStart++;
  const s = best / 1000;
  let i = bins.findIndex((b) => s <= b);
  if (i < 0) i = bins.length;
  counts[i]!++;
}
deltas.sort((a, b) => a - b);
const pct = (q: number) => (deltas.length ? (deltas[Math.min(deltas.length - 1, Math.floor(q * deltas.length))]! / 1000).toFixed(1) + " s" : "n/a");
const tol = DEFAULT_DEDUP_TOLERANCE_MS / 1000;
const within = deltas.filter((d) => d <= DEFAULT_DEDUP_TOLERANCE_MS).length;

console.log(`Export plays: ${range.n} (${new Date(range.lo).toISOString().slice(0, 10)} to ${new Date(range.hi).toISOString().slice(0, 10)})`);
console.log(`API plays from: ${origin}`);
console.log(`API plays inside the export's range: ${inRange.length}`);
console.log(`  with no export play of the same track at all: ${noTrack}`);
console.log(`  nearest match was the export play's end: ${byEnd}, its start: ${byStart}`);
console.log(`Distance to the nearest same-track export play:`);
let lo = 0;
for (let i = 0; i <= bins.length; i++) {
  const label = i < bins.length ? `${lo}–${bins[i]} s` : `> ${bins[bins.length - 1]} s`;
  console.log(`  ${label.padEnd(12)} ${String(counts[i]).padStart(6)}`);
  if (i < bins.length) lo = bins[i]!;
}
console.log(`Median ${pct(0.5)}, 90th percentile ${pct(0.9)}, 99th ${pct(0.99)}.`);
console.log(`Within the current ${tol} s window: ${within} of ${deltas.length}.`);
console.log(`Reading it: a cluster just above ${tol} s means the window is too tight (double counts).`);
console.log(`Plays far beyond it are usually real repeats or plays the export lacks, not dedup misses.`);
