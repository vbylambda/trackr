import { syncSharedMeta, type MetaSyncResult } from "./meta-share.js";
import type { DbAdapter, Stmt } from "../db/adapter.js";
import { kvGet } from "../db/schema.js";
import { importExport, isAudioHistoryFile, stripExportText, type ExportFile, type ImportOptions, type ImportResult } from "../importer/export-importer.js";
import { ingestPlayHistory, keyForApiTrack } from "../spotify/sync.js";
import { APPLY_EDITS, markEditsUploaded, pendingEditUploads, remoteEditStmts } from "../edits/edits.js";
import { BUMP_DATA_REV } from "../db/adapter.js";
import { contextStmts } from "../spotify/playlists.js";
import { CloudError, type CloudClient, type CloudStatus } from "./client.js";

/**
 * Device side of the always-on sync server.
 *
 * The server is the only thing that polls Spotify. Each device keeps its own
 * full database and pulls, by cursor, whatever is new: plays, gaps the server
 * detected, and export files another device uploaded. Everything is applied
 * with the same local code as before (ingestPlayHistory, importExport), so
 * dedup, local time and stats behave exactly as in direct mode, and pulling
 * the same data twice changes nothing.
 */

const K = {
  server: "cloud.server",
  plays: "cloud.cursor.plays",
  gaps: "cloud.cursor.gaps",
  exports: "cloud.cursor.exports",
  edits: "cloud.cursor.edits",
  editsUnsupported: "cloud.edits_unsupported",
  have: (sha: string) => `cloud.export.${sha}`,
  failed: (sha: string) => `cloud.export_failed.${sha}`,
  lastPull: "cloud.last_pull_at",
  contexts: "cloud.contexts_backfilled",
};

const setKv = (key: string, value: string): Stmt => ({
  sql: "INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  params: [key, value],
});

export interface CloudPullOptions {
  timeZone?: string;
  dedupToleranceMs?: number;
  /** Options for importing export files another device uploaded. */
  importOptions?: ImportOptions;
  /** Called before an export from the server is imported (desktop: take a backup). */
  beforeImport?: () => Promise<void>;
  /** Set false to skip downloading exports this time (e.g. on a metered connection). */
  includeExports?: boolean;
  /** Safety stop for one call; the next call continues from the cursor. */
  maxPages?: number;
  now?: () => number;
}

export interface CloudPullResult {
  playsFetched: number;
  playsInserted: number;
  gapsAdded: number;
  editsUploaded: number;
  editsApplied: number;
  /** The server predates stream editing: edits stay on this device until it is redeployed. */
  editsUnsupported: boolean;
  /** Shared artwork: received from / sent to the server in this sync. */
  meta?: MetaSyncResult;
  exportsImported: { name: string; sha256: string }[];
  exportsFailed: { name: string; sha256: string; reason: string }[];
  importResult: ImportResult | null;
  status: CloudStatus | null;
}

async function cursors(db: DbAdapter, serverUrl: string) {
  // Cursors belong to one server. Pointing the app at another server starts
  // from zero, which is safe because applying data twice is a no-op.
  if ((await kvGet(db, K.server)) !== serverUrl) {
    await db.transaction([setKv(K.server, serverUrl), setKv(K.plays, "0"), setKv(K.gaps, "0"), setKv(K.exports, "0"), setKv(K.edits, "0"),
      // Every local edit goes to the new server.
      { sql: "UPDATE play_edits SET pending = 1" }]);
  }
  return {
    plays: Number((await kvGet(db, K.plays)) ?? 0),
    gaps: Number((await kvGet(db, K.gaps)) ?? 0),
    exports: Number((await kvGet(db, K.exports)) ?? 0),
    edits: Number((await kvGet(db, K.edits)) ?? 0),
  };
}

