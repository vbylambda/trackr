import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icon";
import { Art } from "./ui";
import { useData, useQuery } from "../state/data";
import { albumId } from "../pages/compare-ids";
import type { DateRange, RankBy } from "../data/types";

export type ItemKind = "artists" | "tracks" | "albums";
export interface PickedItem { id: string; name: string; sub: string; image: string | null }
const ONE: Record<ItemKind, string> = { artists: "an artist", tracks: "a track", albums: "an album" };

/** The most played items of a kind; what the picker offers before you type. */
export function useTopItems(kind: ItemKind, range: DateRange, by: RankBy, n: number, enabled = true) {
  const { source } = useData();
  return useQuery(["topItems", kind, range, by, n], async (): Promise<PickedItem[]> => {
    if (kind === "artists") return (await source.stats.topArtists(range, by, n)).map((a) => ({ id: a.name, name: a.name, sub: "", image: a.imageSmall }));
    if (kind === "tracks") return (await source.stats.topTracks(range, by, n)).map((t) => ({ id: t.trackKey, name: t.name, sub: t.artistName, image: t.imageSmall }));
    return (await source.stats.topAlbums(range, by, n)).map((a) => ({ id: albumId(a.artistName, a.name), name: a.name, sub: a.artistName, image: a.imageSmall }));
  }, enabled);
}

/** Search for one artist, track or album. Same look and keys as the main search. */
export function ItemPicker({ kind, range, by, exclude, onPick, onClose }: { kind: ItemKind; range: DateRange; by: RankBy; exclude: string | null; onPick: (id: string) => void; onClose: () => void }) {
  const { source } = useData();
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const term = q.trim();
  const top = useTopItems(kind, range, by, 9);
  const found = useQuery(["pick", kind, term], async (): Promise<PickedItem[]> => {
    const r = await source.stats.search(term);
    if (kind === "artists") return r.artists.map((a) => ({ id: a.name, name: a.name, sub: "", image: a.imageSmall ?? null }));
    if (kind === "tracks") return r.tracks.map((t) => ({ id: t.trackKey, name: t.name, sub: t.artistName, image: t.imageSmall ?? null }));
    return r.albums.map((a) => ({ id: albumId(a.artistName, a.name), name: a.name, sub: a.artistName, image: a.imageSmall ?? null }));
  }, term.length >= 2);
  const searching = term.length >= 2;
  const items = ((searching ? found.data : top.data) ?? []).filter((x) => x.id !== exclude);
  useEffect(() => { input.current?.focus(); }, []);
  const pick = (i: number) => { const it = items[i]; if (it) onPick(it.id); };
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="palette glass-pop" role="dialog" aria-modal="true" aria-label={`Choose ${ONE[kind]}`} onClick={(e) => e.stopPropagation()}>
        <div className="palette-in">
          <Icon name="search" size={18} />
          <input ref={input} value={q} placeholder={`Search ${kind}`} aria-label={`Search ${kind}`} onChange={(e) => { setQ(e.target.value); setIdx(0); }}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(items.length - 1, i + 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)); }
              if (e.key === "Enter") pick(idx);
            }} />
          <button className="link-btn" onClick={onClose}>Close</button>
        </div>
        {!searching && items.length > 0 && <div className="pick-h">Your top {kind}</div>}
        <ul className="palette-list">
          {items.map((it, i) => (
            <li key={it.id}>
              <button className={i === idx ? "on" : ""} onMouseEnter={() => setIdx(i)} onClick={() => pick(i)}>
                <Art src={it.image} name={it.name} size={34} round={kind === "artists"} />
                <span className="pl-t"><b>{it.name}</b>{it.sub && <small>{it.sub}</small>}</span>
              </button>
            </li>
          ))}
          {searching && found.data && !found.loading && items.length === 0 && <li className="palette-none">No {kind} match “{term}”</li>}
        </ul>
      </div>
    </div>
  );
}
