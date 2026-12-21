import type { DbAdapter, SqlValue } from "../db/adapter.js";
import { localDateMs, localDateString } from "../util/time.js";
import { FEATURED_CREDITS } from "./credits.js";
import type { DateRange, Granularity, RankBy } from "./engine.js";

/**
 * "Insights": the stats that need to walk plays in order (gaps, streaks,
 * sessions, per-month rankings, z-scores, bar chart races...).
 *
 * Doing these in SQL would mean window functions over every play for every
 * card, and each `select` through tauri-plugin-sql crosses IPC as JSON. So
 * instead the counted plays are loaded ONCE per data revision into compact
 * typed arrays (one packed string per year crosses IPC, not 100k objects),
 * and every insight is a linear pass in JS. On 300k plays the load is the
 * only noticeable cost; each insight then takes a few milliseconds.
 *
 * Time is local wall-clock time (`ts_local`, see schema.ts). A play's
 * timestamp is when it ended; its start is ts - ms_played.
 */

export type EntityKind = "artist" | "track" | "album";

export interface Entity {
  kind: EntityKind;
  /** trackKey for tracks, artist name for artists, album name for albums. */
  key: string;
  name: string;
  /** The artist, for tracks and albums. */
  artistName: string | null;
  image: string | null;
}

/** Minimum streams (in the period) for an item to count as "notable" in lists where one-offs would be noise. */
export interface Notability {
  artist: number;
  track: number;
  album: number;
}
export const DEFAULT_NOTABILITY: Notability = { artist: 50, track: 25, album: 40 };

const DAY = 86_400_000;
const NONE: readonly number[] = [];

export interface PlayLogData {
  /** Local end time (ms), ascending. */
  ts: Float64Array;
  ms: Int32Array;
  /** Dense track index per play. */
  track: Int32Array;
  /** `featured`: artists credited besides the main one (see credits.ts); absent when there are none. */
  tracks: { key: string; name: string; artist: number; album: number; image: string | null; featured?: number[] }[];
  artists: { name: string; image: string | null }[];
  albums: { name: string; artist: number; image: string | null }[];
}

/** Loads counted plays (per the engine's filter) into a PlayLog. */
export async function loadPlayLog(db: DbAdapter, filterSql: string, filterParams: SqlValue[]): Promise<PlayLogData> {
  // Merged-away tracks (canon_key set, see edits/merges.ts) come last and share the kept track's entry.
  const trackRows = await db.select<{ id: number; k: string; n: string; a: string; al: string | null; img: string | null; c: string | null }>(
    `SELECT t.rowid AS id, t.track_key AS k, t.name AS n, t.artist_name AS a, t.album_name AS al, alb.image_small AS img, t.canon_key AS c
       FROM tracks t LEFT JOIN albums alb ON alb.album_id = t.album_id
      ORDER BY t.canon_key IS NOT NULL`,
  );
  const keyToIdx = new Map<string, number>();
  const artistImgs = await db.select<{ name: string; img: string }>(
    "SELECT name, image_small AS img FROM artists WHERE image_small IS NOT NULL",
  );
  const artistImg = new Map(artistImgs.map((r) => [r.name.toLowerCase(), r.img]));
  const rowToIdx = new Map<number, number>();
  const artistIdx = new Map<string, number>();
  const albumIdx = new Map<string, number>();
  const data: PlayLogData = { ts: new Float64Array(0), ms: new Int32Array(0), track: new Int32Array(0), tracks: [], artists: [], albums: [] };
  for (const r of trackRows) {
    const kept = r.c === null ? undefined : keyToIdx.get(r.c);
    if (kept !== undefined) {
      rowToIdx.set(r.id, kept);
      continue;
    }
    const ak = r.a.toLowerCase();
    let ai = artistIdx.get(ak);
    if (ai === undefined) {
      ai = data.artists.length;
      artistIdx.set(ak, ai);
      data.artists.push({ name: r.a, image: artistImg.get(ak) ?? null });
    }
    let bi = -1;
    if (r.al !== null) {
      const bk = ak + "|" + r.al.toLowerCase();
      const found = albumIdx.get(bk);
      if (found === undefined) {
        bi = data.albums.length;
        albumIdx.set(bk, bi);
        data.albums.push({ name: r.al, artist: ai, image: r.img });
      } else {
        bi = found;
        if (!data.albums[bi]!.image && r.img) data.albums[bi]!.image = r.img;
      }
    }
    rowToIdx.set(r.id, data.tracks.length);
    keyToIdx.set(r.k, data.tracks.length);
    data.tracks.push({ key: r.k, name: r.n, artist: ai, album: bi, image: r.img });
  }

  const featured = await db.select<{ k: string; a: string }>(
    `SELECT c.track_key AS k, c.name AS a FROM ${FEATURED_CREDITS} c JOIN tracks t ON t.track_key = c.track_key
      WHERE t.canon_key IS NULL ORDER BY c.track_key, c.name`,
  );
  for (const r of featured) {
    const track = data.tracks[keyToIdx.get(r.k) ?? -1];
    if (!track) continue;
    const ak = r.a.toLowerCase();
    let ai = artistIdx.get(ak);
    if (ai === undefined) {
      ai = data.artists.length;
      artistIdx.set(ak, ai);
      data.artists.push({ name: r.a, image: artistImg.get(ak) ?? null });
    }
    if (ai !== track.artist && !track.featured?.includes(ai)) (track.featured ??= []).push(ai);
  }

  const [span] = await db.select<{ lo: number | null; hi: number | null; n: number }>(
    `SELECT MIN(p.ts_local) AS lo, MAX(p.ts_local) AS hi, COUNT(*) AS n FROM plays p WHERE ${filterSql}`,
    filterParams,
  );
  const n = span?.n ?? 0;
  const ts = new Float64Array(n);
  const ms = new Int32Array(n);
  const track = new Int32Array(n);
  if (n && span?.lo != null && span.hi != null) {
    // One packed string per year keeps each IPC payload a few MB at most.
    let i = 0;
    const y0 = new Date(span.lo).getUTCFullYear();
    const y1 = new Date(span.hi).getUTCFullYear();
    for (let y = y0; y <= y1; y++) {
      const [row] = await db.select<{ s: string | null }>(
        `SELECT group_concat(x, ';') AS s FROM (
           SELECT p.ts_local || ',' || p.ms_played || ',' || t.rowid AS x
             FROM plays p JOIN tracks t ON t.track_key = p.track_key
            WHERE ${filterSql} AND p.ts_local >= ? AND p.ts_local < ?
            ORDER BY p.ts_local)`,
        [...filterParams, Date.UTC(y, 0, 1), Date.UTC(y + 1, 0, 1)],
      );
      if (!row?.s) continue;
      for (const part of row.s.split(";")) {
        if (i >= n) break; // plays arrived between the count and this read
        const a = part.indexOf(",");
        const b = part.indexOf(",", a + 1);
        const idx = rowToIdx.get(Number(part.slice(b + 1)));
        if (idx === undefined) continue;
        ts[i] = Number(part.slice(0, a));
        ms[i] = Number(part.slice(a + 1, b));
        track[i] = idx;
        i++;
      }
    }
    data.ts = ts.subarray(0, i);
    data.ms = ms.subarray(0, i);
    data.track = track.subarray(0, i);
    // group_concat keeps the subquery order in practice; make sure.
    let sorted = true;
    for (let k = 1; k < i && sorted; k++) if (data.ts[k]! < data.ts[k - 1]!) sorted = false;
    if (!sorted) {
      const order = Array.from({ length: i }, (_, k) => k).sort((p, q) => data.ts[p]! - data.ts[q]!);
      data.ts = Float64Array.from(order, (k) => ts[k]!);
      data.ms = Int32Array.from(order, (k) => ms[k]!);
      data.track = Int32Array.from(order, (k) => track[k]!);
    }
  }
  return data;
}

