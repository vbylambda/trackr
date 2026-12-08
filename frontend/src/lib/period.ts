import type { DateRange, Granularity } from "../data/types";

/**
 * Period ids live in the URL (?p=...):
 *   4w | 6m | 1y | all | y2025 | c2025-01-01_2025-03-31
 */
export type PeriodId = string;

export const PRESETS: { id: PeriodId; label: string; short: string }[] = [
  { id: "4w", label: "4 weeks", short: "4W" },
  { id: "6m", label: "6 months", short: "6M" },
  { id: "1y", label: "1 year", short: "1Y" },
  { id: "all", label: "All time", short: "All" },
];

export function todayIn(timeZone: string): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

const DAY = 86_400_000;
const ms = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
export const addDays = (d: string, n: number) => iso(ms(d) + n * DAY);
export function addMonths(d: string, n: number): string {
  const dt = new Date(ms(d));
  const day = dt.getUTCDate();
  dt.setUTCDate(1);
  dt.setUTCMonth(dt.getUTCMonth() + n);
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(day, last));
  return iso(dt.getTime());
}
export const daysBetween = (a: string, b: string) => Math.round((ms(b) - ms(a)) / DAY) + 1;

export function rangeFor(id: PeriodId, today: string): DateRange {
  if (id === "4w") return { from: addDays(today, -27), to: today };
  if (id === "6m") return { from: addDays(addMonths(today, -6), 1), to: today };
  if (id === "1y") return { from: addDays(addMonths(today, -12), 1), to: today };
  if (id === "all") return {};
  let m = /^y(\d{4})$/.exec(id);
  if (m) return { from: `${m[1]}-01-01`, to: `${m[1]}-12-31` };
  m = /^c(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/.exec(id);
  if (m) return { from: m[1], to: m[2] };
  return { from: addDays(today, -27), to: today };
}

/** The equal-length period immediately before; null for All time. */
export function previousRange(id: PeriodId, today: string): DateRange | null {
  const r = rangeFor(id, today);
  if (!r.from || !r.to) return null;
  if (/^y\d{4}$/.test(id)) {
    const y = +id.slice(1) - 1;
    return { from: `${y}-01-01`, to: `${y}-12-31` };
  }
  const n = daysBetween(r.from, r.to);
  return { from: addDays(r.from, -n), to: addDays(r.from, -1) };
}

export function periodLabel(id: PeriodId): string {
  const p = PRESETS.find((x) => x.id === id);
  if (p) return p.label;
  if (/^y\d{4}$/.test(id)) return id.slice(1);
  const m = /^c(.+)_(.+)$/.exec(id);
  if (m) return `${fmtShort(m[1])} – ${fmtShort(m[2])}`;
  return id;
}

function fmtShort(d: string) {
  return new Date(ms(d)).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

/** Calendar days covered by a range; for All time, first play to today. */
export function rangeDays(r: DateRange, today: string, firstTs: number | null): number {
  const from = r.from ?? (firstTs ? iso(firstTs) : today);
  const to = r.to && r.to < today ? r.to : today;
  return Math.max(1, daysBetween(from, to));
}

/** Auto bucket size: day up to 3 months, week up to a year, month beyond. */
export function autoGranularity(days: number): Granularity {
  if (days <= 93) return "day";
  if (days <= 370) return "week";
  return "month";
}

export const isoDate = iso;
export const dateMs = ms;

/**
 * Every bucket key from `from` to `to` inclusive, in the same format the
 * engine's bucketExpr uses (day/week: YYYY-MM-DD, month: YYYY-MM, year: YYYY).
 * Week keys are the week's first day.
 */
export function bucketKeys(from: string, to: string, g: Granularity, weekStart: 0 | 1 = 1): string[] {
  const out: string[] = [];
  if (to < from) return out;
  if (g === "year") {
    for (let y = +from.slice(0, 4); y <= +to.slice(0, 4); y++) out.push(String(y));
  } else if (g === "month") {
    let y = +from.slice(0, 4), m = +from.slice(5, 7);
    const ey = +to.slice(0, 4), em = +to.slice(5, 7);
    while (y < ey || (y === ey && m <= em)) {
      out.push(`${y}-${String(m).padStart(2, "0")}`);
      if (++m > 12) { m = 1; y++; }
    }
  } else {
    const step = g === "week" ? 7 : 1;
    let d = from;
    if (g === "week") {
      const dow = new Date(ms(from)).getUTCDay();
      d = addDays(from, -((dow - weekStart + 7) % 7));
    }
    for (; d <= to; d = addDays(d, step)) out.push(d);
  }
  return out;
}

/**
 * The engine only returns buckets that have plays. Charting those by index
 * squeezes gaps out of the time axis, so fill the missing buckets with zeros.
 */
export function densify<T extends { key: string; plays: number; ms: number }>(data: T[], from: string, to: string, g: Granularity, weekStart: 0 | 1 = 1): { key: string; plays: number; ms: number }[] {
  const byKey = new Map(data.map((d) => [d.key, d]));
  const keys = bucketKeys(from, to, g, weekStart);
  if (keys.length > 2000) return data;
  for (const d of data) if (!keys.includes(d.key)) keys.push(d.key);
  keys.sort();
  return keys.map((k) => { const d = byKey.get(k); return { key: k, plays: d?.plays ?? 0, ms: d?.ms ?? 0 }; });
}
