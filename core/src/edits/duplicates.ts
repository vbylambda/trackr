import type { DbAdapter } from "../db/adapter.js";
import { lc, refKey, type MergeKind, type MergeRef } from "./merges.js";

/**
 * Finds tracks, albums and artists that are probably the same thing, for
 * the user to merge (see merges.ts). Nothing here changes data.
 *
 * Signals, strongest first:
 *  - Tracks: the same ISRC (the industry's recording code) on two Spotify
 *    ids. Otherwise the same artist and the same title once version tags are
 *    stripped ("- Remastered 2011", "(Deluxe Edition)", "(feat. X)",
 *    "- 2015 Mix"), with lengths compared: a few seconds apart supports it,
 *    half a minute apart argues against.
 *  - Albums: the same artist and title without edition tags, backed by how
 *    many songs the two have in common.
 *  - Artists: two names that Spotify says are one artist (a rename), the
 *    same name spelt differently (accents, "&"/"and", "The"), or a near
 *    spelling backed by songs in common.
 *
 * Tags that usually mean a deliberately different recording (live, remix,
 * acoustic, demo, re-recordings such as "Taylor's Version", sped up...)
 * never produce a "likely" suggestion. Those pairs are offered separately as
 * "check these", one pair at a time, and are never merged in bulk.
 *
 * Items the user marked as not duplicates (merges.ts keepApart) are not
 * suggested again.
 */

export type Confidence = "likely" | "check";

export interface DuplicateItem {
  ref: MergeRef;
  key: string;
  name: string;
  sub: string | null;
  plays: number;
  imageSmall: string | null;
  durationMs: number | null;
  /** Version tags found in the title, as written ("Remastered 2011"). */
  tags: string[];
  /** Set when a tag suggests a deliberately different version ("Live"). */
  variant: string | null;
}

export interface DuplicateSuggestion {
  id: string;
  kind: MergeKind;
  confidence: Confidence;
  /** 0..1, for ordering and for the UI's strength hint. */
  score: number;
  reasons: string[];
  /** Key of the item suggested to keep. */
  keep: string;
  items: DuplicateItem[];
}

export interface DuplicateReport {
  suggestions: DuplicateSuggestion[];
  counts: Record<MergeKind, { likely: number; check: number }>;
}

export const LIKELY = 0.75;
const MIN_SCORE = 0.3;

// ---------------------------------------------------------------- title analysis

export interface Tag {
  text: string;
  kind: "same" | "variant";
  label: string;
  /** How sure we are the tag doesn't change the recording (same tags only). */
  weight: number;
}

