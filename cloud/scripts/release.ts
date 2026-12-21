// The only supported way to update the live server. In order:
//   1. refuses unless this is the tested, published main branch
//   2. downloads and checks a backup
//   3. rehearses database changes on that copy, and stops if any stored row changes
//   4. asks, then applies the changes and checks no rows went missing
//   5. deploys, checks the server answers, and puts the old code back if it doesn't
//
//   npm run release              # do it
//   npm run release -- --check   # steps 1-3 only; changes nothing on the server
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { appliedMigrations, checkMigrationFiles, lostRows, readMigrations, rehearse } from "./db-safety.js";
import { CLOUD_DIR, confirm, DB_NAME, main, summary, Wrangler } from "./wrangler.js";
import lock from "../migrations/checksums.json" with { type: "json" };

const REPO = "vbylambda/trackr";
/** CI jobs that must have passed on this exact commit. */
const REQUIRED = ["test", "browser (chromium)", "e2e"];

const git = (...args: string[]) => execFileSync("git", args, { cwd: CLOUD_DIR, encoding: "utf8" }).trim();

async function requireTestedMain(): Promise<string> {
  if (git("status", "--porcelain", "--untracked-files=no")) throw new Error("There are uncommitted changes here. Only published code may be deployed.");
  if (git("ls-files", "--others", "--exclude-standard", "--", ".", "../core")) throw new Error("There are new files here that aren't in git. Only published code may be deployed.");
  git("fetch", "--quiet", "origin", "main");
  const head = git("rev-parse", "HEAD");
  if (head !== git("rev-parse", "FETCH_HEAD")) throw new Error("This copy isn't the latest main. Run: git checkout main, then git pull");
  const res = await fetch(`https://api.github.com/repos/${REPO}/commits/${head}/check-runs?per_page=100`, { headers: { Accept: "application/vnd.github+json", "User-Agent": "trackr-release" } });
  if (!res.ok) throw new Error(`Couldn't ask GitHub whether the tests passed (HTTP ${res.status}). Try again shortly.`);
  const { check_runs } = (await res.json()) as { check_runs: { name: string; status: string; conclusion: string | null }[] };
  for (const job of REQUIRED) {
    // Called from another workflow, a job is listed as "<caller> / <job>". Newest first.
    const run = check_runs.find((r) => r.name === job || r.name.endsWith(` / ${job}`));
    if (run?.status !== "completed" || run.conclusion !== "success") throw new Error(`The "${job}" tests ${run ? (run.status === "completed" ? "failed" : "are still running") : "haven't run"} for this version. Nothing was changed.`);
  }
  return head;
}

/** Works without a password: /health names the running version, and an unknown sign-in reads the database. */
async function healthy(origin: string, commit: string): Promise<string | null> {
  let last = "no answer";
  for (let i = 0; i < 12; i++) {
    if (i) await new Promise((r) => setTimeout(r, 5000)); // a new version takes a few seconds to spread
    try {
      const h = await fetch(`${origin}/health`, { cache: "no-store" });
      const body = (await h.json()) as { ok?: boolean; commit?: string };
      if (!h.ok || !body.ok) last = `/health answered ${h.status}`;
      else if (body.commit !== commit) last = "still answering with the previous version";
      else {
        const db = await fetch(`${origin}/auth/callback?state=release-check`);
        if (db.status === 400) return null;
        last = `the database check answered ${db.status}`;
      }
    } catch (e) {
      last = (e as Error).message;
    }
  }
  return last;
}

main(async () => {
  const checkOnly = process.argv.includes("--check");
  const w = new Wrangler();

  console.log("1/5 Checking this is the tested main branch...");
  const commit = await requireTestedMain();
  const migrations = readMigrations(join(CLOUD_DIR, "migrations"));
  const fileProblems = checkMigrationFiles(migrations, lock);
  if (fileProblems.length) throw new Error(fileProblems.join("\n"));

  console.log("2/5 Backing up the live database...");
  const backup = w.backup("before-release");
  console.log(`    ${summary(backup.counts)}\n    ${backup.file}`);

  const applied = appliedMigrations(backup.db);
  const unknown = applied.filter((n) => !migrations.some((m) => m.name === n));
  if (unknown.length) throw new Error(`The live database is newer than this code (it has ${unknown.join(", ")}). Update this copy first.`);
  const pending = migrations.filter((m) => !applied.includes(m.name));

  console.log(`3/5 Rehearsing ${pending.length} database change(s) on the backup...`);
  const problems = rehearse(backup.db, pending);
  backup.db.close();
  if (problems.length) throw new Error(`These changes aren't safe for your data, so nothing was changed:\n  ${problems.join("\n  ")}`);
  for (const m of pending) console.log(`    ${m.name}: ok`);
  if (checkOnly) return console.log("\nAll checks passed. Nothing on the server was changed.");

  if (!(await confirm(`\nUpdate the live server to ${commit.slice(0, 7)}${pending.length ? ` and apply ${pending.length} database change(s)` : ""}?`))) return console.log("Nothing was changed.");

  const bookmark = w.bookmark();
  const undoData = `npm run restore -- --bookmark ${bookmark}`;
  if (pending.length) {
    console.log("4/5 Applying database changes...");
    const before = w.counts();
    w.run(["d1", "migrations", "apply", DB_NAME, "--remote"], { show: true });
    const lost = lostRows(before, w.counts());
    if (lost.length) throw new Error(`Rows are missing after the database changes. The server code was not updated.\n  ${lost.join("\n  ")}\nTo go back: ${undoData}`);
    const left = migrations.filter((m) => !w.appliedMigrations().includes(m.name));
    if (left.length) throw new Error(`Not applied: ${left.map((m) => m.name).join(", ")}. The server code was not updated.`);
  } else console.log("4/5 No database changes to apply.");

  console.log("5/5 Deploying...");
  const status = JSON.parse(w.run(["deployments", "status", "--json"])) as { versions?: { version_id: string; percentage: number }[] };
  const previous = status.versions?.find((v) => v.percentage === 100)?.version_id;
  const out = w.run(["deploy", "--var", `COMMIT:${commit}`, "--message", commit.slice(0, 7)], { show: true });
  const origin = process.env.STATS_SYNC_URL?.replace(/\/+$/, "") || out.match(/https:\/\/[\w.-]+\.workers\.dev/)?.[0];
  if (!origin) throw new Error("Deployed, but couldn't tell the server's address to check it. Set STATS_SYNC_URL and run npm run status.");
  const bad = await healthy(origin, commit);
  if (bad) {
    if (!previous) throw new Error(`The new version isn't healthy (${bad}) and there is no single earlier version to go back to. Run: npx wrangler rollback`);
    w.run(["rollback", previous, "--yes", "--message", `unhealthy: ${commit.slice(0, 7)}`]);
    throw new Error(`The new version wasn't healthy (${bad}), so the previous code is back. Your data was not touched by that.${pending.length ? ` The database changes stay; to undo them too: ${undoData}` : ""}`);
  }
  console.log(`\nDone. The server is running ${commit.slice(0, 7)} and answering.\nIf something looks wrong within 7 days: ${undoData}`);
});
