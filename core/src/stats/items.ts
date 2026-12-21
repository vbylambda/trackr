import type { DbAdapter, SqlValue } from "../db/adapter.js";
import { localDateString } from "../util/time.js";
import { ARTIST_CREDITS, artistMatch } from "./credits.js";
import { ALBUM_KEY, CANON, WEEKDAY, sameTrack, type DateRange } from "./engine.js";

/**
 * Facts about one artist, track or album: rank, share, best day, streaks,
 * when it is played, milestones and rank by year. Used by the detail pages
 * and by comparisons. Loaded on first use through StatsEngine.itemFacts()
 * and friends, which supply the counting filter.
 */
export type ItemRef =
  | { kind: "artist"; name: string }
  | { kind: "track"; trackKey: string }
  | { kind: "album"; artistName: string; name: string };

export interface Where {
  sql: string;
  params: SqlValue[];
}

export interface ItemRank {
  /** 1 = most streams; null when there are no plays in the period. */
  plays: number | null;
  /** 1 = most minutes. */
  minutes: number | null;
  /** How many artists, tracks or albums were played in the period. */
  of: number;
}

export interface ItemDays {
  days: number;
  from: string;
  to: string;
}

export interface ItemFacts {
  plays: number;
  ms: number;
  /** Everything played in the same period, for shares. */
  totalPlays: number;
  totalMs: number;
  rank: ItemRank;
  activeDays: number;
  bestDay: { key: string; plays: number; ms: number } | null;
  /** Most days in a row with at least one play. */
  streak: ItemDays | null;
  /** Longest run of days without a play between two plays; `from` and `to` are the plays either side. */
  longestBreak: ItemDays | null;
  hours: { hour: number; plays: number; ms: number }[];
  /** 0 = Sunday. */
  weekdays: { weekday: number; plays: number; ms: number }[];
  /** Export plays only (live plays carry no skip data); includes plays under the counting minimum. */
  skips: { plays: number; skips: number; rate: number | null };
  milestones: ItemMilestones;
}

/** Stream milestones over all time, whatever period is on screen. */
export interface ItemMilestones {
  total: number;
  reached: { count: number; date: string }[];
  next: { count: number; remaining: number; /** At the pace of the last 90 days; null when that is too slow to say. */ expected: string | null } | null;
}

export interface ItemYear {
  year: number;
  plays: number;
  ms: number;
  rank: ItemRank;
}

export interface NextTrack {
  trackKey: string;
  name: string;
  artistName: string;
  imageSmall: string | null;
  times: number;
}

export interface ItemAlbum {
  name: string;
  artistName: string;
  imageSmall: string | null;
  plays: number;
  ms: number;
  tracks: number;
}

const DAY = 86_400_000;
const PACE_DAYS = 90;
/** The next play has to end within this long of the last one to count as "played next". */
const NEXT_WINDOW_MS = 15 * 60_000;
export const MILESTONES = [10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000];

const dayKey = (d: number) => localDateString(d * DAY);

/** Predicate picking this item's plays; an artist's include tracks they are featured on. Aliases: plays `p`, tracks `t`. */
export function itemWhere(ref: ItemRef): Where {
  if (ref.kind === "artist") return { sql: artistMatch("p"), params: [ref.name] };
  if (ref.kind === "track") return { sql: sameTrack(), params: [ref.trackKey, ref.trackKey] };
  return { sql: "t.artist_name = ? COLLATE NOCASE AND coalesce(t.album_name, '') = ? COLLATE NOCASE", params: [ref.artistName, ref.name] };
}

interface DayRow { d: number; plays: number; ms: number }

function daysOf(db: DbAdapter, ref: ItemRef, f: Where): Promise<DayRow[]> {
  const w = itemWhere(ref);
  return db.select<DayRow>(
    `SELECT p.ts_local / ${DAY} AS d, COUNT(*) AS plays, SUM(p.ms_played) AS ms
       FROM plays p JOIN tracks t ON t.track_key = p.track_key
      WHERE ${f.sql} AND ${w.sql} GROUP BY d ORDER BY d`,
    [...f.params, ...w.params],
  );
}