/** Pulls everything new from the server into the local database. */
export async function pullFromCloud(db: DbAdapter, cloud: CloudClient, opts: CloudPullOptions = {}): Promise<CloudPullResult> {
  const now = opts.now ?? Date.now;
  const out: CloudPullResult = { playsFetched: 0, playsInserted: 0, gapsAdded: 0, editsUploaded: 0, editsApplied: 0, editsUnsupported: false, exportsImported: [], exportsFailed: [], importResult: null, status: null };
  const cur = await cursors(db, cloud.url);
  const fromScratch = cur.plays === 0; // everything arrives below, contexts included
  const pendingExports = new Map<string, { name: string; sha256: string; seq: number; parts: number }>();
  let maxExportSeq = cur.exports;

  try {
    // Local edits go up first, so the pull below can't resurrect what was just deleted here.
    await pushEdits(db, cloud, out);
    for (let page = 0; page < (opts.maxPages ?? 200); page++) {
      const ch = await cloud.changes(cur);
      out.status = ch.status;
      // Plays and their cursor commit together, so a crash can't skip a page.
      const r = await ingestPlayHistory(db, ch.plays.items, {
        timeZone: opts.timeZone,
        dedupToleranceMs: opts.dedupToleranceMs,
        now: now(),
        detectGap: false, // the server detects gaps against its own continuous polling
        extra: [setKv(K.plays, String(ch.plays.next)), setKv(K.lastPull, String(now()))],
      });
      cur.plays = ch.plays.next;
      out.playsFetched += r.fetched;
      out.playsInserted += r.inserted;

      if (ch.gaps.length) {
        const stmts: Stmt[] = ch.gaps.map((g) => ({
          sql: "INSERT INTO sync_log(at, fetched, inserted, gap_from, gap_to) VALUES (?, 0, 0, ?, ?)",
          params: [g.detected_at, g.from, g.to],
        }));
        cur.gaps = Math.max(...ch.gaps.map((g) => g.id));
        await db.transaction([...stmts, setKv(K.gaps, String(cur.gaps))]);
        out.gapsAdded += ch.gaps.length;
      }
      if (ch.edits) {
        if (ch.edits.items.length) {
          const stmts = await remoteEditStmts(db, ch.edits.items);
          await db.transaction([...stmts, ...APPLY_EDITS, setKv(K.edits, String(ch.edits.next)), BUMP_DATA_REV]);
          out.editsApplied += ch.edits.items.length;
        }
        cur.edits = ch.edits.next;
      }
      for (const e of ch.exports) {
        pendingExports.set(e.sha256, e);
        maxExportSeq = Math.max(maxExportSeq, e.seq);
      }
      cur.exports = maxExportSeq;
      if (!ch.plays.more && !ch.edits?.more) break;
    }
  } catch (e) {
    await db.execute("INSERT INTO sync_log(at, fetched, inserted, error) VALUES (?, 0, 0, ?)", [now(), `Sync server: ${(e as Error).message ?? e}`]);
    throw e;
  }

  try {
    await backfillContexts(db, cloud, cur, fromScratch);
  } catch (e) {
    if (e instanceof CloudError && e.code === "offline") throw e;
    console.error("Fetching where earlier plays were started from failed; will retry", e);
  }

  // Artwork other devices already looked up, and ours for them. Never fails the sync.
  try {
    out.meta = await syncSharedMeta(db, cloud, { now });
  } catch (e) {
    if (e instanceof CloudError && e.code === "offline") throw e;
    console.error("Sharing artwork with the sync server failed; will retry", e);
  }

  if (opts.includeExports === false || pendingExports.size === 0) return out;

  // Download the files this device doesn't already have, verify them, and
  // import them together in one importer run.
  const files: ExportFile[] = [];
  const shas: { name: string; sha256: string }[] = [];
  for (const e of pendingExports.values()) {
    if (await kvGet(db, K.have(e.sha256))) continue;
    try {
      files.push({ name: e.name, text: await downloadExportFile(cloud, e.sha256, e.parts) });
      shas.push({ name: e.name, sha256: e.sha256 });
    } catch (err) {
      if (err instanceof CloudError && (err.code === "offline" || err.status >= 500)) throw err; // transient: retry next time
      const reason = (err as Error).message ?? String(err);
      out.exportsFailed.push({ name: e.name, sha256: e.sha256, reason });
      await db.transaction([setKv(K.failed(e.sha256), reason)]);
    }
  }
  if (files.length) {
    await opts.beforeImport?.();
    out.importResult = await importExport(db, files, { timeZone: opts.timeZone, dedupToleranceMs: opts.dedupToleranceMs, ...opts.importOptions });
    out.exportsImported = shas;
  }
  // Only now advance the export cursor: a crash before this re-imports, which is a no-op.
  await db.transaction([...shas.map((s) => setKv(K.have(s.sha256), String(now()))), setKv(K.exports, String(maxExportSeq))]);
  return out;
}

/**
 * Older versions threw away where a play was started from, although the
 * server always kept it. Once per server, read the plays this device already
 * has again and store only that. Plays themselves are not touched.
 */
async function backfillContexts(db: DbAdapter, cloud: CloudClient, cur: { plays: number; gaps: number; exports: number; edits: number }, haveAll: boolean): Promise<void> {
  if ((await kvGet(db, K.contexts)) === cloud.url) return;
  let after = haveAll ? cur.plays : 0;
  let changed = 0;
  while (after < cur.plays) {
    const { plays } = await cloud.changes({ ...cur, plays: after });
    const stmts = plays.items.filter((i) => i.track && Number.isFinite(Date.parse(i.played_at))).flatMap((i) => contextStmts(keyForApiTrack(i.track), Date.parse(i.played_at), i.context));
    if (stmts.length) changed += (await db.transaction(stmts)).reduce((n, r) => n + r.changes, 0);
    if (!plays.more || plays.next <= after) break;
    after = plays.next;
  }
  await db.transaction([setKv(K.contexts, cloud.url), ...(changed ? [BUMP_DATA_REV] : [])]);
}

