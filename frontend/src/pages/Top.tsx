import { useEffect, useRef, useState } from "react";
import { Header } from "../components/Shell";
import { Card, Empty, Segmented, SkeletonRows } from "../components/ui";
import { Podium, RankGrid, RankList, links, type RankItem } from "../components/RankList";
import { Icon } from "../components/Icon";
import { useData, useQuery } from "../state/data";
import { navigate, useRoute } from "../state/router";
import { useSettings } from "../state/settings";
import { useFmt } from "../lib/format";
import { periodLabel } from "../lib/period";
import { usePeriod, usePrevRanks } from "./common";
import { MultiLine, colorMap } from "../charts/insight-charts";
import type { DateRange, Granularity, RankBy } from "../data/types";

type Kind = "artists" | "tracks" | "albums";
const PAGE = 50;

export function Top() {
  const route = useRoute();
  const kind = (["artists", "tracks", "albums"].includes(route.path[1]) ? route.path[1] : "artists") as Kind;
  const { period, by, range, prev } = usePeriod("top", "4w");
  const { source } = useData();
  const { settings, set } = useSettings();
  const fmt = useFmt();
  const [pages, setPages] = useState(1);
  useEffect(() => setPages(1), [kind, period, by]);
  const limit = pages * PAGE;

  const q = useQuery(["top", kind, range, by, limit], async (): Promise<RankItem[]> => {
    if (kind === "artists") return (await source.stats.topArtists(range, by, limit)).map((a) => ({ id: a.name, name: a.name, sub: `${fmt.num(a.tracks)} ${a.tracks === 1 ? "track" : "tracks"}`, image: a.imageSmall, round: true, plays: a.plays, ms: a.ms, link: links.artist(a.name, period) }));
    if (kind === "tracks") return (await source.stats.topTracks(range, by, limit)).map((t) => ({ id: t.trackKey, name: t.name, sub: t.artistName, image: t.imageSmall, plays: t.plays, ms: t.ms, link: links.track(t.trackKey, period) }));
    return (await source.stats.topAlbums(range, by, limit)).map((a) => ({ id: `${a.artistName}|${a.name}`, name: a.name, sub: a.artistName, image: a.imageSmall, plays: a.plays, ms: a.ms, link: links.album(a.artistName, a.name, period) }));
  });
  const prevRank = usePrevRanks(kind, prev, by, Math.min(500, limit * 2), settings.showRankChange);
  const items = (q.data ?? []).map((it) => ({ ...it, prevRank: prevRank(it.id) }));
  const totals = useQuery(["totals", range], () => source.stats.totals(range));
  const done = q.data !== undefined && q.data.length < limit;

  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || done) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && !q.loading && setPages((p) => p + 1), { rootMargin: "400px" });
    io.observe(el);
    return () => io.disconnect();
  }, [done, q.loading, items.length]);

  const count = totals.data ? (kind === "artists" ? totals.data.artists : kind === "tracks" ? totals.data.tracks : totals.data.albums) : null;
  const showPodium = settings.podium && settings.topView === "list" && items.length >= 3;
  return (
    <>
      <Header title="Top" sub={`${periodLabel(period)}${count !== null ? ` · ${fmt.num(count)} ${kind}` : ""}`} period={period} by={by} />
      <div className="page">
        <div className="subnav">
          <div className="tabs" role="tablist">
            {(["artists", "tracks", "albums"] as Kind[]).map((k) => (
              <button key={k} role="tab" aria-selected={k === kind} className={k === kind ? "on" : ""} onClick={() => navigate(["top", k], Object.fromEntries(route.query.entries()), true)}>
                {k[0].toUpperCase() + k.slice(1)}
              </button>
            ))}
          </div>
          <Segmented size="sm" label="View" value={settings.topView} onChange={(v) => set("topView", v)}
            options={[{ value: "list", label: <Icon name="list" size={15} />, title: "List" }, { value: "grid", label: <Icon name="grid" size={15} />, title: "Grid" }]} />
        </div>
        {items.length > 1 && <Cumulative kind={kind} ids={items.slice(0, settings.cumulativeTopN).map((i) => i.id)} names={items.slice(0, settings.cumulativeTopN).map((i) => i.name)} range={range} by={by} />}
        <Card pad={false} className="top-card" loading={q.loading && !!q.data}>
          {q.data === undefined ? <div className="pad"><SkeletonRows n={10} /></div>
            : items.length === 0 ? <Empty title="No plays in this period">Try a longer period.</Empty>
            : settings.topView === "grid" ? <div className="pad"><RankGrid items={items} by={by} /></div>
            : (
              <>
                {showPodium && <Podium items={items.slice(0, 3)} by={by} />}
                <RankList items={showPodium ? items.slice(3) : items} offset={showPodium ? 3 : 0} by={by} showMove={!!prev} maxValue={items[0] ? (by === "plays" ? items[0].plays : items[0].ms) : undefined} />
              </>
            )}
          <div ref={sentinel} className="sentinel">{!done && q.data && <span className="muted">Loading more…</span>}</div>
        </Card>
      </div>
    </>
  );
}

/** Cumulative streams/minutes of the current top items across the period, one line each. */
function Cumulative({ kind, ids, names, range, by }: { kind: Kind; ids: string[]; names: string[]; range: DateRange; by: RankBy }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const [open, setOpen] = useState(true);
  const ek = kind === "artists" ? "artist" : kind === "tracks" ? "track" : "album";
  const q = useQuery(["cumulative", ek, ids, range, settings.weekStart], async () => {
    const ins = await source.stats.insights();
    const [lo, hi] = ins.bounds(range);
    const days = hi > lo ? (ins.log.ts[hi - 1]! - ins.log.ts[lo]!) / 86_400_000 : 0;
    const g: Granularity = days > 400 ? "month" : days > 60 ? "week" : "day";
    return { g, data: ins.itemSeries(ek, ids, range, g, settings.weekStart) };
  }, open);
  const color = colorMap(ids);
  const series = (q.data?.data.series ?? []).map((s) => {
    let acc = 0;
    const id = ids[s.keyIndex] ?? s.entity.key;
    return { id, name: names[s.keyIndex] ?? s.entity.name, color: color(id), values: (by === "plays" ? s.plays : s.ms.map((m) => m / 60_000)).map((v) => (acc += v)) };
  });
  return (
    <Card title={`Cumulative ${by === "plays" ? "streams" : "minutes"}: top ${ids.length}`} className="chart-card cum-card" loading={q.loading && !!q.data}
      action={<button className="link-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}><Icon name={open ? "up" : "down"} size={13} /> {open ? "Hide" : "Show"}</button>}>
      {open && (q.data ? <MultiLine keys={q.data.data.keys} series={series} granularity={q.data.g} height={240} valueLabel={by === "plays" ? "Streams" : "Minutes"} yFormat={(v) => fmt.compact(v)} /> : <div className="skel" style={{ height: 240, display: "block" }} />)}
    </Card>
  );
}
