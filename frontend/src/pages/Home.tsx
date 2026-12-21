import { useEffect, useState } from "react";
import { Card, Delta, Empty, SeeAll, Segmented, SkeletonRows, Skeleton, Ticker, Art } from "../components/ui";
import { RankList, links, type RankItem } from "../components/RankList";
import { Header } from "../components/Shell";
import { Icon } from "../components/Icon";
import { Bars, Sparkline } from "../charts/charts";
import { useData, useQuery } from "../state/data";
import { useSettings, type HomeModule } from "../state/settings";
import { useFmt } from "../lib/format";
import { useNow } from "../lib/hooks";
import { colourFromImage } from "../lib/color";
import { previousRange, rangeFor, todayIn, addDays, periodLabel } from "../lib/period";
import type { NowPlaying, RankBy } from "../data/types";
import { usePrevRanks } from "./common";

export function Home() {
  const { settings, set } = useSettings();
  const by = settings.defaultRank;
  const today = todayIn(settings.timeZone);
  const pid = settings.homePeriod;
  const range = rangeFor(pid, today);
  const prev = previousRange(pid, today);
  const mods = settings.homeModules.filter((m) => m.on).map((m) => m.id);
  const greeting = (() => {
    const h = new Date().getHours();
    return h < 5 ? "Late night listening" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  })();
  const render = (m: HomeModule) => {
    switch (m) {
      case "nowPlaying": return <NowPlayingCard key={m} />;
      case "minutes": return <MinutesCard key={m} range={range} prev={prev} label={periodLabel(pid)} />;
      case "topArtists": return <TopArtistsCard key={m} range={range} prev={prev} by={by} pid={pid} />;
      case "topTracks": return <TopTracksCard key={m} range={range} prev={prev} by={by} pid={pid} />;
      case "recent": return <RecentCard key={m} />;
      case "streaks": return <StreaksCard key={m} />;
      case "daily": return <DailyCard key={m} range={range} by={by} label={periodLabel(pid)} />;
    }
  };
  return (
    <>
      <Header title={greeting} sub={`Your last ${periodLabel(pid).toLowerCase()} at a glance`} showControls={false}
        right={<Segmented size="sm" label="Rank by" value={by} onChange={(v) => set("defaultRank", v)} options={[{ value: "plays", label: "Streams" }, { value: "minutes", label: "Minutes" }]} />} />
      <div className="page home-grid">
        {mods.map(render)}
        {mods.length === 0 && <Empty title="Every Home module is hidden">Turn some back on in <a className="accent" href="#/settings/pages">Settings → Pages</a>.</Empty>}
      </div>
    </>
  );
}

/* ------------------------------------------------------------ now playing */

