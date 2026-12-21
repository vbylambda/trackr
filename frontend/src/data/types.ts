import type {
  Bucket,
  DateRange,
  Granularity,
  RankBy,
  Streaks,
  StatsSettings,
  TopAlbum,
  TopArtist,
  TopTrack,
  Totals,
} from "@core/stats/engine";
import type { PlayRow } from "@core/stats/engine";
import type { ContextShare, PlaylistDetail, PodcastStats, TopPlaylist } from "@core/stats/extras";
import type { Insights, Entity, EntityKind } from "@core/stats/insights";
import type { ItemAlbum, ItemFacts, ItemRef, ItemYear, NextTrack } from "@core/stats/items";
import type { BulkEditResult, BulkPatch, EditListItem, PlayPatch, UndoToken } from "@core/edits/edits";
import type { MergeCandidate, MergeKind, MergeListItem, MergeRef, MergeUndoToken } from "@core/edits/merges";
import type { DuplicateItem, DuplicateReport, DuplicateSuggestion } from "@core/edits/duplicates";

export type { PlayRow, Insights, Entity, EntityKind, EditListItem, PlayPatch, UndoToken, BulkPatch, BulkEditResult };
export type { MergeCandidate, MergeKind, MergeListItem, MergeRef, MergeUndoToken, DuplicateItem, DuplicateReport, DuplicateSuggestion };

export type { ContextShare, PlaylistDetail, PodcastStats, TopPlaylist };

export interface PlayFilter {
  range?: DateRange;
  q?: string;
  trackKey?: string;
  artistName?: string;
  /** "export" or "api" (live sync). */
  source?: string;
  /** Only plays shorter than this (ms). */
  maxMs?: number;
  /** Only plays edited by hand. */
  edited?: boolean;
}

export interface ListPlaysOptions extends PlayFilter {
  beforeTs?: number;
  beforeId?: number;
  limit?: number;
}

/** Manual stream editing (stats.db only; synced to other devices through the server when connected). */
export interface EditsApi {
  deletePlays(playIds: number[]): Promise<UndoToken & { deleted: number }>;
  editPlay(playId: number, patch: PlayPatch): Promise<UndoToken | null>;
  /** One change to many plays (up to MAX_BULK), one undo token. */
  editPlays(playIds: number[], patch: BulkPatch): Promise<BulkEditResult>;
  undo(token: UndoToken): Promise<void>;
  list(): Promise<EditListItem[]>;
  revert(uid: string): Promise<void>;
  /** Restores many edits/deletions at once. */
  revertMany(uids: string[]): Promise<void>;
  /** Shown when edits can't reach other devices yet (e.g. the server needs redeploying). */
  syncNote?(): Promise<string | null>;
  /** True when changes are sent to a sync server (cloud mode); drives the "not synced yet" hint. */
  syncs?: boolean;

  // Merging duplicates (tracks, albums, artists). Synced like stream edits.
  /** Suggested duplicates; "likely" ones can be merged in one tap, "check" ones are versions that may be deliberate. */
  duplicates(kinds?: MergeKind[]): Promise<DuplicateReport>;
  /** Makes `sources` count as `target` everywhere, including future plays. */
  merge(target: MergeRef, sources: MergeRef[], reason?: "manual" | "suggested"): Promise<MergeUndoToken & { merged: number }>;
  /** "Not duplicates": stops suggesting these together. */
  keepApart(items: MergeRef[]): Promise<MergeUndoToken>;
  undoMerge(token: MergeUndoToken): Promise<void>;
  merges(): Promise<{ items: MergeListItem[]; keptApart: number }>;
  unmerge(uid: string): Promise<void>;
  clearKeptApart(): Promise<number>;
  /** Library search for picking items to merge by hand. */
  searchMergeable(kind: MergeKind, q: string, artistName?: string): Promise<MergeCandidate[]>;
}

export type { Bucket, DateRange, Granularity, RankBy, Streaks, StatsSettings, TopAlbum, TopArtist, TopTrack, Totals };

