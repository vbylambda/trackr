import { useMemo, useState, type ReactNode } from "react";
import { Header } from "../components/Shell";
import { Art, Card, Empty, Segmented, Skeleton, Stat } from "../components/ui";
import { ExpandableList, InsightRow, NotableNote, entityLink, entitySub } from "../components/InsightList";
import { BarRace, ColorBars, LegendRow, MultiLine, StackedArea, StreamsCanvas, XYScatter, colorMap, CATEGORICAL } from "../charts/insight-charts";
import { useData, useQuery } from "../state/data";
import { navigate, useRoute } from "../state/router";
import { useSettings } from "../state/settings";
import { useFmt, type Fmt } from "../lib/format";
import { periodLabel } from "../lib/period";
import { rampColor } from "../lib/color";
import type { MilestoneMetric } from "@core/stats/insights";
import { links } from "../components/RankList";
import type { DateRange, EntityKind, Granularity, Insights as InsightsT, RankBy } from "../data/types";
import { usePeriod } from "./common";

type Tab = "records" | "habits" | "months" | "milestones" | "charts";
const TABS: { id: Tab; label: string }[] = [
  { id: "records", label: "Records" },
  { id: "habits", label: "Habits" },
  { id: "months", label: "Months" },
  { id: "milestones", label: "Milestones" },
  { id: "charts", label: "Charts" },
];

const KIND_OPTS: { value: EntityKind; label: string }[] = [
  { value: "artist", label: "Artists" },
  { value: "track", label: "Tracks" },
  { value: "album", label: "Albums" },
];

/** Runs fn over the in-memory insights; re-runs when the data or the key changes. */
function useInsight<T>(key: unknown[], fn: (ins: InsightsT) => T) {
  const { source } = useData();
  return useQuery(["insight", ...key], async () => fn(await source.stats.insights()));
}

function useNotable() {
  const { settings: s } = useSettings();
  return useMemo(() => ({ artist: s.notableArtist, track: s.notableTrack, album: s.notableAlbum }), [s.notableArtist, s.notableTrack, s.notableAlbum]);
}

/** Human duration for gaps and deltas: "3 min", "5 h", "12 days", "1.4 years". */
export function span(ms: number, fmt: Fmt): string {
  const m = ms / 60_000;
  if (m < 90) return `${fmt.num(m)} min`;
  const h = m / 60;
  if (h < 48) return `${fmt.num(h, h < 10 ? 1 : 0)} h`;
  const d = h / 24;
  if (d < 365) return `${fmt.num(d, d < 10 ? 1 : 0)} days`;
  return `${fmt.num(d / 365.25, 1)} years`;
}

/** Dates in insights are local wall-clock ms encoded as UTC. */
const ldate = (ts: number, opts: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" }) => new Date(ts).toLocaleDateString(undefined, { ...opts, timeZone: "UTC" });
const ltime = (ts: number, clock: "12" | "24") => new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: clock === "12", timeZone: "UTC" });

export function Insights() {
  const route = useRoute();
  // The race used to have its own tab; old links open Charts, where it now lives.
  const asked = route.path[1] === "race" ? "charts" : route.path[1];
  const tab = (TABS.some((t) => t.id === asked) ? asked : "records") as Tab;
  const { period, by, range, today } = usePeriod("insights", "all");
  return (
    <>
      {/* Milestones count from your first stream, so a period would only mislead there. */}
      <Header title="Insights" sub={tab === "milestones" ? "All time" : periodLabel(period)} period={period} by={by} showControls={tab !== "milestones"} />
      <div className="page">
        <div className="subnav">
          <div className="tabs" role="tablist">
            {TABS.map((t) => (
              <button key={t.id} role="tab" aria-selected={t.id === tab} className={t.id === tab ? "on" : ""} onClick={() => navigate(["insights", t.id], Object.fromEntries(route.query.entries()), true)}>{t.label}</button>
            ))}
          </div>
        </div>
        {tab === "records" && <Records range={range} by={by} today={today} period={period} />}
        {tab === "habits" && <Habits range={range} by={by} period={period} />}
        {tab === "months" && <Months range={range} by={by} period={period} />}
        {tab === "milestones" && <Milestones today={today} />}
        {tab === "charts" && <Charts range={range} by={by} period={period} />}
      </div>
    </>
  );
}

function ICard({ title, action, children, wide = false, note, loading }: { title: ReactNode; action?: ReactNode; children: ReactNode; wide?: boolean; note?: ReactNode; loading?: boolean }) {
  return (
    <Card title={title} action={action} className={`chart-card ins-card ${wide ? "wide" : ""}`} loading={loading}>
      {children}
      {note}
    </Card>
  );
}

function KindSeg({ value, onChange, kinds = KIND_OPTS }: { value: EntityKind; onChange: (k: EntityKind) => void; kinds?: typeof KIND_OPTS }) {
  return <Segmented size="sm" label="Show" value={value} onChange={onChange} options={kinds} />;
}

const val = (x: { plays: number; ms: number }, by: RankBy, fmt: Fmt) => (by === "plays" ? fmt.num(x.plays) : fmt.num(x.ms / 60_000));
const unit = (by: RankBy) => (by === "plays" ? "streams" : "min");

/* ================================================================== records */

