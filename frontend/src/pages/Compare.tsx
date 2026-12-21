import { useMemo, useState, type ReactNode } from "react";
import { Header, type CompareKind } from "../components/Shell";
import { Art, Card, Empty, Modal, Segmented, Skeleton, SkeletonRows } from "../components/ui";
import { Icon } from "../components/Icon";
import { RankList, links, type RankItem } from "../components/RankList";
import { ItemPicker, useTopItems, type ItemKind } from "../components/ItemPicker";
import { days, sharePct, useItemFacts } from "../components/ItemCards";
import { RankLines, type RankLineSeries } from "../charts/charts";
import { CATEGORICAL } from "../charts/insight-charts";
import { Key } from "../charts/kit";
import { useData, useQuery } from "../state/data";
import { useSettings } from "../state/settings";
import { navigate, useRoute, useSetQuery } from "../state/router";
import { useFmt, type Fmt } from "../lib/format";
import { PRESETS, addDays, autoGranularity, daysBetween, densify, periodLabel, rangeFor } from "../lib/period";
import { alignPeriods, closedRange, periodPairs } from "../lib/compare";
import type { Bucket, DateRange, Granularity, ItemRef, RankBy, TopTrack } from "../data/types";
import { usePeriod } from "./common";
import { parseAlbumId } from "./compare-ids";
import "./detail.css";

const KINDS: CompareKind[] = ["artists", "tracks", "albums", "periods"];
/** Left and right keep these colours everywhere on the page. */
const COLORS = [CATEGORICAL[0]!, CATEGORICAL[1]!] as const;
const UNIT = (by: RankBy) => (by === "plays" ? "streams" : "min");
const val = (b: Bucket, by: RankBy) => (by === "plays" ? b.plays : b.ms / 60_000);

/** Two artists, tracks, albums or periods side by side. The choice lives in the URL (?a=&b=), so Back works. */
export function Compare() {
  const route = useRoute();
  const kind = (KINDS as string[]).includes(route.path[1] ?? "") ? (route.path[1] as CompareKind) : "artists";
  const { period, by, range, today } = usePeriod("compare", "1y");
  return (
    <>
      <Header back title="Compare" sub={kind === "periods" ? "Two periods" : periodLabel(period)} period={kind === "periods" ? undefined : period} by={by} />
      <div className="page">
        <div className="subnav">
          <div className="tabs" role="tablist">
            {KINDS.map((k) => (
              <button key={k} role="tab" aria-selected={k === kind} className={k === kind ? "on" : ""}
                onClick={() => navigate(["compare", k], { p: route.query.get("p") ?? undefined, by: route.query.get("by") ?? undefined }, true)}>
                {k[0]!.toUpperCase() + k.slice(1)}
              </button>
            ))}
          </div>
        </div>
        {kind === "periods" ? <Periods by={by} today={today} /> : <Items key={kind} kind={kind} range={range} period={period} by={by} today={today} />}
      </div>
    </>
  );
}

/* ================================================================== shared */

interface Side { name: string; sub?: string; image?: string | null; round?: boolean; link?: string }

/** The two things being compared, with a swap button between them. */
function Sides({ sides, noun, onChange, onSwap }: { sides: [Side | null, Side | null]; noun: string; onChange: (i: 0 | 1) => void; onSwap: () => void }) {
  const slot = (i: 0 | 1) => {
    const s = sides[i];
    if (!s) return <button className="cmp-side empty-side" onClick={() => onChange(i)}><Icon name="search" size={18} /> Choose {noun}</button>;
    return (
      <div className="cmp-side" style={{ borderTopColor: COLORS[i] }}>
        {s.image !== undefined && <Art src={s.image} name={s.name} size={64} round={s.round} />}
        <div className="cmp-t">
          {s.link ? <a href={s.link} title={s.name}><b>{s.name}</b></a> : <b title={s.name}>{s.name}</b>}
          {s.sub && <small>{s.sub}</small>}
          <button className="link-btn" onClick={() => onChange(i)} aria-label={`Change ${s.name}`}>Change</button>
        </div>
      </div>
    );
  };
  return (
    <div className="cmp-sides">
      {slot(0)}
      <button className="icon-btn cmp-swap" onClick={onSwap} disabled={!sides[0] || !sides[1]} aria-label="Swap sides" title="Swap sides"><Icon name="compare" size={18} /></button>
      {slot(1)}
    </div>
  );
}

