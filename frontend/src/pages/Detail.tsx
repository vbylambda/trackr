import { useMemo, useState, type ReactNode } from "react";
import { Header } from "../components/Shell";
import { Art, Card, Empty, Segmented, Skeleton, SkeletonRows, Stat } from "../components/ui";
import { RankList, links, type RankItem } from "../components/RankList";
import { FactsCard, PlayedNextCard, RankShare, WhenCard, YearsCard, useItemFacts, type Fact } from "../components/ItemCards";
import { Icon } from "../components/Icon";
import { HistoryChart } from "../charts/charts";
import { useData, useQuery } from "../state/data";
import { useSettings } from "../state/settings";
import { href, useRoute } from "../state/router";
import { useFmt } from "../lib/format";
import { autoGranularity, daysBetween, densify, isoDate, periodLabel } from "../lib/period";
import type { Bucket, Granularity, ItemRef, RankBy } from "../data/types";
import { usePeriod } from "./common";
import { isCurrent } from "./Stats";
import { albumId } from "./compare-ids";
import "./detail.css";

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

/** Starts a comparison with this item on the left. */
function CompareWith({ kind, id, period }: { kind: "artists" | "tracks" | "albums"; id: string; period: string }) {
  return <a className="btn sm hero-compare" href={href(["compare", kind], { a: id, p: period })}><Icon name="compare" size={15} /> Compare</a>;
}

/** How much of an artist's or album's listening its favourite tracks make up. */
function topShare(tracks: { name: string; plays: number }[], plays: number, pct: (x: number) => string): Fact[] {
  if (tracks.length < 5 || !plays) return [];
  return [{ label: "Top 3 tracks", value: `${pct(tracks.slice(0, 3).reduce((a, t) => a + t.plays, 0) / plays)} of streams`, detail: `led by ${tracks[0]!.name}` }];
}

const LIST = 10;

