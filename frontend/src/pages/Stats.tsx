import { useState, type ReactNode } from "react";
import { CompareLink, Header } from "../components/Shell";
import { Card, Delta, Segmented, Skeleton, Stat, Ticker } from "../components/ui";
import { Bars, CalendarHeatmap, HourHeatmap, RadialClock, ShareBars, TimeChart } from "../charts/charts";
import { MultiLine } from "../charts/insight-charts";
import { useData, useQuery } from "../state/data";
import { useSettings, type StatsChart } from "../state/settings";
import { useFmt } from "../lib/format";
import { autoGranularity, daysBetween, periodLabel, addDays } from "../lib/period";
import { ExpandableList, InsightRow } from "../components/InsightList";
import { href } from "../state/router";
import type { Bucket, ContextShare, DateRange, Granularity, RankBy } from "../data/types";
import { usePeriod } from "./common";

const DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function Stats() {
  const { period, by, range, prev, today } = usePeriod("stats", "1y");
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const t = useQuery(["summary", range], () => source.stats.periodSummary(range));
  const p = useQuery(["totals", prev], () => source.stats.totals(prev!), !!prev);
  const days = t.data ? Math.max(1, t.data.calendarDays) : null;
  const firstDay = range.from ?? (t.data?.firstTs ? new Date(t.data.firstTs).toISOString().slice(0, 10) : today);
  const span = { from: firstDay, to: range.to && range.to < today ? range.to : today };
  const months = monthsSpanned(span.from, span.to);
  const years = Number(span.to.slice(0, 4)) - Number(span.from.slice(0, 4)) + 1;

  const charts = settings.statsCharts.filter((c) => c.on).map((c) => c.id);
  const show = (id: StatsChart): boolean => {
    if (id === "byMonth") return months >= 2;
    if (id === "byYear") return years >= 2 && months >= 18;
    if (id === "monthOfYear") return period === "all" || months >= 24;
    return true;
  };
  const dur = t.data ? fmt.dur(t.data.ms) : null;

  return (
    <>
      <Header title="Stats" right={<CompareLink kind="periods" />} sub={periodLabel(period)} period={period} by={by} />
      <div className="page">
        <div className={`stat-tiles ${t.loading && t.data ? "is-loading" : ""}`}>
          {t.data && days !== null && dur ? (
            <>
              <Stat label="Streams" value={<Ticker value={t.data.plays} />} sub={<Delta cur={t.data.plays} prev={p.data?.plays} />} />
              <Stat label={dur.unit === "hours" ? "Hours" : "Minutes"} title={dur.exact} value={<Ticker value={dur.unit === "hours" ? t.data.ms / 3_600_000 : t.data.ms / 60_000} />} sub={<Delta cur={t.data.ms} prev={p.data?.ms} />} />
              <Stat label="Artists" value={<Ticker value={t.data.artists} />} sub={<Delta cur={t.data.artists} prev={p.data?.artists} />} />
              <Stat label="Tracks" value={<Ticker value={t.data.tracks} />} sub={<Delta cur={t.data.tracks} prev={p.data?.tracks} />} />
              <Stat label="Albums" value={<Ticker value={t.data.albums} />} sub={<Delta cur={t.data.albums} prev={p.data?.albums} />} />
              <Stat label={settings.avgBasis === "active" ? "Per listening day" : "Per day"}
                title={settings.avgBasis === "active" ? "Averaged over days you listened" : "Averaged over every calendar day in the period"}
                value={<><Ticker value={(settings.avgBasis === "active" ? t.data.avgMsPerActiveDay : t.data.avgMsPerDay) / 60_000} /><small className="unit">min</small></>}
                sub={<span className="muted">{fmt.num(settings.avgBasis === "active" ? t.data.avgPlaysPerActiveDay : t.data.avgPlaysPerDay, 1)} streams · listened {fmt.num(t.data.activeDays)} of {fmt.num(days)} days</span>} />
            </>
          ) : Array.from({ length: 6 }, (_, i) => <div className="stat" key={i}><Skeleton w="50%" h={10} /><Skeleton w="70%" h={34} style={{ marginTop: 10 }} /><Skeleton w="40%" h={10} style={{ marginTop: 8 }} /></div>)}
        </div>

        <div className="stats-grid">
          {charts.filter(show).map((id) => {
            switch (id) {
              case "overTime": return <OverTime key={id} range={range} by={by} days={daysBetween(span.from, span.to)} today={today} />;
              case "clock": return <ClockCard key={id} range={range} by={by} />;
              case "weekday": return <WeekdayCard key={id} range={range} by={by} />;
              case "heatmap": return <HeatCard key={id} range={range} by={by} />;
              case "byMonth": return <PeriodBars key={id} title="By month" range={range} by={by} g="month" />;
              case "monthOfYear": return <MonthOfYearCard key={id} range={range} by={by} />;
              case "byYear": return <PeriodBars key={id} title="By year" range={range} by={by} g="year" />;
              case "calendar": return <CalendarCard key={id} range={range} by={by} span={span} />;
              case "extras": return <Extras key={id} range={range} />;
            }
          })}
        </div>
      </div>
    </>
  );
}

