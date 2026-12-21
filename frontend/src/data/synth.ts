/**
 * Synthetic listening history for the demo. It produces rows in the exact
 * shape of Spotify's Extended Streaming History export, so the demo runs the
 * real importer and the real stats engine. All names are invented.
 */
import type { ExtendedHistoryRow } from "@core/importer/export-importer";

export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const A1 = ["Velvet", "Hollow", "Neon", "Paper", "Silver", "Quiet", "Golden", "Static", "Lunar", "Crimson", "Glass", "Echo", "Wild", "Midnight", "Coral", "Ivory", "Saint", "Burning", "Lazy", "Electric", "Faded", "Northern", "Tidal", "Violet", "Ember"];
const A2 = ["Harbor", "Pines", "Arcade", "Lanterns", "Coast", "Machines", "Season", "Hearts", "Avenue", "Satellites", "Rivers", "Club", "Garden", "Tapes", "Parade", "Fever", "Motel", "Ghosts", "Weather", "Atlas", "Choir", "Signals", "Orchard", "District", "Youth"];
const SOLO = ["Mara Vale", "Jonah Reyes", "Ilse Okafor", "Theo Lindqvist", "Noor", "Callum Rhee", "Sasha Moreau", "Ezra Kade", "Lena Aster", "Remy Solace", "Isla Navarro", "Kai Bellamy", "Odessa", "Felix Hart", "June Okoro"];
const W = ["Light", "Summer", "Run", "Stay", "Gold", "Blue", "Fire", "Home", "Waves", "Ocean", "Tonight", "Lost", "City", "Dreams", "Glow", "Wire", "Heavy", "Slow", "Fever", "Dawn", "Mirror", "Sugar", "Thunder", "Paper", "Velvet", "Static", "Honey", "Satellite", "Ritual", "Distance", "Bloom", "Echoes", "Halo", "Shiver", "Signal", "Tides", "Orbit", "Cinnamon", "Neon", "Avalanche"];
const PRE = ["", "", "", "The ", "", "Little ", "", "Another ", "", "Every "];
const GENRES = ["indie pop", "alt rock", "dream pop", "synthwave", "neo soul", "uk garage", "art pop", "shoegaze", "electropop", "folk", "hip hop", "house", "post-punk", "r&b", "ambient", "math rock"];

export interface SynthTrack {
  uri: string;
  name: string;
  artist: string;
  album: string;
  albumIdx: number;
  durationMs: number;
  weight: number;
}
export interface SynthArtist {
  name: string;
  genres: string[];
  hue: number;
  albums: { name: string; tracks: SynthTrack[]; hue: number; style: number }[];
  base: number;
  peak: number; // 0..1 position of popularity peak in the history
  width: number;
  steady: boolean;
}

function title(r: () => number): string {
  const pick = (a: string[]) => a[Math.floor(r() * a.length)];
  const n = r();
  if (n < 0.45) return pick(PRE) + pick(W);
  if (n < 0.8) return `${pick(W)} ${pick(W)}`;
  if (n < 0.92) return `${pick(W)} in the ${pick(W)}`;
  return `${pick(W)} (${pick(["Reprise", "Acoustic", "Live", "Interlude", "Demo"])})`;
}

export function buildLibrary(seed = 7): SynthArtist[] {
  const r = rng(seed);
  const used = new Set<string>();
  const artists: SynthArtist[] = [];
  let trackN = 0;
  for (let i = 0; i < 46; i++) {
    let name = "";
    do {
      name = r() < 0.35 ? SOLO[Math.floor(r() * SOLO.length)] : `${r() < 0.3 ? "The " : ""}${A1[Math.floor(r() * A1.length)]} ${A2[Math.floor(r() * A2.length)]}`;
    } while (used.has(name));
    used.add(name);
    const nAlbums = 1 + Math.floor(r() * 3.4);
    const hue = Math.floor(r() * 360);
    const albums = [];
    for (let a = 0; a < nAlbums; a++) {
      const album = a === 0 && r() < 0.3 ? name : title(r);
      const nTracks = 5 + Math.floor(r() * 9);
      const tracks: SynthTrack[] = [];
      for (let t = 0; t < nTracks; t++) {
        trackN++;
        tracks.push({
          uri: `spotify:track:demo${String(trackN).padStart(18, "0")}`,
          name: title(r),
          artist: name,
          album,
          albumIdx: a,
          durationMs: Math.round((140 + r() * 180) * 1000),
          // Zipf-ish: a few songs per album are the hits.
          weight: 1 / Math.pow(1 + Math.floor(r() * nTracks), 1.15),
        });
      }
      albums.push({ name: album, tracks, hue: (hue + a * 47 + Math.floor(r() * 30)) % 360, style: Math.floor(r() * 4) });
    }
    artists.push({
      name,
      genres: [GENRES[Math.floor(r() * GENRES.length)], GENRES[Math.floor(r() * GENRES.length)]].filter((g, k, arr) => arr.indexOf(g) === k),
      hue,
      albums,
      base: Math.pow(r(), 2.2) * 10 + 0.15,
      peak: r() * 1.15,
      width: 0.06 + r() * 0.3,
      steady: r() < 0.18,
    });
  }
  return artists;
}

