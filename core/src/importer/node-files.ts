import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExportFile } from "./export-importer.js";

/**
 * Node-only helper: reads every JSON file in an export folder (recursively,
 * since Spotify zips them under "Spotify Extended Streaming History/").
 * In the Tauri app, use @tauri-apps/plugin-fs + plugin-dialog to produce the
 * same ExportFile[] instead.
 */
export async function readExportFolder(dir: string): Promise<ExportFile[]> {
  const out: ExportFile[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
    const path = join(entry.parentPath, entry.name);
    out.push({ name: entry.name, text: await readFile(path, "utf8") });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
