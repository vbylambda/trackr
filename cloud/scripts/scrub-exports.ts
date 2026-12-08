// Removes IP addresses and other unused fields from export files already on
// the sync server. Each file that still has them is downloaded, stripped,
// uploaded again as a new file, and the original is deleted. Devices import
// the stripped copy on their next pull; every play in it is a duplicate, so
// nothing changes in their stats.
//
//   npm run scrub-exports            # report only
//   npm run scrub-exports -- --apply # do it
//
// Needs STATS_SYNC_URL and STATS_SYNC_TOKEN (see env.ts).
import { cloudFromEnv } from "./env.js";
import { downloadExportFile, uploadExportFiles } from "../../core/src/cloud/sync.js";
import { exportTextHasPrivateFields } from "../../core/src/importer/export-importer.js";

const apply = process.argv.includes("--apply");
const cloud = cloudFromEnv();
const latest = await cloud.status();
const ch = await cloud.changes({ plays: latest.latest_seq, gaps: Number.MAX_SAFE_INTEGER, exports: 0 }, 1);
console.log(`${ch.exports.length} export file(s) on the server.`);
let flagged = 0;
for (const e of ch.exports) {
  const text = await downloadExportFile(cloud, e.sha256, e.parts);
  if (!exportTextHasPrivateFields(text)) {
    console.log(`  clean     ${e.name}`);
    continue;
  }
  flagged++;
  if (!apply) {
    console.log(`  HAS IPs   ${e.name}`);
    continue;
  }
  const r = await uploadExportFiles(cloud, [{ name: e.name, text }]);
  if (r.uploaded.length + r.alreadyOnServer.length !== 1) throw new Error(`Re-upload of ${e.name} failed; original kept.`);
  await cloud.deleteExport(e.sha256);
  console.log(`  stripped  ${e.name}`);
}
console.log(flagged === 0 ? "Nothing to do." : apply ? `Done: ${flagged} file(s) stripped.` : `${flagged} file(s) still contain IP addresses. Run again with --apply to strip them.`);