const VARIANTS: [RegExp, string][] = [
  [/\btaylor'?s version\b|\bre-?record(ed|ing)?\b|\b[a-z]+'s version\b/, "Re-recording"],
  [/\blive\b|\bunplugged\b|\bin concert\b|\bsessions?\b/, "Live"],
  [/\bacoustic\b/, "Acoustic"],
  [/\bdemo\b/, "Demo"],
  [/\binstrumentals?\b|\bkaraoke\b|\bbacking track\b|\boff vocal\b/, "Instrumental"],
  [/\ba ?cappella\b/, "A cappella"],
  [/\bsped up\b|\bspeed up\b|\bslowed\b|\breverb\b|\bnightcore\b/, "Sped up or slowed"],
  [/\bradio (edit|version|mix)\b/, "Radio edit"],
  [/\bextended\b|\bclub mix\b|\b12" ?mix\b/, "Extended"],
  [/\bre-?mix(es|ed)?\b|\brework\b|\bvip\b|\bdub\b|\bbootleg\b|\bflip\b/, "Remix"],
  [/\b(orchestral|piano|strings|symphonic|stripped|reimagined|alternate|alternative|alt\.?|early|rough) ?(version|take|mix)?\b/, "Alternate version"],
  [/\bedit\b/, "Edit"],
  [/\bcover\b/, "Cover"],
];

const SAMES: [RegExp, string, number][] = [
  [/\bremaster(ed)?\b|\bremastering\b/, "Remastered", 1],
  [/^(feat\.?|ft\.?|featuring|with)\s/, "Featuring", 0.95],
  [/\bbonus( track)?\b/, "Bonus track", 0.95],
  [/^(explicit|clean|dirty)( version)?$/, "Explicit or clean", 0.95],
  [/\b(super )?deluxe\b|\bexpanded\b|\banniversary\b|\bspecial\b|\bcollector'?s\b|\breissue\b|\bedition\b|\bcomplete\b/, "Edition", 1],
  [/^(album|single|original|lp|main|ep)( version| mix)?$/, "Album or single version", 0.9],
  [/^from\b|\bsoundtrack\b|\bmotion picture\b|\boriginal score\b/, "From a soundtrack", 0.9],
  [/^(\d{4} )?(stereo|mono)( mix| version)?$|^\d{4}( stereo| mono)?( mix| version)?$/, "Mono, stereo or year mix", 0.85],
  [/^(single|ep)$/, "Single or EP", 0.85],
];

function classify(seg: string): Tag | null {
  const s = seg.trim().toLowerCase().replace(/[’‘`´]/g, "'");
  if (!s) return null;
  // "Remastered 2011 / Live" style: a remaster note beside a variant is still that variant.
  for (const [re, label] of VARIANTS) if (re.test(s)) return { text: seg.trim(), kind: "variant", label, weight: 0 };
  for (const [re, label, weight] of SAMES) if (re.test(s)) return { text: seg.trim(), kind: "same", label, weight };
  return null;
}

/** Lowercase, no accents or punctuation, "&" = "and"; names also lose a leading "the". */
export function normalize(s: string, opts: { title?: boolean } = {}): string {
  const n = normalizeText(s);
  return opts.title ? n : n.replace(/^the /, "");
}

function normalizeText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/&|\+/g, " and ")
    .replace(/'/g, "")
    .replace(/[^\p{L}\p{N} ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Splits a title into its base (normalised) and the version tags around it. */
export function analyseTitle(title: string): { base: string; tags: Tag[] } {
  const tags: Tag[] = [];
  let t = title;
  // Featured artists anywhere: "Song (feat. X) - Remix".
  t = t.replace(/\s*[(\[]\s*(feat\.?|ft\.?|featuring|with)\s[^)\]]*[)\]]/gi, (m) => {
    tags.push({ text: m.trim().replace(/^[(\[]|[)\]]$/g, ""), kind: "same", label: "Featuring", weight: 0.95 });
    return "";
  });
  t = t.replace(/\s(feat\.?|ft\.?|featuring)\s.+$/i, (m) => {
    tags.push({ text: m.trim(), kind: "same", label: "Featuring", weight: 0.95 });
    return "";
  });
  for (let guard = 0; guard < 6; guard++) {
    t = t.trim();
    const paren = /[(\[]([^()\[\]]*)[)\]]$/.exec(t);
    const dash = paren ? null : /\s[-–—]\s+([^-–—]+)$/.exec(t);
    const m = paren ?? dash;
    if (!m || m.index === 0) break;
    const tag = classify(m[1]!);
    if (!tag) break;
    tags.unshift(tag);
    t = t.slice(0, m.index);
  }
  const base = normalize(t, { title: true });
  return { base: base || normalize(title, { title: true }), tags };
}

const variantOf = (tags: Tag[]) => tags.filter((t) => t.kind === "variant").map((t) => t.label).sort().join(" + ") || null;

// ---------------------------------------------------------------- shared helpers

interface Edge {
  a: string;
  b: string;
  score: number;
  reasons: string[];
}

class UnionFind {
  private p = new Map<string, string>();
  find(x: string): string {
    let r = x;
    while (this.p.has(r) && this.p.get(r) !== r) r = this.p.get(r)!;
    let c = x;
    while (c !== r) {
      const n = this.p.get(c) ?? r;
      this.p.set(c, r);
      c = n;
    }
    return r;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.p.set(rb, ra);
  }
}

const clamp = (x: number) => Math.max(0, Math.min(0.99, x));
const pairKey = (a: string, b: string) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/** Optimal string alignment distance, stopping early past `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev2 = new Array<number>(b.length + 1).fill(0);
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur.push(v);
      best = Math.min(best, v);
    }
    for (let j = 0; j <= b.length; j++) prev2[j] = prev[j]!;
    prev = cur;
    if (best > max) return max + 1;
  }
  return prev[b.length]!;
}

/**
 * Turns scored pairs into suggestions: likely pairs join into groups; each
 * doubtful pair between two different groups becomes its own "check" pair.
 */
function buildSuggestions(kind: MergeKind, items: Map<string, DuplicateItem & { rank: number[] }>, edges: Edge[], apart: Set<string>): DuplicateSuggestion[] {
  const usable = edges.filter((e) => e.score >= MIN_SCORE && !apart.has(pairKey(e.a, e.b)) && items.has(e.a) && items.has(e.b));
  const uf = new UnionFind();
  const groupReasons = new Map<string, { score: number; reasons: Set<string> }>();
  for (const e of usable) if (e.score >= LIKELY) uf.union(e.a, e.b);
  const groups = new Map<string, string[]>();
  for (const e of usable) {
    if (e.score < LIKELY) continue;
    for (const k of [e.a, e.b]) {
      const r = uf.find(k);
      const g = groups.get(r) ?? [];
      if (!g.includes(k)) g.push(k);
      groups.set(r, g);
    }
    const r = uf.find(e.a);
    const gr = groupReasons.get(r) ?? { score: 1, reasons: new Set<string>() };
    gr.score = Math.min(gr.score, e.score);
    for (const x of e.reasons) gr.reasons.add(x);
    groupReasons.set(r, gr);
  }
  // A group that only exists through a pair marked "not duplicates" is dropped by the filter above;
  // a bigger group keeps its members, minus any pair the user split (the merge UI lets them untick one).
  const byRank = (a: string, b: string) => {
    const ra = items.get(a)!.rank;
    const rb = items.get(b)!.rank;
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!;
    return a < b ? -1 : 1;
  };
  const out: DuplicateSuggestion[] = [];
  const strip = (k: string): DuplicateItem => {
    const { rank: _r, ...it } = items.get(k)!;
    return it;
  };
  for (const [root, keys] of groups) {
    keys.sort(byRank);
    const gr = groupReasons.get(root)!;
    out.push({ id: `${kind}:${[...keys].sort().join("|")}`, kind, confidence: "likely", score: gr.score, reasons: [...gr.reasons], keep: keys[0]!, items: keys.map(strip) });
  }
  // Doubtful pairs, best pair per two groups.
  const best = new Map<string, Edge>();
  for (const e of usable) {
    if (e.score >= LIKELY) continue;
    const ra = uf.find(e.a);
    const rb = uf.find(e.b);
    if (ra === rb) continue;
    const k = pairKey(ra, rb);
    const cur = best.get(k);
    if (!cur || e.score > cur.score) best.set(k, e);
  }
  for (const e of best.values()) {
    const keys = [e.a, e.b].sort(byRank);
    out.push({ id: `${kind}:${[...keys].sort().join("|")}`, kind, confidence: "check", score: e.score, reasons: e.reasons, keep: keys[0]!, items: keys.map(strip) });
  }
  return out;
}

async function apartPairs(db: DbAdapter, kind: MergeKind): Promise<Set<string>> {
  const rows = await db.select<{ from_key: string; to_key: string }>("SELECT from_key, to_key FROM merges WHERE op = 'apart' AND kind = ?", [kind]);
  return new Set(rows.map((r) => pairKey(r.from_key, r.to_key)));
}

const secs = (ms: number) => Math.round(ms / 1000);

// ---------------------------------------------------------------- tracks

async function trackSuggestions(db: DbAdapter): Promise<DuplicateSuggestion[]> {
  const rows = await db.select<{ k: string; name: string; artist: string; album: string | null; dur: number | null; isrc: string | null; img: string | null; n: number }>(
    `SELECT t.track_key AS k, t.name, t.artist_name AS artist, t.album_name AS album, t.duration_ms AS dur, t.isrc,
            al.image_small AS img, pc.n
       FROM tracks t JOIN (SELECT track_key, COUNT(*) AS n FROM plays GROUP BY track_key) pc ON pc.track_key = t.track_key
       LEFT JOIN albums al ON al.album_id = t.album_id
      WHERE t.canon_key IS NULL`,
  );
  // Plays of tracks merged into each kept track.
  const mergedIn = await db.select<{ k: string; n: number }>(
    `SELECT t.canon_key AS k, COUNT(*) AS n FROM tracks t JOIN plays p ON p.track_key = t.track_key WHERE t.canon_key IS NOT NULL GROUP BY t.canon_key`,
  );
  const extra = new Map(mergedIn.map((r) => [r.k, r.n]));
  const items = new Map<string, DuplicateItem & { rank: number[] }>();
  const info = new Map<string, { base: string; artist: string; tags: Tag[]; variant: string | null; dur: number | null; isrc: string | null }>();
  const blocks = new Map<string, string[]>();
  const byIsrc = new Map<string, string[]>();
  for (const r of rows) {
    const { base, tags } = analyseTitle(r.name);
    const variant = variantOf(tags);
    const artist = normalize(r.artist);
    const plays = r.n + (extra.get(r.k) ?? 0);
    items.set(r.k, {
      ref: { kind: "track", trackKey: r.k }, key: r.k, name: r.name, sub: [r.artist, r.album].filter(Boolean).join(" · "),
      plays, imageSmall: r.img, durationMs: r.dur, tags: tags.map((t) => t.text), variant,
      rank: [variant ? 1 : 0, tags.length, -plays, r.img ? 0 : 1],
    });
    info.set(r.k, { base, artist, tags, variant, dur: r.dur, isrc: r.isrc });
    const bk = `${artist}\n${base}`;
    (blocks.get(bk) ?? blocks.set(bk, []).get(bk)!).push(r.k);
    if (r.isrc) (byIsrc.get(r.isrc.toUpperCase()) ?? byIsrc.set(r.isrc.toUpperCase(), []).get(r.isrc.toUpperCase())!).push(r.k);
  }
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const pair = (a: string, b: string) => {
    const pk = pairKey(a, b);
    if (seen.has(pk)) return;
    seen.add(pk);
    const A = info.get(a)!;
    const B = info.get(b)!;
    if (A.isrc && B.isrc && A.isrc.toUpperCase() === B.isrc.toUpperCase()) {
      edges.push({ a, b, score: 0.98, reasons: ["Same recording code (ISRC)"] });
      return;
    }
    if (A.base !== B.base || A.artist !== B.artist) return;
    const reasons: string[] = [];
    if (A.variant !== B.variant) {
      const v = [A.variant, B.variant].filter(Boolean).join(" vs ");
      edges.push({ a, b, score: 0.45, reasons: [`${v} version`] });
      return;
    }
    if (A.variant) {
      // Both e.g. "Remix": the same remix, or two different ones?
      const vt = (tags: Tag[]) => tags.filter((t) => t.kind === "variant").map((t) => normalize(t.text)).sort().join("|");
      if (vt(A.tags) !== vt(B.tags)) {
        edges.push({ a, b, score: 0.35, reasons: [`Different ${A.variant.toLowerCase()} versions`] });
        return;
      }
    }
    const diff = [...A.tags, ...B.tags].filter((t) => t.kind === "same");
    let score = 0.9 * Math.min(1, ...diff.map((t) => t.weight));
    if (diff.length) reasons.push(`Only the version tag differs (${[...new Set(diff.map((t) => t.text))].join(", ")})`);
    else reasons.push("Same title and artist");
    if (A.dur && B.dur) {
      const d = Math.abs(A.dur - B.dur);
      if (d <= 2500) { score += 0.06; reasons.push("Same length"); }
      else if (d <= 7000) { /* normal for remasters */ }
      else if (d <= 20000) { score -= 0.12; reasons.push(`Lengths differ by ${secs(d)} s`); }
      else if (d <= 45000) { score -= 0.3; reasons.push(`Lengths differ by ${secs(d)} s`); }
      else { score -= 0.5; reasons.push(`Lengths differ by ${secs(d)} s`); }
    }
    edges.push({ a, b, score: clamp(score), reasons });
  };
  for (const ks of blocks.values()) if (ks.length > 1 && ks.length < 60) for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) pair(ks[i]!, ks[j]!);
  for (const ks of byIsrc.values()) if (ks.length > 1 && ks.length < 30) for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) pair(ks[i]!, ks[j]!);
  return buildSuggestions("track", items, edges, await apartPairs(db, "track"));
}

