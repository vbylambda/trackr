import { useMemo, useState, type ReactNode } from "react";
import { Header } from "../components/Shell";
import { Art, Card, Empty, Segmented, Skeleton, SkeletonRows, Stat } from "../components/ui";
import { RankList, links, type RankItem } from "../components/RankList";
import { HistoryChart } from "../charts/charts";
import { useData, useQuery } from "../state/data";
import { useSettings } from "../state/settings";
import { href, useRoute } from "../state/router";
import { useFmt } from "../lib/format";
import { autoGranularity, daysBetween, densify, isoDate, periodLabel } from "../lib/period";
import type { Bucket, Granularity, RankBy } from "../data/types";
import { usePeriod } from "./common";
import { isCurrent } from "./Stats";

export function Hero({ image, name, artName, round, kicker, children }: { image: string | null | undefined; name: string; artName?: string; round?: boolean; kicker: string; children?: ReactNode }) {
  return (
    <div className="hero">
      {image && <div className="hero-bg" style={{ backgroundImage: `url("${image}")` }} aria-hidden="true" />}
      <Art src={image} name={artName ?? name} size={144} round={round} className="hero-art" />
      <div className="hero-meta">
        <span className="kicker">{kicker}</span>
        <h2 className="hero-title">{name}</h2>
        {children}
      </div>
    </div>
  );
}

/** Opens Edit library → Duplicates with the merge sheet set to keep this item. */
const mergeLink = (q: Record<string, string>) => href(["streams"], { view: "dupes", ...q });

const PER: Record<Granularity, string> = { day: "Per day", week: "Per week", month: "Per month", year: "Per year" };

export function History({ fetch, k, by, range, firstTs, today }: { fetch: (g: Granularity, ws: 0 | 1) => Promise<Bucket[]>; k: unknown[]; by: RankBy; range: { from?: string; to?: string }; firstTs: number | null | undefined; today: string }) {
  const from = range.from ?? (firstTs ? isoDate(firstTs) : today);
  const to = range.to && range.to < today ? range.to : today;
  const g = autoGranularity(daysBetween(from, to));
  const { settings } = useSettings();
  const ws = settings.weekStart;
  const [cum, setCum] = useState(false);
  const q = useQuery([...k, g, ws], () => fetch(g, ws));
  // The engine skips empty buckets; fill them so gaps in listening show as gaps.
  const data = useMemo(() => (q.data ? densify(q.data, q.data.length && q.data[0].key < from ? q.data[0].key : from, to, g, ws) : null), [q.data, from, to, g, ws]);
  const hasPlays = !!q.data?.length;
  const fmt = useFmt();
  const meta = useMemo(() => {
    if (!data || !hasPlays) return null;
    const v = (b: Bucket) => (by === "plays" ? b.plays : b.ms / 60_000);
    // Leave an in-progress bucket out of the average so it isn't dragged down.
    const done = isCurrent(data[data.length - 1]?.key, g, today) && data.length > 1 ? data.slice(0, -1) : data;
    const avg = done.reduce((a, b) => a + v(b), 0) / Math.max(1, done.length);
    const peak = data.reduce((m, b) => (v(b) > v(m) ? b : m), data[0]);
    return { avg, peak, peakV: v(peak) };
  }, [data, hasPlays, by, g, today]);
  const unit = by === "plays" ? "streams" : "min";
  return (
    <Card title={<>History{!cum && meta && data && data.length > 2 && <span className="history-meta"><span className="dash" aria-hidden="true" />avg <b>{fmt.num(meta.avg)}</b> {unit}/{g} · best <b>{fmt.num(meta.peakV)}</b> {g === "week" ? "in the w" + fmt.dateKey(meta.peak.key, g).slice(1) : "in " + fmt.dateKey(meta.peak.key, g)}</span>}</>} className="chart-card wide history-card" loading={q.loading && !!q.data}
      action={hasPlays && <Segmented size="sm" label="Chart mode" value={cum ? "cum" : "per"} onChange={(v) => setCum(v === "cum")}
        options={[{ value: "per", label: PER[g] }, { value: "cum", label: "Running total" }]} />}>
      {data ? (hasPlays ? <HistoryChart data={data} by={by} granularity={g} cumulative={cum} partialLast={isCurrent(data[data.length - 1]?.key, g, today)} /> : <Empty title="No plays in this period" />) : <Skeleton h={220} />}
    </Card>
  );
}

export function Dates({ first, last }: { first: number | null; last: number | null }) {
  const fmt = useFmt();
  return (
    <>
      <Stat label="First listen" value={<span className="stat-date">{fmt.date(first)}</span>} />
      <Stat label="Last listen" value={<span className="stat-date">{last ? fmt.rel(last) : "–"}</span>} title={last ? new Date(last).toLocaleString() : ""} />
    </>
  );
}

