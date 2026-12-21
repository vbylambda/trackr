import { useEffect, useMemo } from "react";
import { useRoute, recallPeriod, rememberPeriod } from "../state/router";
import { useSettings } from "../state/settings";
import { useQuery, useData } from "../state/data";
import { previousRange, rangeFor, todayIn } from "../lib/period";
import type { DateRange, RankBy } from "../data/types";

/** Shown when Spotify doesn't give a playlist's name. */
export const UNNAMED_PLAYLIST = "Unnamed playlist";

export function usePeriod(tab: string, fallback = "4w") {
  const route = useRoute();
  const { settings } = useSettings();
  const period = route.query.get("p") ?? recallPeriod(tab) ?? fallback;
  const by = ((route.query.get("by") as RankBy | null) ?? settings.defaultRank) as RankBy;
  const today = todayIn(settings.timeZone);
  useEffect(() => rememberPeriod(tab, period), [tab, period]);
  const range = useMemo(() => rangeFor(period, today), [period, today]);
  const prev = useMemo(() => previousRange(period, today), [period, today]);
  return { period, by, today, range, prev };
}

/** Map of id → rank in the previous equal period (for rank-change arrows). */
export function usePrevRanks(kind: "tracks" | "artists" | "albums", prev: DateRange | null, by: RankBy, depth: number, enabled = true) {
  const { source } = useData();
  const q = useQuery(["prevRanks", kind, prev, by, depth], async () => {
    if (!prev) return null;
    const m = new Map<string, number>();
    if (kind === "tracks") (await source.stats.topTracks(prev, by, depth)).forEach((t, i) => m.set(t.trackKey, i + 1));
    if (kind === "artists") (await source.stats.topArtists(prev, by, depth)).forEach((t, i) => m.set(t.name.toLowerCase(), i + 1));
    if (kind === "albums") (await source.stats.topAlbums(prev, by, depth)).forEach((t, i) => m.set(`${t.artistName}|${t.name}`.toLowerCase(), i + 1));
    return m;
  }, enabled && !!prev);
  return (id: string): number | null | undefined => {
    if (!prev || !q.data) return undefined;
    return q.data.get(id.toLowerCase()) ?? null;
  };
}