// ------------------------------------------------------------------ result types

export interface Ranked<T> {
  /** Total number of items that qualified (the list itself is capped). */
  total: number;
  items: T[];
}
export interface GapItem { entity: Entity; gapMs: number; fromTs: number; toTs: number; plays: number }
export interface WeeksItem { entity: Entity; weeks: number; plays: number }
export interface TracksPerArtistItem { entity: Entity; tracks: number; plays: number; ms: number }
export interface AvgPerTrackItem { entity: Entity; tracks: number; plays: number; ms: number; avgPlays: number; avgMs: number }
export interface AvgDateItem { entity: Entity; avgTs: number; firstTs: number; lastTs: number; plays: number }
export interface AvgDeltaItem { entity: Entity; avgGapMs: number; plays: number; firstTs: number; lastTs: number }
export interface PlayStreakItem { entity: Entity; length: number; fromTs: number; toTs: number; ms: number }
export interface DayStreak { days: number; from: string; to: string; ongoing: boolean }
export interface PeriodItem { key: string; plays: number; ms: number; topArtist: Entity | null; topArtistPlays: number }
export interface ArtistDayItem { entity: Entity; day: string; plays: number; ms: number }
export interface SessionItem { startTs: number; endTs: number; durationMs: number; plays: number; ms: number; topArtist: Entity | null; artists: number }
export interface MonthCountItem { month: string; count: number; plays: number; examples: { entity: Entity; plays: number; ms: number }[] }
export interface DebutItem { entity: Entity; month: string; plays: number; ms: number; firstTs: number }
export interface AnniversaryItem { entity: Entity; years: number; firstTs: number; date: string; plays: number; daysAway: number }
export interface MetricBucket { key: string; plays: number; ms: number; artists: number; tracks: number; albums: number }
export interface ScatterArtist { entity: Entity; tracks: number; plays: number; ms: number }
export interface MonthTopItem { month: string; entity: Entity | null; plays: number; ms: number; totalPlays: number; totalMs: number }
export interface MonthZItem { month: string; entity: Entity | null; z: number; plays: number; mean: number; sd: number }
export interface DiversityBucket { key: string; effective: number; distinct: number; plays: number; topShare: number }
export interface DiscoverySeries { years: number[]; buckets: { key: string; plays: number[]; ms: number[] }[] }
export interface CumulativeSeries { keys: string[]; series: { entity: Entity; /** Index into the requested keys. */ keyIndex: number; plays: number[]; ms: number[] }[] }
export interface RaceData { entities: Entity[]; frames: { key: string; ids: number[]; values: number[] }[] }
export interface ScatterPoints { ts: Float64Array; ms: Int32Array; artist: Int32Array; artists: Entity[] }

export type MilestoneMetric = "plays" | "hours" | "artists" | "tracks";
export interface MilestoneReached { metric: MilestoneMetric; value: number; ts: number; /** The track or artist that got you there. */ entity: Entity }
export interface MilestoneNext {
  metric: MilestoneMetric;
  current: number;
  /** The milestone before (0 if none), so progress can be drawn between the two. */
  previous: number;
  next: number;
  /** Local date it is reached at the pace of the last 90 days; null when that is over 5 years away. */
  eta: string | null;
}
export interface ItemMilestone { entity: Entity; value: number; ts: number; plays: number }
export interface ItemNearMilestone { entity: Entity; next: number; plays: number; toGo: number }
export interface ForgottenItem { entity: Entity; plays: number; ms: number; lastTs: number; /** Calendar year you played it most. */ bestYear: number; bestYearPlays: number }
export interface FindItem { entity: Entity; firstTs: number; plays: number }

/** Milestones per metric; past the last one they repeat at its `step`. */
const MILESTONES: Record<MilestoneMetric, { at: number[]; step: number }> = {
  plays: { at: [1000, 5000, 10_000, 25_000, 50_000, 75_000, 100_000], step: 50_000 },
  hours: { at: [100, 500, 1000, 2500, 5000, 7500, 10_000], step: 2500 },
  artists: { at: [100, 250, 500, 1000, 2500, 5000], step: 2500 },
  tracks: { at: [500, 1000, 2500, 5000, 10_000], step: 5000 },
};
const ITEM_MILESTONES: Record<EntityKind, { at: number[]; step: number }> = {
  artist: { at: [100, 250, 500, 1000], step: 1000 },
  track: { at: [50, 100, 250, 500], step: 250 },
  album: { at: [100, 250, 500, 1000], step: 500 },
};
/** The first milestone above `v`. */
export function nextMilestone({ at, step }: { at: number[]; step: number }, v: number): number {
  const last = at[at.length - 1]!;
  return at.find((x) => x > v) ?? last + step * (Math.floor((v - last) / step) + 1);
}
/** The last milestone at or below `v`, or 0. */
export function lastMilestone(m: { at: number[]; step: number }, v: number): number {
  const last = m.at[m.at.length - 1]!;
  if (v >= last) return last + m.step * Math.floor((v - last) / m.step);
  return m.at.filter((x) => x <= v).pop() ?? 0;
}

// ------------------------------------------------------------------ the engine

/**
 * All insights over one loaded PlayLog. Results are memoised per arguments;
 * callers must treat them as read-only.
 */
export class Insights {
  readonly n: number;
  private readonly day: Int32Array;
  private readonly month: Int32Array; // year*12 + (month-1)
  private readonly artistOf: Int32Array;
  private readonly albumOf: Int32Array;
  /** Per track: its main artist, then the featured ones. */
  private readonly creditsOf: readonly (readonly number[])[];
  private readonly one: number[] = [0];
  private readonly memo = new Map<string, unknown>();
  private entityCache: Record<EntityKind, (Entity | undefined)[]> = { artist: [], track: [], album: [] };

  constructor(readonly log: PlayLogData) {
    const n = (this.n = log.ts.length);
    this.day = new Int32Array(n);
    this.month = new Int32Array(n);
    let lastDay = NaN;
    let lastMonth = 0;
    for (let i = 0; i < n; i++) {
      const d = Math.floor(log.ts[i]! / DAY);
      this.day[i] = d;
      if (d !== lastDay) {
        const dt = new Date(d * DAY);
        lastMonth = dt.getUTCFullYear() * 12 + dt.getUTCMonth();
        lastDay = d;
      }
      this.month[i] = lastMonth;
    }
    this.artistOf = Int32Array.from(log.tracks, (t) => t.artist);
    this.albumOf = Int32Array.from(log.tracks, (t) => t.album);
    this.creditsOf = log.tracks.map((t) => [t.artist, ...(t.featured ?? [])]);
  }

  private cached<T>(name: string, args: unknown[], fn: () => T): T {
    const k = name + JSON.stringify(args);
    if (this.memo.has(k)) return this.memo.get(k) as T;
    const v = fn();
    this.memo.set(k, v);
    if (this.memo.size > 400) this.memo.delete(this.memo.keys().next().value!);
    return v;
  }

  // ---------------------------------------------------------------- helpers

  entity(kind: EntityKind, i: number): Entity {
    const c = this.entityCache[kind];
    let e = c[i];
    if (e) return e;
    const L = this.log;
    if (kind === "track") {
      const t = L.tracks[i]!;
      e = { kind, key: t.key, name: t.name, artistName: L.artists[t.artist]!.name, image: t.image };
    } else if (kind === "artist") {
      const a = L.artists[i]!;
      e = { kind, key: a.name, name: a.name, artistName: null, image: a.image };
    } else {
      const b = L.albums[i]!;
      e = { kind, key: b.name, name: b.name, artistName: L.artists[b.artist]!.name, image: b.image };
    }
    c[i] = e;
    return e;
  }

  private count(kind: EntityKind): number {
    return kind === "track" ? this.log.tracks.length : kind === "artist" ? this.log.artists.length : this.log.albums.length;
  }

