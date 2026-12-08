import type { DataSource, EditsApi, StatsApi, StatsSettings } from "../data/types";
import type { ExportFile } from "@core/importer/export-importer";
import type { WorkerApi } from "./worker";
import { wrap, type Remote } from "./rpc";

export interface WebSourceHandle {
  source: DataSource;
  worker: Remote<WorkerApi>;
  /** Imports export files on this device (Phase 2 adds zip support and the server). */
  importFiles(files: ExportFile[]): Promise<unknown>;
  onProgress(cb: (p: unknown) => void): () => void;
  /** Stops the worker, which closes the database and frees the tab lock. */
  close(): void;
}

/**
 * The web app's DataSource: every call goes to the data worker. The stats
 * settings are mirrored here so getStatsSettings() can stay synchronous.
 */
export async function createWebSource(opts: { file?: string; settings?: Partial<StatsSettings> } = {}): Promise<WebSourceHandle> {
  const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "trackr-data" });
  const { api, on } = wrap<WorkerApi>(w);
  try {
    await api.open({ file: opts.file, settings: opts.settings });
  } catch (e) {
    w.terminate();
    throw e;
  }
  let settings = await api.getStatsSettings();

  const stats = new Proxy({} as StatsApi, {
    get: (_t, m) => (typeof m === "string" && m !== "then" ? (...args: unknown[]) => api.stats(m as keyof StatsApi, args) : undefined),
  });

  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());
  on("changed", emit);

  const call = (m: Parameters<WorkerApi["edits"]>[0]) => (...args: unknown[]) => api.edits(m, args) as Promise<never>;
  const edits: EditsApi = { deletePlays: call("deletePlays"), editPlay: call("editPlay"), undo: call("undo"), list: call("list"), revert: call("revert") };

  const source: DataSource = {
    kind: "web",
    label: "This device (stored in the browser)",
    stats,
    getStatsSettings: () => settings,
    setStatsSettings(patch) {
      settings = { ...settings, ...patch };
      void api.setStatsSettings(patch).then((s) => {
        settings = s;
        emit();
      });
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    hasData: () => api.hasData(),
    syncGaps: () => api.syncGaps(),
    enrichmentStatus: () => api.enrichmentStatus(),
    edits,
  };
  return {
    source,
    worker: api,
    importFiles: (files) => api.importFiles(files),
    onProgress: (cb) => on("import-progress", cb),
    close: () => w.terminate(),
  };
}