function Records({ range, by, today, period }: { range: DateRange; by: RankBy; today: string; period: string }) {
  return (
    <div className="stats-grid">
      <OnThisDay today={today} period={period} />
      <TopPeriods range={range} by={by} />
      <ArtistDays range={range} by={by} period={period} />
      <Sessions range={range} period={period} />
      <DayStreaks range={range} today={today} />
    </div>
  );
}

function OnThisDay({ today, period }: { today: string; period: string }) {
  const notable = useNotable();
  const { settings } = useSettings();
  const fmt = useFmt();
  const win = settings.anniversaryWindowDays;
  const q = useInsight(["anniv", today, notable, win], (i) => ({
    artist: i.anniversaries("artist", today, notable, win),
    track: i.anniversaries("track", today, notable, win),
    album: i.anniversaries("album", today, notable, win),
  }));
  const any = q.data && (q.data.artist.length || q.data.track.length || q.data.album.length);
  return (
    <ICard wide title="On this day" note={<p className="chart-note">First listens on {fmt.date(today, { day: "numeric", month: "long" })} in earlier years, then the next ones coming up (within {win} days). Notable items only.</p>}>
      {!q.data ? <Skeleton h={120} /> : !any ? <Empty icon="calendar" title="No anniversaries coming up">Nothing notable was first played on this date or in the next {win} days.</Empty> : (
        <div className="anniv">
          {(["artist", "track", "album"] as const).map((k) => (
            <div key={k} className="anniv-col">
              <h3>{k === "artist" ? "Artists" : k === "track" ? "Tracks" : "Albums"}</h3>
              {q.data![k].length === 0 ? <p className="muted small">None soon</p> : (
                <ul>
                  {q.data![k].slice(0, 3).map((a) => (
                    <li key={a.entity.key + a.entity.artistName}>
                      <a href={entityLink(a.entity, period)} className="anniv-i">
                        <Art src={a.entity.image} name={a.entity.name} size={44} round={k === "artist"} />
                        <span className="anniv-t">
                          <b>{a.entity.name}</b>
                          <small>{entitySub(a.entity) ? `${entitySub(a.entity)} · ` : ""}first played {ldate(a.firstTs)}</small>
                        </span>
                        <span className={`anniv-badge ${a.daysAway === 0 ? "today" : ""}`}>
                          <b className="num">{a.years}</b>
                          <small>{a.years === 1 ? "year" : "years"}{a.daysAway === 0 ? " today" : a.daysAway === 1 ? " tomorrow" : ` in ${a.daysAway} d`}</small>
                        </span>
                      </a>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </ICard>
  );
}

function TopPeriods({ range, by }: { range: DateRange; by: RankBy }) {
  const fmt = useFmt();
  const { settings } = useSettings();
  const [g, setG] = useState<Granularity>("day");
  const q = useInsight(["topPeriods", g, range, by, settings.weekStart], (i) => i.topPeriods(g, range, by, settings.weekStart));
  return (
    <ICard title={`Most ${by === "plays" ? "streams" : "minutes"} in a…`} action={<Segmented size="sm" label="Period" value={g} onChange={setG} options={[{ value: "day", label: "Day" }, { value: "week", label: "Week" }, { value: "month", label: "Month" }, { value: "year", label: "Year" }]} />}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={g} render={(p, r) => (
        <InsightRow rank={r} title={fmt.dateKey(p.key, g)} image={p.topArtist?.image ?? null} round
          sub={p.topArtist ? `Top artist: ${p.topArtist.name} (${fmt.num(p.topArtistPlays)})` : undefined}
          value={val(p, by, fmt)} unit={unit(by)} value2={val(p, by === "plays" ? "minutes" : "plays", fmt)} unit2={unit(by === "plays" ? "minutes" : "plays")} />
      )} />
    </ICard>
  );
}

function ArtistDays({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  const fmt = useFmt();
  const q = useInsight(["artistDays", range, by], (i) => i.topArtistDays(range, by));
  return (
    <ICard title="Most streamed artist in a single day">
      <ExpandableList items={q.data?.items} total={q.data?.total} render={(x, r) => (
        <InsightRow rank={r} entity={x.entity} period={period} sub={fmt.date(x.day, { weekday: "short", day: "numeric", month: "short", year: "numeric" })} value={val(x, by, fmt)} unit={unit(by)} />
      )} />
    </ICard>
  );
}

function Sessions({ range, period }: { range: DateRange; period: string }) {
  const fmt = useFmt();
  const { settings } = useSettings();
  const gap = settings.sessionGapMin;
  const q = useInsight(["sessions", range, gap], (i) => i.sessions(range, gap));
  return (
    <ICard title="Longest sessions" note={<p className="chart-note">A session ends after {gap} minutes without listening. <a className="link-btn" href="#/settings/insights?at=sessionGapMin">Change</a></p>}>
      {q.data && (
        <div className="mini-stats ins-mini">
          <Stat label="Sessions" value={fmt.num(q.data.count)} />
          <Stat label="Average length" value={span(q.data.avgMs, fmt)} />
        </div>
      )}
      <ExpandableList items={q.data?.items} total={q.data?.total} render={(s, r) => (
        <InsightRow rank={r} title={`${ldate(s.startTs, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}, ${ltime(s.startTs, settings.clock)}`}
          href={s.topArtist ? entityLink(s.topArtist, period) : undefined}
          sub={`${fmt.num(s.plays)} streams · ${fmt.num(s.artists)} artists${s.topArtist ? ` · mostly ${s.topArtist.name}` : ""}`}
          value={span(s.durationMs, fmt)} unit="long" />
      )} />
    </ICard>
  );
}

function DayStreaks({ range, today }: { range: DateRange; today: string }) {
  const fmt = useFmt();
  const [mode, setMode] = useState<"listened" | "notListened">("listened");
  const q = useInsight(["dayStreaks", range, today], (i) => i.dayStreaks(range, today));
  const list = q.data?.[mode];
  return (
    <ICard title="Day streaks" action={<Segmented size="sm" label="Streak type" value={mode} onChange={setMode} options={[{ value: "listened", label: "Listened" }, { value: "notListened", label: "Didn't listen" }]} />}>
      <ExpandableList items={list?.items} total={list?.total} resetKey={mode} render={(s, r) => (
        <InsightRow rank={r} title={`${fmt.date(s.from)} – ${fmt.date(s.to)}`} sub={s.ongoing ? "Ongoing" : undefined} value={fmt.num(s.days)} unit={s.days === 1 ? "day" : "days"} />
      )} empty={<Empty title={mode === "listened" ? "No listening days" : "You listened every day"} />} />
    </ICard>
  );
}

/* ================================================================== habits */

function Habits({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  return (
    <div className="stats-grid">
      <PlayStreaks range={range} period={period} />
      <Gaps range={range} period={period} />
      <AvgDelta range={range} period={period} />
      <Weeks range={range} period={period} />
      <TracksPerArtist range={range} by={by} period={period} />
      <AvgPerTrack range={range} by={by} period={period} />
      <AvgDate range={range} period={period} />
      <MostSkipped range={range} period={period} />
    </div>
  );
}

function PlayStreaks({ range, period }: { range: DateRange; period: string }) {
  const fmt = useFmt();
  const [kind, setKind] = useState<EntityKind>("track");
  const q = useInsight(["playStreaks", kind, range], (i) => i.playStreaks(kind, range));
  return (
    <ICard title="Most streams in a row" action={<KindSeg value={kind} onChange={setKind} />}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind} render={(s, r) => (
        <InsightRow rank={r} entity={s.entity} period={period} sub={`${entitySub(s.entity) ? entitySub(s.entity) + " · " : ""}${ldate(s.fromTs)}`} value={fmt.num(s.length)} unit="in a row" />
      )} />
    </ICard>
  );
}

function Gaps({ range, period }: { range: DateRange; period: string }) {
  const fmt = useFmt();
  const notable = useNotable();
  const [kind, setKind] = useState<EntityKind>("artist");
  const q = useInsight(["gaps", kind, range, notable], (i) => i.longestGaps(kind, range, notable));
  return (
    <ICard title="Longest gap between streams" action={<KindSeg value={kind} onChange={setKind} />} note={<NotableNote kind={kind} min={notable[kind]} />}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind} render={(g, r) => (
        <InsightRow rank={r} entity={g.entity} period={period} sub={`${ldate(g.fromTs)} → ${ldate(g.toTs)}`} value={span(g.gapMs, fmt)} unit="apart" />
      )} />
    </ICard>
  );
}

function AvgDelta({ range, period }: { range: DateRange; period: string }) {
  const fmt = useFmt();
  const notable = useNotable();
  const [kind, setKind] = useState<EntityKind>("track");
  const [order, setOrder] = useState<"shortest" | "longest">("shortest");
  const q = useInsight(["delta", kind, range, order, notable], (i) => i.avgDelta(kind, range, order, notable));
  return (
    <ICard title="Average time between streams" action={<><KindSeg value={kind} onChange={setKind} /><Segmented size="sm" label="Order" value={order} onChange={setOrder} options={[{ value: "shortest", label: "Shortest" }, { value: "longest", label: "Longest" }]} /></>}
      note={<><p className="chart-note">Time from first to last stream divided by the gaps in between.</p><NotableNote kind={kind} min={notable[kind]} /></>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind + order} render={(d, r) => (
        <InsightRow rank={r} entity={d.entity} period={period} value={span(d.avgGapMs, fmt)} unit="average" value2={fmt.num(d.plays)} unit2="streams" />
      )} />
    </ICard>
  );
}

function Weeks({ range, period }: { range: DateRange; period: string }) {
  const fmt = useFmt();
  const { settings } = useSettings();
  const [kind, setKind] = useState<EntityKind>("artist");
  const [mode, setMode] = useState<"listened" | "top">("listened");
  const q = useInsight(["weeks", kind, range, mode, settings.weekStart], (i) => i.weeks(kind, range, mode, settings.weekStart));
  return (
    <ICard title={mode === "listened" ? "Weeks listened" : "Weeks at #1"} action={<><KindSeg value={kind} onChange={setKind} /><Segmented size="sm" label="Count" value={mode} onChange={setMode} options={[{ value: "listened", label: "Any stream" }, { value: "top", label: "At #1" }]} /></>}
      note={<p className="chart-note">{mode === "listened" ? "Distinct weeks with at least one stream." : `Weeks where it was your most streamed ${kind}.`}</p>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind + mode} render={(w, r) => (
        <InsightRow rank={r} entity={w.entity} period={period} value={fmt.num(w.weeks)} unit={w.weeks === 1 ? "week" : "weeks"} value2={fmt.num(w.plays)} unit2="streams" />
      )} />
    </ICard>
  );
}

function TracksPerArtist({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  const fmt = useFmt();
  const q = useInsight(["tpa", range], (i) => i.tracksPerArtist(range));
  return (
    <ICard title="Most tracks per artist">
      <ExpandableList items={q.data?.items} total={q.data?.total} render={(a, r) => (
        <InsightRow rank={r} entity={a.entity} period={period} value={fmt.num(a.tracks)} unit="tracks" value2={val(a, by, fmt)} unit2={unit(by)} />
      )} />
    </ICard>
  );
}

function AvgPerTrack({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  const fmt = useFmt();
  const notable = useNotable();
  const q = useInsight(["apt", range, by, notable], (i) => i.avgPerTrack(range, by, notable));
  return (
    <ICard title={`Average ${by === "plays" ? "streams" : "minutes"} per track`} note={<><p className="chart-note">An artist's {by === "plays" ? "streams" : "minutes"} divided by how many of their tracks you played: high means you replay a few songs a lot.</p><NotableNote kind="artist" min={notable.artist} /></>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} render={(a, r) => (
        <InsightRow rank={r} entity={a.entity} period={period} value={by === "plays" ? fmt.num(a.avgPlays, 1) : fmt.num(a.avgMs / 60_000, 1)} unit={by === "plays" ? "per track" : "min/track"} value2={fmt.num(a.tracks)} unit2="tracks" />
      )} />
    </ICard>
  );
}

function AvgDate({ range, period }: { range: DateRange; period: string }) {
  const notable = useNotable();
  const [kind, setKind] = useState<EntityKind>("artist");
  const [order, setOrder] = useState<"oldest" | "newest">("oldest");
  const q = useInsight(["avgDate", kind, range, order, notable], (i) => i.avgListenDate(kind, range, order, notable));
  return (
    <ICard wide title="Average listening date" action={<><KindSeg value={kind} onChange={setKind} /><Segmented size="sm" label="Order" value={order} onChange={setOrder} options={[{ value: "oldest", label: "Oldest" }, { value: "newest", label: "Newest" }]} /></>}
      note={<><p className="chart-note">The mean date of all streams of an item: your long-ago favourites versus your current ones.</p><NotableNote kind={kind} min={notable[kind]} /></>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind + order} render={(d, r) => (
        <InsightRow rank={r} entity={d.entity} period={period} sub={`${entitySub(d.entity) ? entitySub(d.entity) + " · " : ""}${ldate(d.firstTs)} – ${ldate(d.lastTs)}`} value={ldate(d.avgTs, { month: "short", year: "numeric" })} unit="average" />
      )} />
    </ICard>
  );
}

/** Skips are only meaningful for tracks that were started a few times. */
const MIN_STARTS = 10;

function MostSkipped({ range, period }: { range: DateRange; period: string }) {
  const { source } = useData();
  const fmt = useFmt();
  const q = useQuery(["mostSkipped", range], () => source.stats.mostSkipped(range, MIN_STARTS, 100));
  return (
    <ICard wide title="Most skipped tracks" note={<p className="chart-note">Share of starts you skipped, for tracks started {MIN_STARTS}+ times. From your Spotify exports only, because live plays carry no skip data.</p>}>
      <ExpandableList items={q.data} total={q.data?.length} loading={q.loading} render={(t, r) => (
        <InsightRow rank={r} title={t.name} sub={t.artistName} image={t.imageSmall} href={links.track(t.trackKey, period)} value={fmt.pct(t.rate)} unit="skipped" value2={`${fmt.num(t.skips)} of ${fmt.num(t.plays)}`} unit2="starts" />
      )} empty={<Empty title="Nothing to show in this period">No track was started {MIN_STARTS} times in the exported part of this period.</Empty>} />
    </ICard>
  );
}

/* ================================================================== months */

const monthLabel = (m: string) => new Date(m + "-01T00:00:00Z").toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

function Months({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  return (
    <div className="stats-grid">
      <MonthCounts range={range} period={period} mode="new" />
      <MonthCounts range={range} period={period} mode="unique" />
      <Debuts range={range} by={by} period={period} />
      <LatestFinds range={range} period={period} />
    </div>
  );
}

function MonthCounts({ range, period, mode }: { range: DateRange; period: string; mode: "new" | "unique" }) {
  const fmt = useFmt();
  const [kind, setKind] = useState<EntityKind>("artist");
  const q = useInsight([mode, kind, range], (i) => (mode === "new" ? i.monthlyNew(kind, range) : i.monthlyUnique(kind, range)));
  const noun = kind === "artist" ? "artists" : kind === "track" ? "tracks" : "albums";
  return (
    <ICard title={mode === "new" ? `Most new ${noun} in a month` : `Most different ${noun} in a month`} action={<KindSeg value={kind} onChange={setKind} />}
      note={<p className="chart-note">{mode === "new" ? `${noun[0]!.toUpperCase() + noun.slice(1)} you heard for the first time ever that month, with the three you played most.` : `Distinct ${noun} streamed that month, with the three you played most.`}</p>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind} render={(m, r) => (
        <div className="month-row">
          <span className={`rank-n ${r <= 3 ? "podium" : ""}`}>{r}</span>
          <span className="month-t">
            <b>{monthLabel(m.month)}</b>
            <span className="month-ex">
              {m.examples.map((e) => (
                <a key={e.entity.key + e.entity.artistName} href={entityLink(e.entity, period)} className="month-chip" title={`${e.entity.name}${entitySub(e.entity) ? " — " + entitySub(e.entity) : ""}: ${e.plays} streams`}>
                  <Art src={e.entity.image} name={e.entity.name} size={22} round={kind === "artist"} />
                  <span>{e.entity.name}</span>
                </a>
              ))}
            </span>
          </span>
          <span className="rank-v"><span className="pri"><b className="num">{fmt.num(m.count)}</b><small>{noun}</small></span></span>
        </div>
      )} />
    </ICard>
  );
}

function Debuts({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  const fmt = useFmt();
  const [kind, setKind] = useState<EntityKind>("artist");
  const q = useInsight(["debuts", kind, range, by], (i) => i.biggestDebuts(kind, range, by));
  return (
    <ICard wide title="Biggest first month" action={<KindSeg value={kind} onChange={setKind} />} note={<p className="chart-note">The most-played new discoveries, counted in the calendar month you first heard them.</p>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind} render={(d, r) => (
        <InsightRow rank={r} entity={d.entity} period={period} sub={`${entitySub(d.entity) ? entitySub(d.entity) + " · " : ""}${monthLabel(d.month)}`} value={val(d, by, fmt)} unit={unit(by)} />
      )} />
    </ICard>
  );
}

function LatestFinds({ range, period }: { range: DateRange; period: string }) {
  const fmt = useFmt();
  const [kind, setKind] = useState<EntityKind>("artist");
  const q = useInsight(["latestFinds", kind, range], (i) => i.latestFinds(kind, range));
  return (
    <ICard wide title="Latest discoveries" action={<KindSeg value={kind} onChange={setKind} />} note={<p className="chart-note">What you heard for the first time in this period, newest first, with all streams since.</p>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind} render={(d) => (
        <InsightRow entity={d.entity} period={period} sub={`${entitySub(d.entity) ? entitySub(d.entity) + " · " : ""}first heard ${ldate(d.firstTs)}`} value={fmt.num(d.plays)} unit={d.plays === 1 ? "stream" : "streams"} />
      )} />
    </ICard>
  );
}

/* ================================================================== milestones */

const METRIC: Record<MilestoneMetric, string> = { plays: "streams", hours: "hours", artists: "different artists", tracks: "different tracks" };

function Milestones({ today }: { today: string }) {
  return (
    <div className="stats-grid">
      <NextMilestones today={today} />
      <ReachedMilestones today={today} />
      <ItemMilestones today={today} />
      <Forgotten today={today} />
    </div>
  );
}

function NextMilestones({ today }: { today: string }) {
  const fmt = useFmt();
  const q = useInsight(["milestones", today], (i) => i.milestones(today));
  return (
    <ICard wide title="Next milestones" note={<p className="chart-note">Dates assume you keep listening as you have over the last 90 days.</p>}>
      {q.data ? (
        <div className="ms-next">
          {q.data.next.map((m) => {
            const done = Math.min(1, Math.max(0, (m.current - m.previous) / (m.next - m.previous)));
            return (
              <div key={m.metric} className="ms-tile">
                <div className="ms-goal"><b className="num">{fmt.num(m.next)}</b> {METRIC[m.metric]}</div>
                <div className="ms-bar" role="progressbar" aria-label={`Progress to ${fmt.num(m.next)} ${METRIC[m.metric]}`} aria-valuemin={m.previous} aria-valuemax={m.next} aria-valuenow={Math.floor(m.current)}><i style={{ width: `${done * 100}%` }} /></div>
                <div className="ms-foot"><span className="num">{fmt.num(Math.floor(m.current))} so far</span><span>{m.eta ? `around ${fmt.date(m.eta, { month: "short", year: "numeric" })}` : "over 5 years away"}</span></div>
              </div>
            );
          })}
        </div>
      ) : <Skeleton h={96} />}
    </ICard>
  );
}

function ReachedMilestones({ today }: { today: string }) {
  const fmt = useFmt();
  const q = useInsight(["milestones", today], (i) => i.milestones(today));
  return (
    <ICard title="Milestones reached">
      <ExpandableList items={q.data?.reached} total={q.data?.reached.length} render={(m) => (
        <InsightRow entity={m.entity} title={`${fmt.num(m.value)} ${METRIC[m.metric]}`} sub={`${m.metric === "artists" ? "" : "with "}${m.entity.name}${entitySub(m.entity) ? ` by ${entitySub(m.entity)}` : ""}`} value={ldate(m.ts)} unit="reached" />
      )} empty={<Empty title="None reached yet">The first is at 1,000 streams or 100 hours.</Empty>} />
    </ICard>
  );
}

function ItemMilestones({ today }: { today: string }) {
  const fmt = useFmt();
  const [kind, setKind] = useState<EntityKind>("artist");
  const [show, setShow] = useState<"reached" | "near">("reached");
  const q = useInsight(["itemMilestones", kind, today], (i) => i.itemMilestones(kind, today));
  const noun = kind === "artist" ? "Artist" : kind === "track" ? "Track" : "Album";
  return (
    <ICard title={`${noun} milestones`} action={<><KindSeg value={kind} onChange={setKind} /><Segmented size="sm" label="Show milestones" value={show} onChange={setShow} options={[{ value: "reached", label: "Reached" }, { value: "near", label: "Close" }]} /></>}>
      {show === "reached" ? (
        <ExpandableList items={q.data?.reached.items} total={q.data?.reached.total} resetKey={kind + show} render={(m) => (
          <InsightRow entity={m.entity} sub={`${entitySub(m.entity) ? entitySub(m.entity) + " · " : ""}${ldate(m.ts)}`} value={fmt.num(m.value)} unit="streams" />
        )} empty={<Empty title="None reached yet" />} />
      ) : (
        <ExpandableList items={q.data?.near.items} total={q.data?.near.total} resetKey={kind + show} render={(m) => (
          <InsightRow entity={m.entity} sub={`${entitySub(m.entity) ? entitySub(m.entity) + " · " : ""}${fmt.num(m.plays)} of ${fmt.num(m.next)} streams`} value={fmt.num(m.toGo)} unit="to go" />
        )} empty={<Empty title="Nothing close right now">Items you played in the last 90 days show here when they are within a tenth of their next milestone.</Empty>} />
      )}
    </ICard>
  );
}

function Forgotten({ today }: { today: string }) {
  const fmt = useFmt();
  const notable = useNotable();
  const [kind, setKind] = useState<EntityKind>("artist");
  const [quiet, setQuiet] = useState<90 | 180 | 365>(180);
  const q = useInsight(["forgotten", kind, today, quiet, notable], (i) => i.forgotten(kind, today, quiet, notable));
  return (
    <ICard wide title="Forgotten favourites" action={<><KindSeg value={kind} onChange={setKind} /><Segmented size="sm" label="Not played for" value={quiet} onChange={setQuiet} options={[{ value: 90, label: "3 months" }, { value: 180, label: "6 months" }, { value: 365, label: "1 year" }]} /></>}
      note={<p className="chart-note">{kind === "artist" ? "Artists" : kind === "track" ? "Tracks" : "Albums"} with {fmt.num(notable[kind])}+ streams that you haven't played for at least {quiet === 90 ? "3 months" : quiet === 180 ? "6 months" : "a year"}.</p>}>
      <ExpandableList items={q.data?.items} total={q.data?.total} resetKey={kind + quiet} render={(d, r) => (
        <InsightRow rank={r} entity={d.entity} sub={`${entitySub(d.entity) ? entitySub(d.entity) + " · " : ""}last played ${ldate(d.lastTs)}`} value={fmt.num(d.plays)} unit="streams" value2={d.bestYear} unit2="best year" />
      )} empty={<Empty title="None forgotten">You still play all your favourites.</Empty>} />
    </ICard>
  );
}

/* ================================================================== charts */

function chartGranularity(i: InsightsT, range: DateRange): Granularity {
  const [lo, hi] = i.bounds(range);
  if (hi <= lo) return "month";
  const days = (i.log.ts[hi - 1]! - i.log.ts[lo]!) / 86_400_000;
  return days > 400 ? "month" : days > 70 ? "week" : "day";
}

function Charts({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  return (
    <div className="stats-grid">
      <TopArtistPerMonth range={range} by={by} />
      <UnlikelyPerMonth range={range} />
      <Diversity range={range} />
      <DiscoveryYear range={range} by={by} />
      <TracksVsStreams range={range} by={by} period={period} />
      <EveryStream range={range} />
      <Race range={range} by={by} />
    </div>
  );
}

function TopArtistPerMonth({ range, by }: { range: DateRange; by: RankBy }) {
  const fmt = useFmt();
  const q = useInsight(["topPerMonth", range, by], (i) => i.topArtistPerMonth(range, by));
  const data = q.data ?? [];
  // Colours go to the artists that top the most months.
  const order = useMemo(() => {
    const c = new Map<string, number>();
    for (const m of data) if (m.entity) c.set(m.entity.key, (c.get(m.entity.key) ?? 0) + 1);
    return [...c].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  }, [data]);
  const color = colorMap(order);
  const bars = data.map((m) => ({
    key: m.month,
    label: new Date(m.month + "-01T00:00:00Z").toLocaleDateString(undefined, { month: "short", year: "2-digit", timeZone: "UTC" }),
    value: by === "plays" ? m.plays : m.ms / 60_000,
    color: color(m.entity?.key),
    tip: m.entity ? (
      <>
        <div className="tip-t">{monthLabel(m.month)}</div>
        <div className="tip-r"><span><i className="key" style={{ background: color(m.entity.key) }} />{m.entity.name}</span><b>{val(m, by, fmt)} {unit(by)}</b></div>
        <div className="tip-r muted"><span>Share of the month</span><b>{fmt.pct(by === "plays" ? m.plays / Math.max(1, m.totalPlays) : m.ms / Math.max(1, m.totalMs))}</b></div>
      </>
    ) : <div className="tip-t">{monthLabel(m.month)}: no streams</div>,
  }));
  const months = (k: string) => data.filter((m) => m.entity?.key === k).length;
  return (
    <ICard wide title="Top artist each month" loading={q.loading && !!q.data}
      note={<p className="chart-note">Bar height is how much you played that month's #1 artist; colour shows who it was.</p>}>
      {q.data ? <>
        <ColorBars data={bars} granularity="month" yLabel={`Top artist ${unit(by)} per month`} />
        <LegendRow items={order.slice(0, CATEGORICAL.length).map((k) => ({ label: data.find((m) => m.entity?.key === k)!.entity!.name, color: color(k), sub: `${months(k)} mo` }))} other={order.length > CATEGORICAL.length} />
      </> : <Skeleton h={260} />}
    </ICard>
  );
}

function UnlikelyPerMonth({ range }: { range: DateRange }) {
  const fmt = useFmt();
  const { settings } = useSettings();
  const q = useInsight(["zMonth", range, settings.zMinAvg], (i) => i.unlikelyArtistPerMonth(range, settings.zMinAvg));
  const data = q.data ?? [];
  const order = useMemo(() => {
    const c = new Map<string, number>();
    for (const m of data) if (m.entity) c.set(m.entity.key, (c.get(m.entity.key) ?? 0) + m.z);
    return [...c].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  }, [data]);
  const color = colorMap(order);
  const bars = data.map((m) => ({
    key: m.month,
    label: new Date(m.month + "-01T00:00:00Z").toLocaleDateString(undefined, { month: "short", year: "2-digit", timeZone: "UTC" }),
    value: m.z,
    color: color(m.entity?.key),
    tip: m.entity ? (
      <>
        <div className="tip-t">{monthLabel(m.month)}</div>
        <div className="tip-r"><span><i className="key" style={{ background: color(m.entity.key) }} />{m.entity.name}</span><b>z = {fmt.num(m.z, 1)}</b></div>
        <div className="tip-r"><span>Streams that month</span><b>{fmt.num(m.plays)}</b></div>
        <div className="tip-r muted"><span>Their usual month</span><b>{fmt.num(m.mean, 1)} ± {fmt.num(m.sd, 1)}</b></div>
      </>
    ) : <div className="tip-t">{monthLabel(m.month)}: nothing unusual</div>,
  }));
  return (
    <ICard wide title="Most unusual artist each month" loading={q.loading && !!q.data}
      note={<p className="chart-note">Height is the z-score: how many standard deviations above their own monthly average an artist was that month. Only artists averaging more than {settings.zMinAvg} stream{settings.zMinAvg === 1 ? "" : "s"} a month over the period count.</p>}>
      {q.data ? <>
        <ColorBars data={bars} granularity="month" yFormat={(v) => fmt.num(v, Number.isInteger(v) ? 0 : 1)} yLabel="z-score of the most unusual artist per month" />
        <LegendRow items={order.slice(0, CATEGORICAL.length).map((k) => ({ label: data.find((m) => m.entity?.key === k)!.entity!.name, color: color(k) }))} other={order.length > CATEGORICAL.length} />
      </> : <Skeleton h={240} />}
    </ICard>
  );
}

function Diversity({ range }: { range: DateRange }) {
  const fmt = useFmt();
  const { settings, set } = useSettings();
  const kind = settings.diversityKind;
  const q = useInsight(["diversity", range, kind, settings.weekStart], (i) => {
    const g = chartGranularity(i, range) === "day" ? "week" : chartGranularity(i, range);
    return { g, data: i.diversity(range, g, kind, settings.weekStart) };
  });
  return (
    <ICard title="Listening variety" action={<Segmented size="sm" label="Variety of" value={kind} onChange={(v) => set("diversityKind", v)} options={[{ value: "artist", label: "Artists" }, { value: "track", label: "Tracks" }]} />}
      note={<p className="chart-note">Effective number of {kind}s: 10 means your listening was as varied as playing 10 {kind}s equally. Unlike a plain count, one-off plays barely move it.</p>}>
      {q.data ? <MultiLine keys={q.data.data.map((d) => d.key)} granularity={q.data.g} area valueLabel={`Effective ${kind}s`} yFormat={(v) => fmt.num(v, v > 0 && v < 5 ? 1 : 0)}
        series={[{ id: "d", name: "Variety", color: "var(--accent)", values: q.data.data.map((d) => d.effective) }]} /> : <Skeleton h={260} />}
    </ICard>
  );
}

function DiscoveryYear({ range, by }: { range: DateRange; by: RankBy }) {
  const fmt = useFmt();
  const { settings, set, accent } = useSettings();
  const kind = settings.discoveryKind;
  const q = useInsight(["discYear", range, kind, settings.weekStart], (i) => {
    const g = chartGranularity(i, range) === "day" ? "week" : chartGranularity(i, range);
    return { g, data: i.byDiscoveryYear(range, g, kind, settings.weekStart) };
  });
  const d = q.data?.data;
  // Sequential: older discoveries darker, newest brightest (one hue, ordered).
  const layers = d ? d.years.map((y, k) => ({
    id: String(y),
    label: `Found in ${y}`,
    color: rampColor(accent.ramp, 0.25 + 0.75 * (d.years.length === 1 ? 1 : k / (d.years.length - 1))),
    values: d.buckets.map((b) => (by === "plays" ? b.plays[k]! : b.ms[k]! / 60_000)),
  })) : [];
  return (
    <ICard title={`${by === "plays" ? "Streams" : "Minutes"} by discovery year`} action={<Segmented size="sm" label="Discovery of" value={kind} onChange={(v) => set("discoveryKind", v)} options={[{ value: "artist", label: "Artist" }, { value: "track", label: "Track" }]} />}
      note={<p className="chart-note">Each band is the {kind}s you first heard in that year, so you can see how much of your listening is old favourites versus new finds.</p>}>
      {d && q.data ? <>
        <StackedArea keys={d.buckets.map((b) => b.key)} granularity={q.data.g} layers={layers} yFormat={(v) => fmt.compact(v)} />
        <LegendRow items={layers.slice().reverse().map((l) => ({ label: l.id, color: l.color }))} />
      </> : <Skeleton h={280} />}
    </ICard>
  );
}

function TracksVsStreams({ range, by, period }: { range: DateRange; by: RankBy; period: string }) {
  const fmt = useFmt();
  const q = useInsight(["tpaScatter", range], (i) => i.artistTracksScatter(range, 400));
  const pts = (q.data ?? []).map((a) => ({
    id: a.entity.key,
    x: a.tracks,
    y: by === "plays" ? a.plays : a.ms / 60_000,
    label: a.entity.name,
    href: entityLink(a.entity, period),
    tip: (
      <>
        <div className="tip-t">{a.entity.name}</div>
        <div className="tip-r"><span>Tracks played</span><b>{fmt.num(a.tracks)}</b></div>
        <div className="tip-r"><span>Streams</span><b>{fmt.num(a.plays)}</b></div>
        <div className="tip-r"><span>Minutes</span><b>{fmt.num(a.ms / 60_000)}</b></div>
      </>
    ),
  }));
  return (
    <ICard wide title={`Tracks played vs ${by === "plays" ? "streams" : "minutes"}, per artist`} note={<p className="chart-note">Your {Math.min(400, pts.length)} most played artists. Far right: you explore their catalogue; high and left: a few songs on repeat.</p>}>
      {q.data ? <XYScatter points={pts} xLabel="Tracks played" yLabel={by === "plays" ? "Streams" : "Minutes"} /> : <Skeleton h={340} />}
    </ICard>
  );
}

function EveryStream({ range }: { range: DateRange }) {
  const [colour, setColour] = useState<"accent" | "artist">("accent");
  const q = useInsight(["points", range], (i) => {
    const p = i.points(range);
    const top = i.topArtistIndices(range, CATEGORICAL.length);
    return { p, top };
  });
  const fmt = useFmt();
  const top = q.data?.top ?? [];
  const colorIdx = useMemo(() => {
    const m = new Map<number, string>();
    top.forEach((a, k) => m.set(a, CATEGORICAL[k]!));
    return m;
  }, [top]);
  const colorOf = useMemo(() => (colour === "artist" ? (a: number) => colorIdx.get(a) ?? "#4a4a52" : undefined), [colour, colorIdx]);
  return (
    <ICard wide title="Every stream" action={<Segmented size="sm" label="Colour" value={colour} onChange={setColour} options={[{ value: "accent", label: "Plain" }, { value: "artist", label: "Top artists" }]} />}
      note={<p className="chart-note">{q.data ? `${fmt.num(q.data.p.ts.length)} streams. ` : ""}Each dot is one stream, by date (across) and time of day (down, midnight at the top).</p>}>
      {q.data ? <>
        <StreamsCanvas ts={q.data.p.ts} ms={q.data.p.ms} artist={q.data.p.artist} artistName={(i) => q.data!.p.artists[i]?.name ?? "?"} colorOf={colorOf} />
        {colour === "artist" && <LegendRow items={top.map((a, k) => ({ label: q.data!.p.artists[a]!.name, color: CATEGORICAL[k]! }))} other />}
      </> : <Skeleton h={420} />}
    </ICard>
  );
}

function Race({ range, by }: { range: DateRange; by: RankBy }) {
  const { settings, set } = useSettings();
  const [kind, setKind] = useState<EntityKind>("artist");
  const g = settings.raceStep;
  const q = useInsight(["race", kind, range, g, by, settings.raceTopN, settings.weekStart], (i) => i.race(kind, range, g, by, settings.raceTopN, settings.weekStart));
  const data = q.data;
  // Fixed colour per entity: by how early and how long it leads.
  const color = useMemo(() => {
    if (!data) return () => CATEGORICAL[0]!;
    const score = new Map<number, number>();
    data.frames.forEach((f) => f.ids.forEach((id, r) => score.set(id, (score.get(id) ?? 0) + (settings.raceTopN - r))));
    // The final standings get colours first (it's the frame the chart opens on), then the rest by how long they led.
    const final = data.frames[data.frames.length - 1]?.ids ?? [];
    const order = [...final, ...[...score].sort((a, b) => b[1] - a[1]).map(([id]) => id)].map(String);
    const cm = colorMap(order);
    return (id: number) => cm(String(id));
  }, [data, settings.raceTopN]);
  return (
    <ICard wide title={`Bar chart race: top ${settings.raceTopN} by cumulative ${by === "plays" ? "streams" : "minutes"}`}
      action={<><KindSeg value={kind} onChange={setKind} /><Segmented size="sm" label="Step" value={g} onChange={(v) => set("raceStep", v)} options={[{ value: "week", label: "Weekly" }, { value: "month", label: "Monthly" }]} /></>}>
      {data ? (
        <BarRace frames={data.frames} topN={settings.raceTopN} frameMs={g === "week" ? settings.raceFrameMs / 2.5 : settings.raceFrameMs} granularity={g} unit={by === "plays" ? "streams" : "minutes"}
          label={(id) => data.entities[id]!.name} sub={(id) => data.entities[id]!.artistName} colorOf={color} />
      ) : <Skeleton h={340} />}
    </ICard>
  );
}