export type { ItemAlbum, ItemFacts, ItemRef, ItemYear, NextTrack };

export type WeekStart = 0 | 1;

export interface NowPlaying {
  state: "playing" | "paused" | "idle" | "signed-out" | "offline";
  trackKey: string | null;
  name: string | null;
  artistName: string | null;
  albumName: string | null;
  imageUrl: string | null;
  progressMs: number | null;
  durationMs: number | null;
  /** Epoch ms when progressMs was read; the UI extrapolates from it while playing. */
  fetchedAt: number;
}

export interface NowPlayingSource {
  subscribe(cb: (np: NowPlaying) => void): () => void;
}

export interface RecentPlay {
  ts: number;
  msPlayed: number;
  estimated: number;
  source: string;
  trackKey: string;
  name: string;
  artistName: string;
  imageSmall: string | null;
}

export interface ArtistDetail {
  name: string;
  artistId: string | null;
  imageUrl: string | null;
  genres: string[];
  plays: number;
  ms: number;
  tracks: number;
  /** The part of `plays` and `ms` from tracks where this artist is only featured. */
  featuredPlays: number;
  featuredMs: number;
  firstTs: number | null;
  lastTs: number | null;
  /** featured: 1 when the artist is only featured on the track. */
  topTracks: (TopTrack & { featured: number })[];
}

export interface TrackDetail {
  trackKey: string;
  name: string;
  artistName: string;
  albumName: string | null;
  durationMs: number | null;
  imageUrl: string | null;
  releaseDate: string | null;
  plays: number;
  ms: number;
  firstTs: number | null;
  lastTs: number | null;
  skipRate: number | null;
}

export interface AlbumDetail {
  name: string;
  artistName: string;
  albumId: string | null;
  imageUrl: string | null;
  plays: number;
  ms: number;
  tracks: number;
  firstTs: number | null;
  lastTs: number | null;
  topTracks: TopTrack[];
}

export interface SearchResult {
  tracks: { trackKey: string; name: string; artistName: string; imageSmall?: string | null }[];
  artists: { name: string; imageSmall?: string | null }[];
  albums: { name: string; artistName: string; imageSmall?: string | null }[];
}

export interface EnrichmentStatus {
  tracksTotal: number;
  tracksDone: number;
  artistsTotal: number;
  artistsDone: number;
  /** Spotify asked for a wait until then (ms since epoch). */
  pausedUntil?: number | null;
  /** Why lookups last stopped, when not a rate limit (offline, signed out). */
  lastError?: string | null;
}

export interface SyncGap {
  from: number;
  to: number;
  at: number;
}

/**
 * Everything the screens read. Implemented over the real StatsEngine (see
 * engine-source.ts) for both the browser demo and the Tauri app.
 */