export function ArtistPage() {
  const name = useRoute().path[1] ?? "";
  const { period, by, range, today } = usePeriod("detail", "all");
  const { source } = useData();
  const fmt = useFmt();
  const d = useQuery(["artist", name, range], () => source.stats.artistDetail(name, range));
  const a = d.data;
  const items: RankItem[] = (a?.topTracks ?? []).map((t) => ({ id: t.trackKey, name: t.name, sub: t.albumName ?? undefined, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, period) }));
  const sorted = by === "minutes" ? items.slice().sort((x, y) => y.ms - x.ms) : items;
  return (
    <>
      <Header back title={name} sub={`Artist · ${periodLabel(period)}`} period={period} by={by} />
      <div className="page">
        <Hero image={a?.imageUrl} name={name} round kicker="Artist">
          {a && a.genres.length > 0 && <div className="genres">{a.genres.map((g) => <span key={g} className="pill">{g}</span>)}</div>}
          {source.edits && <div className="hero-links"><a href={mergeLink({ mk: "artist", mt: name, mn: name })}>Merge duplicates</a></div>}
        </Hero>
        <div className="stat-tiles detail-tiles">
          {a ? <>
            <Stat label="Streams" value={fmt.num(a.plays)} />
            <Stat label="Minutes" value={fmt.num(a.ms / 60_000)} />
            <Stat label="Tracks played" value={fmt.num(a.tracks)} />
            <Dates first={a.firstTs} last={a.lastTs} />
          </> : <Skeleton h={70} />}
        </div>
        <div className="detail-grid">
          <History k={["artistHist", name, range]} fetch={(g, ws) => source.stats.artistHistory(name, g, range, ws)} by={by} range={range} firstTs={a?.firstTs} today={today} />
          <Card title="Top tracks" pad={false} className="wide">
            {a ? (sorted.length ? <RankList items={sorted} by={by} showMove={false} /> : <Empty title="No plays in this period" />) : <div className="pad"><SkeletonRows n={6} /></div>}
          </Card>
        </div>
      </div>
    </>
  );
}

export function TrackPage() {
  const key = useRoute().path[1] ?? "";
  const { period, by, range, today } = usePeriod("detail", "all");
  const { source } = useData();
  const fmt = useFmt();
  const d = useQuery(["track", key, range], () => source.stats.trackDetail(key, range));
  const t = d.data;
  return (
    <>
      <Header back title={t?.name ?? "Track"} sub={`Track · ${periodLabel(period)}`} period={period} by={by} />
      <div className="page">
        <Hero image={t?.imageUrl} name={t?.name ?? "Track"} artName={t?.albumName ?? t?.name ?? "?"} kicker="Track">
          {t && <div className="hero-links">
            <a href={links.artist(t.artistName, period)}>{t.artistName}</a>
            {t.albumName && <><span>·</span><a href={links.album(t.artistName, t.albumName, period)}>{t.albumName}</a></>}
            {t.durationMs ? <><span>·</span><span className="num">{fmt.mmss(t.durationMs)}</span></> : null}
            {source.edits && <><span>·</span><a href={`#/streams?track=${encodeURIComponent(key)}`}>Edit streams</a></>}
            {source.edits && <><span>·</span><a href={mergeLink({ mk: "track", mt: t.trackKey, mn: t.name, ms: t.artistName })}>Merge duplicates</a></>}
          </div>}
        </Hero>
        <div className="stat-tiles detail-tiles">
          {t ? <>
            <Stat label="Streams" value={fmt.num(t.plays)} />
            <Stat label="Minutes" value={fmt.num(t.ms / 60_000)} />
            <Stat label="Skip rate" value={fmt.pct(t.skipRate)} title="Export plays only" sub={<span className="muted">export plays only</span>} />
            <Dates first={t.firstTs} last={t.lastTs} />
          </> : <Skeleton h={70} />}
        </div>
        <div className="detail-grid">
          <History k={["trackHist", key, range]} fetch={(g, ws) => source.stats.trackHistory(key, g, range, ws)} by={by} range={range} firstTs={t?.firstTs} today={today} />
        </div>
      </div>
    </>
  );
}

export function AlbumPage() {
  const [, artist = "", album = ""] = useRoute().path;
  const { period, by, range, today } = usePeriod("detail", "all");
  const { source } = useData();
  const fmt = useFmt();
  const d = useQuery(["album", artist, album, range], () => source.stats.albumDetail(artist, album, range));
  const a = d.data;
  const items: RankItem[] = (a?.topTracks ?? []).map((t) => ({ id: t.trackKey, name: t.name, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, period) }));
  const sorted = by === "minutes" ? items.slice().sort((x, y) => y.ms - x.ms) : items;
  return (
    <>
      <Header back title={album} sub={`Album · ${periodLabel(period)}`} period={period} by={by} />
      <div className="page">
        <Hero image={a?.imageUrl} name={album} kicker="Album">
          <div className="hero-links"><a href={links.artist(artist, period)}>{artist}</a>
            {source.edits && <><span>·</span><a href={mergeLink({ mk: "album", mt: album, ma: artist, mn: album, ms: artist })}>Merge duplicates</a></>}
          </div>
        </Hero>
        <div className="stat-tiles detail-tiles">
          {a ? <>
            <Stat label="Streams" value={fmt.num(a.plays)} />
            <Stat label="Minutes" value={fmt.num(a.ms / 60_000)} />
            <Stat label="Tracks played" value={fmt.num(a.tracks)} />
            <Dates first={a.firstTs} last={a.lastTs} />
          </> : <Skeleton h={70} />}
        </div>
        <div className="detail-grid">
          <History k={["albumHist", artist, album, range]} fetch={(g, ws) => source.stats.albumHistory(artist, album, g, range, ws)} by={by} range={range} firstTs={a?.firstTs} today={today} />
          <Card title="Tracks on this album" pad={false} className="wide">
            {a ? (sorted.length ? <RankList items={sorted} by={by} showMove={false} art={36} /> : <Empty title="No plays in this period" />) : <div className="pad"><SkeletonRows n={6} /></div>}
          </Card>
        </div>
      </div>
    </>
  );
}