function monthsSpanned(a: string, b: string) {
  return (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5, 7)) - Number(a.slice(5, 7)) + 1;
}

function ChartCard({ title, action, children, wide = false, loading = false, note }: { title: string; action?: ReactNode; children: ReactNode; wide?: boolean; loading?: boolean; note?: ReactNode }) {
  return (
    <Card title={title} action={action} className={`chart-card ${wide ? "wide" : ""}`} loading={loading}>
      {children}
      {note && <p className="chart-note">{note}</p>}
    </Card>
  );
}

/** True when the bucket containing today is still in progress. */
export function isCurrent(key: string | undefined, g: Granularity, today: string): boolean {
  if (!key) return false;
  if (g === "day") return key === today;
  if (g === "month") return key === today.slice(0, 7);
  if (g === "year") return key === today.slice(0, 4);
  return key <= today && addDays(key, 6) >= today;
}

function OverTime({ range, by, days, today }: { range: DateRange; by: RankBy; days: number; today: string }) {
  const { source } = useData();
  const { settings } = useSettings();
  const auto = autoGranularity(days);
  const [g, setG] = useState<Granularity | "auto">("auto");
  const [cum, setCum] = useState(false);
  const [metric, setMetric] = useState<"listening" | "artists" | "tracks" | "albums">("listening");
  const gran = g === "auto" ? auto : g;
  const q = useQuery(["timeline", range, gran, settings.weekStart], () => source.stats.timeline(range, gran, settings.weekStart));
  const m = useQuery(["metrics", range, gran, settings.weekStart], async () => (await source.stats.insights()).metricsOverTime(range, gran, settings.weekStart), metric !== "listening");
  const fmt = useFmt();
  const gaps = useQuery(["gaps"], async () => (source.syncGaps ? source.syncGaps() : []));
  const data = fillBuckets(q.data ?? [], gran, range);
  const gapKeys = gapBuckets(gaps.data ?? [], data);
  return (
    <ChartCard wide title="Over time" loading={q.loading && !!q.data}
      action={<>
        <Segmented size="sm" label="Bucket size" value={g} onChange={setG} options={[{ value: "auto", label: "Auto", title: `Auto (${auto})` }, { value: "day", label: "D" }, { value: "week", label: "W" }, { value: "month", label: "M" }, { value: "year", label: "Y" }]} />
        <Segmented size="sm" label="Measure" value={metric} onChange={setMetric} options={[{ value: "listening", label: by === "plays" ? "Streams" : "Minutes" }, { value: "artists", label: "Artists" }, { value: "tracks", label: "Tracks" }, { value: "albums", label: "Albums" }]} />
        {metric === "listening" && <Segmented size="sm" label="Mode" value={cum ? "c" : "p"} onChange={(v) => setCum(v === "c")} options={[{ value: "p", label: "Per period" }, { value: "c", label: "Cumulative" }]} />}
      </>}
      note={metric !== "listening" ? `Different ${metric} you streamed in each ${gran}.` : gapKeys.length ? "Hatched bands are sync gaps where plays may be missing. Re-import your export to fill them." : undefined}>
      {metric !== "listening"
        ? (m.data ? <MultiLine keys={m.data.map((b) => b.key)} granularity={gran} area valueLabel={metric[0]!.toUpperCase() + metric.slice(1)} yFormat={(v) => fmt.compact(v)}
            series={[{ id: metric, name: metric, color: "var(--accent)", values: m.data.map((b) => b[metric]) }]} /> : <Skeleton h={260} />)
        : q.data ? <TimeChart data={data} by={by} granularity={gran} cumulative={cum} gaps={gapKeys} partialLast={isCurrent(data[data.length - 1]?.key, gran, today)} /> : <Skeleton h={260} />}
    </ChartCard>
  );
}