/** Ranked list that starts at ten rows, so what follows it stays in reach. */
function ShortList({ items, by, art }: { items: RankItem[]; by: RankBy; art?: number }) {
  const [all, setAll] = useState(false);
  if (!items.length) return <Empty title="No plays in this period" />;
  return (
    <>
      <RankList items={all ? items : items.slice(0, LIST)} by={by} showMove={false} art={art} />
      {items.length > LIST && <div className="list-more"><button className="link-btn" onClick={() => setAll((x) => !x)} aria-expanded={all}>{all ? "Show fewer" : `Show all ${items.length}`}</button></div>}
    </>
  );
}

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
  const ref: ItemRef = { kind: "artist", name };
  const facts = useItemFacts(ref, range);
  const [list, setList] = useState<"tracks" | "albums">("tracks");
  const albums = useQuery(["artistAlbums", name, range], () => source.stats.artistAlbums(name, range, 50), list === "albums");
  const albumItems: RankItem[] = (albums.data ?? []).map((x) => ({ id: x.name, name: x.name, sub: `${fmt.num(x.tracks)} ${x.tracks === 1 ? "track" : "tracks"} played`, image: x.imageSmall, plays: x.plays, ms: x.ms, link: links.album(x.artistName, x.name, period) }));
  if (by === "minutes") albumItems.sort((x, y) => y.ms - x.ms);
  const items: RankItem[] = (a?.topTracks ?? []).map((t) => ({ id: t.trackKey, name: t.name, sub: t.featured ? `Featured · by ${t.artistName}` : t.albumName ?? undefined, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, period) }));
  const sorted = by === "minutes" ? items.slice().sort((x, y) => y.ms - x.ms) : items;
  return (
    <>
      <Header back title={name} sub={`Artist · ${periodLabel(period)}`} period={period} by={by} />
      <div className="page">
        <Hero image={a?.imageUrl} name={name} round kicker="Artist">
          {a && a.genres.length > 0 && <div className="genres">{a.genres.map((g) => <span key={g} className="pill">{g}</span>)}</div>}
          <div className="hero-links"><CompareWith kind="artists" id={name} period={period} />
            {source.edits && <a href={mergeLink({ mk: "artist", mt: name, mn: name })}>Merge duplicates</a>}
          </div>
        </Hero>
        <div className="stat-tiles detail-tiles">
          {a ? <>
            <Stat label="Streams" value={fmt.num(a.plays)} sub={<RankShare facts={facts.data} by="plays" />} />
            <Stat label="Minutes" value={fmt.num(a.ms / 60_000)} sub={<RankShare facts={facts.data} by="minutes" />} />
            {!!a.featuredMs && <Stat label="Featured minutes" value={fmt.num(a.featuredMs / 60_000)} title="Tracks by other artists that feature this one. Included in Streams and Minutes." sub={<span className="muted">{fmt.num(a.featuredPlays)} {a.featuredPlays === 1 ? "stream" : "streams"}, in the totals</span>} />}
            <Stat label="Tracks played" value={fmt.num(a.tracks)} />
            <Dates first={a.firstTs} last={a.lastTs} />
          </> : <Skeleton h={70} />}
        </div>
        <div className="detail-grid">
          <History k={["artistHist", name, range]} fetch={(g, ws) => source.stats.artistHistory(name, g, range, ws)} by={by} range={range} firstTs={a?.firstTs} today={today} />
          <FactsCard facts={facts.data} loading={facts.loading} extra={topShare(a?.topTracks ?? [], a?.plays ?? 0, fmt.pct)} />
          <WhenCard facts={facts.data} loading={facts.loading} by={by} />
          <Card title={list === "tracks" ? "Top tracks" : "Top albums"} pad={false} className="wide"
            action={<Segmented size="sm" label="Show" value={list} onChange={setList} options={[{ value: "tracks", label: "Tracks" }, { value: "albums", label: "Albums" }]} />}>
            {list === "tracks" ? (a ? <ShortList items={sorted} by={by} /> : <div className="pad"><SkeletonRows n={6} /></div>)
              : albums.data ? <ShortList items={albumItems} by={by} /> : <div className="pad"><SkeletonRows n={6} /></div>}
          </Card>
          <YearsCard item={ref} by={by} wide />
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
  const ref: ItemRef = { kind: "track", trackKey: key };
  const facts = useItemFacts(ref, range);
  const next = useQuery(["playedNext", key, range], () => source.stats.playedNext(key, range, 5));
  const extra: Fact[] = next.data?.repeats ? [{ label: "Played again straight away", value: `${fmt.num(next.data.repeats)} ${next.data.repeats === 1 ? "time" : "times"}` }] : [];
  if (t?.releaseDate) extra.push({ label: "Released", value: t.releaseDate.length === 10 ? fmt.date(t.releaseDate) : t.releaseDate });
  return (
    <>
      <Header back title={t?.name ?? "Track"} sub={`Track · ${periodLabel(period)}`} period={period} by={by} />
      <div className="page">
        <Hero image={t?.imageUrl} name={t?.name ?? "Track"} artName={t?.albumName ?? t?.name ?? "?"} kicker="Track">
          {t && <div className="hero-links">
            <a href={links.artist(t.artistName, period)}>{t.artistName}</a>
            {t.albumName && <><span>·</span><a href={links.album(t.artistName, t.albumName, period)}>{t.albumName}</a></>}
            {t.durationMs ? <><span>·</span><span className="num">{fmt.mmss(t.durationMs)}</span></> : null}
          </div>}
          {t && <div className="hero-links">
            <CompareWith kind="tracks" id={t.trackKey} period={period} />
            {source.edits && <a href={`#/streams?track=${encodeURIComponent(key)}`}>Edit streams</a>}
            {source.edits && <><span>·</span><a href={mergeLink({ mk: "track", mt: t.trackKey, mn: t.name, ms: t.artistName })}>Merge duplicates</a></>}
          </div>}
        </Hero>
        <div className="stat-tiles detail-tiles">
          {t ? <>
            <Stat label="Streams" value={fmt.num(t.plays)} sub={<RankShare facts={facts.data} by="plays" />} />
            <Stat label="Minutes" value={fmt.num(t.ms / 60_000)} sub={<RankShare facts={facts.data} by="minutes" />} />
            <Dates first={t.firstTs} last={t.lastTs} />
          </> : <Skeleton h={70} />}
        </div>
        <div className="detail-grid">
          <History k={["trackHist", key, range]} fetch={(g, ws) => source.stats.trackHistory(key, g, range, ws)} by={by} range={range} firstTs={t?.firstTs} today={today} />
          <FactsCard facts={facts.data} loading={facts.loading} extra={extra} />
          <WhenCard facts={facts.data} loading={facts.loading} by={by} />
          <PlayedNextCard data={next.data} loading={next.loading && !!next.data} period={period} />
          <YearsCard item={ref} by={by} />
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
  const ref: ItemRef = { kind: "album", artistName: artist, name: album };
  const facts = useItemFacts(ref, range);
  const items: RankItem[] = (a?.topTracks ?? []).map((t) => ({ id: t.trackKey, name: t.name, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, period) }));
  const sorted = by === "minutes" ? items.slice().sort((x, y) => y.ms - x.ms) : items;
  return (
    <>
      <Header back title={album} sub={`Album · ${periodLabel(period)}`} period={period} by={by} />
      <div className="page">
        <Hero image={a?.imageUrl} name={album} kicker="Album">
          <div className="hero-links"><a href={links.artist(artist, period)}>{artist}</a></div>
          <div className="hero-links"><CompareWith kind="albums" id={albumId(artist, album)} period={period} />
            {source.edits && <a href={mergeLink({ mk: "album", mt: album, ma: artist, mn: album, ms: artist })}>Merge duplicates</a>}
          </div>
        </Hero>
        <div className="stat-tiles detail-tiles">
          {a ? <>
            <Stat label="Streams" value={fmt.num(a.plays)} sub={<RankShare facts={facts.data} by="plays" />} />
            <Stat label="Minutes" value={fmt.num(a.ms / 60_000)} sub={<RankShare facts={facts.data} by="minutes" />} />
            <Stat label="Tracks played" value={fmt.num(a.tracks)} />
            <Dates first={a.firstTs} last={a.lastTs} />
          </> : <Skeleton h={70} />}
        </div>
        <div className="detail-grid">
          <History k={["albumHist", artist, album, range]} fetch={(g, ws) => source.stats.albumHistory(artist, album, g, range, ws)} by={by} range={range} firstTs={a?.firstTs} today={today} />
          <FactsCard facts={facts.data} loading={facts.loading} extra={topShare(a?.topTracks ?? [], a?.plays ?? 0, fmt.pct)} />
          <WhenCard facts={facts.data} loading={facts.loading} by={by} />
          <Card title="Tracks on this album" pad={false} className="wide">
            {a ? <ShortList items={sorted} by={by} art={36} /> : <div className="pad"><SkeletonRows n={6} /></div>}
          </Card>
          <YearsCard item={ref} by={by} wide />
        </div>
      </div>
    </>
  );
}
