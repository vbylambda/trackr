import qrcode from "qrcode-generator";
import { WEB_APP_URL, type EnrichmentStatus } from "../data/types";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Header } from "../components/Shell";
import { Card, Empty, Segmented, Toggle } from "../components/ui";
import { Icon } from "../components/Icon";
import { useSettings, DEFAULTS, type Settings as S, type HomeModule, type StatsChart } from "../state/settings";
import { useData, useQuery } from "../state/data";
import { useFmt } from "../lib/format";
import { parseHex } from "../lib/color";
import { useMedia } from "../lib/hooks";
import { href, useRoute } from "../state/router";

const PRESETS = [
  { name: "Green", hex: "#1ed760" },
  { name: "Azure", hex: "#3b9eff" },
  { name: "Violet", hex: "#9b7bff" },
  { name: "Rose", hex: "#ff5c8a" },
  { name: "Coral", hex: "#ff7a50" },
  { name: "Amber", hex: "#ffb224" },
  { name: "Teal", hex: "#19c5b0" },
  { name: "Ice", hex: "#b8c4ff" },
];

const HOME_NAMES: Record<HomeModule, string> = { nowPlaying: "Now playing", minutes: "Minutes", topArtists: "Top artists", topTracks: "Top tracks", recent: "Recently played", streaks: "Streaks", daily: "Daily chart" };
const CHART_NAMES: Record<StatsChart, string> = { overTime: "Over time", clock: "Listening clock", weekday: "Day of week", heatmap: "Weekday × hour", byMonth: "By month", monthOfYear: "Month of year", byYear: "By year", calendar: "Calendar", extras: "More (discoveries, skips, devices)" };

type Key = keyof S;