/** Where the item stands among everything of its kind, grouped the same way as the Top lists. */
export async function itemRank(db: DbAdapter, ref: ItemRef, f: Where): Promise<ItemRank & { myPlays: number; myMs: number }> {
  const key = ref.kind === "artist" ? "lower(c.name)" : ref.kind === "track" ? CANON : ALBUM_KEY;
  const mine = ref.kind === "artist" ? "lower(?)" : ref.kind === "track" ? "(SELECT coalesce(canon_key, track_key) FROM tracks WHERE track_key = ?)" : "lower(?) || '|' || lower(?)";
  const params: SqlValue[] = ref.kind === "artist" ? [ref.name] : ref.kind === "track" ? [ref.trackKey] : [ref.artistName, ref.name];
  const [r] = await db.select<{ n: number; plays: number | null; ms: number | null; morePlays: number; moreMs: number }>(
    `WITH g AS (
       SELECT ${key} AS k, SUM(x.n) AS plays, SUM(x.ms) AS ms
         FROM (SELECT p.track_key, COUNT(*) AS n, SUM(p.ms_played) AS ms FROM plays p WHERE ${f.sql} GROUP BY p.track_key) x
         ${ref.kind === "artist" ? `JOIN ${ARTIST_CREDITS} c ON c.track_key = x.track_key` : "JOIN tracks t ON t.track_key = x.track_key"}
        ${ref.kind === "album" ? "WHERE t.album_name IS NOT NULL" : ""}
        GROUP BY k),
     me AS (SELECT plays, ms FROM g WHERE k = ${mine})
     SELECT (SELECT COUNT(*) FROM g) AS n, (SELECT plays FROM me) AS plays, (SELECT ms FROM me) AS ms,
            (SELECT COUNT(*) FROM g WHERE g.plays > (SELECT plays FROM me)) AS morePlays,
            (SELECT COUNT(*) FROM g WHERE g.ms > (SELECT ms FROM me)) AS moreMs`,
    [...f.params, ...params],
  );
  const has = r!.plays !== null;
  return { of: r!.n, plays: has ? r!.morePlays + 1 : null, minutes: has ? r!.moreMs + 1 : null, myPlays: r!.plays ?? 0, myMs: r!.ms ?? 0 };
}

/** Streams reached so far and the next one, from per-day counts in date order. */
export function milestonesFrom(days: DayRow[], today: number): ItemMilestones {
  const reached: ItemMilestones["reached"] = [];
  let total = 0;
  let recent = 0;
  let i = 0;
  for (const r of days) {
    total += r.plays;
    if (r.d > today - PACE_DAYS) recent += r.plays;
    while (i < MILESTONES.length && total >= MILESTONES[i]!) reached.push({ count: MILESTONES[i++]!, date: dayKey(r.d) });
  }
  const count = MILESTONES[i];
  if (count === undefined || total === 0) return { total, reached, next: null };
  const remaining = count - total;
  const wait = recent ? Math.ceil(remaining / (recent / PACE_DAYS)) : Infinity;
  // Further out than two years says more about the maths than the listening.
  return { total, reached, next: { count, remaining, expected: wait <= 730 ? dayKey(today + wait) : null } };
}

export async function itemFacts(db: DbAdapter, ref: ItemRef, f: { range: Where; all: Where; anyLength: Where }, range: DateRange, totals: { plays: number; ms: number }, today: number): Promise<ItemFacts> {
  const w = itemWhere(ref);
  const from = "FROM plays p JOIN tracks t ON t.track_key = p.track_key";
  const open = !range.from && !range.to;
  const [days, grid, skipRows, rank] = await Promise.all([
    daysOf(db, ref, f.range),
    db.select<{ weekday: number; hour: number; plays: number; ms: number }>(
      `SELECT ${WEEKDAY} AS weekday, (p.ts_local / 3600000) % 24 AS hour, COUNT(*) AS plays, SUM(p.ms_played) AS ms
         ${from} WHERE ${f.range.sql} AND ${w.sql} GROUP BY weekday, hour`,
      [...f.range.params, ...w.params],
    ),
    db.select<{ plays: number; skips: number }>(
      `SELECT COUNT(*) AS plays, coalesce(SUM(CASE WHEN p.skipped = 1 OR p.reason_end = 'fwdbtn' THEN 1 ELSE 0 END), 0) AS skips
         ${from} WHERE ${f.anyLength.sql} AND p.source = 'export' AND ${w.sql}`,
      [...f.anyLength.params, ...w.params],
    ),
    itemRank(db, ref, f.range),
  ]);
  const allDays = open ? days : await daysOf(db, ref, f.all);

  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, plays: 0, ms: 0 }));
  const weekdays = Array.from({ length: 7 }, (_, weekday) => ({ weekday, plays: 0, ms: 0 }));
  for (const c of grid) for (const b of [hours[c.hour]!, weekdays[c.weekday]!]) { b.plays += c.plays; b.ms += c.ms; }

  let plays = 0;
  let ms = 0;
  let best: DayRow | null = null;
  let streak: ItemDays | null = null;
  let rest: ItemDays | null = null;
  let start = 0;
  days.forEach((r, i) => {
    plays += r.plays;
    ms += r.ms;
    if (!best || r.plays > best.plays || (r.plays === best.plays && r.ms > best.ms)) best = r;
    const gap = i ? r.d - days[i - 1]!.d - 1 : 0;
    if (i && gap > 0) {
      start = i;
      if (!rest || gap > rest.days) rest = { days: gap, from: dayKey(days[i - 1]!.d), to: dayKey(r.d) };
    }
    const len = i - start + 1;
    if (!streak || len > streak.days) streak = { days: len, from: dayKey(days[start]!.d), to: dayKey(r.d) };
  });
  const b = best as DayRow | null;
  const s = skipRows[0]!;
  return {
    plays, ms,
    totalPlays: totals.plays,
    totalMs: totals.ms,
    rank: { plays: rank.plays, minutes: rank.minutes, of: rank.of },
    activeDays: days.length,
    bestDay: b && { key: dayKey(b.d), plays: b.plays, ms: b.ms },
    streak, longestBreak: rest, hours, weekdays,
    skips: { ...s, rate: s.plays ? s.skips / s.plays : null },
    milestones: milestonesFrom(allDays, today),
  };
}