export interface StatsApi {
  totals(range: DateRange): Promise<Totals>;
  topTracks(range: DateRange, by: RankBy, limit: number, offset?: number): Promise<TopTrack[]>;
  topArtists(range: DateRange, by: RankBy, limit: number, offset?: number): Promise<TopArtist[]>;
  topAlbums(range: DateRange, by: RankBy, limit: number, offset?: number): Promise<TopAlbum[]>;
  listeningClock(range: DateRange): Promise<{ hour: number; plays: number; ms: number }[]>;
  weekdayHourGrid(range: DateRange): Promise<{ weekday: number; hour: number; plays: number; ms: number }[]>;
  timeline(range: DateRange, granularity: Granularity, weekStart: WeekStart): Promise<Bucket[]>;
  monthOfYear(range: DateRange): Promise<{ month: number; plays: number; ms: number }[]>;
  dayOfWeek(range: DateRange, weekStart: WeekStart): Promise<{ weekday: number; plays: number; ms: number; occurrences: number; avgPlays: number; avgMs: number }[]>;
  periodSummary(range: DateRange): Promise<Totals & { calendarDays: number; from: string | null; to: string | null; avgPlaysPerDay: number; avgMsPerDay: number; avgPlaysPerActiveDay: number; avgMsPerActiveDay: number }>;
  streaks(range?: DateRange): Promise<Streaks>;
  discoveryCounts(range: DateRange): Promise<{ tracks: number; artists: number }>;
  skipRate(range: DateRange): Promise<{ plays: number; skips: number; rate: number | null }>;
  platformBreakdown(range: DateRange): Promise<{ platform: string; plays: number; ms: number }[]>;
  shuffleShare(range: DateRange): Promise<number | null>;
  /** By country Spotify saw the connection from (exports only). */
  countryBreakdown(range: DateRange): Promise<{ country: string; plays: number; ms: number }[]>;
  /** Highest share of starts skipped, for tracks started at least `minPlays` times (exports only). */
  mostSkipped(range: DateRange, minPlays: number, limit: number): Promise<{ trackKey: string; name: string; artistName: string; imageSmall: string | null; plays: number; skips: number; rate: number }[]>;
  /** Every playlist plays were started from (live plays only), Liked Songs included. */
  topPlaylists(range: DateRange, by: RankBy): Promise<TopPlaylist[]>;
  playlistDetail(id: string, range: DateRange): Promise<PlaylistDetail>;
  playlistHistory(id: string, granularity: Granularity, range: DateRange, weekStart: WeekStart): Promise<Bucket[]>;
  contextBreakdown(range: DateRange): Promise<ContextShare[]>;
  /** When Trackr first knew where a play was started from (UTC ms); null if never. */
  contextsSince(): Promise<number | null>;
  /** Podcast listening (exports only; never part of music totals). */
  podcasts(range: DateRange): Promise<PodcastStats>;
  recentPlays(limit: number): Promise<RecentPlay[]>;
  search(q: string): Promise<SearchResult>;
  years(): Promise<number[]>;
  artistDetail(name: string, range: DateRange): Promise<ArtistDetail>;
  artistHistory(name: string, g: Granularity, range: DateRange, weekStart: WeekStart): Promise<Bucket[]>;
  trackDetail(trackKey: string, range: DateRange): Promise<TrackDetail>;
  trackHistory(trackKey: string, g: Granularity, range: DateRange, weekStart: WeekStart): Promise<Bucket[]>;
  albumDetail(artistName: string, albumName: string, range: DateRange): Promise<AlbumDetail>;
  albumHistory(artistName: string, albumName: string, g: Granularity, range: DateRange, weekStart: WeekStart): Promise<Bucket[]>;
  /** Rank, share, best day, streaks, listening times, skips and milestones of one item. */
  itemFacts(ref: ItemRef, range: DateRange): Promise<ItemFacts>;
  /** Streams, minutes and rank per calendar year, always over all time. */
  itemYears(ref: ItemRef): Promise<ItemYear[]>;
  /** Tracks most often played straight after this one. */
  playedNext(trackKey: string, range: DateRange, limit: number): Promise<{ repeats: number; next: NextTrack[] }>;
  artistAlbums(name: string, range: DateRange, limit: number): Promise<ItemAlbum[]>;
  /** Gaps, streaks, sessions, monthly rankings and chart series (one in-memory pass per data change). */
  insights(): Promise<Insights>;
  /** Raw plays for the stream editor, newest first. */
  listPlays(opts: ListPlaysOptions): Promise<PlayRow[]>;
  /** Every play matching the filters (ids newest first, up to `limit`) and the true total, for "select all matching". */
  matchPlays(filter: PlayFilter, limit: number): Promise<{ ids: number[]; total: number }>;
  /** Plays of one track in a range; used for "played N times this month" on now playing. */
  trackPlaysInRange(trackKey: string, range: DateRange): Promise<number>;
}

