// Brings back data on the live server. Always makes a backup of the current
// state first, so a restore can itself be undone.
//
// Within the last 7 days (Cloudflare Time Travel):
//   npm run restore -- --at 2026-12-20T18:00:00Z
//   npm run restore -- --bookmark <printed by npm run release>
//
// From a backup file, into a NEW empty database (never over the live one):
//   npx wrangler d1 create trackr-sync-restored
//   npm run restore -- --file <backup.sql.gz> --into trackr-sync-restored
import { afterTimeTravelSql, loadDump, rebuildSql, rowCounts } from "./db-safety.js";
import { confirm, DB_NAME, main, readBackup, summary, Wrangler } from "./wrangler.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

async function goBack(w: Wrangler, bookmark: string, label: string) {
  console.log("Backing up the current state first...");
  const now = w.backup("before-restore");
  console.log(`  now: ${summary(now.counts)}\n  ${now.file}`);
  if (!(await confirm(`Take the live database back to ${label}?`))) return console.log("Nothing was changed.");
  const r = JSON.parse(w.run(["d1", "time-travel", "restore", DB_NAME, "--bookmark", bookmark, "--json"])) as { previous_bookmark?: string };
  const undo = r.previous_bookmark ? `\nTo undo: npm run restore -- --bookmark ${r.previous_bookmark}` : "";
  try {
    w.executeFile(afterTimeTravelSql(now.db));
  } catch (e) {
    throw new Error(`The database went back, but the Spotify sign-in, paired devices and recent plays could not be carried over: ${(e as Error).message}${undo}`);
  }
  const after = w.counts();
  console.log(`\nDone: ${summary(after)}`);
  for (const [t, n] of Object.entries(now.counts)) if ((after[t] ?? 0) < n && t !== "poll_log") console.log(`  ${t}: ${n - (after[t] ?? 0)} fewer than before the restore`);
  console.log(`If database changes were undone, run npm run release to bring code and database back in step.${undo}`);
}

async function rebuild(w: Wrangler, file: string, into: string) {
  if (into === DB_NAME) throw new Error(`Restore into a new database, not ${DB_NAME}.`);
  const db = loadDump(readBackup(file));
  const want = rowCounts(db);
  console.log(`The backup holds ${summary(want)}`);
  if (!(await confirm(`Load it into ${into}?`))) return console.log("Nothing was changed.");
  w.executeFile(rebuildSql(db), into); // fails on the first table if the database isn't empty
  console.log(`Done. To switch over: put ${into}'s database_id and database_name in wrangler.toml, then deploy. The old database is untouched.`);
}

main(async () => {
  const w = new Wrangler();
  const [at, bookmark, file, into] = [arg("at"), arg("bookmark"), arg("file"), arg("into")];
  if (file && into) return rebuild(w, file, into);
  if (bookmark) return goBack(w, bookmark, "that bookmark");
  if (at) {
    const t = new Date(at);
    if (Number.isNaN(t.getTime()) || t.getTime() > Date.now()) throw new Error("--at needs a past time, like 2026-12-20T18:00:00Z");
    return goBack(w, w.bookmark(t.toISOString()), t.toLocaleString());
  }
  throw new Error("Say what to restore: --at <time>, --bookmark <id>, or --file <backup> --into <new database>. See README.md, Backups.");
});
