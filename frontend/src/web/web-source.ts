import type { CloudInfo, DataSource, EditsApi, NowPlaying, NowPlayingSource, StatsApi, StatsSettings } from "../data/types";
import type { ExportFile } from "@core/importer/export-importer";
import { CloudClient, CloudTokenSource } from "@core/cloud/client";
import { SpotifyClient } from "@core/spotify/client";
import { NowPlayingPoller } from "@core/spotify/now-playing";
import type { WorkerApi } from "./worker";
import type { Insights } from "@core/stats/insights";
import { wrap, type Remote } from "./rpc";

export interface ImportProgress {
  phase: "parse" | "tracks" | "stage" | "merge" | "done" | "upload";
  done: number;
  total: number;
}

export interface WebSourceHandle {
  source: DataSource;
  worker: Remote<WorkerApi>;
  importFiles(files: ExportFile[]): Promise<unknown>;
  onProgress(cb: (p: ImportProgress) => void): () => void;
  /** Pull now; resolves when done. Safe to call often (one pull at a time). */
  syncNow(): Promise<string>;
  /** Stops the worker, which closes the database and frees the tab lock. */
  close(): void;
}

/** How often to pull from the server while the app is on screen. */
const PULL_EVERY_MS = 5 * 60_000;

/**
 * The web app's DataSource. Every database call goes to the data worker.
 * This side only schedules pulls (on open, every few minutes while visible,
 * and when the app comes back on screen) and runs the now-playing poller,
 * which calls Spotify with short-lived tokens from the sync server.
 */