interface Row {
  label: string;
  desc?: ReactNode;
  /** Extra words the search box matches. */
  find?: string;
  /** Settings this row controls. They decide the "changed" mark and what a reset covers. */
  keys?: Key[];
  /** Control goes under the label, full width. */
  full?: boolean;
  /** Left out by the source or device (for example Windows-only options). */
  hidden?: boolean;
  render: () => ReactNode;
}
interface CardDef {
  title: string;
  note?: ReactNode;
  rows: Row[];
}
interface Section {
  id: string;
  title: string;
  icon: string;
  /** One line under the title, also shown in the phone list. */
  about: string;
  cards: CardDef[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * "1,017 of 10,629 tracks and 129 of 402 artists so far. Spotify asked Trackr
 * to wait until 04:28; it carries on by itself then."
 */
function artworkStatus(e: EnrichmentStatus, fmt: ReturnType<typeof useFmt>, timeZone: string, clock: S["clock"]): string {
  let out = `${fmt.num(e.tracksDone)} of ${fmt.num(e.tracksTotal)} tracks and ${fmt.num(e.artistsDone)} of ${fmt.num(e.artistsTotal)} artists found so far have artwork.`;
  if (e.pausedUntil && e.pausedUntil > Date.now()) {
    const sameDay = e.pausedUntil - Date.now() < 12 * 3600_000;
    const at = new Date(e.pausedUntil).toLocaleString(undefined, {
      timeZone, hour: "2-digit", minute: "2-digit", hour12: clock !== "24", ...(sameDay ? {} : { weekday: "short" }),
    });
    out += ` Spotify asked Trackr to pause lookups until ${at}; they carry on by themselves after that.`;
  } else if (e.lastError) {
    out += ` Lookups stopped: ${e.lastError.replace(/\.$/, "")}. Trackr tries again every 10 minutes.`;
  }
  return out;
}

/**
 * Settings, one section at a time: #/settings/<section>. Wide windows show the
 * section list beside the open section; narrow ones show the list first and
 * each section as its own screen. `?at=<setting>` scrolls to one row.
 *
 * To add a setting, put a Row in the card it belongs to and name the setting
 * in `keys`; search, the changed mark and resets then work by themselves.
 */
export function SettingsPage() {
  const { settings: s, set, patch, accent } = useSettings();
  const { source } = useData();
  const fmt = useFmt();
  const route = useRoute();
  const wide = useMedia("(min-width: 860px)");
  const [q, setQ] = useState("");
  const [undo, setUndo] = useState<{ msg: string; before: Partial<S> } | null>(null);
  const enrich = useQuery(["enrich"], async () => (source.enrichmentStatus ? source.enrichmentStatus() : null));
  const gaps = useQuery(["gaps"], async () => (source.syncGaps ? source.syncGaps() : []));
  /** The desktop app only talks to Spotify itself when no sync server is connected. */
  const direct = source.kind === "tauri" && !source.cloud?.settings;

  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => setUndo(null), 10_000);
    return () => clearTimeout(t);
  }, [undo]);

  const seg = <K extends Key>(k: K, opts: { value: S[K] & (string | number); label: string }[]) => ({
    keys: [k] as Key[],
    render: () => <Segmented size="sm" value={s[k] as S[K] & (string | number)} onChange={(v) => set(k, v as S[K])} options={opts} />,
  });
  const tog = (k: Key, label: string) => ({ label, keys: [k], render: () => <Toggle label={label} checked={!!s[k]} onChange={(v) => set(k, v as never)} /> });
  const slider = (k: Key, label: string, min: number, max: number, step: number, unit: string) => ({
    label, keys: [k],
    render: () => <Slider label={label} value={s[k] as number} min={min} max={max} step={step} unit={unit} onChange={(v) => set(k, v as never)} />,
  });

  const all: Section[] = [
    {
      id: "appearance", title: "Appearance", icon: "sparkle", about: "Colour, background, text size and motion",
      cards: [
        {
          title: "Colour",
          rows: [
            {
              label: "Accent colour", keys: ["accent"], find: "color hex theme", full: true,
              desc: accent.adjusted ? <span className="warn">This colour is dark against cards ({accent.contrastOnCard.toFixed(1)}:1). Text and thin lines use a lighter version ({accent.accentText}) so they stay readable.</span> : undefined,
              render: () => <AccentPicker />,
            },
            { ...tog("accentFromArt", "Match the album art"), desc: "Takes the accent from whatever is playing.", find: "accent cover now playing" },
          ],
        },
        {
          title: "Look",
          rows: [
            { label: "Background", find: "mica wallpaper", ...seg("background", [{ value: "solid", label: "Solid" }, { value: "ambient", label: "Ambient" }, ...(source.kind === "tauri" || s.background === "mica" ? [{ value: "mica" as const, label: "Mica" }] : []), { value: "cover", label: "Cover art" }]) },
            { label: "Glass", desc: "Blur behind the navigation, header and menus.", find: "acrylic transparency", ...seg("glass", [{ value: "off", label: "Off" }, { value: "subtle", label: "Subtle" }, { value: "full", label: "Full" }]) },
            { label: "Spacing", find: "density compact", ...seg("density", [{ value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" }]) },
            { ...slider("fontScale", "Text size", 90, 115, 5, "%"), find: "font scale" },
            { ...slider("radius", "Corner rounding", 4, 20, 1, "px"), find: "radius" },
            { label: "Motion", desc: "System follows your device's “reduce motion” setting.", find: "animation", ...seg("motion", [{ value: "system", label: "System" }, { value: "reduce", label: "Reduced" }, { value: "full", label: "Full" }]) },
          ],
        },
      ],
    },
    {
      id: "pages", title: "Pages", icon: "grid", about: "What Home, Top and Stats show, and in what order",
      cards: [
        {
          title: "Everywhere",
          rows: [
            { label: "Open Trackr on", find: "launch default tab start", ...seg("defaultTab", [{ value: "home", label: "Home" }, { value: "top", label: "Top" }, { value: "stats", label: "Stats" }]) },
            { label: "Rank by", desc: "You can still switch on each page.", find: "default ranking sort", ...seg("defaultRank", [{ value: "plays", label: "Streams" }, { value: "minutes", label: "Minutes" }]) },
          ],
        },
        {
          title: "Home",
          rows: [
            { label: "Period", ...seg("homePeriod", [{ value: "4w", label: "4 weeks" }, { value: "6m", label: "6 months" }, { value: "1y", label: "1 year" }]) },
            { label: "Top list length", ...seg("homeListLength", [{ value: 5, label: "5" }, { value: 10, label: "10" }]) },
            { label: "Modules", keys: ["homeModules"], desc: "Drag or use the arrows to reorder. The eye shows or hides one.", find: "hide layout", full: true, render: () => <Reorder list={s.homeModules} names={HOME_NAMES} onChange={(l) => set("homeModules", l)} /> },
          ],
        },
        {
          title: "Top",
          rows: [
            { label: "View", ...seg("topView", [{ value: "list", label: "List" }, { value: "grid", label: "Grid" }]) },
            tog("podium", "Podium for the top 3"),
            { ...tog("showShareBars", "Share bars"), desc: "A faint bar behind each row, sized against #1." },
            { ...tog("showRankChange", "Rank-change arrows"), desc: "Compares with the previous period of the same length." },
            { label: "Lines on the running-total chart", find: "cumulative", ...seg("cumulativeTopN", [{ value: 3, label: "3" }, { value: 5, label: "5" }, { value: 8, label: "8" }]) },
          ],
        },
        {
          title: "Stats",
          rows: [
            { label: "Charts", keys: ["statsCharts"], desc: "A chart also hides itself when it would only have one bar.", find: "reorder hide layout", full: true, render: () => <Reorder list={s.statsCharts} names={CHART_NAMES} onChange={(l) => set("statsCharts", l)} /> },
          ],
        },
      ],
    },
    {
      id: "counting", title: "Counting and time", icon: "clock", about: "What counts as a stream, dates and number formats",
      cards: [
        {
          title: "What counts as a stream", note: "These change every number in the app.",
          rows: [
            { ...slider("minPlaySec", "Minimum play length", 0, 60, 5, "s"), desc: "Shorter plays don't count. Spotify itself uses 30 seconds.", find: "threshold seconds" },
            { ...tog("includeEstimated", "Estimated plays"), desc: "Spotify doesn't say how long live plays lasted. They count as the full track, or the time since your previous play if that is shorter, until your next export import.", find: "api include" },
            { ...tog("includeIncognito", "Private sessions"), find: "incognito include" },
          ],
        },
        {
          title: "Dates",
          rows: [
            { label: "Week starts on", ...seg("weekStart", [{ value: 1, label: "Monday" }, { value: 0, label: "Sunday" }]) },
            { label: "Clock", ...seg("clock", [{ value: "24", label: "24-hour" }, { value: "12", label: "12-hour" }]) },
            { label: "Time zone", desc: "The same on every device, with BST handled for you.", find: "timezone gmt bst", render: () => <span className="pill">UK time</span> },
          ],
        },
        {
          title: "Numbers",
          rows: [
            { label: "Show listening time in", desc: "Auto switches to hours above 6,000 minutes.", find: "duration unit", ...seg("durationUnit", [{ value: "auto", label: "Auto" }, { value: "minutes", label: "Minutes" }, { value: "hours", label: "Hours" }]) },
            { label: "Average per day over", desc: "With all days, a week off lowers your average.", find: "mean", ...seg("avgBasis", [{ value: "calendar", label: "All days" }, { value: "active", label: "Listening days" }]) },
            { label: "Number format", find: "thousands separator comma", ...seg("numberFormat", [{ value: "locale", label: "System" }, { value: "comma", label: "1,234" }, { value: "space", label: "1 234" }, { value: "plain", label: "1234" }]) },
          ],
        },
      ],
    },
    {
      id: "insights", title: "Insights", icon: "bulb", about: "List lengths, minimum streams and sessions",
      cards: [
        {
          title: "Lists",
          rows: [
            { label: "Rows before “Show more”", find: "list length", ...seg("insightListLength", [{ value: 3, label: "3" }, { value: 5, label: "5" }, { value: 10, label: "10" }]) },
            { ...slider("sessionGapMin", "A session ends after", 5, 120, 5, "min"), desc: "Minutes of silence before the next play starts a new session.", find: "session gap break" },
            { ...slider("anniversaryWindowDays", "On this day looks ahead", 0, 60, 1, "days"), desc: "Used when nothing has an anniversary today.", find: "anniversary" },
          ],
        },
        {
          title: "Minimum streams to be listed", note: "Keeps one-offs out of the gap, average and date lists.",
          rows: [
            { ...slider("notableArtist", "Artists", 1, 200, 1, "streams"), find: "notable threshold" },
            { ...slider("notableAlbum", "Albums", 1, 200, 1, "streams"), find: "notable threshold" },
            { ...slider("notableTrack", "Tracks", 1, 100, 1, "streams"), find: "notable threshold" },
            { ...slider("zMinAvg", "Unusual artists", 0.5, 10, 0.5, "a month"), desc: "Average streams a month an artist needs for the unusual-artist chart.", find: "z score threshold" },
          ],
        },
        {
          title: "Bar chart race",
          rows: [
            { label: "Bars", find: "race size", ...seg("raceTopN", [{ value: 5, label: "5" }, { value: 10, label: "10" }, { value: 15, label: "15" }]) },
            { ...slider("raceFrameMs", "Time per step", 200, 2000, 100, "ms"), desc: "At normal speed.", find: "race pace speed" },
          ],
        },
      ],
    },
    {
      id: "library", title: "Library", icon: "disc", about: "Import, edit, back up and restore your history",
      cards: [
        {
          title: "Your history",
          rows: [
            {
              label: "Import from Spotify", find: "export json zip folder extended streaming history",
              desc: source.kind === "web" ? "The zip from Spotify's “Extended streaming history” email, or the JSON files in it. Duplicates are skipped." : "Your “Extended streaming history” folder from Spotify. Duplicates are skipped.",
              render: () => <ImportButton />,
            },
            {
              label: "Edit library", desc: "Fix or delete streams and merge duplicates. Every change can be undone.", find: "remove plays history remaster deluxe tracks albums artists editor",
              render: () => source.edits ? <a className="btn" href="#/streams">Open editor</a> : <span className="muted small">Not available</span>,
            },
            { ...tog("confirmSingleDelete", "Ask before deleting one stream"), desc: "Deleting several always asks.", find: "confirm edit" },
            { label: "Add a test play", hidden: !source.simulatePlay, desc: "Demo only. Adds a play now so you can watch every screen update.", find: "simulate", render: () => <button className="btn" onClick={() => source.simulatePlay!()}>Add play</button> },
          ],
        },
        {
          title: "Health",
          rows: [
            {
              label: "Artwork", find: "enrichment images", desc: enrich.data ? artworkStatus(enrich.data, fmt, s.timeZone, s.clock) : "–",
              render: () => enrich.data ? <div className="meter"><i style={{ width: `${(enrich.data.tracksDone / Math.max(1, enrich.data.tracksTotal)) * 100}%` }} /></div> : null,
            },
            {
              label: "Missing plays", find: "sync gaps", full: (gaps.data?.length ?? 0) > 0,
              desc: gaps.data?.length ? "Live sync may have missed plays in these periods. Import a new export to fill them." : "No gaps found.",
              render: () => gaps.data?.length ? (
                <ul className="gaps">{gaps.data.map((g) => <li key={g.from}><Icon name="info" size={14} />{new Date(g.from).toLocaleString()} – {new Date(g.to).toLocaleString()}</li>)}</ul>
              ) : null,
            },
          ],
        },
        {
          title: "Backups",
          rows: [
            {
              label: "Backup and restore", hidden: !source.backups && !source.device, find: "copy database download", full: true,
              desc: source.backups ? "Made automatically on a schedule and before imports and upgrades. Restoring backs up the current library first." : "Save a copy of this browser's library, or replace it with a copy from here or a desktop backup (stats-….db).",
              render: () => <BackupPanel />,
            },
          ],
        },
      ],
    },
    {
      id: "sync", title: "Sync and devices", icon: "refresh", about: "Your server, Spotify sign-in and paired devices",
      cards: [
        {
          title: "Sync server", note: "Records plays even when your devices are off, and keeps plays, edits and settings the same everywhere. Text size, spacing and background stay per device.",
          rows: [
            { label: "Server", find: "cloud worker cloudflare pair phone qr always on spotify connect sign in", full: true, render: () => <CloudPanel /> },
          ],
        },
        {
          title: "Spotify",
          rows: [
            { label: "Spotify account", hidden: !direct || !source.spotify, find: "connect sign in", render: () => <button className="btn" onClick={() => source.spotify!.connect()}>Connect</button> },
            { ...slider("pollMinutes", "Check for new plays every", 5, 60, 5, "min"), hidden: !direct, find: "poll interval sync" },
            { ...slider("nowPlayingSec", "Refresh now playing every", 3, 30, 1, "s"), hidden: source.kind !== "tauri", desc: "While the window is visible. It slows to 60 seconds when hidden." },
          ],
        },
        {
          title: "This device",
          rows: [
            { label: "Storage", hidden: !source.device, find: "diagnostics erase browser", full: true, render: () => <DevicePanel /> },
          ],
        },
      ],
    },
    {
      id: "app", title: "App", icon: "settings", about: source.system ? "Updates, start-up, tray and resetting" : "About this copy and resetting",
      cards: [
        {
          title: "Windows",
          rows: [
            { label: "Updates", hidden: !source.system || !source.updates, desc: "Checked every few hours. A new version is offered at the top of the window.", find: "version upgrade release", render: () => <UpdatesRow /> },
            { label: "Start with Windows", hidden: !source.system, desc: "Opens minimised when you sign in.", find: "autostart startup login boot", render: () => <AutostartToggle /> },
            { ...tog("closeToTray", "Keep running in the tray"), hidden: !source.system, desc: "Closing the window leaves Trackr syncing. Quit from the tray icon.", find: "minimise close background" },
          ],
        },
        {
          title: "About",
          rows: [
            { label: "Library in use", desc: source.label, find: "source data", render: () => <span className={`pill ${source.kind === "demo" ? "warn" : ""}`}>{source.kind === "demo" ? "Demo" : "Your library"}</span> },
            { label: "Reset all settings", desc: "Puts every setting back to its default. Your library isn't touched.", find: "defaults restore", render: () => <button className="btn" onClick={() => reset(Object.keys(DEFAULTS) as Key[], "All settings reset")}>Reset all</button> },
          ],
        },
      ],
    },
  ];
  const sections = all.map((sec) => ({ ...sec, cards: sec.cards.map((c) => ({ ...c, rows: c.rows.filter((r) => !r.hidden) })).filter((c) => c.rows.length) }));

  const changedKeys = (rows: Row[]) => rows.flatMap((r) => r.keys ?? []).filter((k) => !same(s[k], DEFAULTS[k]));
  const reset = (keys: Key[], msg: string) => {
    const pick = (from: S) => Object.fromEntries(keys.map((k) => [k, from[k]])) as Partial<S>;
    setUndo({ msg, before: pick(s) });
    patch(pick(DEFAULTS));
  };

  // Every word has to match somewhere in the row, its card or its section.
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const match = (sec: Section, c: CardDef, r: Row) => {
    const text = `${sec.title} ${c.title} ${r.label} ${r.find ?? ""} ${typeof r.desc === "string" ? r.desc : ""}`.toLowerCase();
    return words.every((w) => text.includes(w));
  };
  const hits = searching ? sections.map((sec) => ({ ...sec, cards: sec.cards.map((c) => ({ ...c, rows: c.rows.filter((r) => match(sec, c, r)) })).filter((c) => c.rows.length) })).filter((sec) => sec.cards.length) : [];

  const picked = sections.find((x) => x.id === route.path[1]);
  const open = picked ?? (wide ? sections[0] : undefined);

  // Links such as #/settings/insights?at=sessionGapMin point at one row.
  const at = route.query.get("at");
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (at) body.current?.querySelector(`[data-keys~="${CSS.escape(at)}"]`)?.scrollIntoView({ block: "center" });
  }, [at, open?.id]);

  const row = (r: Row) => {
    const changed = changedKeys([r]);
    return (
      <div key={r.label} data-keys={r.keys?.join(" ")} className={`set-row ${r.full ? "full" : ""} ${at && r.keys?.includes(at as Key) ? "at" : ""}`}>
        <div className="set-l">
          <span>
            {r.label}
            {changed.length > 0 && <button className="set-undo" onClick={() => reset(changed, `${r.label} reset`)} title="Changed. Click to reset" aria-label={`Reset ${r.label}`}><Icon name="undo" size={13} /></button>}
          </span>
          {r.desc && <small>{r.desc}</small>}
        </div>
        <div className="set-c">{r.render()}</div>
      </div>
    );
  };
  const nav = (
    <nav className={wide ? "set-nav" : "set-nav list card nopad"} aria-label="Settings sections">
      {sections.map((x) => (
        <a key={x.id} href={href(["settings", x.id])} className={!searching && open?.id === x.id ? "on" : ""} aria-current={!searching && open?.id === x.id ? "page" : undefined} onClick={() => setQ("")}>
          <Icon name={x.icon} size={18} />
          <span>{x.title}{!wide && <small>{x.about}</small>}</span>
          {!wide && <Icon name="chevron" size={16} className="set-go" />}
        </a>
      ))}
    </nav>
  );
  const openChanged = open ? changedKeys(open.cards.flatMap((c) => c.rows)) : [];
  const resetSection = openChanged.length > 0 && !searching && (
    <button className="link-btn" onClick={() => reset(openChanged, `${open!.title} reset`)}>Reset section</button>
  );

  const phoneSection = !wide && open && !searching;
  return (
    <>
      <Header title={phoneSection ? open.title : "Settings"} sub={phoneSection ? open.about : "Changes save as you make them"} showControls={false} back={!!phoneSection}
        right={phoneSection ? resetSection : <div className="search-in"><Icon name="search" size={15} /><input placeholder="Search settings" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQ("")} aria-label="Search settings" />{q && <button onClick={() => setQ("")} aria-label="Clear search"><Icon name="x" size={14} /></button>}</div>} />
      <div className={`page settings ${wide ? "wide" : ""}`}>
        {(wide || (!open && !searching)) && nav}
        <div className="set-body" ref={body}>
          {searching ? (
            hits.length ? hits.flatMap((sec) => sec.cards.map((c) => (
              <Card key={sec.id + c.title} className="set-group" title={<><Icon name={sec.icon} size={16} /> {sec.title} · {c.title}</>} action={<a className="link-btn" href={href(["settings", sec.id])} onClick={() => setQ("")}>Open section</a>}>
                {c.rows.map(row)}
              </Card>
            ))) : <Empty icon="search" title={`Nothing matches “${q.trim()}”`} />
          ) : open && (
            <>
              {wide && <div className="set-head"><div><h2>{open.title}</h2><p>{open.about}</p></div>{resetSection}</div>}
              {open.cards.map((c) => (
                <Card key={c.title} className="set-group" title={c.title}>
                  {c.note && <p className="set-note">{c.note}</p>}
                  {c.rows.map(row)}
                </Card>
              ))}
            </>
          )}
        </div>
      </div>
      {undo && (
        <div className="toast glass-pop" role="status">
          <Icon name="check" size={16} />
          <span>{undo.msg}</span>
          <button className="btn sm" onClick={() => { patch(undo.before); setUndo(null); }}><Icon name="undo" size={14} /> Undo</button>
          <button className="icon-btn sm" onClick={() => setUndo(null)} aria-label="Dismiss"><Icon name="x" size={14} /></button>
        </div>
      )}
    </>
  );
}