// Relative chance of listening at each local hour.
const HOUR = [0.25, 0.12, 0.05, 0.02, 0.02, 0.05, 0.25, 0.9, 1.3, 1.0, 0.85, 0.8, 1.1, 1.0, 0.85, 0.9, 1.05, 1.4, 1.5, 1.3, 1.35, 1.45, 1.2, 0.6];
const PLATFORMS: [string, number][] = [
  ["windows", 0.38],
  ["iOS 18.2 (iPhone16,1)", 0.4],
  ["web_player windows 11;chrome 131", 0.08],
  ["Partner sonos_s38", 0.08],
  ["Android-tablet OS 14 API 34 (samsung, SM-X710)", 0.06],
];

/**
 * Generates `days` days of plays ending at `endMs`. Returns export rows,
 * newest last, roughly 30–60 plays on a listening day.
 */
export function generateHistory(lib: SynthArtist[], endMs: number, days: number, seed = 11): ExtendedHistoryRow[] {
  const r = rng(seed);
  const rows: ExtendedHistoryRow[] = [];
  const startMs = endMs - days * 86_400_000;
  const hourCdf = cdf(HOUR);
  const platCdf = cdf(PLATFORMS.map((p) => p[1]));
  let mood = 1;
  for (let d = 0; d < days; d++) {
    const dayStart = startMs + d * 86_400_000;
    const pos = d / days;
    // Day-level volume: weekly shape, slow seasonal drift, occasional days off.
    const dow = new Date(dayStart).getUTCDay();
    mood = mood * 0.85 + (0.6 + r() * 0.8) * 0.15;
    if (r() < 0.07) continue;
    const season = 1 + 0.25 * Math.sin(pos * Math.PI * 2 * (days / 365) + 1.3);
    const trend = 0.75 + pos * 0.5;
    const weekShape = dow === 0 ? 0.8 : dow === 6 ? 1.15 : dow === 5 ? 1.2 : 1;
    const n = Math.max(1, Math.round((22 + r() * 30) * season * trend * weekShape * mood));
    // Artist weights for this point in time.
    const weights = lib.map((a) => (a.steady ? a.base * 0.7 : a.base * Math.exp(-Math.pow((pos - a.peak) / a.width, 2))) + 0.02);
    const aCdf = cdf(weights);
    const times: number[] = [];
    for (let k = 0; k < n; k++) {
      const h = pickIdx(hourCdf, r());
      times.push(dayStart + h * 3_600_000 + Math.floor(r() * 3_600_000));
    }
    times.sort((x, y) => x - y);
    // Listen in short sessions on one artist, like real listening.
    let artist = lib[pickIdx(aCdf, r())];
    let shuffle = r() < 0.4;
    const platform = PLATFORMS[pickIdx(platCdf, r())][0];
    for (const t of times) {
      if (t > endMs) break;
      if (r() < 0.35) artist = lib[pickIdx(aCdf, r())];
      if (r() < 0.1) shuffle = !shuffle;
      const tracks = artist.albums.flatMap((a) => a.tracks);
      const tr = tracks[pickIdx(cdf(tracks.map((x) => x.weight)), r())];
      const roll = r();
      const skipped = roll < 0.13;
      const partial = !skipped && roll < 0.2;
      const ms = skipped ? Math.floor(2_000 + r() * 30_000) : partial ? Math.floor(tr.durationMs * (0.3 + r() * 0.6)) : tr.durationMs;
      rows.push({
        ts: new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z"),
        platform,
        ms_played: ms,
        conn_country: r() < 0.94 ? "GB" : r() < 0.5 ? "FR" : "ES",
        master_metadata_track_name: tr.name,
        master_metadata_album_artist_name: tr.artist,
        master_metadata_album_album_name: tr.album,
        spotify_track_uri: tr.uri,
        reason_start: skipped || r() < 0.8 ? "trackdone" : "clickrow",
        reason_end: skipped ? "fwdbtn" : partial ? "endplay" : "trackdone",
        shuffle,
        skipped: skipped ? true : null,
        offline: false,
        incognito_mode: r() < 0.01,
      });
    }
  }
  return rows;
}