  /** Every artist play i counts for: the main artist, then featured ones. */
  private artistsOf(i: number): readonly number[] {
    return this.creditsOf[this.log.track[i]!]!;
  }

  /**
   * Every entity play i counts for (none for a track without an album).
   * Loop over it at once: for tracks and albums the array is reused.
   */
  private ents(kind: EntityKind, i: number): readonly number[] {
    if (kind === "artist") return this.artistsOf(i);
    const e = this.ent(kind, i);
    if (e < 0) return NONE;
    this.one[0] = e;
    return this.one;
  }

  /**
   * Entity index of play i, or -1 (a track without an album). For artists
   * this is the main artist only: use it where plays are split into shares
   * that must add up, and `ents` where each artist is counted on its own.
   */
  private ent(kind: EntityKind, i: number): number {
    const t = this.log.track[i]!;
    return kind === "track" ? t : kind === "artist" ? this.artistOf[t]! : this.albumOf[t]!;
  }

  /** [lo, hi) play indices inside the range. */
  bounds(range: DateRange = {}): [number, number] {
    const ts = this.log.ts;
    const lo = range.from ? lowerBound(ts, localDateMs(range.from)) : 0;
    const hi = range.to ? lowerBound(ts, localDateMs(range.to) + DAY) : ts.length;
    return [lo, Math.max(lo, hi)];
  }

  private perEntity(kind: EntityKind, range: DateRange): { plays: Int32Array; ms: Float64Array } {
    return this.cached("perEntity", [kind, range], () => {
      const plays = new Int32Array(this.count(kind));
      const ms = new Float64Array(this.count(kind));
      const [lo, hi] = this.bounds(range);
      for (let i = lo; i < hi; i++) {
        for (const e of this.ents(kind, i)) {
          plays[e]!++;
          ms[e]! += this.log.ms[i]!;
        }
      }
      return { plays, ms };
    });
  }

  private bucketOf(g: Granularity, i: number, weekStart: 0 | 1): number {
    if (g === "day") return this.day[i]!;
    if (g === "month") return this.month[i]!;
    if (g === "year") return Math.floor(this.month[i]! / 12);
    return weekIndex(this.day[i]!, weekStart);
  }

  // ---------------------------------------------------------------- on this day

  /**
   * Items whose first-ever play falls on today's month and day in an earlier
   * year, plus the next ones coming up (within `windowDays`). Only notable
   * items (all-time streams), most played first.
   */
  anniversaries(kind: EntityKind, todayLocal: string, notable: Notability = DEFAULT_NOTABILITY, windowDays = 30): AnniversaryItem[] {
    return this.cached("anniv", [kind, todayLocal, notable, windowDays], () => {
      const min = notable[kind];
      const { plays } = this.perEntity(kind, {});
      const first = new Float64Array(this.count(kind)).fill(NaN);
      for (let i = 0; i < this.n; i++) {
        for (const e of this.ents(kind, i)) if (Number.isNaN(first[e]!)) first[e] = this.log.ts[i]!;
      }
      const today = localDateMs(todayLocal);
      const ty = Number(todayLocal.slice(0, 4));
      const out: AnniversaryItem[] = [];
      for (let e = 0; e < first.length; e++) {
        if (Number.isNaN(first[e]!) || plays[e]! < min) continue;
        const f = new Date(first[e]!);
        // Next anniversary on or after today (29 Feb falls back to 28 Feb).
        let y = ty;
        let at = anniversaryMs(f, y);
        if (at < today) at = anniversaryMs(f, ++y);
        const years = y - f.getUTCFullYear();
        if (years < 1) continue;
        const daysAway = Math.round((at - today) / DAY);
        if (daysAway > windowDays) continue;
        out.push({ entity: this.entity(kind, e), years, firstTs: first[e]!, date: localDateString(at), plays: plays[e]!, daysAway });
      }
      out.sort((a, b) => a.daysAway - b.daysAway || b.plays - a.plays);
      return out;
    });
  }

  // ---------------------------------------------------------------- per-item rankings