async function pushEdits(db: DbAdapter, cloud: CloudClient, out: CloudPullResult): Promise<void> {
  for (let round = 0; round < 50; round++) {
    const { items, versions } = await pendingEditUploads(db, 100);
    if (!items.length) break;
    try {
      await cloud.pushEdits(items);
    } catch (e) {
      if (e instanceof CloudError && (e.status === 404 || e.status === 405)) {
        out.editsUnsupported = true;
        await db.transaction([setKv(K.editsUnsupported, "1")]);
        return;
      }
      if (e instanceof CloudError && e.code === "offline") throw e;
      // Anything else (a bad batch, a server error): keep the edits pending and still pull.
      console.error("Uploading stream edits failed; will retry", e);
      return;
    }
    await markEditsUploaded(db, items, versions);
    out.editsUploaded += items.length;
  }
  if ((await kvGet(db, K.editsUnsupported)) === "1") await db.transaction([setKv(K.editsUnsupported, "0")]);
}

/** Last successful pull, for the settings screen. */
export async function cloudSyncState(db: DbAdapter) {
  return {
    server: (await kvGet(db, K.server)) ?? null,
    lastPullAt: Number((await kvGet(db, K.lastPull)) ?? 0) || null,
    playsCursor: Number((await kvGet(db, K.plays)) ?? 0),
    editsUnsupported: (await kvGet(db, K.editsUnsupported)) === "1",
  };
}

// ---------------------------------------------------------------- export upload

/** gzip bytes per part; base64 makes it ~1.33 MB, under D1's 2 MB row limit. */
export const EXPORT_PART_BYTES = 1_000_000;

export interface UploadResult {
  uploaded: string[];
  alreadyOnServer: string[];
  ignored: string[];
}

/**
 * Uploads export files to the server so every other device imports them
 * too. Only Streaming_History_Audio_*.json files are sent. Each file is
 * identified by the SHA-256 of its text, so uploading the same export from
 * two devices stores it once. Call after a successful local import, passing
 * `db` so this device records that it already has those files.
 */
export async function uploadExportFiles(
  cloud: CloudClient,
  files: readonly ExportFile[],
  opts: { db?: DbAdapter; onProgress?: (p: { file: string; part: number; parts: number; fileIndex: number; files: number }) => void } = {},
): Promise<UploadResult> {
  const res: UploadResult = { uploaded: [], alreadyOnServer: [], ignored: [] };
  const audio = files.filter((f) => {
    const ok = isAudioHistoryFile(f.name);
    if (!ok) res.ignored.push(f.name);
    return ok;
  });
  for (const [fileIndex, f] of audio.entries()) {
    const name = f.name.split(/[\\/]/).pop() ?? f.name;
    // IP addresses and other fields Trackr doesn't use never leave the device.
    const raw = new TextEncoder().encode(stripExportText(f.text));
    const sha = await sha256Hex(raw);
    const gz = await gzip(raw);
    const parts = Math.max(1, Math.ceil(gz.length / EXPORT_PART_BYTES));
    let already = false;
    for (let n = 0; n < parts; n++) {
      opts.onProgress?.({ file: name, part: n + 1, parts, fileIndex, files: audio.length });
      const r = await cloud.putExportPart(sha, n, { parts, name, rawBytes: raw.length }, toBase64(gz.subarray(n * EXPORT_PART_BYTES, (n + 1) * EXPORT_PART_BYTES)));
      if (r.complete && r.already) {
        already = true;
        break;
      }
    }
    if (!already) await cloud.completeExport(sha);
    (already ? res.alreadyOnServer : res.uploaded).push(name);
    if (opts.db) await opts.db.transaction([setKv(K.have(sha), String(Date.now()))]);
  }
  return res;
}

export async function downloadExportFile(cloud: CloudClient, sha: string, parts: number): Promise<string> {
  const chunks: Uint8Array[] = [];
  for (let n = 0; n < parts; n++) chunks.push(fromBase64(await cloud.getExportPart(sha, n)));
  const raw = await gunzip(concat(chunks));
  if ((await sha256Hex(raw)) !== sha) throw new Error("Downloaded export file does not match its checksum.");
  return new TextDecoder().decode(raw);
}

// ---------------------------------------------------------------- byte helpers (web APIs only)

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array> {
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}
export const gzip = (b: Uint8Array) => pipe(b, new CompressionStream("gzip"));
export const gunzip = (b: Uint8Array) => pipe(b, new DecompressionStream("gzip"));

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