function AccentPicker() {
  const { settings: s, set, accent } = useSettings();
  // Only while typing; otherwise the box follows the setting, including after a reset.
  const [draft, setDraft] = useState<string | null>(null);
  const shown = draft ?? s.accent;
  const type = (raw: string) => {
    setDraft(raw);
    const v = raw.startsWith("#") ? raw : "#" + raw;
    if (parseHex(v) && v.length === 7) set("accent", v.toLowerCase());
  };
  return (
    <div className="accent-pick">
      <div className="swatches">
        {PRESETS.map((p) => (
          <button key={p.hex} className={`swatch ${s.accent.toLowerCase() === p.hex ? "on" : ""}`} style={{ background: p.hex }} title={p.name} aria-label={p.name} aria-pressed={s.accent.toLowerCase() === p.hex} onClick={() => set("accent", p.hex)}>
            {s.accent.toLowerCase() === p.hex && <Icon name="check" size={14} />}
          </button>
        ))}
      </div>
      <div className="hex">
        <label className="hex-eye" title="Pick any colour">
          <input type="color" value={s.accent} onChange={(e) => set("accent", e.target.value)} aria-label="Colour picker" />
          <span style={{ background: s.accent }} />
        </label>
        <input className={`input ${parseHex(shown) ? "" : "bad"}`} value={shown} spellCheck={false} maxLength={7} aria-label="Hex colour" onChange={(e) => type(e.target.value)} onBlur={() => setDraft(null)} />
        <div className="ramp" aria-hidden="true">{accent.ramp.map((c) => <i key={c} style={{ background: c }} />)}</div>
      </div>
    </div>
  );
}