function cdf(w: number[]): number[] {
  const out: number[] = [];
  let s = 0;
  for (const x of w) out.push((s += x));
  return out.map((x) => x / s);
}
function pickIdx(c: number[], x: number): number {
  let lo = 0;
  let hi = c.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (c[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Abstract generated cover art as an SVG data URI (stands in for real artwork). */
export function coverArt(hue: number, style: number, seed: number, size = 300): string {
  const r = rng(seed);
  const h2 = (hue + 40 + r() * 80) % 360;
  const bg = `hsl(${hue} 45% ${18 + r() * 14}%)`;
  const fg = `hsl(${h2} 70% ${55 + r() * 15}%)`;
  const fg2 = `hsl(${(hue + 180) % 360} 60% ${65 + r() * 15}%)`;
  let shapes = "";
  const S = size;
  if (style === 0) {
    for (let i = 0; i < 5; i++) shapes += `<circle cx="${S / 2}" cy="${S / 2}" r="${S * (0.45 - i * 0.08)}" fill="none" stroke="${i % 2 ? fg : fg2}" stroke-width="${S * 0.025}" opacity="${0.9 - i * 0.12}"/>`;
  } else if (style === 1) {
    for (let i = 0; i < 7; i++) shapes += `<rect x="0" y="${(i * S) / 7}" width="${S * (0.3 + r() * 0.7)}" height="${S / 14}" fill="${i % 2 ? fg : fg2}" opacity="0.85"/>`;
  } else if (style === 2) {
    shapes = `<circle cx="${S * (0.3 + r() * 0.4)}" cy="${S * (0.3 + r() * 0.3)}" r="${S * 0.22}" fill="${fg}"/><path d="M0 ${S * 0.75} Q ${S * 0.5} ${S * (0.5 + r() * 0.2)} ${S} ${S * 0.7} V ${S} H 0 Z" fill="${fg2}" opacity="0.8"/>`;
  } else {
    for (let i = 0; i < 9; i++) shapes += `<rect x="${(i % 3) * (S / 3) + S * 0.04}" y="${Math.floor(i / 3) * (S / 3) + S * 0.04}" width="${S / 3 - S * 0.08}" height="${S / 3 - S * 0.08}" rx="${S * 0.03}" fill="${r() < 0.5 ? fg : fg2}" opacity="${0.3 + r() * 0.7}"/>`;
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${bg}"/><stop offset="1" stop-color="hsl(${hue} 40% 8%)"/></linearGradient></defs><rect width="${S}" height="${S}" fill="url(#g)"/>${shapes}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** Soft portrait-like gradient for artist images. */
export function artistArt(hue: number, seed: number): string {
  const r = rng(seed);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><defs><radialGradient id="a" cx="${0.3 + r() * 0.4}" cy="0.35" r="0.9"><stop offset="0" stop-color="hsl(${hue} 60% 62%)"/><stop offset="0.55" stop-color="hsl(${(hue + 30) % 360} 45% 30%)"/><stop offset="1" stop-color="hsl(${(hue + 60) % 360} 40% 10%)"/></radialGradient></defs><rect width="200" height="200" fill="url(#a)"/><circle cx="100" cy="86" r="34" fill="hsl(${hue} 30% 12%)" opacity="0.55"/><path d="M38 200 C 46 140, 154 140, 162 200 Z" fill="hsl(${hue} 30% 12%)" opacity="0.55"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/**
 * Makes some rows look like the duplicates a real library has, so the demo
 * has something to merge: a remaster and a deluxe-edition copy of popular
 * tracks, a live version, and an artist name spelt two ways. Deterministic;
 * only rewrites names and ids, so the listening pattern is unchanged.
 */
export function addDemoDuplicates(rows: ExtendedHistoryRow[], lib: SynthArtist[]): void {
  const byArtist = new Map(lib.map((a) => [a.name, a]));
  const top = [...lib].sort((a, b) => b.base - a.base);
  const hits = top.slice(0, 5).map((a) => {
    const all = a.albums.flatMap((al) => al.tracks);
    return all.reduce((m, t) => (t.weight > m.weight ? t : m), all[0]);
  });
  const remaster = new Set(hits.slice(0, 3).map((t) => t.uri));
  const deluxe = hits[3]?.album;
  const deluxeArtist = hits[3]?.artist;
  const live = hits[4]?.uri;
  const respelled = top.find((a) => /[aeiou]/.test(a.name) && a !== byArtist.get(hits[3]?.artist ?? ""))?.name;
  const accent = respelled?.replace(/e(?!.*e)/, "é");
  // The generator reuses titles; real artists rarely have two different songs
  // with one name, so give repeats a distinct title first.
  const titleOf = new Map<string, string>();
  const used = new Map<string, Set<string>>();
  for (const a of lib) {
    const names = new Set<string>();
    used.set(a.name, names);
    for (const t of a.albums.flatMap((al) => al.tracks)) {
      let name = t.name;
      for (let k = 2; names.has(name.toLowerCase()); k++) name = `${t.name} ${["", "", "II", "III", "IV", "V", "VI"][k] ?? k}`;
      names.add(name.toLowerCase());
      titleOf.set(t.uri, name);
    }
  }
  for (const r of rows) r.master_metadata_track_name = titleOf.get(r.spotify_track_uri ?? "") ?? r.master_metadata_track_name;
  const seen = new Map<string, number>();
  for (const r of rows) {
    const uri = r.spotify_track_uri ?? "";
    const n = (seen.get(uri) ?? 0) + 1;
    seen.set(uri, n);
    if (remaster.has(uri) && n % 4 === 0) {
      r.master_metadata_track_name = `${r.master_metadata_track_name} - Remastered 2019`;
      r.spotify_track_uri = `${uri}r`;
    } else if (live === uri && n % 6 === 0) {
      r.master_metadata_track_name = `${r.master_metadata_track_name} - Live at the Roundhouse`;
      r.master_metadata_album_album_name = "Live at the Roundhouse";
      r.spotify_track_uri = `${uri}l`;
      r.ms_played = Math.round(r.ms_played * 1.12);
    } else if (deluxe && r.master_metadata_album_album_name === deluxe && r.master_metadata_album_artist_name === deluxeArtist && n % 3 === 0) {
      r.master_metadata_album_album_name = `${deluxe} (Deluxe Edition)`;
      r.spotify_track_uri = `${uri}d`;
    } else if (accent && accent !== respelled && r.master_metadata_album_artist_name === respelled && n % 5 === 0) {
      r.master_metadata_album_artist_name = accent;
      r.spotify_track_uri = `${uri}a`;
    }
  }
}

/** A few podcast episodes over the last year, in the export's shape. */
export function demoPodcasts(endMs: number): ExtendedHistoryRow[] {
  const r = rng(21);
  const shows = ["The Long Signal", "Kitchen Table Science", "Half Time", "Night Desk"];
  return Array.from({ length: 70 }, (_, i) => {
    const show = shows[Math.floor(r() * r() * shows.length)];
    return {
      ts: new Date(endMs - Math.floor(r() * 365 * 86_400_000)).toISOString().replace(/\.\d{3}Z$/, "Z"),
      platform: "iOS 18.2 (iPhone16,1)", ms_played: Math.round((12 + r() * 40) * 60_000), conn_country: "GB",
      master_metadata_track_name: null, master_metadata_album_artist_name: null, master_metadata_album_album_name: null, spotify_track_uri: null,
      episode_name: `Episode ${i + 1}`, episode_show_name: show, spotify_episode_uri: `spotify:episode:demo${i}`,
      reason_start: "clickrow", reason_end: "trackdone", shuffle: false, skipped: null, offline: false, incognito_mode: false,
    };
  });
}
