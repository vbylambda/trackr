import { useEffect, useRef, useState } from "react";
import { CompareLink, Header } from "../components/Shell";
import { Card, Empty, Segmented, Skeleton, SkeletonRows } from "../components/ui";
import { Podium, RankGrid, RankList, links, type RankItem } from "../components/RankList";
import { Icon } from "../components/Icon";
import { useData, useQuery } from "../state/data";
import { navigate, useRoute } from "../state/router";
import { useSettings } from "../state/settings";
import { useFmt } from "../lib/format";
import { periodLabel } from "../lib/period";
import { UNNAMED_PLAYLIST, usePeriod, usePrevRanks } from "./common";
import { colorMap } from "../charts/insight-charts";
import { RankLines, type RankLineSeries } from "../charts/charts";
import type { DateRange, Granularity, RankBy } from "../data/types";

type Kind = "artists" | "tracks" | "albums" | "playlists";
const KINDS: Kind[] = ["artists", "tracks", "albums", "playlists"];
const PAGE = 50;

export function Top() {
  const route = useRoute();
  const kind = (KINDS.includes(route.path[1] as Kind) ? route.path[1] : "artists") as Kind;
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
    if (kind === "playlists") return (await source.stats.topPlaylists(range, by)).slice(0, limit).map((p) => ({ id: p.id, name: p.name ?? UNNAMED_PLAYLIST, sub: `${fmt.num(p.tracks)} ${p.tracks === 1 ? "track" : "tracks"} played`, image: p.imageSmall, plays: p.plays, ms: p.ms, link: links.playlist(p.id, period) }));
    return (await source.stats.topAlbums(range, by, limit)).map((a) => ({ id: `${a.artistName}|${a.name}`, name: a.name, sub: a.artistName, image: a.imageSmall, plays: a.plays, ms: a.ms, link: links.album(a.artistName, a.name, period) }));
  });
  const prevRank = usePrevRanks(kind === "playlists" ? "albums" : kind, prev, by, Math.min(500, limit * 2), settings.showRankChange && kind !== "playlists");
  const items = (q.data ?? []).map((it) => ({ ...it, prevRank: prevRank(it.id) }));
  const totals = useQuery(["totals", range], () => source.stats.totals(range));
  const since = useQuery(["contextsSince"], () => source.stats.contextsSince(), kind === "playlists");
  const done = q.data !== undefined && q.data.length < limit;

  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || done) return;
    const io = new IntersectionObserver(([e]) => e.isIntersecting && !q.loading && setPages((p) => p + 1), { rootMargin: "400px" });
    io.observe(el);
    return () => io.disconnect();
  }, [done, q.loading, items.length]);

  const count = totals.data ? (kind === "artists" ? totals.data.artists : kind === "tracks" ? totals.data.tracks : kind === "albums" ? totals.data.albums : done ? items.length : null) : null;
  // The chart's colours, repeated as a small mark by each charted row, so the two read as one.
  const charted = items.length > 1 && kind !== "playlists" ? items.slice(0, settings.cumulativeTopN) : [];
  const markColor = colorMap(charted.map((i) => i.id));
  const marks = Object.fromEntries(charted.map((i) => [i.id, markColor(i.id)]));
  const showPodium = settings.podium && settings.topView === "list" && items.length >= 3;
  return (
    <>
      <Header title="Top" right={kind === "playlists" ? undefined : <CompareLink kind={kind} period={period} />} sub={`${periodLabel(period)}${count !== null ? ` · ${fmt.num(count)} ${count === 1 ? kind.slice(0, -1) : kind}` : ""}`} period={period} by={by} />
      <div className="page">
        <div className="subnav">
          <div className="tabs" role="tablist">
            {KINDS.map((k) => (
              <button key={k} role="tab" aria-selected={k === kind} className={k === kind ? "on" : ""} onClick={() => navigate(["top", k], Object.fromEntries(route.query.entries()), true)}>
                {k[0].toUpperCase() + k.slice(1)}
              </button>
            ))}
          </div>
          <Segmented size="sm" label="View" value={settings.topView} onChange={(v) => set("topView", v)}
            options={[{ value: "list", label: <Icon name="list" size={15} />, title: "List" }, { value: "grid", label: <Icon name="grid" size={15} />, title: "Grid" }]} />
        </div>
        {items.length > 1 && kind !== "playlists" && <Cumulative kind={kind} items={items.slice(0, settings.cumulativeTopN)} range={range} by={by} />}
        <Card pad={false} className="top-card" loading={q.loading && !!q.data}>
          {q.data === undefined ? <div className="pad"><SkeletonRows n={10} /></div>
            : items.length === 0 && kind === "playlists" ? <Empty icon="list" title={since.data ? "No playlist plays in this period" : "No playlist plays yet"}>{since.data ? "Try a longer period." : "Spotify's export doesn't say which playlist you were in, so Trackr can only record it for new plays as they arrive."}</Empty>
            : items.length === 0 ? <Empty title="No plays in this period">Try a longer period.</Empty>
            : settings.topView === "grid" ? <div className="pad"><RankGrid items={items} by={by} /></div>
            : (
              <>
                {showPodium && <Podium items={items.slice(0, 3)} by={by} />}
                <RankList marks={marks} items={showPodium ? items.slice(3) : items} offset={showPodium ? 3 : 0} by={by} showMove={!!prev && kind !== "playlists"} maxValue={items[0] ? (by === "plays" ? items[0].plays : items[0].ms) : undefined} />
              </>
            )}
          {kind === "playlists" && items.length > 0 && since.data && (
            <p className="chart-note pad">
              Playlist plays are known since {fmt.date(since.data)}; Spotify's export doesn't include them.
              {items.some((i) => i.name === UNNAMED_PLAYLIST) && " Playlists without a name are private, deleted or not looked up yet. Signing in to Spotify again from Settings lets Trackr read the names of private ones."}
            </p>
          )}
          <div ref={sentinel} className="sentinel">{!done && q.data && <span className="muted">Loading more…</span>}</div>
        </Card>
      </div>
    </>
  );
}

