import { Header } from "../components/Shell";
import { Card, Empty, Skeleton, SkeletonRows, Stat } from "../components/ui";
import { RankList, links, type RankItem } from "../components/RankList";
import { useData, useQuery } from "../state/data";
import { useRoute } from "../state/router";
import { useFmt } from "../lib/format";
import { isoDate, periodLabel } from "../lib/period";
import { UNNAMED_PLAYLIST, usePeriod } from "./common";
import { Dates, Hero, History } from "./Detail";

/** Plays started from one playlist (or Liked Songs): #/playlist/<id>. */
export function PlaylistPage() {
  const id = useRoute().path[1] ?? "";
  const { period, by, range, today } = usePeriod("detail", "all");
  const { source } = useData();
  const fmt = useFmt();
  const p = useQuery(["playlist", id, range], () => source.stats.playlistDetail(id, range)).data;
  const since = useQuery(["contextsSince"], () => source.stats.contextsSince()).data;
  // Nothing was recorded before `since`, so the chart starts there rather than showing months of zeros.
  const start = since ? isoDate(since) : undefined;
  const charted = start && range.from && range.from < start && (!range.to || range.to >= start) ? { ...range, from: start } : range;
  const items: RankItem[] = (p?.topTracks ?? []).map((t) => ({ id: t.trackKey, name: t.name, sub: t.artistName, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, period) }));
  if (by === "minutes") items.sort((x, y) => y.ms - x.ms);
  const name = p ? p.name ?? UNNAMED_PLAYLIST : "Playlist";
  return (
    <>
      <Header back title={name} sub={`Playlist · ${periodLabel(period)}`} period={period} by={by} />
      <div className="page">
        <Hero image={p?.imageUrl} name={name} kicker="Playlist">
          {since && <div className="hero-links"><span>Plays started from here since {fmt.date(since)}</span></div>}
        </Hero>
        <div className="stat-tiles detail-tiles">
          {p ? <>
            <Stat label="Streams" value={fmt.num(p.plays)} />
            <Stat label="Minutes" value={fmt.num(p.ms / 60_000)} />
            <Stat label="Tracks played" value={fmt.num(p.tracks)} />
            <Dates first={p.firstTs || null} last={p.lastTs || null} />
          </> : <Skeleton h={70} />}
        </div>
        <div className="detail-grid">
          <History k={["playlistHist", id, charted]} fetch={(g, ws) => source.stats.playlistHistory(id, g, charted, ws)} by={by} range={charted} firstTs={p?.firstTs || null} today={today} />
          <Card title="Top tracks" pad={false} className="wide">
            {p ? (items.length ? <RankList items={items.slice(0, 20)} by={by} showMove={false} /> : <Empty title="No plays in this period" />) : <div className="pad"><SkeletonRows n={6} /></div>}
          </Card>
        </div>
      </div>
    </>
  );
}
