import { useState, type ReactNode } from "react";
import { Art, Card, Empty, Segmented, Skeleton } from "./ui";
import { links } from "./RankList";
import { Bars, RadialClock } from "../charts/charts";
import { useData, useQuery } from "../state/data";
import { useSettings } from "../state/settings";
import { useFmt, type Fmt } from "../lib/format";
import type { DateRange, ItemFacts, ItemRef, RankBy } from "../data/types";

/** Cards shared by the artist, track and album pages. */

const DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function useItemFacts(ref: ItemRef, range: DateRange, enabled = true) {
  const { source } = useData();
  return useQuery(["itemFacts", ref, range], () => source.stats.itemFacts(ref, range), enabled);
}

export const days = (n: number, fmt: Fmt) => `${fmt.num(n)} ${n === 1 ? "day" : "days"}`;
export const sharePct = (part: number, whole: number, fmt: Fmt) => {
  if (!whole || !part) return "–";
  const x = part / whole;
  return x < 0.001 ? "under 0.1%" : fmt.pct(x, x < 0.1 ? 1 : 0);
};

/** "#3 · 4.1% of all streams", under a headline number. */
export function RankShare({ facts, by }: { facts: ItemFacts | undefined; by: RankBy }) {
  const fmt = useFmt();
  if (!facts || facts.rank.plays === null) return null;
  const rank = by === "plays" ? facts.rank.plays : facts.rank.minutes;
  const share = by === "plays" ? sharePct(facts.plays, facts.totalPlays, fmt) : sharePct(facts.ms, facts.totalMs, fmt);
  return <span className="muted" title={`Ranked ${fmt.num(rank)} of ${fmt.num(facts.rank.of)}`}>#{fmt.num(rank)} · {share} of all</span>;
}

export interface Fact { label: string; value: ReactNode; detail?: ReactNode }

/** A short list of one-line facts, then progress to the next stream milestone. */
export function FactsCard({ facts, loading, extra = [] }: { facts: ItemFacts | undefined; loading: boolean; extra?: Fact[] }) {
  const fmt = useFmt();
  if (!facts) return <Card title="Facts" className="chart-card"><Skeleton h={300} /></Card>;
  const f = facts;
  const range = (x: { from: string; to: string }) => (x.from === x.to ? fmt.date(x.from) : `${fmt.date(x.from)} – ${fmt.date(x.to)}`);
  const list: Fact[] = [];
  if (f.bestDay) list.push({ label: "Most in one day", value: `${fmt.num(f.bestDay.plays)} ${f.bestDay.plays === 1 ? "stream" : "streams"}`, detail: fmt.date(f.bestDay.key) });
  if (f.activeDays) list.push({ label: "Listened on", value: days(f.activeDays, fmt), detail: `${fmt.num(f.plays / f.activeDays, 1)} streams on each` });
  if (f.streak) list.push({ label: "Longest run", value: f.streak.days === 1 ? "1 day" : `${days(f.streak.days, fmt)} in a row`, detail: range(f.streak) });
  if (f.longestBreak) list.push({ label: "Longest break", value: days(f.longestBreak.days, fmt), detail: range(f.longestBreak) });
  list.push(...extra);
  if (f.skips.rate !== null) list.push({ label: "Skipped", value: fmt.pct(f.skips.rate), detail: "export plays only" });
  return (
    <Card title="Facts" className="chart-card" loading={loading}>
      {f.plays === 0 ? <Empty title="No plays in this period" /> : (
        <dl className="facts">
          {list.map((x) => <div key={x.label}><dt>{x.label}</dt><dd><b>{x.value}</b>{x.detail && <small>{x.detail}</small>}</dd></div>)}
        </dl>
      )}
      <Milestones m={f.milestones} />
    </Card>
  );
}

function Milestones({ m }: { m: ItemFacts["milestones"] }) {
  const fmt = useFmt();
  const last = m.reached[m.reached.length - 1];
  if (!m.next) return last ? <p className="milestone-l muted">Passed {fmt.num(last.count)} streams on {fmt.date(last.date)}</p> : null;
  return (
    <div className="milestone">
      <div className="milestone-h">
        <span>Next milestone</span>
        <span><b>{fmt.num(m.total)}</b> of {fmt.num(m.next.count)} streams</span>
      </div>
      <div className="milestone-b" role="progressbar" aria-label="Progress to the next milestone" aria-valuemin={0} aria-valuemax={m.next.count} aria-valuenow={m.total}><i style={{ width: `${(m.total / m.next.count) * 100}%` }} /></div>
      <p className="milestone-l muted">
        {m.next.expected ? `Around ${fmt.date(m.next.expected)} at your pace over the last 90 days` : `${fmt.num(m.next.remaining)} to go`}
        {last && ` · passed ${fmt.num(last.count)} on ${fmt.date(last.date)}`}
      </p>
    </div>
  );
}