/** Fills empty buckets so lines don't skip days with no plays. */
function fillBuckets(data: Bucket[], g: Granularity, range: DateRange): Bucket[] {
  if (data.length === 0 || g === "year") return data;
  const m = new Map(data.map((d) => [d.key, d]));
  const out: Bucket[] = [];
  const first = data[0].key;
  const last = range.to ? (g === "month" ? range.to.slice(0, 7) : data[data.length - 1].key) : data[data.length - 1].key;
  if (g === "month") {
    let [y, mo] = first.split("-").map(Number);
    for (;;) {
      const k = `${y}-${String(mo).padStart(2, "0")}`;
      if (k > last) break;
      out.push(m.get(k) ?? { key: k, plays: 0, ms: 0 });
      mo++;
      if (mo > 12) { mo = 1; y++; }
    }
    return out;
  }
  const step = g === "week" ? 7 : 1;
  for (let k = first; k <= last; k = addDays(k, step)) out.push(m.get(k) ?? { key: k, plays: 0, ms: 0 });
  return out;
}

function gapBuckets(gaps: { from: number; to: number }[], data: Bucket[]): string[] {
  if (!gaps.length || !data.length) return [];
  const keys: string[] = [];
  for (const g of gaps) {
    const a = new Date(g.from).toISOString().slice(0, 10);
    const b = new Date(g.to).toISOString().slice(0, 10);
    data.forEach((d, i) => {
      const next = data[i + 1]?.key ?? "9999";
      if (d.key.length === 10 ? d.key <= b && next > a : a.startsWith(d.key) || b.startsWith(d.key)) keys.push(d.key);
    });
  }
  return keys;
}

function ClockCard({ range, by }: { range: DateRange; by: RankBy }) {
  const { source } = useData();
  const q = useQuery(["clock", range], () => source.stats.listeningClock(range));
  return (
    <ChartCard title="Listening clock" loading={q.loading && !!q.data}>
      {q.data ? <RadialClock data={q.data} by={by} /> : <Skeleton h={260} />}
    </ChartCard>
  );
}

function WeekdayCard({ range, by }: { range: DateRange; by: RankBy }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const q = useQuery(["dow", range, settings.weekStart], () => source.stats.dayOfWeek(range, settings.weekStart));
  const data = (q.data ?? []).map((d) => ({
    key: String(d.weekday),
    label: DOW[d.weekday].slice(0, 3),
    tipTitle: `Average ${DOW[d.weekday]}`,
    value: by === "plays" ? d.avgPlays : d.avgMs / 60_000,
    plays: d.avgPlays,
    ms: d.avgMs,
    note: `${fmt.num(d.occurrences)} ${DOW[d.weekday]}s in this period`,
  }));
  return (
    <ChartCard title="Day of week" loading={q.loading && !!q.data} note={`Average ${by === "plays" ? "streams" : "minutes"} per weekday, not raw totals.`}>
      {q.data ? <Bars data={data} height={330} valueLabel={(v) => fmt.num(v, v < 10 ? 1 : 0)} /> : <Skeleton h={330} />}
    </ChartCard>
  );
}

function HeatCard({ range, by }: { range: DateRange; by: RankBy }) {
  const { source } = useData();
  const { settings } = useSettings();
  const q = useQuery(["grid", range], () => source.stats.weekdayHourGrid(range));
  return (
    <ChartCard wide title="Weekday × hour" loading={q.loading && !!q.data}>
      {q.data ? <HourHeatmap data={q.data} by={by} weekStart={settings.weekStart} /> : <Skeleton h={200} />}
    </ChartCard>
  );
}

function PeriodBars({ title, range, by, g }: { title: string; range: DateRange; by: RankBy; g: "month" | "year" }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const q = useQuery(["timeline", range, g, settings.weekStart], () => source.stats.timeline(range, g, settings.weekStart));
  const filled = g === "month" ? fillBuckets(q.data ?? [], "month", range) : q.data ?? [];
  const data = filled.map((b) => ({
    key: b.key,
    label: g === "year" ? b.key : MONTHS[Number(b.key.slice(5, 7)) - 1] + (b.key.endsWith("-01") ? ` ’${b.key.slice(2, 4)}` : ""),
    tipTitle: fmt.dateKey(b.key, g),
    value: by === "plays" ? b.plays : b.ms / 60_000,
    plays: b.plays,
    ms: b.ms,
  }));
  return (
    <ChartCard title={title} wide={g === "month" && data.length > 14} loading={q.loading && !!q.data}>
      {q.data ? <Bars data={data} height={200} valueLabel={(v) => fmt.compact(v)} /> : <Skeleton h={200} />}
    </ChartCard>
  );
}

