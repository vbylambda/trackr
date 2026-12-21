import { Art, RankMove } from "./ui";
import { href } from "../state/router";
import { useFmt } from "../lib/format";
import { useSettings } from "../state/settings";
import type { RankBy } from "../data/types";

export interface RankItem {
  id: string;
  name: string;
  sub?: string;
  image: string | null;
  round?: boolean;
  plays: number;
  ms: number;
  link: string;
  prevRank?: number | null;
  estimated?: boolean;
}

export function RankList({ items, by, offset = 0, compact = false, showMove = true, art = 44, maxValue, marks }: { items: RankItem[]; by: RankBy; offset?: number; compact?: boolean; showMove?: boolean; art?: number; maxValue?: number; marks?: Record<string, string> }) {
  const fmt = useFmt();
  const { settings } = useSettings();
  const top = items[0] ? (by === "plays" ? items[0].plays : items[0].ms) : 1;
  const max = Math.max(1, maxValue ?? top);
  return (
    <ol className={`rank ${compact ? "compact" : ""}`}>
      {items.map((it, i) => {
        const rank = offset + i + 1;
        const v = by === "plays" ? it.plays : it.ms;
        return (
          <li key={it.id}>
            <a href={it.link} className="rank-row" title={it.sub ? `${it.name} — ${it.sub}` : it.name}>
              {settings.showShareBars && <span className="rank-bar-wrap" aria-hidden="true"><span className="rank-bar" style={{ width: `${Math.max(1, (v / max) * 100)}%` }} /></span>}
              {marks?.[it.id] && <span className="rank-mark" style={{ background: marks[it.id] }} aria-hidden="true" />}
              <span className={`rank-n ${rank <= 3 ? "podium" : ""}`}>{rank}</span>
              <Art src={it.image} name={it.name} size={art} round={it.round} />
              <span className="rank-t">
                <span className="rank-name">{it.name}</span>
                {it.sub && <span className="rank-sub">{it.sub}</span>}
              </span>
              {showMove && settings.showRankChange && <RankMove rank={rank} prev={it.prevRank} />}
              <span className="rank-v">
                <span className={by === "plays" ? "pri" : "sec"}><b className="num">{fmt.num(it.plays)}</b><small>streams</small></span>
                <span className={by === "minutes" ? "pri" : "sec"}><b className="num">{fmt.num(it.ms / 60_000)}</b><small>min</small></span>
              </span>
            </a>
          </li>
        );
      })}
    </ol>
  );
}

export function RankGrid({ items, by, offset = 0 }: { items: RankItem[]; by: RankBy; offset?: number }) {
  const fmt = useFmt();
  return (
    <ol className="rgrid">
      {items.map((it, i) => (
        <li key={it.id}>
          <a href={it.link} title={it.name}>
            <div className="rgrid-art">
              <Art src={it.image} name={it.name} size="100%" round={it.round} />
              <span className="rgrid-n">{offset + i + 1}</span>
            </div>
            <b className="rgrid-name">{it.name}</b>
            <small>{it.sub ? `${it.sub} · ` : ""}{by === "plays" ? `${fmt.num(it.plays)} streams` : `${fmt.num(it.ms / 60_000)} min`}</small>
          </a>
        </li>
      ))}
    </ol>
  );
}

export function Podium({ items, by }: { items: RankItem[]; by: RankBy }) {
  const fmt = useFmt();
  const order = [items[1], items[0], items[2]].filter(Boolean);
  return (
    <div className="podium-row">
      {order.map((it) => {
        const rank = items.indexOf(it) + 1;
        return (
          <a key={it.id} href={it.link} className={`podium-i p${rank}`}>
            <Art src={it.image} name={it.name} size={rank === 1 ? 120 : 92} round={it.round} />
            <span className="podium-n">{rank}</span>
            <b>{it.name}</b>
            <small>{by === "plays" ? `${fmt.num(it.plays)} streams` : `${fmt.num(it.ms / 60_000)} min`}</small>
          </a>
        );
      })}
    </div>
  );
}

export const links = {
  artist: (name: string, p?: string) => href(["artist", name], { p }),
  track: (key: string, p?: string) => href(["track", key], { p }),
  album: (artist: string, album: string, p?: string) => href(["album", artist, album], { p }),
  playlist: (id: string, p?: string) => href(["playlist", id], { p }),
};
