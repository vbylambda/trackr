import initSqlJs from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import { migrate } from "@core/db/schema";
import { importExport } from "@core/importer/export-importer";
import { LocalTimeConverter } from "@core/util/time";
import { BUMP_DATA_REV, type Stmt } from "@core/db/adapter";
import { SqlJsAdapter } from "./sqljs-adapter";
import { EngineStats, makeEditsApi } from "./engine-source";
import { addDemoDuplicates, demoPodcasts, buildLibrary, generateHistory, coverArt, artistArt, rng, type SynthArtist, type SynthTrack } from "./synth";
import type { DataSource, NowPlaying, NowPlayingSource, StatsSettings } from "./types";

/**
 * The browser demo: sql.js + the real core migrations, importer and stats
 * engine, fed ~3 years of synthetic export rows. A fake player advances
 * through tracks and writes an API-style play each time a track ends, so the
 * live-update path is exercised too.
 */
export async function createDemoSource(opts: { onProgress?: (msg: string) => void; settings?: Partial<StatsSettings> } = {}): Promise<DataSource> {
  const say = opts.onProgress ?? (() => {});
  say("Starting SQLite");
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const db = new SqlJsAdapter(new SQL.Database());
  await migrate(db);

  say("Generating a synthetic listening history");
  const lib = buildLibrary();
  const now = Date.now();
  const rows = generateHistory(lib, now - 20 * 60_000, 3 * 365 + 40);
  addDemoDuplicates(rows, lib);
  rows.push(...demoPodcasts(now));
  // Split by year like the real export does.
  const byYear = new Map<string, typeof rows>();
  for (const r of rows) {
    const y = r.ts.slice(0, 4);
    if (!byYear.has(y)) byYear.set(y, []);
    byYear.get(y)!.push(r);
  }
  const files = [...byYear].map(([y, rs], i) => ({ name: `Streaming_History_Audio_${y}_${i}.json`, text: JSON.stringify(rs) }));

  say(`Importing ${rows.length.toLocaleString()} plays through the real importer`);
  await importExport(db, files, { timeZone: opts.settings?.timeZone });

  say("Adding artwork to most items (simulated enrichment)");
  const art = await fakeEnrichment(db, lib);

  await fakeContexts(db);

  const stats = new EngineStats(db, opts.settings);
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());

  const tracks = lib.flatMap((a) => a.albums.flatMap((al) => al.tracks));
  const player = new FakePlayer(lib, art, async (t, msPlayed) => {
    await insertApiPlay(db, t, Date.now(), msPlayed, stats.settings.timeZone);
    emit();
  });

  return {
    kind: "demo",
    label: "Demo library (synthetic data, real engine)",
    stats,
    getStatsSettings: () => stats.settings,
    setStatsSettings(patch) {
      stats.setSettings(patch);
      emit();
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    nowPlaying: player,
    hasData: async () => true,
    enrichmentStatus: () => stats.enrichmentStatus(),
    edits: makeEditsApi(db, () => stats.settings.timeZone, emit),
    syncGaps: async () => [{ from: now - 41 * 86_400_000, to: now - 39.6 * 86_400_000, at: now - 39 * 86_400_000 }],
    async simulatePlay() {
      const t = tracks[Math.floor(Math.random() * tracks.length)];
      await insertApiPlay(db, t, Date.now(), t.durationMs, stats.settings.timeZone);
      emit();
    },
  };
}

async function fakeEnrichment(db: SqlJsAdapter, lib: SynthArtist[]): Promise<Map<string, string>> {
  const art = new Map<string, string>();
  const r = rng(99);
  let n = 0;
  const stmts: Stmt[] = [];
  for (const a of lib) {
    // Leave ~20% of artists and ~15% of albums without art, as a real
    // half-finished enrichment would.
    if (r() < 0.8) {
      const id = `demoartist${n++}`;
      const img = artistArt(a.hue, n * 31);
      stmts.push({
        sql: "INSERT INTO artists(artist_id, name, image_url, image_small, genres, enriched_at) VALUES (?,?,?,?,?,?)",
        params: [id, a.name, img, img, JSON.stringify(a.genres), Date.now()],
      });
    }
    a.albums.forEach((al, i) => {
      if (r() < 0.15) return;
      const id = `demoalbum${n++}`;
      const img = coverArt(al.hue, al.style, n * 17);
      art.set(`${a.name}|${al.name}`, img);
      stmts.push({
        sql: "INSERT INTO albums(album_id, name, album_type, release_date, image_url, image_small, artist_name) VALUES (?,?,?,?,?,?,?)",
        params: [id, al.name, "album", `${2012 + ((n + i) % 13)}-0${1 + (n % 9)}-1${n % 9}`, img, img, a.name],
      });
      for (const t of al.tracks) {
        stmts.push({
          sql: "UPDATE tracks SET album_id = ?, duration_ms = ?, enriched_at = ? WHERE track_key = ?",
          params: [id, t.durationMs, Date.now(), t.uri],
        });
      }
    });
  }
  // Every fourth artist with a photo is featured on the previous one's first album, so featured credits show up.
  const known = lib.filter((a) => stmts.some((s) => s.sql.startsWith("INSERT INTO artists") && s.params![1] === a.name));
  known.forEach((a, i) => {
    const host = known[i - 1];
    if (i % 4 !== 1 || !host) return;
    for (const t of host.albums[0]!.tracks.slice(0, 3)) {
      stmts.push({
        sql: "INSERT OR IGNORE INTO track_artists(track_key, artist_id, position) SELECT t.track_key, a.artist_id, 1 FROM tracks t, artists a WHERE t.track_key = ? AND a.name = ?",
        params: [t.uri, a.name],
      });
    }
  });
  await db.transaction([...stmts, BUMP_DATA_REV]);
  return art;
}