function NowPlayingCard() {
  const { source } = useData();
  const { settings, setArtAccent } = useSettings();
  const fmt = useFmt();
  const [np, setNp] = useState<NowPlaying | null>(null);
  useEffect(() => source.nowPlaying?.subscribe(setNp), [source]);
  const now = useNow(1000, np?.state === "playing");
  const last = useQuery(["recent", 1], () => source.stats.recentPlays(1), np?.state === "idle");
  const today = todayIn(settings.timeZone);
  const month = { from: `${today.slice(0, 7)}-01`, to: today };
  const count = useQuery(["npCount", np?.trackKey, month], () => source.stats.trackPlaysInRange(np!.trackKey!, month), !!np?.trackKey);

  useEffect(() => {
    if (!settings.accentFromArt || !np?.imageUrl) return setArtAccent(null);
    let alive = true;
    colourFromImage(np.imageUrl).then((c) => alive && setArtAccent(c));
    return () => { alive = false; };
  }, [settings.accentFromArt, np?.imageUrl, setArtAccent]);

  if (!source.nowPlaying) {
    return (
      <Card className="m-now np np-muted" glass>
        <div className="np-empty">
          <Icon name="link" size={26} />
          <div><b>Connect Spotify to see what's playing</b><p>Your history still works without it.</p></div>
          {source.spotify && <button className="btn primary" onClick={() => source.spotify!.connect()}>Connect Spotify</button>}
        </div>
      </Card>
    );
  }
  if (!np) return <Card className="m-now np" glass><Skeleton h={120} /></Card>;
  if (np.state === "signed-out" || np.state === "offline") {
    return (
      <Card className="m-now np np-muted" glass>
        <div className="np-empty">
          <Icon name={np.state === "offline" ? "wifiOff" : "link"} size={26} />
          <div>
            <b>{np.state === "offline" ? "You're offline" : "Spotify isn't connected"}</b>
            <p>{np.state === "offline" ? "Now playing comes back when the connection does." : "Connect to see the live track and keep history up to date."}</p>
          </div>
          {np.state === "signed-out" && source.spotify && <button className="btn primary" onClick={() => source.spotify!.connect()}>Connect Spotify</button>}
        </div>
      </Card>
    );
  }
  if (np.state === "idle") {
    const l = last.data?.[0];
    return (
      <Card className="m-now np" glass>
        <div className="np-label"><span className="dot idle" />Nothing playing</div>
        {l ? (
          <div className="np-body">
            <Art src={l.imageSmall} name={l.name} size={96} />
            <div className="np-meta">
              <a className="np-title" href={links.track(l.trackKey)}>{l.name}</a>
              <a className="np-artist" href={links.artist(l.artistName)}>{l.artistName}</a>
              <span className="muted">Last played {fmt.rel(l.ts)}</span>
            </div>
          </div>
        ) : <p className="muted">No plays yet.</p>}
      </Card>
    );
  }
  const playing = np.state === "playing";
  const progress = Math.min(np.durationMs ?? 0, (np.progressMs ?? 0) + (playing ? now - np.fetchedAt : 0));
  const pct = np.durationMs ? (progress / np.durationMs) * 100 : 0;
  return (
    <Card className="m-now np" glass>
      {np.imageUrl && <div className="np-bg" style={{ backgroundImage: `url("${np.imageUrl}")` }} aria-hidden="true" />}
      <div className="np-label">
        <span className={`dot ${playing ? "live" : "paused"}`} />
        {playing ? "Now playing" : "Paused"}
        {count.data !== undefined && <span className="np-count">{count.data > 0 ? `Played ${fmt.num(count.data)}× this month` : "First play this month"}</span>}
      </div>
      <div className="np-body">
        <Art src={np.imageUrl} name={np.albumName ?? np.name ?? "?"} size={132} className="np-art" />
        <div className="np-meta">
          <a className="np-title" href={np.trackKey ? links.track(np.trackKey) : undefined}>{np.name}</a>
          <a className="np-artist" href={np.artistName ? links.artist(np.artistName) : undefined}>{np.artistName}</a>
          {np.albumName && np.artistName && <a className="np-album" href={links.album(np.artistName, np.albumName)}>{np.albumName}</a>}
          <div className="np-prog" role="progressbar" aria-valuemin={0} aria-valuemax={np.durationMs ?? 0} aria-valuenow={progress}>
            <div className="np-track"><i style={{ transform: `translateX(${pct - 100}%)` }} /></div>
            <div className="np-times num"><span>{fmt.mmss(progress)}</span><span>{fmt.mmss(np.durationMs ?? 0)}</span></div>
          </div>
        </div>
        <span className="np-state" aria-hidden="true"><Icon name={playing ? "pause" : "play"} fill size={18} /></span>
      </div>
    </Card>
  );
}

/* ------------------------------------------------------------ minutes */

function MinutesCard({ range, prev, label }: { range: { from?: string; to?: string }; prev: { from?: string; to?: string } | null; label: string }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const t = useQuery(["totals", range], () => source.stats.totals(range));
  const p = useQuery(["totals", prev], () => source.stats.totals(prev!), !!prev);
  const days = useQuery(["timeline", range, "day", settings.weekStart], () => source.stats.timeline(range, "day", settings.weekStart));
  const series = fillDays(days.data ?? [], range).map((d) => d.ms / 60_000);
  return (
    <Card className="m-min" title={`Minutes · ${label}`}>
      {t.data ? (
        <>
          <div className="big-num"><Ticker value={t.data.ms / 60_000} /></div>
          <div className="min-sub">
            <Delta cur={t.data.ms} prev={p.data?.ms} />
            <span className="muted">vs previous {label.toLowerCase()}</span>
          </div>
          <Sparkline values={series} height={52} />
          <div className="min-foot">
            <span><b className="num">{fmt.num(t.data.plays)}</b> streams</span>
            <span><b className="num">{fmt.num(t.data.ms / 60_000 / Math.max(1, series.length))}</b> min/day</span>
            <span><b className="num">{fmt.num(t.data.artists)}</b> artists</span>
          </div>
        </>
      ) : <><Skeleton h={48} w="60%" /><Skeleton h={14} w="40%" style={{ marginTop: 10 }} /><Skeleton h={52} style={{ marginTop: 14 }} /></>}
    </Card>
  );
}

export function fillDays(days: { key: string; plays: number; ms: number }[], range: { from?: string; to?: string }) {
  if (!range.from || !range.to) return days;
  const m = new Map(days.map((d) => [d.key, d]));
  const out = [];
  for (let d = range.from; d <= range.to; d = addDays(d, 1)) out.push(m.get(d) ?? { key: d, plays: 0, ms: 0 });
  return out;
}

/* ------------------------------------------------------------ top 5s */

