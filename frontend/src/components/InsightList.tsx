import { href as routeHref } from "../state/router";
import { useEffect, useState, type ReactNode } from "react";
import { Art, Empty, SkeletonRows } from "./ui";
import { Icon } from "./Icon";
import { links } from "./RankList";
import { useSettings } from "../state/settings";
import type { Entity } from "../data/types";

export function entityLink(e: Entity, period?: string): string {
  if (e.kind === "artist") return links.artist(e.name, period);
  if (e.kind === "track") return links.track(e.key, period);
  return links.album(e.artistName ?? "", e.name, period);
}

export function entitySub(e: Entity): string | undefined {
  return e.kind === "artist" ? undefined : e.artistName ?? undefined;
}

/**
 * A ranked list that shows the user's chosen length (top 5 by default) and
 * expands in steps on request. Resets when its items change identity.
 */
export function ExpandableList<T>({ items, total, render, empty, step = 20, loading = false, resetKey }: {
  items: T[] | undefined;
  total?: number;
  render: (item: T, rank: number) => ReactNode;
  empty?: ReactNode;
  step?: number;
  loading?: boolean;
  resetKey?: string;
}) {
  const { settings } = useSettings();
  const base = settings.insightListLength;
  const [shown, setShown] = useState<number>(base);
  useEffect(() => setShown(base), [base, resetKey]);
  if (items === undefined) return <SkeletonRows n={base} art={36} />;
  if (!items.length) return <>{empty ?? <Empty title="Nothing qualifies in this period" />}</>;
  const visible = items.slice(0, shown);
  const more = items.length - shown;
  return (
    <div className={loading ? "is-dim" : ""}>
      <ol className="rank compact ins-list">
        {visible.map((it, i) => <li key={i}>{render(it, i + 1)}</li>)}
      </ol>
      {(more > 0 || shown > base) && (
        <div className="ins-more">
          {more > 0 && (
            <button className="link-btn" onClick={() => setShown((s) => s + step)}>
              <Icon name="down" size={13} /> Show {Math.min(step, more)} more
            </button>
          )}
          {shown > base && <button className="link-btn" onClick={() => setShown(base)}><Icon name="up" size={13} /> Show less</button>}
          <span className="muted small">{Math.min(shown, items.length)} of {total !== undefined && total > items.length ? `${total.toLocaleString()} (top ${items.length} listed)` : items.length}</span>
        </div>
      )}
    </div>
  );
}

/** One row: rank (left out for lists in date order), artwork, name/sub, a primary value and an optional secondary one. */
export function InsightRow({ rank, entity, title, sub, image, round, href, value, unit, value2, unit2, period }: {
  rank?: number;
  entity?: Entity | null;
  title?: ReactNode;
  sub?: ReactNode;
  image?: string | null;
  round?: boolean;
  href?: string;
  value: ReactNode;
  unit: string;
  value2?: ReactNode;
  unit2?: string;
  period?: string;
}) {
  const name = title ?? entity?.name ?? "";
  const link = href ?? (entity ? entityLink(entity, period) : undefined);
  const inner = (
    <>
      {rank !== undefined && <span className={`rank-n ${rank <= 3 ? "podium" : ""}`}>{rank}</span>}
      {(entity || image !== undefined) && <Art src={image !== undefined ? image : entity?.image} name={typeof name === "string" ? name : entity?.name ?? "?"} size={36} round={round ?? entity?.kind === "artist"} />}
      <span className="rank-t">
        <span className="rank-name">{name}</span>
        {(sub ?? (entity ? entitySub(entity) : undefined)) && <span className="rank-sub">{sub ?? entitySub(entity!)}</span>}
      </span>
      <span className="rank-v">
        {value2 !== undefined && <span className="sec"><b className="num">{value2}</b><small>{unit2}</small></span>}
        <span className="pri"><b className="num">{value}</b><small>{unit}</small></span>
      </span>
    </>
  );
  return link ? <a href={link} className="rank-row" title={typeof name === "string" ? name : undefined}>{inner}</a> : <div className="rank-row">{inner}</div>;
}

/** "Artists with 50+ streams in this period", with a link to change it. */
export function NotableNote({ kind, min }: { kind: "artist" | "track" | "album"; min: number }) {
  if (min <= 1) return null;
  return (
    <p className="chart-note">
      Only {kind}s with {min.toLocaleString()}+ streams in this period, so one-offs don't crowd the list. <a className="link-btn" href={routeHref(["settings", "insights"], { at: `notable${kind[0].toUpperCase()}${kind.slice(1)}` })}>Change</a>
    </p>
  );
}
