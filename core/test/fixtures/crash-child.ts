// Child process for the crash test: imports a large export into a file DB.
// The parent kills it with SIGKILL at a random moment.
import { NodeSqliteAdapter } from "../../src/db/node-adapter.js";
import { migrate } from "../../src/db/schema.js";
import { importExport } from "../../src/importer/export-importer.js";
import { readFileSync } from "node:fs";

const [dbPath, exportPath] = process.argv.slice(2) as [string, string];
const db = new NodeSqliteAdapter(dbPath);
await migrate(db);
process.stdout.write("ready\n");
await importExport(db, [{ name: "Streaming_History_Audio_crash.json", text: readFileSync(exportPath, "utf8") }], { timeZone: "UTC" });
process.stdout.write("done\n");
await db.close();