/** A slider with a box beside it for typing the exact number. */
function Slider({ label, value, min, max, step, unit, onChange }: { label: string; value: number; min: number; max: number; step: number; unit: string; onChange: (v: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const n = Number(draft);
    if (draft?.trim() && Number.isFinite(n)) onChange(Number(Math.min(max, Math.max(min, Math.round(n / step) * step)).toFixed(2)));
    setDraft(null);
  };
  return (
    <div className="slider">
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label} aria-valuetext={`${value} ${unit}`} />
      <label className="slider-n">
        <input className="num" inputMode="decimal" value={draft ?? String(value)} aria-label={`${label}, exact value`} onFocus={(e) => e.target.select()} onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); if (e.key === "Escape") setDraft(null); }} />
        <span>{unit}</span>
      </label>
    </div>
  );
}

function ImportButton() {
  const { source } = useData();
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!source.importExport) return <span className="muted small">Not in the demo</span>;
  return (
    <>
      {msg && <span className="small muted set-msg" role="status">{msg}</span>}
      <button className="btn" disabled={busy} onClick={async () => {
        setBusy(true);
        setMsg(null);
        try { setMsg(await source.importExport!()); }
        catch (e) { setMsg(e instanceof Error ? e.message : String(e)); }
        setBusy(false);
      }}>{source.kind === "web" ? "Choose file…" : "Choose folder…"}</button>
    </>
  );
}

