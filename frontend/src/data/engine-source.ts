import { StatsEngine } from "@core/stats/engine";
import type { DbAdapter } from "@core/db/adapter";
import { deletePlays, editPlay, editPlays, listEdits, revertEdit, revertEdits, undoEdits } from "@core/edits/edits";
import { clearKeptApart, keepApart, listMerges, mergeItems, searchMergeable, undoMerges, unmerge } from "@core/edits/merges";
import { findDuplicates } from "@core/edits/duplicates";
import type {
  AlbumDetail,
  ArtistDetail,
  EditsApi,
  ListPlaysOptions,
  PlayFilter,
  DateRange,
  EnrichmentStatus,
  Granularity,
  ItemRef,
  RankBy,
  SearchResult,
  StatsApi,
  StatsSettings,
  TrackDetail,
  WeekStart,
} from "./types";

/**
 * StatsApi over the real core StatsEngine. Almost everything passes straight
 * through; the only SQL here is the richer search (adds albums and artwork)
 * and a single-track count for the now-playing card.
 */
export class EngineStats implements StatsApi {
  readonly engine: StatsEngine;

  constructor(private readonly db: DbAdapter, settings: Partial<StatsSettings> = {}, engine?: StatsEngine) {
    this.engine = engine ?? new StatsEngine(db, settings);
    if (engine && Object.keys(settings).length) engine.updateSettings(settings);
  }

  get settings(): StatsSettings {
    return this.engine.settings;
  }

  setSettings(patch: Partial<StatsSettings>) {
    this.engine.updateSettings(patch);
  }

  totals(r: DateRange) { return this.engine.totals(r); }
  topTracks(r: DateRange, by: RankBy, limit: number, offset = 0) { return this.engine.topTracks(r, by, limit, offset); }
  topArtists(r: DateRange, by: RankBy, limit: number, offset = 0) { return this.engine.topArtists(r, by, limit, offset); }
  topAlbums(r: DateRange, by: RankBy, limit: number, offset = 0) { return this.engine.topAlbums(r, by, limit, offset); }
  listeningClock(r: DateRange) { return this.engine.listeningClock(r); }
  weekdayHourGrid(r: DateRange) { return this.engine.weekdayHourGrid(r); }
  timeline(r: DateRange, g: Granularity, weekStart: WeekStart) { return this.engine.timeline(r, g, { weekStart }); }
  monthOfYear(r: DateRange) { return this.engine.monthOfYear(r); }
  dayOfWeek(r: DateRange, weekStart: WeekStart) { return this.engine.dayOfWeek(r, { weekStart }); }
  periodSummary(r: DateRange) { return this.engine.periodSummary(r); }
  streaks(r: DateRange = {}) { return this.engine.streaks(r); }
  discoveryCounts(r: DateRange) { return this.engine.discoveryCounts(r); }
  skipRate(r: DateRange) { return this.engine.skipRate(r); }
  platformBreakdown(r: DateRange) { return this.engine.platformBreakdown(r); }
  shuffleShare(r: DateRange) { return this.engine.shuffleShare(r); }
  countryBreakdown(r: DateRange) { return this.engine.countryBreakdown(r); }
  mostSkipped(r: DateRange, minPlays: number, limit: number) { return this.engine.mostSkipped(r, minPlays, limit); }
  topPlaylists(r: DateRange, by: RankBy) { return this.engine.topPlaylists(r, by); }
  playlistDetail(id: string, r: DateRange) { return this.engine.playlistDetail(id, r); }
  playlistHistory(id: string, g: Granularity, r: DateRange, weekStart: WeekStart) { return this.engine.playlistHistory(id, g, r, { weekStart }); }
  contextBreakdown(r: DateRange) { return this.engine.contextBreakdown(r); }
  contextsSince() { return this.engine.contextsSince(); }
  podcasts(r: DateRange) { return this.engine.podcasts(r); }
  recentPlays(limit: number) { return this.engine.recentPlays(limit); }
  years() { return this.engine.years(); }
  artistHistory(name: string, g: Granularity, r: DateRange, weekStart: WeekStart) { return this.engine.artistHistory(name, g, r, { weekStart }); }
  trackHistory(key: string, g: Granularity, r: DateRange, weekStart: WeekStart) { return this.engine.trackHistory(key, g, r, { weekStart }); }
  albumHistory(artist: string, album: string, g: Granularity, r: DateRange, weekStart: WeekStart) { return this.engine.albumHistory(artist, album, g, r, { weekStart }); }
  async artistDetail(name: string, r: DateRange) { return (await this.engine.artistDetail(name, r)) as ArtistDetail; }
  async trackDetail(key: string, r: DateRange) { return (await this.engine.trackDetail(key, r)) as unknown as TrackDetail; }
  async albumDetail(artist: string, album: string, r: DateRange) { return (await this.engine.albumDetail(artist, album, r)) as AlbumDetail; }

