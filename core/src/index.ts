// Platform-neutral entry point. Node-only helpers (NodeSqliteAdapter,
// readExportFolder, NodeLoopbackListener) are imported from their own files
// so the browser/Tauri bundle never pulls in node: modules.
export * from "./db/adapter.js";
export * from "./db/schema.js";
export { TauriSqlAdapter, type BackupInfo } from "./db/tauri-adapter.js";
export * from "./importer/export-importer.js";
export * from "./importer/dedup.js";
export * from "./stats/engine.js";
export * from "./stats/insights.js";
export * from "./stats/extras.js";
export * from "./edits/edits.js";
export * from "./spotify/auth.js";
export * from "./spotify/client.js";
export * from "./spotify/metadata.js";
export * from "./spotify/playlists.js";
export * from "./spotify/sync.js";
export * from "./spotify/live-minutes.js";
export * from "./spotify/enrichment.js";
export * from "./util/time.js";
export * from "./util/platform.js";
export * from "./spotify/tauri-glue.js";
export * from "./spotify/now-playing.js";
export * from "./settings.js";
export * from "./cloud/client.js";
export * from "./cloud/sync.js";