/** How the current top items built up over the period: running total (or per period), one line each. */
function Cumulative({ kind, items, range, by }: { kind: Kind; items: { id: string; name: string; image: string | null; round?: boolean }[]; range: DateRange; by: RankBy }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const [open, setOpen] = useState(true);
  const [cum, setCum] = useState(true);
  const ids = items.map((i) => i.id);
  const ek = kind === "artists" ? "artist" : kind === "tracks" ? "track" : "album";
  const q = useQuery(["cumulative", ek, ids, range, settings.weekStart], async () => {
    const ins = await source.stats.insights();
    const [lo, hi] = ins.bounds(range);
    const days = hi > lo ? (ins.log.ts[hi - 1]! - ins.log.ts[lo]!) / 86_400_000 : 0;
    const g: Granularity = days > 400 ? "month" : days > 60 ? "week" : "day";
    return { g, data: ins.itemSeries(ek, ids, range, g, settings.weekStart) };
  }, open);
  const color = colorMap(ids);
  const series: RankLineSeries[] = (q.data?.data.series ?? []).map((s) => {
    const it = items[s.keyIndex];
    const id = it?.id ?? s.entity.key;
    return { id, name: it?.name ?? s.entity.name, image: it?.image ?? null, round: it?.round, color: color(id), values: by === "plays" ? s.plays : s.ms.map((m) => m / 60_000) };
  });
  const g = q.data?.g ?? "day";
  // Header summary, like the detail pages: who leads, and by how much.
  const totals = series.map((s) => ({ s, t: s.values.reduce((a, b) => a + b, 0) })).sort((a, b) => b.t - a.t);
  const lead = totals.length > 1 ? totals[0]!.t - totals[1]!.t : 0;
  return (
    <Card className="chart-card wide history-card cum-card" loading={q.loading && !!q.data}
      title={<>How the top {items.length} got there{open && totals[0] && <span className="history-meta"><b>{totals[0].s.name}</b> leads by <b>{fmt.num(lead)}</b> {by === "plays" ? "streams" : "min"}</span>}</>}
      action={
        <span className="cum-actions">
          {open && <Segmented size="sm" label="Chart" value={cum ? "total" : "per"} onChange={(v) => setCum(v === "total")} options={[{ value: "total", label: "Running total" }, { value: "per", label: `Per ${g}` }]} />}
          <button className="link-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}><Icon name={open ? "up" : "down"} size={13} /> {open ? "Hide" : "Show"}</button>
        </span>
      }>
      {open && (q.data ? <RankLines keys={q.data.data.keys} series={series} by={by} granularity={g} cumulative={cum} /> : <Skeleton h={260} />)}
    </Card>
  );
}