function MonthOfYearCard({ range, by }: { range: DateRange; by: RankBy }) {
  const { source } = useData();
  const fmt = useFmt();
  const q = useQuery(["moy", range], () => source.stats.monthOfYear(range));
  const data = (q.data ?? []).map((m) => ({ key: String(m.month), label: MONTHS[m.month - 1], tipTitle: `All ${new Date(Date.UTC(2000, m.month - 1, 1)).toLocaleDateString(undefined, { month: "long", timeZone: "UTC" })}s`, value: by === "plays" ? m.plays : m.ms / 60_000, plays: m.plays, ms: m.ms }));
  return (
    <ChartCard title="Month of year" loading={q.loading && !!q.data} note="Every January together, every February together, and so on.">
      {q.data ? <Bars data={data} height={200} valueLabel={(v) => fmt.compact(v)} /> : <Skeleton h={200} />}
    </ChartCard>
  );
}

function CalendarCard({ range, by, span }: { range: DateRange; by: RankBy; span: { from: string; to: string } }) {
  const { source } = useData();
  const { settings } = useSettings();
  const y0 = Number(span.from.slice(0, 4));
  const y1 = Number(span.to.slice(0, 4));
  const [year, setYear] = useState<number | null>(null);
  const y = year && year >= y0 && year <= y1 ? year : y1;
  const yr = { from: `${y}-01-01`, to: `${y}-12-31` };
  const clipped = { from: range.from && range.from > yr.from ? range.from : yr.from, to: range.to && range.to < yr.to ? range.to : yr.to };
  const q = useQuery(["timeline", clipped, "day", 1], () => source.stats.timeline(clipped, "day", 1));
  const years = Array.from({ length: y1 - y0 + 1 }, (_, i) => y0 + i);
  return (
    <ChartCard wide title="Calendar" loading={q.loading && !!q.data}
      action={years.length > 1 ? <Segmented size="sm" label="Year" value={y} onChange={setYear} options={years.slice(-5).map((v) => ({ value: v, label: String(v) }))} /> : undefined}>
      {q.data ? <CalendarHeatmap year={y} days={q.data} by={by} weekStart={settings.weekStart} /> : <Skeleton h={130} />}
    </ChartCard>
  );
}

function Extras({ range }: { range: DateRange }) {
  const { source } = useData();
  const fmt = useFmt();
  const disc = useQuery(["disc", range], () => source.stats.discoveryCounts(range));
  const skip = useQuery(["skip", range], () => source.stats.skipRate(range));
  const shuf = useQuery(["shuffle", range], () => source.stats.shuffleShare(range));
  const streak = useQuery(["streaks", range], () => source.stats.streaks(range));
  return (
    <>
      <Card title="More" className="chart-card">
        <div className="mini-stats">
          <Stat label="New artists" value={disc.data ? fmt.num(disc.data.artists) : "–"} sub={<span className="muted">first heard in this period</span>} />
          <Stat label="New tracks" value={disc.data ? fmt.num(disc.data.tracks) : "–"} />
          <Stat label="Skip rate" value={skip.data ? fmt.pct(skip.data.rate) : "–"} title="Export plays only: the Spotify API carries no skip data" sub={<span className="muted">export plays only</span>} />
          <Stat label="Shuffle" value={shuf.data !== undefined ? fmt.pct(shuf.data) : "–"} sub={<span className="muted">of plays started on shuffle</span>} />
          <Stat label="Longest streak" value={streak.data ? `${fmt.num(streak.data.longest.days)} d` : "–"} sub={<span className="muted">{streak.data?.longest.from ? `${fmt.date(streak.data.longest.from)} – ${fmt.date(streak.data.longest.to)}` : ""}</span>} />
        </div>
      </Card>
      <HowYouListened range={range} />
      <Podcasts range={range} />
    </>
  );
}

