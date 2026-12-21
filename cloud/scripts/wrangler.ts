// Runs the project's own Wrangler, and the few database operations the
// release, backup and restore commands share.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import type { DatabaseSync } from "node:sqlite";
import { loadDump, lostRows, rowCounts } from "./db-safety.js";

export const CLOUD_DIR = fileURLToPath(new URL("..", import.meta.url));
export const DB_NAME = "trackr-sync";
const WRANGLER = join(CLOUD_DIR, "node_modules", "wrangler", "bin", "wrangler.js");
const KEEP_BACKUPS = 10;

/** Outside the repository, so `git clean` or a fresh clone can't take the backups with it. */
export const BACKUP_DIR = process.env.TRACKR_BACKUP_DIR || join(homedir(), "Trackr Backups", "server");

export class Wrangler {
  /** `dir` holds wrangler.toml. `local` uses Wrangler's local database there (tests). */
  constructor(readonly dir = CLOUD_DIR, readonly local = false) {}

  get where() {
    return this.local ? "--local" : "--remote";
  }

  /** Runs without prompts and returns stdout; throws with Wrangler's own message on failure. */
  run(args: string[], opts: { show?: boolean } = {}): string {
    const r = spawnSync(process.execPath, [WRANGLER, ...args], { cwd: this.dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 });
    if (opts.show) process.stdout.write(r.stdout ?? "");
    if (r.status !== 0) throw new Error(`wrangler ${args.slice(0, 3).join(" ")} failed:\n${(r.stderr || r.stdout || String(r.error)).trim()}`);
    return r.stdout;
  }

  query(sql: string): Record<string, unknown>[] {
    const out = JSON.parse(this.run(["d1", "execute", DB_NAME, this.where, "--json", "--command", sql])) as { results: Record<string, unknown>[] }[];
    return out[0]!.results;
  }

  /** Runs SQL from a private temporary file (it can contain the encrypted sign-in). */
  executeFile(statements: Iterable<string>, database = DB_NAME): void {
    const tmp = mkdtempSync(join(tmpdir(), "trackr-"));
    try {
      const file = join(tmp, "run.sql");
      writeFileSync(file, [...statements].join("\n"), { mode: 0o600 });
      this.run(["d1", "execute", database, this.where, "--yes", "--file", file]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  counts(): Record<string, number> {
    const names = this.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'").map((r) => String(r.name));
    if (!names.length) return {};
    // D1 allows only a few terms per compound SELECT, but any number of subqueries.
    const row = this.query(`SELECT ${names.map((n) => `(SELECT COUNT(*) FROM "${n}") AS "${n}"`).join(", ")}`)[0]!;
    return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v)]));
  }

  appliedMigrations(): string[] {
    const has = this.query("SELECT name FROM sqlite_master WHERE name = 'd1_migrations'").length > 0;
    return has ? this.query("SELECT name FROM d1_migrations ORDER BY id").map((r) => String(r.name)) : [];
  }

  bookmark(timestamp?: string): string {
    const out = this.run(["d1", "time-travel", "info", DB_NAME, "--json", ...(timestamp ? ["--timestamp", timestamp] : [])]);
    return (JSON.parse(out) as { bookmark: string }).bookmark;
  }

  /**
   * Downloads the whole database, proves the file loads and holds every row
   * the live one had, then keeps it compressed. Returns the copy, open.
   */
  backup(reason: string, dir = BACKUP_DIR): { file: string; db: DatabaseSync; counts: Record<string, number> } {
    const live = this.counts();
    mkdirSync(dir, { recursive: true });
    const tmp = mkdtempSync(join(tmpdir(), "trackr-"));
    let sql: string;
    try {
      const out = join(tmp, "dump.sql");
      this.run(["d1", "export", DB_NAME, this.where, ...(this.local ? [] : ["-y"]), "--output", out]);
      sql = readFileSync(out, "utf8");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    const db = loadDump(sql);
    const counts = rowCounts(db);
    const missing = lostRows(live, counts);
    if (missing.length) throw new Error(`The backup is incomplete, so nothing was changed:\n  ${missing.join("\n  ")}`);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const file = join(dir, `trackr-sync-${stamp}-${reason}.sql.gz`);
    writeFileSync(file, gzipSync(sql), { mode: 0o600 });
    chmodSync(file, 0o600);
    loadDump(readBackup(file)).close(); // what is on disk, not just what was in memory
    prune(dir);
    return { file, db, counts };
  }
}

export function readBackup(file: string): string {
  const raw = readFileSync(file);
  return (file.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8");
}

/** Keeps the newest few. Only touches files this tool named. */
function prune(dir: string): void {
  const ours = readdirSync(dir).filter((f) => /^trackr-sync-\d{8}T\d{6}Z-[a-z-]+\.sql\.gz$/.test(f)).sort();
  for (const f of ours.slice(0, -KEEP_BACKUPS)) rmSync(join(dir, f));
}

export async function confirm(question: string): Promise<boolean> {
  if (process.argv.includes("--yes")) return true;
  if (!process.stdin.isTTY) {
    console.error("Nobody is here to answer, so stopping. Add --yes to go ahead without asking.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = await rl.question(`${question} (yes/no) `);
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

export function summary(counts: Record<string, number>): string {
  return ["plays", "tracks", "exports", "edits", "devices"].filter((t) => t in counts).map((t) => `${counts[t]} ${t}`).join(", ");
}

/** Runs a command's main function, printing a failure as a message rather than a stack trace. */
export function main(fn: () => Promise<void>): void {
  fn().catch((e) => {
    console.error(`\nStopped: ${(e as Error).message}`);
    process.exitCode = 1;
  });
}