function Reorder<T extends string>({ list, names, onChange }: { list: { id: T; on: boolean }[]; names: Record<T, string>; onChange: (l: { id: T; on: boolean }[]) => void }) {
  const [drag, setDrag] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= list.length || from === to) return;
    const l = list.slice();
    const [x] = l.splice(from, 1);
    l.splice(to, 0, x);
    onChange(l);
  };
  return (
    <ul className="reorder">
      {list.map((m, i) => (
        <li key={m.id} draggable onDragStart={() => setDrag(i)} onDragOver={(e) => { e.preventDefault(); if (drag !== null && drag !== i) { move(drag, i); setDrag(i); } }} onDragEnd={() => setDrag(null)}
          className={`${m.on ? "" : "off"} ${drag === i ? "dragging" : ""}`}>
          <Icon name="drag" size={16} className="grip" />
          <span>{names[m.id]}</span>
          <button className="icon-btn sm" onClick={() => move(i, i - 1)} disabled={i === 0} aria-label={`Move ${names[m.id]} up`}><Icon name="up" size={14} /></button>
          <button className="icon-btn sm" onClick={() => move(i, i + 1)} disabled={i === list.length - 1} aria-label={`Move ${names[m.id]} down`}><Icon name="down" size={14} /></button>
          <button className="icon-btn sm" onClick={() => onChange(list.map((x, k) => (k === i ? { ...x, on: !x.on } : x)))} aria-label={`${m.on ? "Hide" : "Show"} ${names[m.id]}`} aria-pressed={m.on}>
            <Icon name={m.on ? "eye" : "eyeOff"} size={15} />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Settings → Sync and devices: connect this device to the always-on server and show its health. */
function CloudPanel() {
  const { source } = useData();
  const [nonce, setNonce] = useState(0);
  const info = useQuery(["cloud", nonce], async () => (source.cloud ? source.cloud.info() : null));
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (!source.cloud) return <span className="muted small">Not available in the demo</span>;
  const c = info.data;
  const when = (ms?: number | null) => (ms ? new Date(ms).toLocaleString() : "never");
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      if (ok) setMsg(ok);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setNonce((n) => n + 1);
    }
  };

  if (!c?.connected) {
    return (
      <div className="cloud-form" style={{ display: "grid", gap: 8, maxWidth: 520 }}>
        <input className="input" placeholder="https://trackr-sync.<you>.workers.dev" value={url || c?.url || ""} onChange={(e) => setUrl(e.target.value)} aria-label="Server URL" />
        <input className="input" type="password" placeholder="API token" value={token} onChange={(e) => setToken(e.target.value)} aria-label="API token" autoComplete="off" />
        <div><button className="btn primary" disabled={busy || !(url || c?.url) || !token} onClick={() => run(() => source.cloud!.connect((url || c?.url || "").trim(), token.trim()), "Connected. Restarting…")}>Connect</button></div>
        {msg && <span className="small">{msg}</span>}
      </div>
    );
  }
  const soon = c.reauthBy ? c.reauthBy - Date.now() < 14 * 86_400_000 : false;
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <span className="small">{c.url}</span>
      {c.error ? (
        <span className="pill warn">Can't reach the server: {c.error}</span>
      ) : (
        <>
          <span className="small">
            Spotify: {c.signedIn ? "connected" : <strong>not connected{c.authError ? ` (${c.authError})` : ""}</strong>}
            {c.signedIn && c.reauthBy ? ` · sign in again by ${new Date(c.reauthBy).toLocaleDateString()}` : ""}
          </span>
          {soon && <span className="pill warn">Spotify ends the server's sign-in soon. Click “Connect Spotify” to renew it for 6 months.</span>}
          <span className="small muted">
            Last check {when(c.lastPollAt)}{c.lastPollError ? ` (failed: ${c.lastPollError})` : ""} · last success {when(c.lastSuccessAt)} · every {c.pollEveryMinutes} min · {c.playsOnServer?.toLocaleString()} plays recorded
          </span>
        </>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button className="btn primary" disabled={busy} onClick={() => run(() => source.cloud!.connectSpotify(), "Finish signing in in your browser, then come back here.")}>
          {c.signedIn ? "Renew Spotify sign-in" : "Connect Spotify"}
        </button>
        <button className="btn" disabled={busy} onClick={() => run(() => source.cloud!.disconnect(), "Disconnected. Restarting…")}>{source.kind === "web" ? "Disconnect this device" : "Disconnect this PC"}</button>
      </div>
      {msg && <span className="small">{msg}</span>}
      {source.cloud.createPairingCode && !c.error && <Devices />}
    </div>
  );
}

/** Settings → Sync and devices → This device (web app): storage, versions, download, erase. */
function DevicePanel() {
  const { source } = useData();
  const info = useQuery(["device-info"], () => source.device!.info());
  const [msg, setMsg] = useState<string | null>(null);
  const i = info.data;
  const mb = (n: number | null | undefined) => (n == null ? "–" : `${(n / 1e6).toFixed(1)} MB`);
  return (
    <div style={{ display: "grid", gap: 6 }}>
      {i && (
        <span className="small muted">
          Library {mb(i.dbBytes)} · site storage {mb(i.usage)} of {mb(i.quota)} · {i.persisted ? "protected from automatic clearing" : "the browser may clear it if space runs low (the server keeps a copy)"} · schema v{i.schemaVersion} · SQLite {i.sqlite} · last sync {i.lastPullAt ? new Date(i.lastPullAt).toLocaleString() : "never"}
        </span>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button className="btn" onClick={async () => {
          if (!confirm("Erase Trackr's data in this browser? Your sync server keeps everything; connect again to reload it.")) return;
          await source.device!.erase().catch((e) => setMsg(String(e?.message ?? e)));
        }}>Erase this device</button>
      </div>
      {msg && <span className="small">{msg}</span>}
    </div>
  );
}

function UpdatesRow() {
  const { source } = useData();
  const cur = useQuery(["app-version"], () => source.updates!.current());
  const [state, setState] = useState<string | null>(null);
  const [offer, setOffer] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <span style={{ display: "inline-flex", gap: 10, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
      <span className="small muted">{cur.data ? `Version ${cur.data}` : ""}{state ? ` · ${state}` : ""}</span>
      {offer ? (
        <button className="btn sm primary" disabled={busy} onClick={async () => {
          setBusy(true);
          try { await source.updates!.install((d, t) => setState(t ? `downloading ${Math.round((d / t) * 100)}%` : "installing…")); }
          catch (e) { setState(e instanceof Error ? e.message : String(e)); setBusy(false); }
        }}>Update to {offer}</button>
      ) : (
        <button className="btn sm" disabled={busy} onClick={async () => {
          setBusy(true);
          setState("checking…");
          try {
            const r = await source.updates!.check();
            setOffer(r?.version ?? null);
            setState(r ? `${r.version} available` : "up to date");
          } catch (e) { setState(e instanceof Error ? e.message : String(e)); }
          setBusy(false);
        }}>Check now</button>
      )}
    </span>
  );
}

/** Reads and sets the Windows start-up entry (stored by Windows, so it isn't a normal setting). */
function AutostartToggle() {
  const { source } = useData();
  const [nonce, setNonce] = useState(0);
  const q = useQuery(["autostart", nonce], () => source.system!.autostart.get());
  const [err, setErr] = useState<string | null>(null);
  return (
    <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
      {err && <span className="small muted">{err}</span>}
      <Toggle label="Start with Windows" checked={!!q.data} onChange={async (v) => {
        setErr(null);
        try { await source.system!.autostart.set(v); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
        setNonce((n) => n + 1);
      }} />
    </span>
  );
}

/** Settings → Data → Backup and restore: the desktop's backup folder, or a file for the web app. */
function BackupPanel() {
  const { source } = useData();
  const [nonce, setNonce] = useState(0);
  const list = useQuery(["backups", nonce], async () => (source.backups ? source.backups.list() : null));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const run = async (f: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setMsg(null);
    try {
      await f();
      if (done) setMsg(done);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      setNonce((n) => n + 1);
    }
  };
  const label = (path: string) => {
    const m = /stats-\d+-([\w-]*)\.db$/.exec(path.replace(/\\/g, "/"));
    const l = m?.[1] ?? "";
    return ({ auto: "Automatic", manual: "Manual", "pre-import": "Before import", "pre-restore": "Before restore", "pre-update": "Before update" } as Record<string, string>)[l] ?? (l.startsWith("pre-migrate") ? "Before upgrade" : l || "Backup");
  };
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {source.backups && <button className="btn" disabled={busy} onClick={() => run(() => source.backups!.create(), "Backup saved.")}>Back up now</button>}
        {source.device && (
          <>
            <button className="btn" disabled={busy} onClick={() => run(() => source.device!.download())}>Download a copy</button>
            <button className="btn" disabled={busy} onClick={() => fileRef.current?.click()}>Restore from file…</button>
            <input ref={fileRef} type="file" accept=".db,.sqlite,application/vnd.sqlite3,application/octet-stream" hidden onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f || !confirm(`Replace this browser's library with ${f.name}? Plays from your sync server are pulled again afterwards.`)) return;
              void run(() => source.device!.restore(f));
            }} />
          </>
        )}
      </div>
      {list.data && list.data.length > 0 && (
        <ul className="backup-list">
          {list.data.map((b) => (
            <li key={b.path}>
              <span>{new Date(b.modifiedMs).toLocaleString()}</span>
              <span className="muted small">{label(b.path)} · {(b.bytes / 1e6).toFixed(1)} MB</span>
              <button className="btn sm" disabled={busy} onClick={() => {
                if (!confirm(`Restore the backup from ${new Date(b.modifiedMs).toLocaleString()}? Your current library is backed up first, then Trackr reloads.`)) return;
                void run(() => source.backups!.restore(b.path));
              }}>Restore</button>
            </li>
          ))}
        </ul>
      )}
      {msg && <span className="small">{msg}</span>}
    </div>
  );
}

/** Settings → Sync and devices: add a phone or browser by QR code, and remove devices. */
function Devices() {
  const { source } = useData();
  const [nonce, setNonce] = useState(0);
  const list = useQuery(["devices", nonce], async () => (source.cloud?.devices ? source.cloud.devices() : null));
  const [pair, setPair] = useState<{ code: string; link: string; qr: string; expires: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const make = async () => {
    setErr(null);
    try {
      const { code, expires_at } = await source.cloud!.createPairingCode!();
      const info = await source.cloud!.info();
      const link = `${WEB_APP_URL}#pair=${encodeURIComponent(code)}&server=${encodeURIComponent(info.url ?? "")}`;
      const q = qrcode(0, "M");
      q.addData(link);
      q.make();
      setPair({ code, link, qr: q.createDataURL(5, 4), expires: expires_at });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  const d = list.data;
  return (
    <div style={{ display: "grid", gap: 8, marginTop: 10 }}>
      <strong className="small">Devices</strong>
      {d && !d.migrated && <span className="pill warn">Pairing needs the server update (run npm run db:migrate, then npm run deploy, in cloud).</span>}
      {d?.devices.length ? (
        <ul style={{ display: "grid", gap: 4 }}>
          {d.devices.map((x) => (
            <li key={x.id} className="small" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span>{x.name}{d.me === x.id ? " (this device)" : ""}</span>
              <span className="muted">{x.revoked_at ? `removed ${new Date(x.revoked_at).toLocaleDateString()}` : `last seen ${new Date(x.last_seen_at).toLocaleDateString()}`}</span>
              {!x.revoked_at && source.cloud?.revokeDevice && (
                <button className="btn sm" onClick={async () => {
                  if (!confirm(`Remove ${x.name}? It stops syncing at once and would need pairing again.`)) return;
                  try { await source.cloud!.revokeDevice!(x.id); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
                  setNonce((n) => n + 1);
                }}>Remove</button>
              )}
            </li>
          ))}
        </ul>
      ) : d?.migrated ? <span className="small muted">No paired devices yet.</span> : null}
      <div><button className="btn" onClick={make}>Add a device</button></div>
      {pair && (
        <div className="card" style={{ display: "grid", gap: 8, justifyItems: "start", padding: 14 }}>
          <img src={pair.qr} alt="Pairing QR code" width={180} height={180} style={{ borderRadius: 8, imageRendering: "pixelated" }} />
          <span className="small">Scan with the phone's camera, or open Trackr there and paste this code. It works once, until {new Date(pair.expires).toLocaleTimeString()}.</span>
          <code className="small" style={{ userSelect: "all", wordBreak: "break-all" }}>{pair.code}</code>
        </div>
      )}
      {err && <span className="small">{err}</span>}
    </div>
  );
}