// ---------------------------------------------------------------- albums

async function albumSuggestions(db: DbAdapter): Promise<DuplicateSuggestion[]> {
  const rows = await db.select<{ artist: string; album: string; name: string; n: number; img: string | null }>(
    `SELECT MIN(t.artist_name) AS artist, MIN(t.album_name) AS album, t.name, SUM(pc.n) AS n, MAX(al.image_small) AS img
       FROM tracks t JOIN (SELECT track_key, COUNT(*) AS n FROM plays GROUP BY track_key) pc ON pc.track_key = t.track_key
       LEFT JOIN albums al ON al.album_id = t.album_id
      WHERE t.album_name IS NOT NULL
      GROUP BY lower(t.artist_name), lower(t.album_name), t.name`,
  );
  const albums = new Map<string, { artist: string; album: string; plays: number; img: string | null; songs: Set<string> }>();
  for (const r of rows) {
    const ref: MergeRef = { kind: "album", artistName: r.artist, name: r.album };
    const k = refKey(ref);
    const a = albums.get(k) ?? { artist: r.artist, album: r.album, plays: 0, img: null, songs: new Set<string>() };
    a.plays += r.n;
    a.img ??= r.img;
    a.songs.add(analyseTitle(r.name).base);
    albums.set(k, a);
  }
  const items = new Map<string, DuplicateItem & { rank: number[] }>();
  const info = new Map<string, { base: string; tags: Tag[]; variant: string | null; songs: Set<string> }>();
  const blocks = new Map<string, string[]>();
  for (const [k, a] of albums) {
    const { base, tags } = analyseTitle(a.album);
    const variant = variantOf(tags);
    items.set(k, {
      ref: { kind: "album", artistName: a.artist, name: a.album }, key: k, name: a.album, sub: a.artist, plays: a.plays, imageSmall: a.img,
      durationMs: null, tags: tags.map((t) => t.text), variant, rank: [variant ? 1 : 0, tags.length, -a.plays, a.img ? 0 : 1],
    });
    info.set(k, { base, tags, variant, songs: a.songs });
    const bk = `${lc(a.artist)}\n${base}`;
    (blocks.get(bk) ?? blocks.set(bk, []).get(bk)!).push(k);
  }
  const edges: Edge[] = [];
  for (const ks of blocks.values()) {
    if (ks.length < 2 || ks.length > 40) continue;
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
      const a = ks[i]!;
      const b = ks[j]!;
      const A = info.get(a)!;
      const B = info.get(b)!;
      const common = [...A.songs].filter((s) => B.songs.has(s)).length;
      const smaller = Math.min(A.songs.size, B.songs.size);
      const shared = common ? `${common} ${common === 1 ? "song" : "songs"} in common` : null;
      if (A.variant !== B.variant) {
        edges.push({ a, b, score: 0.45, reasons: [`${[A.variant, B.variant].filter(Boolean).join(" vs ")} edition`, ...(shared ? [shared] : [])] });
        continue;
      }
      const diff = [...A.tags, ...B.tags].filter((t) => t.kind === "same");
      let score = 0.85 * Math.min(1, ...diff.map((t) => t.weight));
      const reasons = [diff.length ? `Only the edition differs (${[...new Set(diff.map((t) => t.text))].join(", ")})` : "Same title and artist"];
      if (common && common / smaller >= 0.5) { score += 0.1; reasons.push(shared!); }
      else if (common) reasons.push(shared!);
      else if (smaller >= 3) { score -= 0.3; reasons.push("No songs in common"); }
      edges.push({ a, b, score: clamp(score), reasons });
    }
  }
  return buildSuggestions("album", items, edges, await apartPairs(db, "album"));
}