/** Hour of day or weekday, one at a time. */
export function WhenCard({ facts, loading, by }: { facts: ItemFacts | undefined; loading: boolean; by: RankBy }) {
  const { settings } = useSettings();
  const fmt = useFmt();
  const [view, setView] = useState<"hour" | "day">("hour");
  const order = settings.weekStart === 0 ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0];
  return (
    <Card title="When you listen" className="chart-card" loading={loading}
      action={<Segmented size="sm" label="Show" value={view} onChange={setView} options={[{ value: "hour", label: "Hour" }, { value: "day", label: "Weekday" }]} />}>
      {!facts ? <Skeleton h={300} /> : facts.plays === 0 ? <Empty icon="clock" title="No plays in this period" />
        : view === "hour" ? <RadialClock data={facts.hours} by={by} size={260} />
        : <Bars height={320} valueLabel={(v) => fmt.compact(v)} data={order.map((w) => {
            const d = facts.weekdays[w]!;
            return { key: String(w), label: DOW[w]!.slice(0, 3), tipTitle: `${DOW[w]}s`, value: by === "plays" ? d.plays : d.ms / 60_000, plays: d.plays, ms: d.ms };
          })} />}
    </Card>
  );
}

/** Streams or minutes and rank for each calendar year. Hidden until there are two years to compare. */
export function YearsCard({ item, by, wide = false }: { item: ItemRef; by: RankBy; wide?: boolean }) {
  const { source } = useData();
  const fmt = useFmt();
  const q = useQuery(["itemYears", item], () => source.stats.itemYears(item));
  const rows = q.data ?? [];
  if (rows.length < 2) return null;
  const v = (r: (typeof rows)[number]) => (by === "plays" ? r.plays : r.ms / 60_000);
  const max = Math.max(1, ...rows.map(v));
  return (
    <Card title="Year by year" className={`chart-card ${wide ? "wide" : ""}`}>
      <table className="years">
        <thead className="sr-only"><tr><th>Year</th><th>Share of best year</th><th>{by === "plays" ? "Streams" : "Minutes"}</th><th>Rank</th></tr></thead>
        <tbody>
          {rows.slice().reverse().map((r) => {
            const rank = by === "plays" ? r.rank.plays : r.rank.minutes;
            return (
              <tr key={r.year}>
                <th scope="row" className="num">{r.year}</th>
                <td className="years-b"><i style={{ width: `${(v(r) / max) * 100}%` }} /></td>
                <td className="num years-v"><b>{fmt.num(v(r))}</b> <small>{by === "plays" ? "streams" : "min"}</small></td>
                <td className="num years-r" title={rank ? `Ranked ${fmt.num(rank)} of ${fmt.num(r.rank.of)} that year` : undefined}>{rank ? `#${fmt.num(rank)}` : "–"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="chart-note">All time. The last column is your rank for that year.</p>
    </Card>
  );
}

/** What tends to come straight after a track. */
export function PlayedNextCard({ data, loading, period }: { data: { next: { trackKey: string; name: string; artistName: string; imageSmall: string | null; times: number }[] } | undefined; loading: boolean; period: string }) {
  const fmt = useFmt();
  return (
    <Card title="Usually played next" className="chart-card" loading={loading}>
      {!data ? <Skeleton h={200} /> : data.next.length === 0 ? <Empty title="Nothing follows this one yet" /> : (
        <ul className="mini-list">
          {data.next.map((t) => (
            <li key={t.trackKey}>
              <a href={links.track(t.trackKey, period)}>
                <Art src={t.imageSmall} name={t.name} size={38} />
                <span className="rank-t"><span className="rank-name">{t.name}</span><span className="rank-sub">{t.artistName}</span></span>
                <span className="muted small num">{fmt.num(t.times)} {t.times === 1 ? "time" : "times"}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
