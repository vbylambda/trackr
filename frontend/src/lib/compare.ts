import type { Bucket, DateRange } from "../data/types";
import { addDays, addMonths, dateMs, daysBetween, isoDate, rangeFor } from "./period";

/** Ready-made pairs for comparing periods, newest first in each pair. */
export function periodPairs(today: string): { label: string; a: string; b: string }[] {
  const y = Number(today.slice(0, 4));
  const month = `${today.slice(0, 7)}-01`;
  const lastMonth = addMonths(month, -1);
  const back = (days: number) => `c${addDays(today, -2 * days + 1)}_${addDays(today, -days)}`;
  const half = rangeFor("6m", today);
  const halfDays = daysBetween(half.from!, half.to!);
  return [
    { label: "This year and last", a: `y${y}`, b: `y${y - 1}` },
    { label: "This month and last", a: `c${month}_${today}`, b: `c${lastMonth}_${addDays(month, -1)}` },
    { label: "Last 4 weeks and the 4 before", a: "4w", b: back(28) },
    { label: "Last 6 months and the 6 before", a: "6m", b: back(halfDays) },
  ];
}

/** Real first and last day of a period: All time starts at the first play, and nothing runs past today. */
export function closedRange(r: DateRange, firstTs: number | null, today: string): { from: string; to: string } {
  const from = r.from ?? (firstTs ? isoDate(firstTs) : today);
  const to = r.to && r.to < today ? r.to : today;
  return { from, to: to < from ? from : to };
}

/**
 * Two periods on one axis: both start at zero and count in equal steps
 * (days, weeks or 30-day blocks, whichever suits the longer one), so a line
 * for a period still in progress simply stops early.
 */
export function alignPeriods(a: { days: Bucket[]; from: string; to: string }, b: { days: Bucket[]; from: string; to: string }, value: (b: Bucket) => number) {
  const len = [a, b].map((p) => daysBetween(p.from, p.to));
  const longest = Math.max(...len);
  const step = longest <= 62 ? 1 : longest <= 740 ? 7 : 30;
  const bins = ([a, b] as const).map((p, k) => {
    const out = new Array<number>(Math.ceil(len[k]! / step)).fill(0);
    for (const d of p.days) {
      const i = Math.floor((dateMs(d.key) - dateMs(p.from)) / 86_400_000 / step);
      if (i >= 0 && i < out.length) out[i]! += value(d);
    }
    return out;
  }) as [number[], number[]];
  // Where each stood after the same number of days: only days both have had.
  const shared = Math.min(...len);
  const upTo = ([a, b] as const).map((p) => {
    const end = addDays(p.from, shared - 1);
    return p.days.reduce((n, d) => (d.key >= p.from && d.key <= end ? n + value(d) : n), 0);
  }) as [number, number];
  return { step, bins, count: Math.max(bins[0].length, bins[1].length), shared, sameLength: len[0] === len[1], upTo };
}