/** Streams, minutes and rank in every calendar year from the first play to `lastYear`, gaps included. */
export async function itemYears(db: DbAdapter, ref: ItemRef, filterFor: (r: DateRange) => Where, lastYear: number): Promise<ItemYear[]> {
  const f = filterFor({});
  const w = itemWhere(ref);
  const [lo] = await db.select<{ ts: number | null }>(
    `SELECT MIN(p.ts_local) AS ts FROM plays p JOIN tracks t ON t.track_key = p.track_key WHERE ${f.sql} AND ${w.sql}`,
    [...f.params, ...w.params],
  );
  if (lo?.ts === null || lo?.ts === undefined) return [];
  const out: ItemYear[] = [];
  for (let year = new Date(lo.ts).getUTCFullYear(); year <= lastYear; year++) {
    const r = await itemRank(db, ref, filterFor({ from: `${year}-01-01`, to: `${year}-12-31` }));
    out.push({ year, plays: r.myPlays, ms: r.myMs, rank: { plays: r.plays, minutes: r.minutes, of: r.of } });
  }
  return out;
}

/** What tends to be played straight after a track, and how often it was simply played again. */
export async function playedNext(db: DbAdapter, trackKey: string, f: Where, minPlayMs: number, limit: number): Promise<{ repeats: number; next: NextTrack[] }> {
  const rows = await db.select<NextTrack & { same: number }>(
    `SELECT y.k AS trackKey, t.name, t.artist_name AS artistName, al.image_small AS imageSmall, y.times,
            y.k = (SELECT coalesce(canon_key, track_key) FROM tracks WHERE track_key = ?) AS same
       FROM (SELECT ${CANON} AS k, COUNT(*) AS times
               FROM (SELECT (SELECT q.track_key FROM plays q
                              WHERE q.ts > p.ts AND q.ts <= p.ts + ${NEXT_WINDOW_MS} AND q.ms_played >= ?
                              ORDER BY q.ts LIMIT 1) AS nk
                       FROM plays p WHERE ${f.sql} AND ${sameTrack()}) x
               JOIN tracks t ON t.track_key = x.nk
              GROUP BY k ORDER BY times DESC, k LIMIT ?) y
       JOIN tracks t ON t.track_key = y.k
       LEFT JOIN albums al ON al.album_id = t.album_id
      ORDER BY y.times DESC, y.k`,
    [trackKey, minPlayMs, ...f.params, trackKey, trackKey, limit + 1],
  );
  return {
    repeats: rows.find((r) => r.same)?.times ?? 0,
    next: rows.filter((r) => !r.same).slice(0, limit).map(({ same: _same, ...r }) => r),
  };
}

/** An artist's own albums in the period, most played first. Albums belong to one artist, so features are left out. */
export function artistAlbums(db: DbAdapter, artistName: string, f: Where, limit: number): Promise<ItemAlbum[]> {
  return db.select<ItemAlbum>(
    `SELECT MIN(t.album_name) AS name, MIN(t.artist_name) AS artistName, MAX(al.image_small) AS imageSmall,
            COUNT(*) AS plays, SUM(p.ms_played) AS ms, COUNT(DISTINCT ${CANON}) AS tracks
       FROM plays p JOIN tracks t ON t.track_key = p.track_key LEFT JOIN albums al ON al.album_id = t.album_id
      WHERE ${f.sql} AND t.artist_name = ? COLLATE NOCASE AND t.album_name IS NOT NULL
      GROUP BY ${ALBUM_KEY} ORDER BY plays DESC, ms DESC, name LIMIT ?`,
    [...f.params, artistName, limit],
  );
}