  itemFacts(ref: ItemRef, r: DateRange) { return this.engine.itemFacts(ref, r); }
  itemYears(ref: ItemRef) { return this.engine.itemYears(ref); }
  playedNext(key: string, r: DateRange, limit: number) { return this.engine.playedNext(key, r, limit); }
  artistAlbums(name: string, r: DateRange, limit: number) { return this.engine.artistAlbums(name, r, limit); }

  insights() { return this.engine.insights(); }
  listPlays(opts: ListPlaysOptions) { return this.engine.listPlays(opts); }
  matchPlays(filter: PlayFilter, limit: number) { return this.engine.matchPlays(filter, limit); }

  async trackPlaysInRange(trackKey: string, range: DateRange): Promise<number> {
    return (await this.engine.trackDetail(trackKey, range)).plays ?? 0;
  }

  async enrichmentStatus(): Promise<EnrichmentStatus> {
    const s = await this.engine.enrichmentStatus();
    return { tracksTotal: s.tracks.total - s.tracks.notOnSpotify, tracksDone: s.tracks.withArtwork, artistsTotal: s.artists.total, artistsDone: s.artists.enriched, pausedUntil: s.pausedUntil, lastError: s.lastError };
  }

  async search(q: string): Promise<SearchResult> {
    const like = `%${q.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
    const tracks = await this.db.select<{ trackKey: string; name: string; artistName: string; imageSmall: string | null }>(
      `SELECT t.track_key AS trackKey, t.name, t.artist_name AS artistName, al.image_small AS imageSmall,
              (SELECT COUNT(*) FROM plays p WHERE p.track_key = t.track_key) AS n
         FROM tracks t LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE t.name LIKE ? ESCAPE '\\' OR t.artist_name LIKE ? ESCAPE '\\'
        ORDER BY (t.name LIKE ? ESCAPE '\\') DESC, n DESC LIMIT 8`,
      [like, like, like],
    );
    const artists = await this.db.select<{ name: string; imageSmall: string | null }>(
      `SELECT x.name, (SELECT a.image_small FROM artists a WHERE a.name = x.name COLLATE NOCASE ORDER BY a.image_small IS NULL LIMIT 1) AS imageSmall
         FROM (SELECT MIN(t.artist_name) AS name, COUNT(p.play_id) AS n
                 FROM tracks t LEFT JOIN plays p ON p.track_key = t.track_key
                WHERE t.artist_name LIKE ? ESCAPE '\\'
                GROUP BY lower(t.artist_name) ORDER BY n DESC LIMIT 5) x`,
      [like],
    );
    const albums = await this.db.select<{ name: string; artistName: string; imageSmall: string | null }>(
      `SELECT MIN(t.album_name) AS name, MIN(t.artist_name) AS artistName, MAX(al.image_small) AS imageSmall
         FROM tracks t LEFT JOIN albums al ON al.album_id = t.album_id
        WHERE t.album_name LIKE ? ESCAPE '\\'
        GROUP BY lower(t.artist_name), lower(t.album_name) LIMIT 5`,
      [like],
    );
    return { tracks, artists, albums };
  }
}

/**
 * EditsApi over core's edits module. `after` runs after every change (the
 * sources emit a change so screens re-query, and the desktop app pushes
 * edits to the sync server soon after).
 */
export function makeEditsApi(db: DbAdapter, timeZone: () => string, after: () => void, syncNote?: () => Promise<string | null>, syncs = false): EditsApi {
  const done = <T,>(p: Promise<T>) => p.then((v) => { after(); return v; });
  return {
    deletePlays: (ids) => done(deletePlays(db, ids, { timeZone: timeZone() })),
    editPlay: (id, patch) => done(editPlay(db, id, patch, { timeZone: timeZone() })),
    editPlays: (ids, patch) => done(editPlays(db, ids, patch, { timeZone: timeZone() })),
    undo: (token) => done(undoEdits(db, token, { timeZone: timeZone() })),
    list: () => listEdits(db),
    revert: (uid) => done(revertEdit(db, uid, { timeZone: timeZone() })),
    revertMany: (uids) => done(revertEdits(db, uids, { timeZone: timeZone() })),
    duplicates: (kinds) => findDuplicates(db, { kinds }),
    merge: (target, sources, reason) => done(mergeItems(db, target, sources, { reason })),
    keepApart: (items) => done(keepApart(db, items)),
    undoMerge: (token) => done(undoMerges(db, token)),
    merges: () => listMerges(db),
    unmerge: (uid) => done(unmerge(db, uid)),
    clearKeptApart: () => done(clearKeptApart(db)),
    searchMergeable: (kind, q, artistName) => searchMergeable(db, kind, q, { artistName }),
    syncNote,
    syncs,
  };
}