function TopArtistsCard({ range, prev, by, pid }: { range: object; prev: object | null; by: RankBy; pid: string }) {
  const { source } = useData();
  const { settings } = useSettings();
  const n = settings.homeListLength;
  const q = useQuery(["topArtists", range, by, n], () => source.stats.topArtists(range, by, n));
  const prevRank = usePrevRanks("artists", prev, by, 50);
  const items: RankItem[] = (q.data ?? []).map((a) => ({
    id: a.name, name: a.name, sub: `${a.tracks} ${a.tracks === 1 ? "track" : "tracks"}`, image: a.imageSmall, round: true,
    plays: a.plays, ms: a.ms, link: links.artist(a.name, pid), prevRank: prevRank(a.name),
  }));
  return (
    <Card className="m-list" title="Top artists" action={<SeeAll to={[["top", "artists"], { p: pid, by }]} />} loading={q.loading && !!q.data}>
      {q.data ? (items.length ? <RankList items={items} by={by} compact /> : <Empty title="No plays in this period" />) : <SkeletonRows n={n} />}
    </Card>
  );
}

function TopTracksCard({ range, prev, by, pid }: { range: object; prev: object | null; by: RankBy; pid: string }) {
  const { source } = useData();
  const { settings } = useSettings();
  const n = settings.homeListLength;
  const q = useQuery(["topTracks", range, by, n], () => source.stats.topTracks(range, by, n));
  const prevRank = usePrevRanks("tracks", prev, by, 100);
  const items: RankItem[] = (q.data ?? []).map((t) => ({
    id: t.trackKey, name: t.name, sub: t.artistName, image: t.imageSmall, plays: t.plays, ms: t.ms,
    link: links.track(t.trackKey, pid), prevRank: prevRank(t.trackKey),
  }));
  return (
    <Card className="m-list" title="Top tracks" action={<SeeAll to={[["top", "tracks"], { p: pid, by }]} />} loading={q.loading && !!q.data}>
      {q.data ? (items.length ? <RankList items={items} by={by} compact /> : <Empty title="No plays in this period" />) : <SkeletonRows n={n} />}
    </Card>
  );
}

/* ------------------------------------------------------------ recent, streaks, daily */

function RecentCard() {
  const { source } = useData();
  const fmt = useFmt();
  useNow(30_000);
  const q = useQuery(["recent", 20], () => source.stats.recentPlays(20));
  return (
    <Card className="m-recent" title="Recently played" action={<>{source.edits && <a className="link-btn" href="#/streams" title="Edit or delete streams">Edit</a>}<span className="live-pill"><span className="dot live" />Live</span></>}>
      {q.data ? (
        <ul className="recent">
          {q.data.map((p) => (
            <li key={p.ts + p.trackKey}>
              <a href={links.track(p.trackKey)}>
                <Art src={p.imageSmall} name={p.name} size={36} />
                <span className="rank-t"><span className="rank-name">{p.name}</span><span className="rank-sub">{p.artistName}</span></span>
                {p.estimated ? <span className="badge" title="Spotify doesn't say how long live plays lasted. This is the track's length, or less if the previous play ended too recently, until your next export import">est.</span> : null}
                <time className="muted num" dateTime={new Date(p.ts).toISOString()} title={new Date(p.ts).toLocaleString()}>{fmt.rel(p.ts)}</time>
              </a>
            </li>
          ))}
        </ul>
      ) : <SkeletonRows n={8} art={36} />}
    </Card>
  );
}

function StreaksCard() {
  const { source } = useData();
  const fmt = useFmt();
  const q = useQuery(["streaks"], () => source.stats.streaks({}));
  const s = q.data;
  return (
    <Card className="m-streak" title="Streaks">
      {s ? (
        <div className="streaks">
          <div className="streak">
            <Icon name="flame" size={22} className={s.current.days ? "accent" : "muted"} />
            <div><b className="num">{fmt.num(s.current.days)}</b><span>day current streak</span>
              <small className="muted">{s.current.from ? `since ${fmt.date(s.current.from)}` : "Listen today to start one"}</small></div>
          </div>
          <div className="streak">
            <Icon name="sparkle" size={22} className="muted" />
            <div><b className="num">{fmt.num(s.longest.days)}</b><span>day longest streak</span>
              <small className="muted">{s.longest.from ? `${fmt.date(s.longest.from)} – ${fmt.date(s.longest.to)}` : ""}</small></div>
          </div>
        </div>
      ) : <Skeleton h={80} />}
    </Card>
  );
}

function DailyCard({ range, by, label }: { range: { from?: string; to?: string }; by: RankBy; label: string }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const q = useQuery(["timeline", range, "day", settings.weekStart], () => source.stats.timeline(range, "day", settings.weekStart));
  const today = todayIn(settings.timeZone);
  const data = fillDays(q.data ?? [], range).map((d) => ({
    key: d.key,
    label: new Date(d.key + "T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", timeZone: "UTC" }),
    tipTitle: fmt.date(d.key, { weekday: "long", day: "numeric", month: "short" }) + (d.key === today ? " (today)" : ""),
    value: by === "plays" ? d.plays : d.ms / 60_000,
    plays: d.plays,
    ms: d.ms,
  }));
  return (
    <Card className="m-daily" title={`Daily · ${label}`}>
      {q.data ? <Bars data={data} height={200} valueLabel={(v) => fmt.num(v)} /> : <Skeleton h={200} />}
    </Card>
  );
}