export interface DataSource {
  readonly kind: "demo" | "tauri" | "web";
  /** Shown in Settings → App, e.g. "Demo library (synthetic)". */
  readonly label: string;
  stats: StatsApi;
  getStatsSettings(): StatsSettings;
  setStatsSettings(patch: Partial<StatsSettings>): void;
  /** Fires after an import, sync, simulated play or settings change; screens re-query. */
  onChange(cb: () => void): () => void;
  nowPlaying?: NowPlayingSource;
  hasData(): Promise<boolean>;
  importExport?(): Promise<string | null>;
  syncGaps?(): Promise<SyncGap[]>;
  enrichmentStatus?(): Promise<EnrichmentStatus>;
  spotify?: {
    isConnected(): Promise<boolean>;
    connect(): Promise<void>;
    disconnect?(): Promise<void>;
    syncNow(): Promise<string>;
  };
  /** The always-on sync server (desktop app only for now). */
  cloud?: {
    info(): Promise<CloudInfo>;
    /** Checks the URL and token, saves them, and restarts in cloud mode (the window reloads). */
    connect(url: string, apiToken: string): Promise<void>;
    disconnect(): Promise<void>;
    /** Opens Spotify's sign-in page; Spotify redirects back to the server, not to this app. */
    connectSpotify(): Promise<void>;
    /** A one-time code (10 minutes) another device trades for its own token. */
    createPairingCode?(): Promise<{ code: string; expires_at: number }>;
    devices?(): Promise<{ devices: PairedDevice[]; migrated: boolean; me?: string }>;
    revokeDevice?(id: string): Promise<unknown>;
    /** Settings shared through the server (see state/settings-sync.ts). Rejects when not connected. */
    settings?: {
      get(): Promise<SharedSetting[]>;
      put(items: SharedSetting[]): Promise<SharedSetting[]>;
    };
  };
  /** Edit and delete streams. */
  edits?: EditsApi;
  /** Demo only: append a play now, to show live updates. */
  simulatePlay?(): Promise<void>;
  /** Desktop only: signed updates from GitHub Releases. */
  updates?: {
    current(): Promise<string>;
    /** The newer version on offer, or null when this one is the latest. */
    check(): Promise<{ version: string; notes: string | null; date: string | null } | null>;
    /** Downloads and installs, then Trackr restarts. */
    install(onProgress?: (done: number, total: number | null) => void): Promise<void>;
  };
  /** Desktop only: Windows start-up and the tray. */
  system?: {
    autostart: { get(): Promise<boolean>; set(on: boolean): Promise<void> };
    setCloseToTray(on: boolean): Promise<void>;
  };
  /** Desktop only: automatic and manual backups in the app's data folder. */
  backups?: {
    list(): Promise<{ path: string; bytes: number; modifiedMs: number }[]>;
    create(): Promise<void>;
    /** Restores a backup (the current library is backed up first), then reloads. */
    restore(path: string): Promise<void>;
  };
  /** Web app only: this browser's copy of the library. */
  device?: {
    info(): Promise<{ dbBytes: number; usage: number | null; quota: number | null; persisted: boolean | null; schemaVersion: number; sqlite: string; lastPullAt: number | null }>;
    download(): Promise<void>;
    /** Replaces this browser's library with a downloaded database or a desktop backup, then reloads. */
    restore(file: File): Promise<void>;
    /** Deletes this browser's copy (the server keeps everything) and forgets the server. */
    erase(): Promise<void>;
  };
}

/** One setting as the sync server stores it: value is JSON text. */
export interface SharedSetting {
  key: string;
  value: string;
  updated_at: number;
}

export interface PairedDevice {
  id: string;
  name: string;
  created_at: number;
  last_seen_at: number;
  revoked_at: number | null;
}

/** Where the web app lives; pairing QR codes open it. */
export const WEB_APP_URL = "https://vbylambda.github.io/trackr/";

/** What Settings → Sync and devices shows. */
export interface CloudInfo {
  connected: boolean;
  url: string | null;
  /** Set when connected but the server could not be reached or rejected the token. */
  error?: string;
  signedIn?: boolean;
  /** Spotify expires the server's sign-in 6 months after it was made. */
  reauthBy?: number | null;
  authError?: string | null;
  lastPollAt?: number | null;
  lastPollError?: string | null;
  lastSuccessAt?: number | null;
  pollEveryMinutes?: number;
  playsOnServer?: number;
}
