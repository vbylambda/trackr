/**
 * Converts UTC instants to "local wall clock encoded as UTC" milliseconds for
 * a given IANA timezone, so SQLite's strftime(..., 'unixepoch') yields local
 * calendar fields without needing timezone support inside SQLite.
 *
 * Offsets are looked up per UTC day: when the offset at the start of a
 * day equals the one at the start of the next, the whole day has it (no
 * zone changes its offset twice within a day), so a play costs a map
 * lookup. Only days with a change fall back to quarter-hour buckets (all
 * real-world offset changes happen on quarter-hour boundaries). Importing
 * years of plays then costs about one Intl call per day spanned instead
 * of one per play.
 */
/**
 * Trackr always shows UK time, on every device and wherever it is used.
 * The IANA zone covers the switch to and from BST automatically.
 */
export const APP_TIME_ZONE = "Europe/London";

export class LocalTimeConverter {
  private readonly fmt: Intl.DateTimeFormat;
  /** Offset per UTC quarter-hour, computed with Intl. */
  private readonly cache = new Map<number, number>();
  /** Offset per UTC day, or null when it changes during that day. */
  private readonly days = new Map<number, number | null>();
  readonly timeZone: string;

  constructor(timeZone: string = APP_TIME_ZONE) {
    this.timeZone = timeZone;
    this.fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  /** Offset (ms) of the timezone from UTC at instant `utcMs`. */
  offsetAt(utcMs: number): number {
    const day = Math.floor(utcMs / 86_400_000);
    let d = this.days.get(day);
    if (d === undefined) {
      const a = this.quarter(day * 96);
      d = a === this.quarter((day + 1) * 96) ? a : null;
      this.days.set(day, d);
    }
    return d ?? this.quarter(Math.floor(utcMs / 900_000));
  }

  /** Offset at the start of a UTC quarter-hour bucket. */
  private quarter(bucket: number): number {
    let off = this.cache.get(bucket);
    if (off === undefined) {
      const at = bucket * 900_000;
      const p: Record<string, number> = {};
      for (const part of this.fmt.formatToParts(at)) {
        if (part.type !== "literal") p[part.type] = Number(part.value);
      }
      const asUtc = Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!);
      off = asUtc - at;
      this.cache.set(bucket, off);
    }
    return off;
  }

  toLocal(utcMs: number): number {
    return utcMs + this.offsetAt(utcMs);
  }
}

export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * A local date ("YYYY-MM-DD") as local-encoded ms, for range filters on
 * ts_local. `to` bounds are exclusive: use the day after the last day.
 */
export function localDateMs(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`Expected YYYY-MM-DD, got "${date}"`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

/** Formats a local-encoded ms value as "YYYY-MM-DD". */
export function localDateString(localMs: number): string {
  return new Date(localMs).toISOString().slice(0, 10);
}