const DEVICES: Record<string, string> = { windows: "Windows", ios: "iPhone / iPad", android: "Android", web: "Web player", speaker: "Speakers", mac: "Mac", tv: "TV", car: "Car", console: "Console", watch: "Watch", linux: "Linux", other: "Other", unknown: "Unknown" };
const STARTED: Record<ContextShare["type"], string> = { playlist: "Playlists", collection: "Liked Songs", album: "Albums", artist: "Artist pages", other: "Other" };

function countryName(code: string): string {
  try {
    return (/^[A-Z]{2}$/.test(code) && code !== "ZZ" && new Intl.DisplayNames(undefined, { type: "region" }).of(code)) || "Unknown";
  } catch {
    return "Unknown";
  }
}

/** The largest `n` shares, with the rest added up as "Other". */
function topShares(items: { label: string; value: number }[], n = 7) {
  if (items.length <= n + 1) return items;
  return [...items.slice(0, n), { label: `${items.length - n} others`, value: items.slice(n).reduce((s, x) => s + x.value, 0) }];
}

/** Devices, countries and where plays were started from, in one card. Views with nothing to compare are left out. */
function HowYouListened({ range }: { range: DateRange }) {
  const { source } = useData();
  const fmt = useFmt();
  const [view, setView] = useState<"devices" | "countries" | "started">("devices");
  const plat = useQuery(["platforms", range], () => source.stats.platformBreakdown(range));
  const land = useQuery(["countries", range], () => source.stats.countryBreakdown(range));
  const ctx = useQuery(["contexts", range], () => source.stats.contextBreakdown(range));
  const since = useQuery(["contextsSince"], () => source.stats.contextsSince());
  const options = [
    { value: "devices" as const, label: "Devices" },
    ...((land.data?.length ?? 0) > 1 ? [{ value: "countries" as const, label: "Countries" }] : []),
    ...(ctx.data?.length ? [{ value: "started" as const, label: "Started from" }] : []),
  ];
  const v = options.some((o) => o.value === view) ? view : "devices";
  return (
    <Card title={options.length > 1 ? "How you listened" : "Devices"} className="chart-card" loading={plat.loading && !!plat.data}
      action={options.length > 1 && <Segmented size="sm" label="Show" value={v} onChange={setView} options={options} />}>
      {!plat.data ? <Skeleton h={120} />
        : v === "countries" ? <ShareBars items={topShares(land.data!.map((c) => ({ label: countryName(c.country), value: c.ms })))} />
        : v === "started" ? <ShareBars items={ctx.data!.map((c) => ({ label: STARTED[c.type], value: c.ms }))} />
        : <ShareBars items={plat.data.map((p) => ({ label: DEVICES[p.platform] ?? p.platform, value: p.ms }))} />}
      {v === "countries" && <p className="chart-note">Where Spotify saw your connection, from your exports.</p>}
      {v === "started" && since.data && <p className="chart-note">For plays that say where they were started, known since {fmt.date(since.data)}. <a className="link-btn" href={href(["top", "playlists"])}>See your playlists</a></p>}
    </Card>
  );
}

/** Only there when the period has podcasts in it. */
function Podcasts({ range }: { range: DateRange }) {
  const { source } = useData();
  const fmt = useFmt();
  const q = useQuery(["podcasts", range], () => source.stats.podcasts(range));
  if (!q.data?.shows.length) return null;
  const t = fmt.dur(q.data.ms);
  return (
    <Card title="Podcasts" className="chart-card wide" loading={q.loading}>
      <div className="mini-stats ins-mini">
        <Stat label={t.unit === "hours" ? "Hours" : "Minutes"} value={t.value} title={t.exact} />
        <Stat label="Episodes" value={fmt.num(q.data.episodes)} />
        <Stat label="Shows" value={fmt.num(q.data.shows.length)} />
      </div>
      <ExpandableList items={q.data.shows} total={q.data.shows.length} render={(s, r) => (
        <InsightRow rank={r} title={s.name} image={null} sub={`Last played ${fmt.date(s.lastTs)}`} value={fmt.num(s.ms / 60_000)} unit="min" value2={fmt.num(s.episodes)} unit2={s.episodes === 1 ? "episode" : "episodes"} />
      )} />
      <p className="chart-note">From your Spotify exports. Podcasts aren't counted in any other Trackr total.</p>
    </Card>
  );
}
