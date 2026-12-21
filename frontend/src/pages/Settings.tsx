import qrcode from "qrcode-generator";
import { WEB_APP_URL, type EnrichmentStatus } from "../data/types";
import { useState, type ReactNode, useRef } from "react";
import { Header } from "../components/Shell";
import { Card, Segmented, Toggle } from "../components/ui";
import { Icon } from "../components/Icon";
import { useSettings, DEFAULTS, type Settings as S, type HomeModule, type StatsChart, GROUPS } from "../state/settings";
import { useData, useQuery } from "../state/data";
import { useFmt } from "../lib/format";
import { parseHex } from "../lib/color";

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

interface Row {
  label: string;
  desc?: ReactNode;
  adv?: boolean;
  keys?: string;
  full?: boolean;
  render: () => ReactNode;
}
interface Group {
  id: keyof typeof GROUPS | "data" | "system" | "cloud";
  title: string;
  icon: string;
  note?: ReactNode;
  rows: Row[];
}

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

export function SettingsPage() {
  const ctx = useSettings();
  const { settings: s, set, resetGroup, accent } = ctx;
  const { source } = useData();
  const fmt = useFmt();
  const [q, setQ] = useState("");
  const [adv, setAdv] = useState<Record<string, boolean>>({});
  const [hexDraft, setHexDraft] = useState(s.accent);
  const enrich = useQuery(["enrich"], async () => (source.enrichmentStatus ? source.enrichmentStatus() : null));
  const gaps = useQuery(["gaps"], async () => (source.syncGaps ? source.syncGaps() : []));
  const countingChanged = s.minPlaySec !== DEFAULTS.minPlaySec || s.includeEstimated !== DEFAULTS.includeEstimated || s.includeIncognito !== DEFAULTS.includeIncognito;

  const seg = <K extends keyof S>(k: K, opts: { value: S[K] & (string | number); label: string }[]) => () => (
    <Segmented size="sm" value={s[k] as S[K] & (string | number)} onChange={(v) => set(k, v as S[K])} options={opts} />
  );
  const tog = (k: keyof S) => () => <Toggle checked={!!s[k]} onChange={(v) => set(k, v as never)} />;
  const slider = (k: keyof S, min: number, max: number, step: number, unit: string) => () => (
    <div className="slider">
      <input type="range" min={min} max={max} step={step} value={s[k] as number} onChange={(e) => set(k, Number(e.target.value) as never)} aria-label={String(k)} />
      <span className="num">{s[k] as number}{unit}</span>
    </div>
  );

  const groups: Group[] = [
    {
      id: "appearance", title: "Appearance", icon: "sparkle",
      rows: [
        {
          label: "Accent colour", keys: "color colour hex theme", full: true,
          desc: accent.adjusted ? <span className="warn">This colour is dark against cards ({accent.contrastOnCard.toFixed(1)}:1). Text and thin lines use a lighter version ({accent.accentText}) so they stay readable.</span> : "Drives tabs, toggles, chart lines, ranks and focus rings.",
          render: () => (
            <div className="accent-pick">
              <div className="swatches">
                {PRESETS.map((p) => (
                  <button key={p.hex} className={`swatch ${s.accent.toLowerCase() === p.hex ? "on" : ""}`} style={{ background: p.hex }} title={p.name} aria-label={p.name}
                    onClick={() => { set("accent", p.hex); setHexDraft(p.hex); }}>
                    {s.accent.toLowerCase() === p.hex && <Icon name="check" size={14} />}
                  </button>
                ))}
              </div>
              <div className="hex">
                <label className="hex-eye" title="Pick any colour">
                  <input type="color" value={s.accent} onChange={(e) => { set("accent", e.target.value); setHexDraft(e.target.value); }} aria-label="Colour picker" />
                  <span style={{ background: s.accent }} />
                </label>
                <input className={`input ${parseHex(hexDraft) ? "" : "bad"}`} value={hexDraft} spellCheck={false} maxLength={7} aria-label="Hex colour"
                  onChange={(e) => { setHexDraft(e.target.value); const v = e.target.value.startsWith("#") ? e.target.value : "#" + e.target.value; if (parseHex(v) && v.length === 7) set("accent", v.toLowerCase()); }} />
                <div className="ramp" aria-hidden="true">{accent.ramp.map((c) => <i key={c} style={{ background: c }} />)}</div>
              </div>
            </div>
          ),
        },
        { label: "Glass", desc: "Blur on navigation, the header, now playing and popovers. Data cards always stay opaque.", keys: "acrylic blur transparency mica", render: seg("glass", [{ value: "off", label: "Off" }, { value: "subtle", label: "Subtle" }, { value: "full", label: "Full" }]) },
        { label: "Background", desc: s.background === "mica" ? "Mica needs the desktop app's window effect; in a browser it falls back to Ambient." : "What sits behind the app.", keys: "mica wallpaper", render: seg("background", [{ value: "solid", label: "Solid" }, { value: "ambient", label: "Ambient" }, { value: "mica", label: "Mica" }, { value: "cover", label: "Cover art" }]) },
        { label: "Density", keys: "compact spacing", render: seg("density", [{ value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" }]) },
        { label: "Duration unit", desc: "Auto shows hours above 6,000 minutes.", keys: "minutes hours", render: seg("durationUnit", [{ value: "auto", label: "Auto" }, { value: "minutes", label: "Minutes" }, { value: "hours", label: "Hours" }]) },
        { label: "Accent from album art", desc: "Takes the accent from the now-playing cover. Off keeps one consistent colour.", adv: true, render: tog("accentFromArt") },
        { label: "Corner radius", adv: true, keys: "rounded", render: slider("radius", 4, 20, 1, " px") },
        { label: "Text size", adv: true, keys: "font scale", render: slider("fontScale", 90, 115, 5, "%") },
        { label: "Motion", desc: "System follows your OS “reduce motion” setting.", adv: true, keys: "animation reduce", render: seg("motion", [{ value: "system", label: "System" }, { value: "reduce", label: "Reduced" }, { value: "full", label: "Full" }]) },
        { label: "Number format", desc: `Example: ${fmt.num(1234567)}`, adv: true, keys: "thousands separator", render: seg("numberFormat", [{ value: "locale", label: "System" }, { value: "comma", label: "1,234" }, { value: "space", label: "1 234" }, { value: "plain", label: "1234" }]) },
      ],
    },
    {
      id: "layout", title: "Layout", icon: "grid",
      rows: [
        { label: "Home modules", desc: "Drag or use the arrows to reorder. The eye shows or hides a module.", keys: "reorder hide", full: true, render: () => <Reorder list={s.homeModules} names={HOME_NAMES} onChange={(l) => set("homeModules", l)} /> },
        { label: "Default ranking", keys: "streams minutes sort", render: seg("defaultRank", [{ value: "plays", label: "Streams" }, { value: "minutes", label: "Minutes" }]) },
        { label: "Top list length on Home", render: seg("homeListLength", [{ value: 5, label: "5" }, { value: 10, label: "10" }]) },
        { label: "Top page view", render: seg("topView", [{ value: "list", label: "List" }, { value: "grid", label: "Grid" }]) },
        { label: "Open on launch", keys: "default tab start", render: seg("defaultTab", [{ value: "home", label: "Home" }, { value: "top", label: "Top" }, { value: "stats", label: "Stats" }]) },
        { label: "Stats charts", desc: "Charts are also hidden automatically when they'd show a single bar.", full: true, adv: true, render: () => <Reorder list={s.statsCharts} names={CHART_NAMES} onChange={(l) => set("statsCharts", l)} /> },
        { label: "Home period", adv: true, render: seg("homePeriod", [{ value: "4w", label: "4 weeks" }, { value: "6m", label: "6 months" }, { value: "1y", label: "1 year" }]) },
        { label: "Podium for top 3", adv: true, render: tog("podium") },
        { label: "Share bars behind rows", desc: "A faint bar showing each row's size relative to #1.", adv: true, render: tog("showShareBars") },
        { label: "Rank-change arrows", desc: "Compares with the previous equal-length period. Hidden on All time.", adv: true, render: tog("showRankChange") },
        { label: "Collapsed sidebar", adv: true, render: tog("sidebarCollapsed") },
      ],
    },
    {
      id: "counting", title: "What counts as a stream", icon: "music",
      note: countingChanged ? <><Icon name="info" size={15} /> These settings change every number in the app.</> : "These settings change every number in the app.",
      rows: [
        { label: "Minimum play length", desc: "Plays shorter than this don't count. Spotify's own threshold is 30 s.", keys: "threshold seconds", render: slider("minPlaySec", 0, 60, 5, " s") },
        { label: "Include estimated plays", desc: "Spotify doesn't say how long live plays lasted. Trackr uses the track's length, or the time since your previous play if that is shorter, until your next export import.", keys: "api", render: tog("includeEstimated") },
        { label: "Include private sessions", keys: "incognito", render: tog("includeIncognito") },
      ],
    },
    {
      id: "insights", title: "Insights", icon: "bulb",
      note: "Tune the Insights tab and the charts on Top and Stats.",
      rows: [
        { label: "List length", desc: "Rows shown in each Insights list before “Show more”.", keys: "top 5 expand rows", render: seg("insightListLength", [{ value: 3, label: "3" }, { value: 5, label: "5" }, { value: 10, label: "10" }]) },
        { label: "Notable artist", desc: "Minimum streams in the period for an artist to appear in gap, average and date lists.", keys: "threshold notability minimum", render: slider("notableArtist", 1, 200, 1, " streams") },
        { label: "Notable track", keys: "threshold notability minimum", render: slider("notableTrack", 1, 100, 1, " streams") },
        { label: "Notable album", keys: "threshold notability minimum", render: slider("notableAlbum", 1, 200, 1, " streams") },
        { label: "Session break", desc: "Silence that ends a listening session.", keys: "session gap", render: slider("sessionGapMin", 5, 120, 5, " min") },
        { label: "Cumulative chart on Top", desc: "How many of the top items get a line.", keys: "lines", render: seg("cumulativeTopN", [{ value: 3, label: "3" }, { value: 5, label: "5" }, { value: 8, label: "8" }]) },
        { label: "Ask before deleting one stream", desc: "Deleting several always asks. Every delete can be undone.", keys: "confirm edit streams", render: tog("confirmSingleDelete") },
        { label: "On this day looks ahead", adv: true, desc: "When nothing has an anniversary today, show the next ones within this many days.", keys: "anniversary", render: slider("anniversaryWindowDays", 0, 60, 1, " days") },
        { label: "Unusual-artist minimum", adv: true, desc: "Average streams per month an artist needs for the z-score chart.", keys: "z score statistically unlikely", render: slider("zMinAvg", 0.5, 10, 0.5, "/month") },
        { label: "Bar chart race size", adv: true, keys: "race", render: seg("raceTopN", [{ value: 5, label: "5" }, { value: 10, label: "10" }, { value: 15, label: "15" }]) },
        { label: "Bar chart race pace", adv: true, desc: "Time per month at 1× speed.", keys: "race speed", render: slider("raceFrameMs", 200, 2000, 100, " ms") },
      ],
    },
    {
      id: "time", title: "Time", icon: "clock",
      rows: [
        { label: "Week starts on", render: seg("weekStart", [{ value: 1, label: "Monday" }, { value: 0, label: "Sunday" }]) },
        { label: "Clock", render: seg("clock", [{ value: "24", label: "24-hour" }, { value: "12", label: "12-hour" }]) },
        { label: "Average per day uses", desc: "Calendar days means a week off lowers your average.", keys: "average mean", render: seg("avgBasis", [{ value: "calendar", label: "All days" }, { value: "active", label: "Listening days" }]) },
        { label: "Time zone", desc: "Trackr always uses UK time, switching to BST and back automatically, so every device shows the same days and hours.", keys: "timezone tz bst gmt", render: () => <span className="pill">UK time</span> },
      ],
    },
    {
      id: "data", title: "Data", icon: "upload",
      rows: [
        { label: "Source", desc: source.label, render: () => <span className={`pill ${source.kind === "demo" ? "warn" : ""}`}>{source.kind === "demo" ? "Demo" : "Your library"}</span> },
        {
          label: source.kind === "web" ? "Import Spotify export" : "Import export folder",
          desc: source.kind === "web" ? "The zip from Spotify's “Extended streaming history” email, or the JSON files in it. Re-importing is safe; duplicates are skipped." : "Your Spotify “Extended streaming history” folder. Re-importing is safe; duplicates are skipped.",
          keys: "import json zip",
          render: () => source.importExport ? <button className="btn" onClick={() => source.importExport!()}>{source.kind === "web" ? "Choose file…" : "Choose folder…"}</button> : <span className="muted small">Desktop app only</span>,
        },
        ...(source.device ? [{ label: "This device", keys: "storage diagnostics download erase reset browser", full: true, render: () => <DevicePanel /> }] : []),
        {
          label: "Edit library", desc: "Fix the track, time or length of a stream, delete streams (for example when someone else used your account), and merge duplicate tracks, albums and artists. Every change can be undone.", keys: "delete remove fix edit plays history merge duplicates remaster deluxe",
          render: () => source.edits ? <a className="btn" href="#/streams">Open editor</a> : <span className="muted small">Not available</span>,
        },
        {
          label: "Artwork", keys: "enrichment images",
          desc: enrich.data ? artworkStatus(enrich.data, fmt, s.timeZone, s.clock) : "–",
          render: () => enrich.data ? <div className="meter"><i style={{ width: `${(enrich.data.tracksDone / Math.max(1, enrich.data.tracksTotal)) * 100}%` }} /></div> : null,
        },
        {
          label: "Sync gaps", keys: "missing", full: (gaps.data?.length ?? 0) > 0,
          desc: gaps.data?.length ? "Periods where the live sync may have missed plays. Re-import your export to fill them." : "No gaps found.",
          render: () => gaps.data?.length ? (
            <ul className="gaps">{gaps.data.map((g) => <li key={g.from}><Icon name="info" size={14} />{new Date(g.from).toLocaleString()} – {new Date(g.to).toLocaleString()}</li>)}</ul>
          ) : null,
        },
        ...(source.simulatePlay ? [{ label: "Simulate a new play", desc: "Demo only: adds a play now so you can watch every screen update.", render: () => <button className="btn" onClick={() => source.simulatePlay!()}>Add play</button> }] : []),
        ...(source.backups || source.device ? [{
          label: "Backup and restore", keys: "backup restore copy database download", full: true,
          desc: source.backups ? "Backups are taken automatically before imports and upgrades, and on a schedule. Restoring backs up the current library first." : "Save a copy of this browser's library, or replace it with a copy from here or a desktop backup (stats-….db).",
          render: () => <BackupPanel />,
        }] : []),
      ],
    },
    {
      id: "cloud", title: "Sync server", icon: "link",
      note: "Your own always-on server records plays every 15 minutes even when your devices are off, and keeps every device in step: plays, stream edits and settings. Text size, density, background and the sidebar stay per device.",
      rows: [
        { label: "Server", keys: "cloud sync worker cloudflare devices always on", full: true, render: () => <CloudPanel /> },
      ],
    },
    {
      id: "spotify", title: "Spotify", icon: "link",
      rows: [
        { label: "Connection", render: () => source.spotify ? <button className="btn" onClick={() => source.spotify!.connect()}>Connect</button> : <span className="muted small">{source.kind === "web" ? "Connect to your sync server first" : "Desktop app only"}</span> },
        ...(source.kind === "web" ? [] : [{ label: "Sync every", keys: "poll interval", desc: "Only used when no sync server is connected.", render: slider("pollMinutes", 5, 60, 5, " min") }]),
        { label: "Now playing refresh", desc: "How often to ask Spotify while the window is visible. It slows to 60 s when hidden.", adv: true, render: slider("nowPlayingSec", 3, 30, 1, " s") },
      ],
    },
    ...(source.system ? [{
      id: "system", title: "System", icon: "settings" as const,
      rows: [
        ...(source.updates ? [{ label: "Updates", desc: "Trackr checks GitHub for a new version every few hours and offers it at the top of the window. Updates are signed; anything else is refused.", keys: "update version upgrade release", render: () => <UpdatesRow /> }] : []),
        { label: "Start with Windows", desc: "Opens Trackr minimised when you sign in to Windows.", keys: "autostart startup login boot", render: () => <AutostartToggle /> },
        { label: "Minimise to tray", desc: "Closing the window keeps Trackr running in the system tray, so now playing and sync carry on. Quit from the tray icon.", keys: "tray close background", render: tog("closeToTray") },
      ],
    }] : []),
  ];

  const needle = q.trim().toLowerCase();
  const match = (g: Group, r: Row) => !needle || `${g.title} ${r.label} ${r.keys ?? ""} ${typeof r.desc === "string" ? r.desc : ""}`.toLowerCase().includes(needle);

  return (
    <>
      <Header title="Settings" sub="Changes apply instantly" showControls={false}
        right={<div className="search-in"><Icon name="search" size={15} /><input placeholder="Search settings" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search settings" /></div>} />
      <div className="page settings">
        {groups.map((g) => {
          const rows = g.rows.filter((r) => match(g, r));
          if (!rows.length) return null;
          const basic = needle ? rows : rows.filter((r) => !r.adv);
          const more = needle ? [] : rows.filter((r) => r.adv);
          const open = adv[g.id];
          return (
            <Card key={g.id} className="set-group" title={<><Icon name={g.icon} size={16} /> {g.title}</>}
              action={g.id in GROUPS ? <button className="link-btn" onClick={() => resetGroup(g.id as keyof typeof GROUPS)}>Reset to default</button> : undefined}>
              {g.note && <p className={`set-note ${g.id === "counting" && countingChanged ? "warn" : ""}`}>{g.note}</p>}
              {[...basic, ...(open ? more : [])].map((r) => (
                <div key={r.label} className={`set-row ${r.full ? "full" : ""}`}>
                  <div className="set-l"><span>{r.label}</span>{r.desc && <small>{r.desc}</small>}</div>
                  <div className="set-c">{r.render()}</div>
                </div>
              ))}
              {more.length > 0 && (
                <button className="adv-btn" onClick={() => setAdv((a) => ({ ...a, [g.id]: !open }))} aria-expanded={!!open}>
                  <Icon name={open ? "up" : "down"} size={14} /> {open ? "Fewer options" : `Advanced (${more.length})`}
                </button>
              )}
            </Card>
          );
        })}
      </div>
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

/** Settings → Sync server: connect this device to the always-on server and show its health. */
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

/** Settings → Data → This device (web app): storage, versions, download, erase. */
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
      <Toggle checked={!!q.data} onChange={async (v) => {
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

/** Settings → Sync server: add a phone or browser by QR code, and remove devices. */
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