interface Row {
  label: string;
  /** What the bars compare; leave out for dates and ranks. */
  n?: [number, number];
  text: [ReactNode, ReactNode];
  /** Which side leads, when it isn't simply the larger number. */
  lead?: 0 | 1 | null;
}

/** One row per measure: the two values either side of a bar split between them. */
function Versus({ rows, names, loading }: { rows: Row[] | null; names: [string, string]; loading: boolean }) {
  return (
    <Card title="Side by side" className="chart-card wide" loading={loading && !!rows}>
      {!rows ? <Skeleton h={360} /> : (
        <table className="versus">
          <thead><tr><th scope="col"><Key color={COLORS[0]} /> <span>{names[0]}</span></th><th scope="col"><span className="sr-only">Measure</span></th><th scope="col"><span>{names[1]}</span> <Key color={COLORS[1]} /></th></tr></thead>
          <tbody>
            {rows.map((r) => {
              const lead = r.lead !== undefined ? r.lead : r.n && r.n[0] !== r.n[1] ? (r.n[0] > r.n[1] ? 0 : 1) : null;
              const sum = r.n ? r.n[0] + r.n[1] : 0;
              return (
                <tr key={r.label}>
                  <td className={lead === 0 ? "lead" : ""}>{r.text[0]}</td>
                  <th scope="row">
                    {r.label}
                    {r.n && sum > 0 && <span className="vs-bar" aria-hidden="true"><i style={{ flexGrow: r.n[0], background: COLORS[0] }} /><i style={{ flexGrow: r.n[1], background: COLORS[1] }} /></span>}
                  </th>
                  <td className={lead === 1 ? "lead" : ""}>{r.text[1]}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Card>
  );
}

const num = (label: string, a: number, b: number, fmt: (n: number) => string): Row => ({ label, n: [a, b], text: [fmt(a), fmt(b)] });

function ChartMode({ cum, onChange, per }: { cum: boolean; onChange: (cum: boolean) => void; per: string }) {
  return <Segmented size="sm" label="Chart" value={cum ? "total" : "per"} onChange={(v) => onChange(v === "total")} options={[{ value: "total", label: "Running total" }, { value: "per", label: per }]} />;
}

/** Top lists for each side, next to each other. */
function TwoLists({ title, names, lists, by, action }: { title: string; names: [string, string]; lists: [RankItem[] | undefined, RankItem[] | undefined]; by: RankBy; action?: ReactNode }) {
  return (
    <Card title={title} action={action} className="wide cmp-lists-card">
      <div className="cmp-lists">
        {([0, 1] as const).map((i) => (
          <div key={i}>
            <h3><Key color={COLORS[i]} /> {names[i]}</h3>
            {!lists[i] ? <SkeletonRows n={5} /> : lists[i]!.length ? <RankList items={lists[i]!} by={by} compact showMove={false} art={36} /> : <Empty title="No plays in this period" />}
          </div>
        ))}
      </div>
    </Card>
  );
}

/* ================================================================== artists, tracks, albums */

function refOf(kind: ItemKind, id: string): ItemRef {
  if (kind === "artists") return { kind: "artist", name: id };
  if (kind === "tracks") return { kind: "track", trackKey: id };
  return { kind: "album", ...parseAlbumId(id) };
}
const NOUN: Record<ItemKind, string> = { artists: "an artist", tracks: "a track", albums: "an album" };

interface ItemData extends Side { plays: number; ms: number; tracks: number | null; featuredMs?: number; firstTs: number | null; lastTs: number | null; topTracks: TopTrack[] }

function useItem(kind: ItemKind, id: string | null, range: DateRange, period: string) {
  const { source } = useData();
  return useQuery(["cmpItem", kind, id, range], async (): Promise<ItemData> => {
    const ref = refOf(kind, id!);
    if (ref.kind === "artist") {
      const d = await source.stats.artistDetail(ref.name, range);
      return { name: d.name, image: d.imageUrl, round: true, link: links.artist(d.name, period), plays: d.plays, ms: d.ms, tracks: d.tracks, featuredMs: d.featuredMs, firstTs: d.firstTs, lastTs: d.lastTs, topTracks: d.topTracks };
    }
    if (ref.kind === "track") {
      const d = await source.stats.trackDetail(ref.trackKey, range);
      return { name: d.name, sub: d.artistName, image: d.imageUrl, link: links.track(d.trackKey, period), plays: d.plays, ms: d.ms, tracks: null, firstTs: d.firstTs, lastTs: d.lastTs, topTracks: [] };
    }
    const d = await source.stats.albumDetail(ref.artistName, ref.name, range);
    return { name: d.name, sub: d.artistName, image: d.imageUrl, link: links.album(d.artistName, d.name, period), plays: d.plays, ms: d.ms, tracks: d.tracks, firstTs: d.firstTs, lastTs: d.lastTs, topTracks: d.topTracks };
  }, id !== null);
}

function Items({ kind, range, period, by, today }: { kind: ItemKind; range: DateRange; period: string; by: RankBy; today: string }) {
  const { query } = useRoute();
  const setQuery = useSetQuery();
  const fmt = useFmt();
  const [picking, setPicking] = useState<0 | 1 | null>(null);
  const top = useTopItems(kind, range, by, 6);
  const qa = query.get("a");
  const qb = query.get("b");
  // Nothing chosen yet: start with the current top two, so there is always something to look at.
  const none = !qa && !qb;
  const ids: [string | null, string | null] = none ? [top.data?.[0]?.id ?? null, top.data?.[1]?.id ?? null] : [qa, qb];
  const a = useItem(kind, ids[0], range, period);
  const b = useItem(kind, ids[1], range, period);
  const fa = useItemFacts(refOf(kind, ids[0] ?? ""), range, ids[0] !== null);
  const fb = useItemFacts(refOf(kind, ids[1] ?? ""), range, ids[1] !== null);
  const da = ids[0] !== null ? a.data : undefined;
  const db = ids[1] !== null ? b.data : undefined;
  const both = !!da && !!db;
  const names: [string, string] = [da?.name ?? "", db?.name ?? ""];
  const set = (i: 0 | 1, id: string) => { setQuery({ a: (i === 0 ? id : ids[0]) ?? undefined, b: (i === 1 ? id : ids[1]) ?? undefined }); setPicking(null); };
  const other = ids[0] ?? ids[1];
  const whole = !range.from && !range.to;

  const rows = useMemo((): Row[] | null => {
    const x = fa.data, y = fb.data;
    if (!da || !db || !x || !y) return null;
    const n = (v: number) => fmt.num(v);
    const rank = (r: typeof x) => (by === "plays" ? r.rank.plays : r.rank.minutes);
    const [ra, rb] = [rank(x), rank(y)];
    const out: Row[] = [
      num("Streams", da.plays, db.plays, n),
      num("Minutes", da.ms / 60_000, db.ms / 60_000, n),
      ...(da.featuredMs || db.featuredMs ? [num("Featured minutes", (da.featuredMs ?? 0) / 60_000, (db.featuredMs ?? 0) / 60_000, n)] : []),
      { label: `Rank by ${by === "plays" ? "streams" : "minutes"}`, text: [ra ? `#${n(ra)}` : "–", rb ? `#${n(rb)}` : "–"], lead: ra === rb ? null : (ra ?? Infinity) < (rb ?? Infinity) ? 0 : 1 },
      { label: "Share of all minutes", text: [sharePct(x.ms, x.totalMs, fmt), sharePct(y.ms, y.totalMs, fmt)], lead: x.ms === y.ms ? null : x.ms > y.ms ? 0 : 1 },
    ];
    if (da.tracks !== null && db.tracks !== null) out.push(num("Tracks played", da.tracks, db.tracks, n));
    out.push(
      num("Days listened", x.activeDays, y.activeDays, n),
      num("Most streams in a day", x.bestDay?.plays ?? 0, y.bestDay?.plays ?? 0, n),
      num("Longest run", x.streak?.days ?? 0, y.streak?.days ?? 0, (v) => days(v, fmt)),
      { label: "Skipped", text: [fmt.pct(x.skips.rate), fmt.pct(y.skips.rate)] },
      { label: whole ? "First listen" : "First in this period", text: [fmt.date(da.firstTs), fmt.date(db.firstTs)] },
      { label: whole ? "Last listen" : "Last in this period", text: [fmt.date(da.lastTs), fmt.date(db.lastTs)] },
    );
    return out;
  }, [da, db, fa.data, fb.data, by, fmt, whole]);

  const list = (d: ItemData | undefined) => d?.topTracks.slice().sort((p, q) => (by === "plays" ? q.plays - p.plays : q.ms - p.ms)).slice(0, 5)
    .map((t): RankItem => ({ id: t.trackKey, name: t.name, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, period) }));

  return (
    <>
      <Sides sides={[da ?? null, db ?? null]} noun={NOUN[kind]} onChange={setPicking} onSwap={() => setQuery({ a: ids[1] ?? undefined, b: ids[0] ?? undefined })} />
      {!none && (ids[0] === null) !== (ids[1] === null) && top.data && (
        <div className="cmp-try">
          <span className="muted">Compare with</span>
          {top.data.filter((t) => t.id !== other).slice(0, 5).map((t) => (
            <button key={t.id} className="month-chip" onClick={() => set(ids[0] === null ? 0 : 1, t.id)}><Art src={t.image} name={t.name} size={22} round={kind === "artists"} /><span>{t.name}</span></button>
          ))}
        </div>
      )}
      {none && top.data && top.data.length < 2 && <Empty title="Not enough plays in this period">Try a longer period.</Empty>}
      {both && (
        <div className="detail-grid">
          <ItemsOverTime refs={[refOf(kind, ids[0]!), refOf(kind, ids[1]!)]} items={[da, db]} range={range} by={by} today={today} />
          <Versus rows={rows} names={names} loading={fa.loading || fb.loading || a.loading || b.loading} />
          {kind !== "tracks" && <TwoLists title="Top tracks" names={names} lists={[list(da), list(db)]} by={by} />}
        </div>
      )}
      {picking !== null && <ItemPicker kind={kind} range={range} by={by} exclude={ids[picking === 0 ? 1 : 0]} onPick={(id) => set(picking, id)} onClose={() => setPicking(null)} />}
    </>
  );
}

function ItemsOverTime({ refs, items, range, by, today }: { refs: [ItemRef, ItemRef]; items: [ItemData, ItemData]; range: DateRange; by: RankBy; today: string }) {
  const { source } = useData();
  const { settings } = useSettings();
  const ws = settings.weekStart;
  const [cum, setCum] = useState(true);
  const starts = items.map((d) => d.firstTs).filter((t): t is number => t !== null);
  const { from, to } = closedRange(range, starts.length ? Math.min(...starts) : null, today);
  const g: Granularity = autoGranularity(daysBetween(from, to));
  const q = useQuery(["cmpHistory", refs, range, g, ws], () => Promise.all(refs.map((r) =>
    r.kind === "artist" ? source.stats.artistHistory(r.name, g, range, ws)
    : r.kind === "track" ? source.stats.trackHistory(r.trackKey, g, range, ws)
    : source.stats.albumHistory(r.artistName, r.name, g, range, ws))));
  const dense = useMemo(() => q.data?.map((d) => densify(d, from, to, g, ws)), [q.data, from, to, g, ws]);
  const series: RankLineSeries[] = dense?.length === 2 ? dense.map((d, i) => ({ id: String(i), name: items[i]!.name, image: items[i]!.image ?? null, round: items[i]!.round, color: COLORS[i]!, values: d.map((b) => val(b, by)) })) : [];
  return (
    <Card title="Over time" className="chart-card wide history-card cmp-chart" loading={q.loading && !!q.data} action={<ChartMode cum={cum} onChange={setCum} per={`Per ${g}`} />}>
      {dense ? <RankLines keys={dense[0]!.map((b) => b.key)} series={series} by={by} granularity={g} cumulative={cum} /> : <Skeleton h={300} />}
    </Card>
  );
}

/* ================================================================== periods */

function Periods({ by, today }: { by: RankBy; today: string }) {
  const { query } = useRoute();
  const setQuery = useSetQuery();
  const { source } = useData();
  const fmt = useFmt();
  const pairs = useMemo(() => periodPairs(today), [today]);
  const ids: [string, string] = [query.get("a") ?? pairs[0]!.a, query.get("b") ?? pairs[0]!.b];
  const [picking, setPicking] = useState<0 | 1 | null>(null);
  const first = useQuery(["firstTs"], async () => (await source.stats.totals({})).firstTs);
  const ranges = ids.map((id) => rangeFor(id, today)) as [DateRange, DateRange];
  const one = (r: DateRange) => Promise.all([source.stats.periodSummary(r), source.stats.discoveryCounts(r), source.stats.streaks(r), source.stats.skipRate(r)]);
  const q = useQuery(["cmpPeriods", ranges], () => Promise.all([one(ranges[0]), one(ranges[1])]));
  const closed = first.data !== undefined ? (ranges.map((r) => closedRange(r, first.data ?? null, today)) as [Closed, Closed]) : null;
  const names = ids.map((id) => shortLabel(id, today)) as [string, string];

  const rows = useMemo((): Row[] | null => {
    if (!q.data) return null;
    const [[a, da, sa, ka], [b, db, sb, kb]] = q.data;
    const n = (v: number) => fmt.num(v);
    const n1 = (v: number) => fmt.num(v, 1);
    const listened: Row = { label: "Days listened", n: [a.calendarDays ? a.activeDays / a.calendarDays : 0, b.calendarDays ? b.activeDays / b.calendarDays : 0], text: [`${n(a.activeDays)} of ${n(a.calendarDays)}`, `${n(b.activeDays)} of ${n(b.calendarDays)}`] };
    return [
      num("Streams", a.plays, b.plays, n),
      num("Minutes", a.ms / 60_000, b.ms / 60_000, n),
      num("Streams per day", a.avgPlaysPerDay, b.avgPlaysPerDay, n1),
      num("Minutes per day", a.avgMsPerDay / 60_000, b.avgMsPerDay / 60_000, n),
      listened,
      num("Artists", a.artists, b.artists, n),
      num("Tracks", a.tracks, b.tracks, n),
      num("Albums", a.albums, b.albums, n),
      num("New artists", da.artists, db.artists, n),
      num("New tracks", da.tracks, db.tracks, n),
      num("Longest run", sa.longest.days, sb.longest.days, (v) => days(v, fmt)),
      { label: "Skipped", text: [fmt.pct(ka.rate), fmt.pct(kb.rate)] },
    ];
  }, [q.data, fmt]);

  return (
    <>
      <div className="cmp-try" role="group" aria-label="Quick choices">
        {pairs.map((p) => <button key={p.label} className={`chip outline ${p.a === ids[0] && p.b === ids[1] ? "on" : ""}`} aria-pressed={p.a === ids[0] && p.b === ids[1]} onClick={() => setQuery({ a: p.a, b: p.b })}>{p.label}</button>)}
      </div>
      <Sides noun="a period" onChange={setPicking} onSwap={() => setQuery({ a: ids[1], b: ids[0] })}
        sides={names.map((name, i) => ({ name, sub: closed ? `${fmt.date(closed[i]!.from)} – ${fmt.date(closed[i]!.to)}` : undefined })) as [Side, Side]} />
      <div className="detail-grid">
        {closed && <PeriodsOverTime closed={closed} names={names} by={by} fmt={fmt} />}
        <Versus rows={rows} names={names} loading={q.loading} />
        <PeriodTops ranges={ranges} ids={ids} names={names} by={by} />
      </div>
      {picking !== null && <PeriodModal value={ids[picking]} today={today} onClose={() => setPicking(null)} onPick={(id) => { setQuery(picking === 0 ? { a: id, b: ids[1] } : { a: ids[0], b: id }); setPicking(null); }} />}
    </>
  );
}

interface Closed { from: string; to: string }

/** "2025", "Last 4 weeks", or a plain month name when a custom range is exactly that month. */
function shortLabel(id: string, today: string): string {
  if (PRESETS.some((p) => p.id === id)) return id === "all" ? "All time" : `Last ${periodLabel(id)}`;
  const m = /^c(\d{4}-\d{2})-01_(\d{4}-\d{2}-\d{2})$/.exec(id);
  if (m && m[2]!.slice(0, 7) === m[1] && (m[2] === today || addDays(m[2]!, 1).slice(8) === "01")) {
    return new Date(`${m[1]}-01T00:00:00Z`).toLocaleDateString(undefined, { month: "long", year: "numeric", timeZone: "UTC" });
  }
  return periodLabel(id);
}

function PeriodsOverTime({ closed, names, by, fmt }: { closed: [Closed, Closed]; names: [string, string]; by: RankBy; fmt: Fmt }) {
  const { source } = useData();
  const [cum, setCum] = useState(true);
  const q = useQuery(["cmpDays", closed], () => Promise.all(closed.map((r) => source.stats.timeline(r, "day", 1))));
  const al = useMemo(() => (q.data ? alignPeriods({ ...closed[0], days: q.data[0]! }, { ...closed[1], days: q.data[1]! }, (b) => val(b, by)) : null), [q.data, closed[0].from, closed[0].to, closed[1].from, closed[1].to, by]); // eslint-disable-line react-hooks/exhaustive-deps
  const step = al?.step ?? 1;
  const word = step === 1 ? "day" : step === 7 ? "week" : "30 days";
  const at = (i: number) => (step === 1 ? `Day ${i + 1}` : step === 7 ? `Week ${i + 1}` : `Day ${i * step + 1}`);
  const lead = al ? al.upTo[0] - al.upTo[1] : 0;
  return (
    <Card className="chart-card wide history-card cmp-chart" loading={q.loading && !!q.data} action={<ChartMode cum={cum} onChange={setCum} per={`Per ${word}`} />}
      title={<>From day one{al && lead !== 0 && <span className="history-meta"><b>{names[lead > 0 ? 0 : 1]}</b> leads by <b>{fmt.num(Math.abs(lead))}</b> {UNIT(by)}{!al.sameLength && ` at the same point, ${days(al.shared, fmt)} in`}</span>}</>}>
      {al ? <RankLines by={by} granularity="day" cumulative={cum} keys={Array.from({ length: al.count }, (_, i) => String(i))}
        axis={{ tick: at, full: at }} series={([0, 1] as const).map((i) => ({ id: String(i), name: names[i], color: COLORS[i], values: al.bins[i] }))} /> : <Skeleton h={300} />}
    </Card>
  );
}

function PeriodTops({ ranges, ids, names, by }: { ranges: [DateRange, DateRange]; ids: [string, string]; names: [string, string]; by: RankBy }) {
  const { source } = useData();
  const [kind, setKind] = useState<ItemKind>("artists");
  const q = useQuery(["cmpTops", kind, ranges, by], () => Promise.all(([0, 1] as const).map(async (i): Promise<RankItem[]> => {
    const [r, p] = [ranges[i], ids[i]];
    if (kind === "artists") return (await source.stats.topArtists(r, by, 5)).map((a) => ({ id: a.name, name: a.name, image: a.imageSmall, round: true, plays: a.plays, ms: a.ms, link: links.artist(a.name, p) }));
    if (kind === "tracks") return (await source.stats.topTracks(r, by, 5)).map((t) => ({ id: t.trackKey, name: t.name, sub: t.artistName, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, p) }));
    return (await source.stats.topAlbums(r, by, 5)).map((a) => ({ id: `${a.artistName}|${a.name}`, name: a.name, sub: a.artistName, image: a.imageSmall, plays: a.plays, ms: a.ms, link: links.album(a.artistName, a.name, p) }));
  })));
  return <TwoLists title="Favourites" names={names} lists={[q.data?.[0], q.data?.[1]]} by={by}
    action={<Segmented size="sm" label="Show" value={kind} onChange={setKind} options={[{ value: "artists", label: "Artists" }, { value: "tracks", label: "Tracks" }, { value: "albums", label: "Albums" }]} />} />;
}

function PeriodModal({ value, today, onPick, onClose }: { value: string; today: string; onPick: (id: string) => void; onClose: () => void }) {
  const { source } = useData();
  const years = useQuery(["years"], () => source.stats.years()).data ?? [];
  const r = rangeFor(value, today);
  const [from, setFrom] = useState(r.from ?? addDays(today, -89));
  const [to, setTo] = useState(r.to && r.to < today ? r.to : today);
  const chip = (id: string, label: string) => <button key={id} className={`chip outline ${value === id ? "on" : ""}`} aria-pressed={value === id} onClick={() => onPick(id)}>{label}</button>;
  return (
    <Modal title="Choose a period" onClose={onClose}>
      <div className="period-pick">
        <div className="cmp-try">{PRESETS.map((p) => chip(p.id, shortLabel(p.id, today)))}</div>
        <h3>Year</h3>
        <div className="cmp-try">{years.slice().reverse().map((y) => chip(`y${y}`, String(y)))}</div>
        <h3>Dates</h3>
        <div className="period-dates">
          <label>From<input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>To<input type="date" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value)} /></label>
          <button className="btn primary" disabled={!from || !to || from > to} onClick={() => onPick(`c${from}_${to}`)}>Use dates</button>
        </div>
      </div>
    </Modal>
  );
}