export async function createWebSource(opts: { file?: string; settings?: Partial<StatsSettings>; schedule?: boolean } = {}): Promise<WebSourceHandle> {
  const w = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "trackr-data" });
  const { api, on } = wrap<WorkerApi>(w);
  let opened: Awaited<ReturnType<WorkerApi["open"]>>;
  try {
    opened = await api.open({ file: opts.file, settings: opts.settings });
  } catch (e) {
    w.terminate();
    throw e;
  }
  let settings = await api.getStatsSettings();

  // Insights is a class whose methods the page calls synchronously, and
  // postMessage can't carry methods. So the page asks the worker for the play
  // log (only when it changed) and builds its own Insights from it.
  let insights: { token: number; value: Insights } | null = null;
  let insightsLoading: Promise<Insights> | null = null;
  const fetchInsights = async (): Promise<Insights> => {
    const mod = import("@core/stats/insights");
    let r = await api.insightsLog(insights?.token ?? null);
    // Another call swapped in a different log meanwhile: ask for the log outright.
    if (!r.log && insights?.token !== r.token) r = await api.insightsLog(null);
    if (r.log) insights = { token: r.token, value: new (await mod).Insights(r.log) };
    return insights!.value;
  };
  const loadInsights = (): Promise<Insights> => {
    const p = (insightsLoading ??= fetchInsights());
    void p.finally(() => { if (insightsLoading === p) insightsLoading = null; }).catch(() => {});
    return p;
  };

  const stats = new Proxy({} as StatsApi, {
    get: (_t, m) =>
      m === "insights" ? loadInsights
      : typeof m === "string" && m !== "then" ? (...args: unknown[]) => api.stats(m as keyof StatsApi, args)
      : undefined,
  });

  const listeners = new Set<() => void>();
  const emit = () => {
    insightsLoading = null; // the next call fetches the current log
    listeners.forEach((l) => l());
  };
  on("changed", emit);

  // ------------------------------------------------------------ pulling
  let lastPull = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const syncNow = async (): Promise<string> => {
    lastPull = Date.now();
    const r = await api.pull();
    return `${r.playsInserted.toLocaleString()} new plays${r.exportsImported.length ? `, ${r.exportsImported.length} export file(s) imported` : ""}`;
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!api || document.visibilityState !== "visible") return;
    const due = Math.max(0, lastPull + PULL_EVERY_MS - Date.now());
    timer = setTimeout(() => void syncNow().catch(() => {}).finally(schedule), due);
  };

  // ------------------------------------------------------------ now playing
  let poller: NowPlayingPoller | null = null;
  const npSubs = new Set<(n: NowPlaying) => void>();
  let npUnsub: (() => void) | null = null;
  const startNowPlaying = async () => {
    npUnsub?.();
    poller = null;
    const c = await api.credentials();
    if (!c) return;
    const client = new CloudClient({ url: c.url, apiToken: c.token });
    const tokens = new CloudTokenSource(client);
    poller = new NowPlayingPoller(new SpotifyClient(tokens), tokens, {
      visibleMs: 5_000,
      hiddenMs: 15 * 60_000, // effectively paused: iOS suspends hidden pages anyway
      onTrackChange: () => {
        // The previous track just finished: have the server fetch it, then pull.
        if (Date.now() - lastPull > 120_000) void api.pollNow().then(() => syncNow()).catch(() => {});
      },
    });
    poller.setVisible(document.visibilityState === "visible");
    if (npSubs.size) npUnsub = poller.subscribe((n) => npSubs.forEach((cb) => cb(n as NowPlaying)));
  };
  const nowPlaying: NowPlayingSource = {
    subscribe(cb) {
      npSubs.add(cb);
      if (poller && !npUnsub) npUnsub = poller.subscribe((n) => npSubs.forEach((s) => s(n as NowPlaying)));
      return () => {
        npSubs.delete(cb);
        if (!npSubs.size) {
          npUnsub?.();
          npUnsub = null;
        }
      };
    },
  };

  if (opts.schedule !== false) {
    document.addEventListener("visibilitychange", () => {
      poller?.setVisible(document.visibilityState === "visible");
      // Coming back to the app: pull if the last pull is more than a minute old.
      if (document.visibilityState === "visible" && opened.connected && Date.now() - lastPull > 60_000) void syncNow().catch(() => {}).finally(schedule);
      else schedule();
    });
    if (opened.connected) {
      void startNowPlaying();
      void syncNow().catch(() => {}).finally(schedule);
    }
  }

  // ------------------------------------------------------------ edits
  const call = (m: Parameters<WorkerApi["edits"]>[0]) => async (...args: unknown[]) => {
    const r = (await api.edits(m, args)) as never;
    // Send the change to the server (and so to other devices) soon.
    if (opened.connected && !READS.has(m)) void syncNow().catch(() => {});
    return r;
  };
  const READS = new Set<string>(["list", "duplicates", "merges", "searchMergeable"]);
  const edits: EditsApi = {
    deletePlays: call("deletePlays"), editPlay: call("editPlay"), editPlays: call("editPlays"), undo: call("undo"), list: call("list"), revert: call("revert"), revertMany: call("revertMany"),
    duplicates: call("duplicates"), merge: call("merge"), keepApart: call("keepApart"), undoMerge: call("undoMerge"),
    merges: call("merges"), unmerge: call("unmerge"), clearKeptApart: call("clearKeptApart"), searchMergeable: call("searchMergeable"),
    syncs: true,
  };

  const reload = () => location.reload();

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
    nowPlaying,
    hasData: () => api.hasData(),
    syncGaps: () => api.syncGaps(),
    enrichmentStatus: () => api.enrichmentStatus(),
    edits,
    device: {
      info: () => api.deviceInfo(),
      async download() {
        const bytes = await api.exportDatabase();
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([bytes as BlobPart], { type: "application/vnd.sqlite3" }));
        a.download = `trackr-${new Date().toISOString().slice(0, 10)}.db`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      },
      async restore(file: File) {
        await api.restoreDatabase(new Uint8Array(await file.arrayBuffer()));
        reload();
      },
      async erase() {
        await api.disconnect().catch(() => {});
        await api.destroy();
        reload();
      },
    },
    async importExport() {
      const picked = await pickFiles();
      if (!picked.length) return null;
      const r = (await api.importBlobs(picked)) as { inserted: number; duplicates: number };
      return `${r.inserted.toLocaleString()} new plays, ${r.duplicates.toLocaleString()} already there`;
    },
    spotify: opened.connected
      ? {
          isConnected: async () => !!(await api.cloudStatus().catch(() => null))?.signed_in,
          async connect() {
            const { url } = await api.startSpotifySignIn();
            window.open(url, "_blank", "noopener");
          },
          syncNow,
        }
      : undefined,
    cloud: {
      async info(): Promise<CloudInfo> {
        const conn = await api.connection();
        if (!conn) return { connected: false, url: null };
        try {
          const st = await api.cloudStatus();
          if (!st) return { connected: false, url: conn.url };
          return {
            connected: true,
            url: conn.url,
            signedIn: st.signed_in,
            reauthBy: st.reauth_by,
            authError: st.auth_error?.message ?? null,
            lastPollAt: st.last_poll?.at ?? null,
            lastPollError: st.last_poll?.error ?? null,
            lastSuccessAt: st.last_success_at,
            pollEveryMinutes: st.poll_every_minutes,
            playsOnServer: st.latest_seq,
          };
        } catch (e) {
          return { connected: true, url: conn.url, error: e instanceof Error ? e.message : String(e) };
        }
      },
      async connect(url, token) {
        await api.connect(url, token);
        reload();
      },
      async disconnect() {
        await api.disconnect();
        reload();
      },
      async connectSpotify() {
        const { url } = await api.startSpotifySignIn();
        window.open(url, "_blank", "noopener");
      },
      createPairingCode: () => api.createPairingCode(),
      devices: () => api.listDevices(),
      revokeDevice: (id) => api.revokeDevice(id),
      settings: { get: () => api.getSettings(), put: (items) => api.putSettings(items) },
    },
  };

  return {
    source,
    worker: api,
    importFiles: (files) => api.importFiles(files),
    onProgress: (cb) => on("import-progress", cb as (p: unknown) => void),
    syncNow,
    close: () => {
      if (timer) clearTimeout(timer);
      npUnsub?.();
      w.terminate();
    },
  };
}

/** Opens the file picker for Spotify's zip or its JSON files. */
function pickFiles(): Promise<{ name: string; blob: Blob }[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = ".zip,.json,application/zip,application/json";
    input.onchange = () => resolve([...(input.files ?? [])].map((f) => ({ name: f.name, blob: f })));
    input.oncancel = () => resolve([]);
    input.click();
  });
}