/** Gives the last weeks of plays the playlist, album or artist page they were started from, as live plays have. */
async function fakeContexts(db: SqlJsAdapter): Promise<void> {
  const lists = ["Morning commute", "Late night drive", "Focus", "Gym", "Sunday slow", "Summer 2026", null];
  const r = rng(5);
  const plays = await db.select<{ track_key: string; ts: number; artist: string }>(
    "SELECT p.track_key, p.ts, t.artist_name AS artist FROM plays p JOIN tracks t USING (track_key) WHERE p.ts > ? ORDER BY p.ts", [Date.now() - 45 * 86_400_000]);
  const stmts: Stmt[] = lists.map((name, i) => ({ sql: "INSERT INTO playlists(uri, name, checked_at, failed) VALUES (?, ?, ?, ?)", params: [`spotify:playlist:demo${i}`, name, Date.now(), name ? 0 : 1] }));
  let at: [string, string] = ["playlist", "spotify:playlist:demo0"];
  for (const p of plays) {
    if (r() < 0.2) {
      const x = r();
      at = x < 0.55 ? ["playlist", `spotify:playlist:demo${Math.floor(r() * r() * lists.length)}`]
        : x < 0.75 ? ["collection", "spotify:collection"] : x < 0.9 ? ["album", "spotify:album:demo"] : ["artist", "spotify:artist:demo"];
    }
    stmts.push({ sql: "INSERT OR IGNORE INTO play_contexts(track_key, ts, type, uri) VALUES (?, ?, ?, ?)", params: [p.track_key, p.ts, ...at] });
  }
  await db.transaction(stmts);
}

async function insertApiPlay(db: SqlJsAdapter, t: SynthTrack, endMs: number, msPlayed: number, tz: string) {
  const local = new LocalTimeConverter(tz).toLocal(endMs);
  await db.transaction([
    {
      sql: `INSERT OR IGNORE INTO plays(ts, ts_local, ms_played, ms_estimated, track_key, source, platform, platform_family)
            VALUES (?, ?, ?, 1, ?, 'api', 'windows', 'windows')`,
      params: [endMs, local, msPlayed, t.uri],
    },
    BUMP_DATA_REV,
  ]);
}

/** Pretends to be the Spotify player. Plays a weighted-random track, pauses now and then. */
class FakePlayer implements NowPlayingSource {
  private subs = new Set<(np: NowPlaying) => void>();
  private state: NowPlaying;
  private track: SynthTrack;
  private timer: ReturnType<typeof setInterval> | null = null;
  private r = rng(Date.now() % 100000);

  constructor(private lib: SynthArtist[], private art: Map<string, string>, private onFinish: (t: SynthTrack, ms: number) => Promise<void>) {
    this.track = this.pick();
    this.state = this.snapshot("playing", Math.floor(this.track.durationMs * 0.35));
  }

  private pick(): SynthTrack {
    const top = this.lib.slice().sort((a, b) => b.base - a.base).slice(0, 12);
    const a = top[Math.floor(this.r() * top.length)];
    const ts = a.albums.flatMap((x) => x.tracks);
    return ts[Math.floor(this.r() * Math.min(ts.length, 6))];
  }

  private snapshot(state: NowPlaying["state"], progressMs: number): NowPlaying {
    const t = this.track;
    return {
      state,
      trackKey: t.uri,
      name: t.name,
      artistName: t.artist,
      albumName: t.album,
      imageUrl: this.art.get(`${t.artist}|${t.album}`) ?? null,
      progressMs,
      durationMs: t.durationMs,
      fetchedAt: Date.now(),
    };
  }

  private tick = () => {
    const s = this.state;
    if (s.state === "playing") {
      const p = (s.progressMs ?? 0) + (Date.now() - s.fetchedAt);
      if (p >= this.track.durationMs) {
        void this.onFinish(this.track, this.track.durationMs);
        this.track = this.pick();
        this.state = this.snapshot("playing", 0);
      } else if (this.r() < 0.004) {
        this.state = this.snapshot("paused", p);
      } else {
        this.state = this.snapshot("playing", p);
      }
    } else if (this.r() < 0.08) {
      this.state = this.snapshot("playing", s.progressMs ?? 0);
    }
    this.subs.forEach((cb) => cb(this.state));
  };

  subscribe(cb: (np: NowPlaying) => void) {
    this.subs.add(cb);
    cb(this.state);
    // Same cadence the real poller uses while the window is visible.
    this.timer ??= setInterval(this.tick, 5000);
    return () => {
      this.subs.delete(cb);
      if (this.subs.size === 0 && this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }
}
