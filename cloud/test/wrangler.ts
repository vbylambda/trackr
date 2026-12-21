// Backup and rebuild through the real Wrangler and D1 runtime (local
// database in a temporary folder; never the live one). Slower than the unit
// tests, so it has its own command: npm run test:wrangler
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterTimeTravelSql, insertRows, loadDump, rebuildSql } from "../scripts/db-safety.js";
import { CLOUD_DIR, readBackup, Wrangler } from "../scripts/wrangler.js";
import { LONG, seedSql } from "./seed.js";

test("a backup taken with Wrangler can be loaded into an empty D1 database", () => {
  const root = mkdtempSync(join(tmpdir(), "trackr-test-"));
  try {
    const make = (name: string) => {
      const dir = join(root, name);
      cpSync(join(CLOUD_DIR, "wrangler.toml"), join(dir, "wrangler.toml"));
      cpSync(join(CLOUD_DIR, "migrations"), join(dir, "migrations"), { recursive: true });
      return new Wrangler(dir, true);
    };
    const live = make("live");
    live.run(["d1", "migrations", "apply", "trackr-sync", "--local"]);
    live.executeFile([seedSql(), ...insertRows("export_parts", [{ sha256: "aa", n: 0, data: LONG }], ["sha256", "n"])]);

    const backups = join(root, "backups");
    const b = live.backup("test", backups);
    assert.equal(b.counts.plays, 2);
    assert.equal(readdirSync(backups).length, 1);
    const copy = loadDump(readBackup(b.file));

    const empty = make("empty");
    empty.executeFile(rebuildSql(copy));
    assert.deepEqual(empty.counts(), live.counts());
    assert.deepEqual(empty.appliedMigrations(), live.appliedMigrations());
    assert.equal(empty.query("SELECT data FROM export_parts")[0]!.data, LONG);

    // The statements used after Time Travel are accepted by D1 too.
    live.executeFile(afterTimeTravelSql(copy));
    assert.deepEqual(live.counts(), empty.counts());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