  /** Longest time between two consecutive streams of the same item, one row per item. */
  longestGaps(kind: EntityKind, range: DateRange = {}, notable: Notability = DEFAULT_NOTABILITY, limit = 100): Ranked<GapItem> {
    return this.cached("gaps", [kind, range, notable, limit], () => {
      const { plays } = this.perEntity(kind, range);
      const min = notable[kind];
      const N = this.count(kind);
      const last = new Float64Array(N).fill(NaN);
      const best = new Float64Array(N);
      const bestFrom = new Float64Array(N);
      const [lo, hi] = this.bounds(range);
      for (let i = lo; i < hi; i++) {
        const t = this.log.ts[i]!;
        for (const e of this.ents(kind, i)) {
          if (plays[e]! < min) continue;
          const l = last[e]!;
          if (!Number.isNaN(l) && t - l > best[e]!) {
            best[e] = t - l;
            bestFrom[e] = l;
          }
          last[e] = t;
        }
      }
      const rows: GapItem[] = [];
      for (let e = 0; e < N; e++) {
        if (best[e]! > 0) rows.push({ entity: this.entity(kind, e), gapMs: best[e]!, fromTs: bestFrom[e]!, toTs: bestFrom[e]! + best[e]!, plays: plays[e]! });
      }
      rows.sort((a, b) => b.gapMs - a.gapMs);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  /**
   * Weeks per item: `listened` counts distinct weeks with at least one
   * stream; `top` counts weeks the item was the most streamed of its kind.
   */
  weeks(kind: EntityKind, range: DateRange = {}, mode: "listened" | "top" = "listened", weekStart: 0 | 1 = 1, limit = 100): Ranked<WeeksItem> {
    return this.cached("weeks", [kind, range, mode, weekStart, limit], () => {
      const N = this.count(kind);
      const { plays } = this.perEntity(kind, range);
      const weeks = new Int32Array(N);
      const [lo, hi] = this.bounds(range);
      if (mode === "listened") {
        const lastWeek = new Int32Array(N).fill(-2147483648);
        for (let i = lo; i < hi; i++) {
          const w = weekIndex(this.day[i]!, weekStart);
          for (const e of this.ents(kind, i)) {
            if (lastWeek[e] === w) continue;
            lastWeek[e] = w;
            weeks[e]!++;
          }
        }
      } else {
        let i = lo;
        const cnt = new Map<number, number>();
        while (i < hi) {
          const w = weekIndex(this.day[i]!, weekStart);
          cnt.clear();
          for (; i < hi && weekIndex(this.day[i]!, weekStart) === w; i++) {
            for (const e of this.ents(kind, i)) cnt.set(e, (cnt.get(e) ?? 0) + 1);
          }
          let be = -1;
          let bv = 0;
          for (const [e, v] of cnt) if (v > bv || (v === bv && plays[e]! > plays[be]!)) { be = e; bv = v; }
          if (be >= 0) weeks[be]!++;
        }
      }
      const rows: WeeksItem[] = [];
      for (let e = 0; e < N; e++) if (weeks[e]! > 0) rows.push({ entity: this.entity(kind, e), weeks: weeks[e]!, plays: plays[e]! });
      rows.sort((a, b) => b.weeks - a.weeks || b.plays - a.plays);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  private tracksPerArtistRaw(range: DateRange): Int32Array {
    return this.cached("tpaRaw", [range], () => {
      const seen = new Uint8Array(this.log.tracks.length);
      const out = new Int32Array(this.log.artists.length);
      const [lo, hi] = this.bounds(range);
      for (let i = lo; i < hi; i++) {
        const t = this.log.track[i]!;
        if (!seen[t]) {
          seen[t] = 1;
          for (const a of this.creditsOf[t]!) out[a]!++;
        }
      }
      return out;
    });
  }

  /** Distinct tracks streamed per artist. */
  tracksPerArtist(range: DateRange = {}, limit = 100): Ranked<TracksPerArtistItem> {
    return this.cached("tpa", [range, limit], () => {
      const tr = this.tracksPerArtistRaw(range);
      const { plays, ms } = this.perEntity("artist", range);
      const rows: TracksPerArtistItem[] = [];
      for (let a = 0; a < tr.length; a++) if (tr[a]! > 0) rows.push({ entity: this.entity("artist", a), tracks: tr[a]!, plays: plays[a]!, ms: ms[a]! });
      rows.sort((a, b) => b.tracks - a.tracks || b.plays - a.plays);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  /** Artists by average streams (or minutes) per distinct track played. Notable artists only. */
  avgPerTrack(range: DateRange = {}, by: RankBy = "plays", notable: Notability = DEFAULT_NOTABILITY, limit = 100): Ranked<AvgPerTrackItem> {
    return this.cached("apt", [range, by, notable, limit], () => {
      const tr = this.tracksPerArtistRaw(range);
      const { plays, ms } = this.perEntity("artist", range);
      const rows: AvgPerTrackItem[] = [];
      for (let a = 0; a < tr.length; a++) {
        if (!tr[a] || plays[a]! < notable.artist) continue;
        rows.push({ entity: this.entity("artist", a), tracks: tr[a]!, plays: plays[a]!, ms: ms[a]!, avgPlays: plays[a]! / tr[a]!, avgMs: ms[a]! / tr[a]! });
      }
      rows.sort(by === "minutes" ? (a, b) => b.avgMs - a.avgMs : (a, b) => b.avgPlays - a.avgPlays);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  private firstLastSum(kind: EntityKind, range: DateRange) {
    return this.cached("fls", [kind, range], () => {
      const N = this.count(kind);
      const first = new Float64Array(N).fill(NaN);
      const last = new Float64Array(N);
      const sum = new Float64Array(N);
      const [lo, hi] = this.bounds(range);
      for (let i = lo; i < hi; i++) {
        const t = this.log.ts[i]!;
        for (const e of this.ents(kind, i)) {
          if (Number.isNaN(first[e]!)) first[e] = t;
          last[e] = t;
          sum[e]! += t;
        }
      }
      return { first, last, sum };
    });
  }

  /** Items by the average date of their streams: `oldest` first or `newest` first. */
  avgListenDate(kind: EntityKind, range: DateRange = {}, order: "oldest" | "newest" = "oldest", notable: Notability = DEFAULT_NOTABILITY, limit = 100): Ranked<AvgDateItem> {
    return this.cached("avgDate", [kind, range, order, notable, limit], () => {
      const { plays } = this.perEntity(kind, range);
      const { first, last, sum } = this.firstLastSum(kind, range);
      const rows: AvgDateItem[] = [];
      for (let e = 0; e < plays.length; e++) {
        if (!plays[e] || plays[e]! < notable[kind]) continue;
        rows.push({ entity: this.entity(kind, e), avgTs: sum[e]! / plays[e]!, firstTs: first[e]!, lastTs: last[e]!, plays: plays[e]! });
      }
      rows.sort(order === "oldest" ? (a, b) => a.avgTs - b.avgTs : (a, b) => b.avgTs - a.avgTs);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  /**
   * Average time between consecutive streams of an item: (last - first) /
   * (streams - 1). `shortest` = the items you return to most often.
   */
  avgDelta(kind: EntityKind, range: DateRange = {}, order: "shortest" | "longest" = "shortest", notable: Notability = DEFAULT_NOTABILITY, limit = 100): Ranked<AvgDeltaItem> {
    return this.cached("avgDelta", [kind, range, order, notable, limit], () => {
      const { plays } = this.perEntity(kind, range);
      const { first, last } = this.firstLastSum(kind, range);
      const rows: AvgDeltaItem[] = [];
      for (let e = 0; e < plays.length; e++) {
        if (plays[e]! < Math.max(2, notable[kind])) continue;
        rows.push({ entity: this.entity(kind, e), avgGapMs: (last[e]! - first[e]!) / (plays[e]! - 1), plays: plays[e]!, firstTs: first[e]!, lastTs: last[e]! });
      }
      rows.sort(order === "shortest" ? (a, b) => a.avgGapMs - b.avgGapMs : (a, b) => b.avgGapMs - a.avgGapMs);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  /** Most streams in a row of the same item (best run per item). */
  playStreaks(kind: EntityKind, range: DateRange = {}, limit = 100): Ranked<PlayStreakItem> {
    return this.cached("playStreaks", [kind, range, limit], () => {
      const N = this.count(kind);
      const best = new Map<number, PlayStreakItem>();
      const [lo, hi] = this.bounds(range);
      // The run each item is on: where it began, its last play and its time.
      const start = new Int32Array(N);
      const last = new Int32Array(N).fill(-2);
      const runMs = new Float64Array(N);
      for (let i = lo; i < hi; i++) {
        for (const e of this.ents(kind, i)) {
          if (last[e] !== i - 1) {
            start[e] = i;
            runMs[e] = 0;
          }
          last[e] = i;
          runMs[e]! += this.log.ms[i]!;
          const from = start[e]!;
          const len = i - from + 1;
          const cur = best.get(e);
          if (len < 2 || (cur && len <= cur.length)) continue;
          best.set(e, { entity: this.entity(kind, e), length: len, fromTs: this.log.ts[from]! - this.log.ms[from]!, toTs: this.log.ts[i]!, ms: runMs[e]! });
        }
      }
      const rows = [...best.values()].sort((a, b) => b.length - a.length || b.ms - a.ms);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  // ---------------------------------------------------------------- days and records

  /**
   * Runs of consecutive days with at least one stream, and without any. The
   * "not listened" runs only cover days between your first stream and today
   * (or the end of the range). Longest first.
   */
  dayStreaks(range: DateRange = {}, todayLocal?: string, limit = 50): { listened: Ranked<DayStreak>; notListened: Ranked<DayStreak> } {
    return this.cached("dayStreaks", [range, todayLocal, limit], () => {
      const [lo, hi] = this.bounds(range);
      const days: number[] = [];
      for (let i = lo; i < hi; i++) if (days[days.length - 1] !== this.day[i]) days.push(this.day[i]!);
      const today = todayLocal ? Math.floor(localDateMs(todayLocal) / DAY) : days[days.length - 1] ?? 0;
      const endDay = Math.min(range.to ? Math.floor(localDateMs(range.to) / DAY) : today, today);
      const startDay = range.from ? Math.max(Math.floor(localDateMs(range.from) / DAY), days[0] ?? Infinity) : days[0] ?? 0;
      const listened: DayStreak[] = [];
      const notListened: DayStreak[] = [];
      const ds = (d: number) => localDateString(d * DAY);
      for (let k = 0; k < days.length; ) {
        let j = k;
        while (j + 1 < days.length && days[j + 1] === days[j]! + 1) j++;
        listened.push({ days: j - k + 1, from: ds(days[k]!), to: ds(days[j]!), ongoing: days[j]! >= today - 1 && days[j]! >= endDay - 1 });
        const nextStart = j + 1 < days.length ? days[j + 1]! : endDay + 1;
        if (nextStart - days[j]! > 1) {
          const a = days[j]! + 1;
          const b = Math.min(nextStart - 1, endDay);
          if (b >= a) notListened.push({ days: b - a + 1, from: ds(a), to: ds(b), ongoing: j + 1 >= days.length && b >= today });
        }
        k = j + 1;
      }
      // A range that starts before the first listen in it begins with a silent run.
      if (days.length && range.from && startDay < days[0]!) {
        notListened.push({ days: days[0]! - startDay, from: ds(startDay), to: ds(days[0]! - 1), ongoing: false });
      }
      listened.sort((a, b) => b.days - a.days || (a.to < b.to ? 1 : -1));
      notListened.sort((a, b) => b.days - a.days || (a.to < b.to ? 1 : -1));
      return {
        listened: { total: listened.length, items: listened.slice(0, limit) },
        notListened: { total: notListened.length, items: notListened.slice(0, limit) },
      };
    });
  }

  /** Days, weeks, months or years with the most streams (or minutes), with each one's top artist. */
  topPeriods(g: Granularity, range: DateRange = {}, by: RankBy = "plays", weekStart: 0 | 1 = 1, limit = 50): Ranked<PeriodItem> {
    return this.cached("topPeriods", [g, range, by, weekStart, limit], () => {
      const rows: PeriodItem[] = [];
      const [lo, hi] = this.bounds(range);
      const cnt = new Map<number, number>();
      for (let i = lo; i < hi; ) {
        const b = this.bucketOf(g, i, weekStart);
        let plays = 0;
        let ms = 0;
        cnt.clear();
        for (; i < hi && this.bucketOf(g, i, weekStart) === b; i++) {
          plays++;
          ms += this.log.ms[i]!;
          for (const a of this.artistsOf(i)) cnt.set(a, (cnt.get(a) ?? 0) + 1);
        }
        let ba = -1;
        let bv = 0;
        for (const [a, v] of cnt) if (v > bv) { ba = a; bv = v; }
        rows.push({ key: bucketKey(g, b, weekStart), plays, ms, topArtist: ba >= 0 ? this.entity("artist", ba) : null, topArtistPlays: bv });
      }
      rows.sort(by === "minutes" ? (a, b) => b.ms - a.ms : (a, b) => b.plays - a.plays || b.ms - a.ms);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  /** Most streams of one artist on a single day. */
  topArtistDays(range: DateRange = {}, by: RankBy = "plays", limit = 50): Ranked<ArtistDayItem> {
    return this.cached("artistDays", [range, by, limit], () => {
      const rows: ArtistDayItem[] = [];
      const [lo, hi] = this.bounds(range);
      const cnt = new Map<number, [number, number]>();
      for (let i = lo; i < hi; ) {
        const d = this.day[i]!;
        cnt.clear();
        for (; i < hi && this.day[i] === d; i++) {
          for (const a of this.artistsOf(i)) {
            const c = cnt.get(a);
            if (c) { c[0]++; c[1] += this.log.ms[i]!; } else cnt.set(a, [1, this.log.ms[i]!]);
          }
        }
        for (const [a, [p, m]] of cnt) if (p >= 2) rows.push({ entity: this.entity("artist", a), day: localDateString(d * DAY), plays: p, ms: m });
      }
      rows.sort(by === "minutes" ? (a, b) => b.ms - a.ms : (a, b) => b.plays - a.plays || b.ms - a.ms);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  /**
   * Listening sessions: streams separated by less than `gapMinutes` of
   * silence (from one stream's end to the next one's start). Longest first.
   */
  sessions(range: DateRange = {}, gapMinutes = 20, limit = 50): Ranked<SessionItem> & { count: number; avgMs: number } {
    return this.cached("sessions", [range, gapMinutes, limit], () => {
      const gap = gapMinutes * 60_000;
      const rows: SessionItem[] = [];
      const [lo, hi] = this.bounds(range);
      const cnt = new Map<number, number>();
      let totalDur = 0;
      for (let i = lo; i < hi; ) {
        const start = this.log.ts[i]! - this.log.ms[i]!;
        let end = this.log.ts[i]!;
        let ms = 0;
        let j = i;
        cnt.clear();
        for (; j < hi; j++) {
          const s = this.log.ts[j]! - this.log.ms[j]!;
          if (j > i && s - end > gap) break;
          end = Math.max(end, this.log.ts[j]!);
          ms += this.log.ms[j]!;
          for (const a of this.artistsOf(j)) cnt.set(a, (cnt.get(a) ?? 0) + 1);
        }
        let ba = -1;
        let bv = 0;
        for (const [a, v] of cnt) if (v > bv) { ba = a; bv = v; }
        const dur = end - start;
        totalDur += dur;
        rows.push({ startTs: start, endTs: end, durationMs: dur, plays: j - i, ms, topArtist: ba >= 0 ? this.entity("artist", ba) : null, artists: cnt.size });
        i = j;
      }
      const count = rows.length;
      rows.sort((a, b) => b.durationMs - a.durationMs);
      return { total: count, count, avgMs: count ? totalDur / count : 0, items: rows.slice(0, limit) };
    });
  }

  // ---------------------------------------------------------------- months

  private firstPlayIndex(kind: EntityKind): Int32Array {
    return this.cached("firstIdx", [kind], () => {
      const first = new Int32Array(this.count(kind)).fill(-1);
      for (let i = 0; i < this.n; i++) {
        for (const e of this.ents(kind, i)) if (first[e] === -1) first[e] = i;
      }
      return first;
    });
  }

  /** Months ranked by how many items you heard for the first time ever, with the three most-streamed of them. */
  monthlyNew(kind: EntityKind, range: DateRange = {}, limit = 60): Ranked<MonthCountItem> {
    return this.cached("monthlyNew", [kind, range, limit], () => {
      const first = this.firstPlayIndex(kind);
      const [lo, hi] = this.bounds(range);
      return this.rankMonths(kind, lo, hi, limit, (e, i) => this.month[first[e]!] === this.month[i]);
    });
  }

  /** Months ranked by distinct items streamed, with the three most-streamed. */
  monthlyUnique(kind: EntityKind, range: DateRange = {}, limit = 60): Ranked<MonthCountItem> {
    return this.cached("monthlyUnique", [kind, range, limit], () => {
      const [lo, hi] = this.bounds(range);
      return this.rankMonths(kind, lo, hi, limit, () => true);
    });
  }

  private rankMonths(kind: EntityKind, lo: number, hi: number, limit: number, include: (e: number, i: number) => boolean): Ranked<MonthCountItem> {
    const rows: MonthCountItem[] = [];
    const cnt = new Map<number, [number, number]>();
    for (let i = lo; i < hi; ) {
      const m = this.month[i]!;
      cnt.clear();
      let plays = 0;
      for (; i < hi && this.month[i] === m; i++) {
        let counted = false;
        for (const e of this.ents(kind, i)) {
          if (!include(e, i)) continue;
          counted = true;
          const c = cnt.get(e);
          if (c) { c[0]++; c[1] += this.log.ms[i]!; } else cnt.set(e, [1, this.log.ms[i]!]);
        }
        if (counted) plays++;
      }
      if (!cnt.size) continue;
      const ex = [...cnt].sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1]).slice(0, 3);
      rows.push({ month: monthKey(m), count: cnt.size, plays, examples: ex.map(([e, [p, ms]]) => ({ entity: this.entity(kind, e), plays: p, ms })) });
    }
    rows.sort((a, b) => b.count - a.count || b.plays - a.plays);
    return { total: rows.length, items: rows.slice(0, limit) };
  }

  /** Items ranked by streams in the calendar month they were first heard. */
  biggestDebuts(kind: EntityKind, range: DateRange = {}, by: RankBy = "plays", limit = 100): Ranked<DebutItem> {
    return this.cached("debuts", [kind, range, by, limit], () => {
      const first = this.firstPlayIndex(kind);
      const plays = new Int32Array(first.length);
      const ms = new Float64Array(first.length);
      for (let i = 0; i < this.n; i++) {
        for (const e of this.ents(kind, i)) {
          if (this.month[first[e]!] !== this.month[i]) continue;
          plays[e]!++;
          ms[e]! += this.log.ms[i]!;
        }
      }
      const [lo, hi] = this.bounds(range);
      const rows: DebutItem[] = [];
      for (let e = 0; e < first.length; e++) {
        const f = first[e]!;
        if (f < lo || f >= hi) continue; // debut must fall inside the range
        rows.push({ entity: this.entity(kind, e), month: monthKey(this.month[f]!), plays: plays[e]!, ms: ms[e]!, firstTs: this.log.ts[f]! });
      }
      rows.sort(by === "minutes" ? (a, b) => b.ms - a.ms : (a, b) => b.plays - a.plays || b.ms - a.ms);
      return { total: rows.length, items: rows.slice(0, limit) };
    });
  }

  // ---------------------------------------------------------------- milestones and rediscovery (always all time)

  /** Round numbers reached across the whole library, newest first, and the next one for each metric. */
  milestones(todayLocal: string): { reached: MilestoneReached[]; next: MilestoneNext[] } {
    return this.cached("milestones", [todayLocal], () => {
      const reached: MilestoneReached[] = [];
      const metrics: MilestoneMetric[] = ["plays", "hours", "artists", "tracks"];
      const total = { plays: 0, hours: 0, artists: 0, tracks: 0 };
      const target = { plays: 0, hours: 0, artists: 0, tracks: 0 };
      for (const m of metrics) target[m] = nextMilestone(MILESTONES[m], 0);
      // Totals as they stood 90 days ago (or at the first play), for the pace.
      const today = localDateMs(todayLocal);
      const since = Math.max(today - 89 * DAY, this.n ? this.day[0]! * DAY : today);
      let before: typeof total | null = null;
      const firstT = this.firstPlayIndex("track");
      const firstA = this.firstPlayIndex("artist");
      let ms = 0;
      for (let i = 0; i < this.n; i++) {
        if (!before && this.log.ts[i]! >= since) before = { ...total };
        const t = this.log.track[i]!;
        let a = this.artistOf[t]!;
        ms += this.log.ms[i]!;
        total.plays++;
        total.hours = ms / 3_600_000;
        if (firstT[t] === i) total.tracks++;
        for (const c of this.creditsOf[t]!) if (firstA[c] === i) { total.artists++; a = c; }
        for (const m of metrics) {
          while (total[m] >= target[m]) {
            reached.push({ metric: m, value: target[m], ts: this.log.ts[i]!, entity: m === "artists" ? this.entity("artist", a) : this.entity("track", t) });
            target[m] = nextMilestone(MILESTONES[m], target[m]);
          }
        }
      }
      const days = Math.max(1, Math.round((today + DAY - since) / DAY));
      const next = metrics.map((m): MilestoneNext => {
        const perDay = (total[m] - (before ?? total)[m]) / days;
        const left = (target[m] - total[m]) / perDay;
        return { metric: m, current: total[m], previous: lastMilestone(MILESTONES[m], total[m]), next: target[m], eta: this.n && left < 5 * 365 ? localDateString(today + Math.ceil(left) * DAY) : null };
      });
      return { reached: reached.reverse(), next };
    });
  }

  /** Stream milestones of single artists, tracks or albums: the latest reached, and those closest to their next one. */
  itemMilestones(kind: EntityKind, todayLocal: string, limit = 50): { reached: Ranked<ItemMilestone>; near: Ranked<ItemNearMilestone> } {
    return this.cached("itemMilestones", [kind, todayLocal, limit], () => {
      const scale = ITEM_MILESTONES[kind];
      const plays = new Int32Array(this.count(kind));
      const last = new Float64Array(plays.length);
      const hit = new Float64Array(plays.length); // when the latest milestone was reached
      const at = new Int32Array(plays.length);
      const target = new Int32Array(plays.length).fill(nextMilestone(scale, 0));
      for (let i = 0; i < this.n; i++) {
        for (const e of this.ents(kind, i)) {
          last[e] = this.log.ts[i]!;
          if (++plays[e]! >= target[e]!) {
            at[e] = target[e]!;
            hit[e] = this.log.ts[i]!;
            target[e] = nextMilestone(scale, target[e]!);
          }
        }
      }
      const reached: ItemMilestone[] = [];
      const near: (ItemNearMilestone & { left: number })[] = [];
      const active = localDateMs(todayLocal) - 90 * DAY;
      for (let e = 0; e < plays.length; e++) {
        if (at[e]) reached.push({ entity: this.entity(kind, e), value: at[e]!, ts: hit[e]!, plays: plays[e]! });
        // "Close" means the last tenth of the way there, for something you still play.
        const toGo = target[e]! - plays[e]!;
        if (last[e]! >= active && toGo <= target[e]! / 10) near.push({ entity: this.entity(kind, e), next: target[e]!, plays: plays[e]!, toGo, left: toGo / target[e]! });
      }
      reached.sort((a, b) => b.ts - a.ts);
      near.sort((a, b) => a.left - b.left || b.next - a.next);
      return {
        reached: { total: reached.length, items: reached.slice(0, limit) },
        near: { total: near.length, items: near.slice(0, limit).map(({ left: _, ...x }) => x) },
      };
    });
  }

  /** Notable items not played for `quietDays` or longer, most streamed first. */
  forgotten(kind: EntityKind, todayLocal: string, quietDays = 180, notable: Notability = DEFAULT_NOTABILITY, limit = 100): Ranked<ForgottenItem> {
    return this.cached("forgotten", [kind, todayLocal, quietDays, notable, limit], () => {
      const { plays, ms } = this.perEntity(kind, {});
      const last = new Float64Array(plays.length);
      for (let i = 0; i < this.n; i++) {
        for (const e of this.ents(kind, i)) last[e] = this.log.ts[i]!;
      }
      const cutoff = localDateMs(todayLocal) - (quietDays - 1) * DAY;
      const pick: number[] = [];
      for (let e = 0; e < plays.length; e++) if (plays[e]! > 0 && plays[e]! >= notable[kind] && last[e]! < cutoff) pick.push(e);
      pick.sort((a, b) => plays[b]! - plays[a]! || ms[b]! - ms[a]!);
      const shown = pick.slice(0, limit);
      const years = new Map(shown.map((e) => [e, new Map<number, number>()]));
      for (let i = 0; i < this.n; i++) {
        const y = Math.floor(this.month[i]! / 12);
        for (const e of this.ents(kind, i)) {
          const m = years.get(e);
          if (m) m.set(y, (m.get(y) ?? 0) + 1);
        }
      }
      return {
        total: pick.length,
        items: shown.map((e) => {
          const [bestYear, bestYearPlays] = [...years.get(e)!].reduce((a, b) => (b[1] > a[1] ? b : a));
          return { entity: this.entity(kind, e), plays: plays[e]!, ms: ms[e]!, lastTs: last[e]!, bestYear, bestYearPlays };
        }),
      };
    });
  }

  /** Items first heard inside the range, newest first, with all their streams since. */
  latestFinds(kind: EntityKind, range: DateRange = {}, limit = 100): Ranked<FindItem> {
    return this.cached("latestFinds", [kind, range, limit], () => {
      const first = this.firstPlayIndex(kind);
      const { plays } = this.perEntity(kind, {});
      const [lo, hi] = this.bounds(range);
      const found: number[] = [];
      for (let e = 0; e < first.length; e++) if (first[e]! >= lo && first[e]! < hi) found.push(e);
      found.sort((a, b) => first[b]! - first[a]!);
      return { total: found.length, items: found.slice(0, limit).map((e) => ({ entity: this.entity(kind, e), firstTs: this.log.ts[first[e]!]!, plays: plays[e]! })) };
    });
  }

  // ---------------------------------------------------------------- chart series

  /** Streams, minutes and distinct artists/tracks/albums per bucket (empty buckets filled). */
  metricsOverTime(range: DateRange = {}, g: Granularity = "month", weekStart: 0 | 1 = 1): MetricBucket[] {
    return this.cached("metrics", [range, g, weekStart], () => {
      const [lo, hi] = this.bounds(range);
      const out: MetricBucket[] = [];
      const seenT = new Int32Array(this.log.tracks.length).fill(-1);
      const seenA = new Int32Array(this.log.artists.length).fill(-1);
      const seenB = new Int32Array(this.log.albums.length).fill(-1);
      let prev: number | null = null;
      for (let i = lo; i < hi; ) {
        const b = this.bucketOf(g, i, weekStart);
        if (prev !== null) for (let k = nextBucket(g, prev); k < b; k = nextBucket(g, k)) out.push({ key: bucketKey(g, k, weekStart), plays: 0, ms: 0, artists: 0, tracks: 0, albums: 0 });
        const row: MetricBucket = { key: bucketKey(g, b, weekStart), plays: 0, ms: 0, artists: 0, tracks: 0, albums: 0 };
        const tag = out.length;
        for (; i < hi && this.bucketOf(g, i, weekStart) === b; i++) {
          const t = this.log.track[i]!;
          row.plays++;
          row.ms += this.log.ms[i]!;
          if (seenT[t] !== tag) { seenT[t] = tag; row.tracks++; }
          for (const a of this.creditsOf[t]!) if (seenA[a] !== tag) { seenA[a] = tag; row.artists++; }
          const al = this.albumOf[t]!;
          if (al >= 0 && seenB[al] !== tag) { seenB[al] = tag; row.albums++; }
        }
        out.push(row);
        prev = b;
      }
      return out;
    });
  }

  /** Every artist (up to `limit`, most streamed first): distinct tracks vs streams and minutes. */
  artistTracksScatter(range: DateRange = {}, limit = 400): ScatterArtist[] {
    return this.cached("tpaScatter", [range, limit], () => {
      const tr = this.tracksPerArtistRaw(range);
      const { plays, ms } = this.perEntity("artist", range);
      const rows: ScatterArtist[] = [];
      for (let a = 0; a < tr.length; a++) if (tr[a]) rows.push({ entity: this.entity("artist", a), tracks: tr[a]!, plays: plays[a]!, ms: ms[a]! });
      rows.sort((a, b) => b.plays - a.plays);
      return rows.slice(0, limit);
    });
  }

  /** For each month: the most streamed artist and how much. */
  topArtistPerMonth(range: DateRange = {}, by: RankBy = "plays"): MonthTopItem[] {
    return this.cached("topPerMonth", [range, by], () => {
      const [lo, hi] = this.bounds(range);
      const out: MonthTopItem[] = [];
      const cnt = new Map<number, [number, number]>();
      let prev: number | null = null;
      for (let i = lo; i < hi; ) {
        const m = this.month[i]!;
        if (prev !== null) for (let k = prev + 1; k < m; k++) out.push({ month: monthKey(k), entity: null, plays: 0, ms: 0, totalPlays: 0, totalMs: 0 });
        cnt.clear();
        let tp = 0;
        let tm = 0;
        for (; i < hi && this.month[i] === m; i++) {
          for (const a of this.artistsOf(i)) {
            const c = cnt.get(a);
            if (c) { c[0]++; c[1] += this.log.ms[i]!; } else cnt.set(a, [1, this.log.ms[i]!]);
          }
          tp++;
          tm += this.log.ms[i]!;
        }
        let ba = -1;
        let bp = 0;
        let bm = 0;
        for (const [a, [p, ms]] of cnt) if (by === "minutes" ? ms > bm : p > bp || (p === bp && ms > bm)) { ba = a; bp = p; bm = ms; }
        out.push({ month: monthKey(m), entity: ba >= 0 ? this.entity("artist", ba) : null, plays: bp, ms: bm, totalPlays: tp, totalMs: tm });
        prev = m;
      }
      return out;
    });
  }

  /**
   * For each month, the artist whose streams that month were the most
   * unusual for them: z = (streams that month - their monthly mean) / their
   * monthly standard deviation, over every month of the period (months with
   * no streams count as 0). Only artists averaging more than `minAvg`
   * streams a month qualify, so a single play of a rare artist can't win.
   */
  unlikelyArtistPerMonth(range: DateRange = {}, minAvg = 1): MonthZItem[] {
    return this.cached("zMonth", [range, minAvg], () => {
      const [lo, hi] = this.bounds(range);
      if (lo >= hi) return [];
      const m0 = this.month[lo]!;
      const M = this.month[hi - 1]! - m0 + 1;
      // Sparse per-artist monthly counts: artist -> Map(monthOffset -> count).
      const counts = new Map<number, Map<number, number>>();
      const total = new Map<number, number>();
      for (let i = lo; i < hi; i++) {
        const mo = this.month[i]! - m0;
        for (const a of this.artistsOf(i)) {
          let mm = counts.get(a);
          if (!mm) counts.set(a, (mm = new Map()));
          mm.set(mo, (mm.get(mo) ?? 0) + 1);
          total.set(a, (total.get(a) ?? 0) + 1);
        }
      }
      const best: MonthZItem[] = Array.from({ length: M }, (_, k) => ({ month: monthKey(m0 + k), entity: null, z: 0, plays: 0, mean: 0, sd: 0 }));
      for (const [a, mm] of counts) {
        const mean = total.get(a)! / M;
        if (mean <= minAvg) continue;
        let ss = 0;
        for (const c of mm.values()) ss += (c - mean) ** 2;
        ss += (M - mm.size) * mean * mean;
        const sd = Math.sqrt(ss / M);
        if (sd === 0) continue;
        for (const [mo, c] of mm) {
          const z = (c - mean) / sd;
          if (z > best[mo]!.z) best[mo] = { month: monthKey(m0 + mo), entity: this.entity("artist", a), z, plays: c, mean, sd };
        }
      }
      return best;
    });
  }

  /**
   * Listening variety per bucket (by main artist, so shares add up to 1) as the "effective number" of artists (or
   * tracks): exp(Shannon entropy) of the share of streams. 10 means as varied
   * as listening to 10 items equally; it ignores how many one-off items you
   * touched, unlike a plain distinct count.
   */
  diversity(range: DateRange = {}, g: Granularity = "month", kind: "artist" | "track" = "artist", weekStart: 0 | 1 = 1): DiversityBucket[] {
    return this.cached("diversity", [range, g, kind, weekStart], () => {
      const [lo, hi] = this.bounds(range);
      const out: DiversityBucket[] = [];
      const cnt = new Map<number, number>();
      let prev: number | null = null;
      for (let i = lo; i < hi; ) {
        const b = this.bucketOf(g, i, weekStart);
        if (prev !== null) for (let k = nextBucket(g, prev); k < b; k = nextBucket(g, k)) out.push({ key: bucketKey(g, k, weekStart), effective: 0, distinct: 0, plays: 0, topShare: 0 });
        cnt.clear();
        let n = 0;
        for (; i < hi && this.bucketOf(g, i, weekStart) === b; i++) {
          const e = this.ent(kind, i);
          cnt.set(e, (cnt.get(e) ?? 0) + 1);
          n++;
        }
        let h = 0;
        let top = 0;
        for (const c of cnt.values()) {
          const p = c / n;
          h -= p * Math.log(p);
          if (c > top) top = c;
        }
        out.push({ key: bucketKey(g, b, weekStart), effective: Math.exp(h), distinct: cnt.size, plays: n, topShare: top / n });
        prev = b;
      }
      return out;
    });
  }

  /** Streams and minutes per bucket, split by the year each play's main artist (or track) was first heard. */
  byDiscoveryYear(range: DateRange = {}, g: Granularity = "month", kind: "artist" | "track" = "artist", weekStart: 0 | 1 = 1): DiscoverySeries {
    return this.cached("discYear", [range, g, kind, weekStart], () => {
      const first = this.firstPlayIndex(kind);
      const [lo, hi] = this.bounds(range);
      if (lo >= hi || !this.n) return { years: [], buckets: [] };
      const y0 = Math.floor(this.month[0]! / 12);
      const y1 = Math.floor(this.month[hi - 1]! / 12);
      const Y = y1 - y0 + 1;
      const years = Array.from({ length: Y }, (_, k) => y0 + k);
      const buckets: DiscoverySeries["buckets"] = [];
      let prev: number | null = null;
      for (let i = lo; i < hi; ) {
        const b = this.bucketOf(g, i, weekStart);
        if (prev !== null) for (let k = nextBucket(g, prev); k < b; k = nextBucket(g, k)) buckets.push({ key: bucketKey(g, k, weekStart), plays: new Array(Y).fill(0), ms: new Array(Y).fill(0) });
        const row = { key: bucketKey(g, b, weekStart), plays: new Array(Y).fill(0) as number[], ms: new Array(Y).fill(0) as number[] };
        for (; i < hi && this.bucketOf(g, i, weekStart) === b; i++) {
          const e = this.ent(kind, i);
          const y = Math.floor(this.month[first[e]!]! / 12) - y0;
          row.plays[y]!++;
          row.ms[y]! += this.log.ms[i]!;
        }
        buckets.push(row);
        prev = b;
      }
      // Drop discovery years that never contribute inside the range.
      const keep = years.map((_, y) => buckets.some((b) => b.plays[y]! > 0));
      return {
        years: years.filter((_, y) => keep[y]),
        buckets: buckets.map((b) => ({ key: b.key, plays: b.plays.filter((_, y) => keep[y]), ms: b.ms.filter((_, y) => keep[y]) })),
      };
    });
  }

  /** Per-bucket streams and minutes for chosen items (the caller accumulates for cumulative charts). */
  itemSeries(kind: EntityKind, keys: string[], range: DateRange = {}, g: Granularity = "month", weekStart: 0 | 1 = 1): CumulativeSeries {
    return this.cached("itemSeries", [kind, keys, range, g, weekStart], () => {
      const want = new Map<number, number>();
      const norm = (s: string) => s.toLowerCase();
      keys.forEach((k, idx) => {
        // Albums are keyed "artist|album"; others by their key.
        for (let e = 0; e < this.count(kind); e++) {
          const ent = this.entity(kind, e);
          const id = kind === "album" ? norm(`${ent.artistName}|${ent.name}`) : kind === "artist" ? norm(ent.key) : ent.key;
          if (id === (kind === "track" ? k : norm(k))) { want.set(e, idx); break; }
        }
      });
      const [lo, hi] = this.bounds(range);
      const bucketKeys: string[] = [];
      const series = keys.map(() => ({ plays: [] as number[], ms: [] as number[] }));
      let prev: number | null = null;
      const push = (b: number) => {
        bucketKeys.push(bucketKey(g, b, weekStart));
        for (const s of series) { s.plays.push(0); s.ms.push(0); }
      };
      for (let i = lo; i < hi; i++) {
        const b = this.bucketOf(g, i, weekStart);
        if (b !== prev) {
          if (prev !== null) for (let k = nextBucket(g, prev); k < b; k = nextBucket(g, k)) push(k);
          push(b);
          prev = b;
        }
        for (const e of this.ents(kind, i)) {
          const idx = want.get(e);
          if (idx === undefined) continue;
          const s = series[idx]!;
          s.plays[s.plays.length - 1]!++;
          s.ms[s.ms.length - 1]! += this.log.ms[i]!;
        }
      }
      const entities = new Map([...want].map(([e, idx]) => [idx, this.entity(kind, e)]));
      return {
        keys: bucketKeys,
        series: series.flatMap((s, idx) => (entities.has(idx) ? [{ entity: entities.get(idx)!, keyIndex: idx, ...s }] : [])),
      };
    });
  }

  /**
   * Bar chart race frames: the top `topN` items by cumulative streams (or
   * minutes) at the end of each bucket. Cumulative totals only grow, so the
   * candidates for a frame are last frame's leaders plus whatever was played
   * in this bucket; no full sort per frame.
   */
  race(kind: EntityKind, range: DateRange = {}, g: Granularity = "month", by: RankBy = "plays", topN = 10, weekStart: 0 | 1 = 1): RaceData {
    return this.cached("race", [kind, range, g, by, topN, weekStart], () => {
      const [lo, hi] = this.bounds(range);
      const total = new Float64Array(this.count(kind));
      const frames: RaceData["frames"] = [];
      const used = new Map<number, number>(); // entity -> index in entities
      const entities: Entity[] = [];
      let leaders: number[] = [];
      let prev: number | null = null;
      const touched = new Set<number>();
      const emit = (b: number) => {
        const cand = new Set<number>([...leaders, ...touched]);
        const top = [...cand].filter((e) => total[e]! > 0).sort((a, b2) => total[b2]! - total[a]!).slice(0, topN);
        leaders = top;
        frames.push({
          key: bucketKey(g, b, weekStart),
          ids: top.map((e) => {
            let k = used.get(e);
            if (k === undefined) { k = entities.length; used.set(e, k); entities.push(this.entity(kind, e)); }
            return k;
          }),
          values: top.map((e) => (by === "minutes" ? total[e]! / 60_000 : total[e]!)),
        });
        touched.clear();
      };
      for (let i = lo; i < hi; i++) {
        const b = this.bucketOf(g, i, weekStart);
        if (prev !== null && b !== prev) {
          emit(prev);
          for (let k = nextBucket(g, prev); k < b; k = nextBucket(g, k)) emit(k);
        }
        prev = b;
        for (const e of this.ents(kind, i)) {
          total[e]! += by === "minutes" ? this.log.ms[i]! : 1;
          touched.add(e);
        }
      }
      if (prev !== null) emit(prev);
      return { entities, frames };
    });
  }

  /** Artist indices (into points().artists) of the `n` most streamed artists in the range. */
  topArtistIndices(range: DateRange = {}, n = 8): number[] {
    return this.cached("topArtistIdx", [range, n], () => {
      const { plays } = this.perEntity("artist", range);
      return Array.from(plays.keys()).filter((a) => plays[a]! > 0).sort((a, b) => plays[b]! - plays[a]!).slice(0, n);
    });
  }

  /** Every stream in the range as (time, duration, main artist), for the big scatter plot. */
  points(range: DateRange = {}): ScatterPoints {
    return this.cached("points", [range], () => {
      const [lo, hi] = this.bounds(range);
      const artist = new Int32Array(hi - lo);
      for (let i = lo; i < hi; i++) artist[i - lo] = this.artistOf[this.log.track[i]!]!;
      return {
        ts: this.log.ts.subarray(lo, hi),
        ms: this.log.ms.subarray(lo, hi),
        artist,
        artists: this.log.artists.map((_, a) => this.entity("artist", a)),
      };
    });
  }
}

// ------------------------------------------------------------------ calendar helpers

function lowerBound(a: Float64Array, v: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (a[mid]! < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Week number such that weeks start on Monday (1) or Sunday (0). Day 0 (1970-01-01) was a Thursday. */
export function weekIndex(day: number, weekStart: 0 | 1): number {
  return Math.floor((day + (weekStart === 1 ? 3 : 4)) / 7);
}

function weekStartDay(w: number, weekStart: 0 | 1): number {
  return w * 7 - (weekStart === 1 ? 3 : 4);
}

export function monthKey(m: number): string {
  return `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}`;
}

function bucketKey(g: Granularity, b: number, weekStart: 0 | 1): string {
  if (g === "day") return localDateString(b * DAY);
  if (g === "week") return localDateString(weekStartDay(b, weekStart) * DAY);
  if (g === "month") return monthKey(b);
  return String(b);
}

function nextBucket(_g: Granularity, b: number): number {
  return b + 1; // day, week, month and year indices are all consecutive integers
}

function anniversaryMs(first: Date, year: number): number {
  const m = first.getUTCMonth();
  const last = new Date(Date.UTC(year, m + 1, 0)).getUTCDate();
  return Date.UTC(year, m, Math.min(first.getUTCDate(), last));
}
