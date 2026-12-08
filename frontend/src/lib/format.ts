import { useMemo } from "react";
import { useSettings, type Settings } from "../state/settings";

export interface Fmt {
  num(n: number | null | undefined, digits?: number): string;
  compact(n: number): string;
  minutes(ms: number): string;
  /** Duration with unit, honouring the minutes/hours setting. */
  dur(ms: number): { value: string; unit: string; exact: string };
  pct(x: number | null | undefined, digits?: number): string;
  date(ts: number | string | null | undefined, opts?: Intl.DateTimeFormatOptions): string;
  dateKey(key: string, g: "day" | "week" | "month" | "year"): string;
  rel(ts: number): string;
  hour(h: number): string;
  mmss(ms: number): string;
}

export function makeFmt(s: Pick<Settings, "numberFormat" | "durationUnit" | "clock" | "timeZone">): Fmt {
  const locale = s.numberFormat === "comma" ? "en-US" : s.numberFormat === "space" ? "fr-FR" : undefined;
  const nf = new Intl.NumberFormat(locale, { maximumFractionDigits: 0, useGrouping: s.numberFormat !== "plain" });
  const num = (n: number | null | undefined, digits = 0) => {
    if (n === null || n === undefined || !Number.isFinite(n)) return "–";
    if (digits === 0) return nf.format(Math.round(n));
    return new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: digits, useGrouping: s.numberFormat !== "plain" }).format(n);
  };
  const cf = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  return {
    num,
    compact: (n) => (Math.abs(n) < 10_000 ? num(n) : cf.format(n)),
    minutes: (ms) => num(ms / 60_000),
    dur(ms) {
      const mins = ms / 60_000;
      const exact = `${num(mins)} minutes`;
      const useHours = s.durationUnit === "hours" || (s.durationUnit === "auto" && mins > 6000);
      if (useHours) return { value: num(mins / 60, mins / 60 < 100 ? 1 : 0), unit: "hours", exact };
      return { value: num(mins), unit: "minutes", exact };
    },
    pct: (x, digits = 0) => (x === null || x === undefined ? "–" : `${num(x * 100, digits)}%`),
    date(ts, opts = { day: "numeric", month: "short", year: "numeric" }) {
      if (ts === null || ts === undefined) return "–";
      if (typeof ts === "string") return new Date(ts + "T00:00:00Z").toLocaleDateString(locale, { ...opts, timeZone: "UTC" });
      return new Date(ts).toLocaleDateString(locale, { ...opts, timeZone: s.timeZone });
    },
    dateKey(key, g) {
      if (g === "year") return key;
      if (g === "month") return new Date(key + "-01T00:00:00Z").toLocaleDateString(locale, { month: "short", year: "numeric", timeZone: "UTC" });
      const d = new Date(key + "T00:00:00Z");
      return (g === "week" ? "Week of " : "") + d.toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
    },
    rel(ts) {
      const d = (Date.now() - ts) / 1000;
      if (d < 45) return "just now";
      if (d < 3600) return `${Math.round(d / 60)} min ago`;
      if (d < 86400) return `${Math.round(d / 3600)} h ago`;
      if (d < 86400 * 7) return `${Math.round(d / 86400)} d ago`;
      return new Date(ts).toLocaleDateString(locale, { day: "numeric", month: "short", timeZone: s.timeZone });
    },
    hour(h) {
      if (s.clock === "24") return `${String(h).padStart(2, "0")}:00`;
      const hh = h % 12 === 0 ? 12 : h % 12;
      return `${hh} ${h < 12 ? "am" : "pm"}`;
    },
    mmss(ms) {
      const t = Math.max(0, Math.floor(ms / 1000));
      return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
    },
  };
}

export function useFmt(): Fmt {
  const { settings } = useSettings();
  return useMemo(() => makeFmt(settings), [settings.numberFormat, settings.durationUnit, settings.clock, settings.timeZone]); // eslint-disable-line react-hooks/exhaustive-deps
}