// ---------------------------------------------------------------- artists

async function artistSuggestions(db: DbAdapter): Promise<DuplicateSuggestion[]> {
  const rows = await db.select<{ name: string; n: number }>(
    `SELECT MIN(t.artist_name) AS name, SUM(pc.n) AS n
       FROM tracks t JOIN (SELECT track_key, COUNT(*) AS n FROM plays GROUP BY track_key) pc ON pc.track_key = t.track_key
      GROUP BY lower(t.artist_name)`,
  );
  const ids = await db.select<{ k: string; id: string }>(
    `SELECT DISTINCT lower(t.artist_name) AS k, ta.artist_id AS id
       FROM tracks t JOIN track_artists ta ON ta.track_key = t.track_key AND ta.position = 0`,
  );
  const imgs = await db.select<{ k: string; img: string }>("SELECT lower(name) AS k, MAX(image_small) AS img FROM artists WHERE image_small IS NOT NULL GROUP BY lower(name)");
  const songs = await db.select<{ k: string; name: string }>("SELECT DISTINCT lower(artist_name) AS k, name FROM tracks");
  const idsOf = new Map<string, Set<string>>();
  for (const r of ids) (idsOf.get(r.k) ?? idsOf.set(r.k, new Set()).get(r.k)!).add(r.id);
  const songsOf = new Map<string, Set<string>>();
  for (const r of songs) (songsOf.get(r.k) ?? songsOf.set(r.k, new Set()).get(r.k)!).add(analyseTitle(r.name).base);
  const img = new Map(imgs.map((r) => [r.k, r.img]));

  const items = new Map<string, DuplicateItem & { rank: number[] }>();
  const norm = new Map<string, string>();
  for (const r of rows) {
    const k = lc(r.name);
    items.set(k, { ref: { kind: "artist", name: r.name }, key: k, name: r.name, sub: null, plays: r.n, imageSmall: img.get(k) ?? null, durationMs: null, tags: [], variant: null, rank: [0, 0, -r.n, img.has(k) ? 0 : 1] });
    norm.set(k, normalize(r.name));
  }
  const edges: Edge[] = [];
  const seen = new Set<string>();
  const distinctIds = (a: string, b: string) => {
    const A = idsOf.get(a);
    const B = idsOf.get(b);
    return !!A?.size && !!B?.size && ![...A].some((x) => B.has(x));
  };
  const common = (a: string, b: string) => {
    const A = songsOf.get(a) ?? new Set<string>();
    const B = songsOf.get(b) ?? new Set<string>();
    let n = 0;
    for (const s of A) if (B.has(s)) n++;
    return n;
  };
  const add = (a: string, b: string, score: number, reasons: string[]) => {
    const pk = pairKey(a, b);
    if (seen.has(pk)) return;
    seen.add(pk);
    edges.push({ a, b, score, reasons });
  };
  // 1. One Spotify artist under two names.
  const byId = new Map<string, string[]>();
  for (const [k, set] of idsOf) for (const id of set) (byId.get(id) ?? byId.set(id, []).get(id)!).push(k);
  for (const ks of byId.values()) {
    if (ks.length < 2 || ks.length > 10) continue;
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) add(ks[i]!, ks[j]!, 0.95, ["Same artist on Spotify"]);
  }
  // 2. Same name, spelt differently.
  const byNorm = new Map<string, string[]>();
  for (const [k, n] of norm) if (n) (byNorm.get(n) ?? byNorm.set(n, []).get(n)!).push(k);
  for (const ks of byNorm.values()) {
    if (ks.length < 2 || ks.length > 10) continue;
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
      if (distinctIds(ks[i]!, ks[j]!)) continue; // two real artists who share a name
      add(ks[i]!, ks[j]!, 0.9, ["Same name, spelt differently"]);
    }
  }
  // 3. Near spellings ("Beyonce" / "Beyonse"), blocked by first letters and backed by shared songs.
  const byStart = new Map<string, string[]>();
  for (const [k, n] of norm) if (n.length >= 5) (byStart.get(n.slice(0, 2)) ?? byStart.set(n.slice(0, 2), []).get(n.slice(0, 2))!).push(k);
  for (const ks of byStart.values()) {
    if (ks.length < 2 || ks.length > 400) continue;
    for (let i = 0; i < ks.length; i++) for (let j = i + 1; j < ks.length; j++) {
      const a = ks[i]!;
      const b = ks[j]!;
      const na = norm.get(a)!;
      const nb = norm.get(b)!;
      if (na === nb) continue;
      const max = Math.min(na.length, nb.length) >= 10 ? 2 : 1;
      if (editDistance(na, nb, max) > max) continue;
      if (distinctIds(a, b)) continue;
      const n = common(a, b);
      if (n >= 2) add(a, b, 0.8, ["Similar spelling", `${n} songs in common`]);
      else if (n === 1) add(a, b, 0.6, ["Similar spelling", "1 song in common"]);
      else add(a, b, 0.4, ["Similar spelling"]);
    }
  }
  return buildSuggestions("artist", items, edges, await apartPairs(db, "artist"));
}

// ---------------------------------------------------------------- entry point

/** Every current suggestion, biggest first (by streams involved). */
export async function findDuplicates(db: DbAdapter, opts: { kinds?: MergeKind[] } = {}): Promise<DuplicateReport> {
  const kinds = opts.kinds ?? ["track", "album", "artist"];
  const suggestions: DuplicateSuggestion[] = [];
  if (kinds.includes("track")) suggestions.push(...(await trackSuggestions(db)));
  if (kinds.includes("album")) suggestions.push(...(await albumSuggestions(db)));
  if (kinds.includes("artist")) suggestions.push(...(await artistSuggestions(db)));
  const weight = (s: DuplicateSuggestion) => s.items.reduce((n, i) => n + i.plays, 0) - Math.max(...s.items.map((i) => i.plays));
  suggestions.sort((a, b) => (a.confidence === b.confidence ? 0 : a.confidence === "likely" ? -1 : 1) || weight(b) - weight(a) || b.score - a.score);
  const counts = { track: { likely: 0, check: 0 }, album: { likely: 0, check: 0 }, artist: { likely: 0, check: 0 } };
  for (const s of suggestions) counts[s.kind][s.confidence]++;
  return { suggestions, counts };
}
