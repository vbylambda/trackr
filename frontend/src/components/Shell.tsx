import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { Art, Segmented } from "./ui";
import { href, navigate, useSetQuery } from "../state/router";
import { useSettings } from "../state/settings";
import { useData, useQuery } from "../state/data";
import { PRESETS, periodLabel, todayIn, addDays } from "../lib/period";
import type { RankBy, SearchResult } from "../data/types";

export type CompareKind = "artists" | "tracks" | "albums" | "periods";

const NAV = [
  { id: "home", label: "Home", icon: "home" },
  { id: "top", label: "Top", icon: "top" },
  { id: "stats", label: "Stats", icon: "stats" },
  { id: "insights", label: "Insights", icon: "bulb" },
  { id: "settings", label: "Settings", icon: "settings" },
] as const;

export function Sidebar({ active, onSearch }: { active: string; onSearch: () => void }) {
  const { settings, set } = useSettings();
  const collapsed = settings.sidebarCollapsed;
  return (
    <nav className={`sidebar glass-nav ${collapsed ? "collapsed" : ""}`} aria-label="Main">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="8.8" fill="none" stroke="var(--accent)" strokeWidth="1.9" strokeLinecap="round" pathLength={360} strokeDasharray="296 64" transform="rotate(302 12 12)" /><rect x="8.6" y="8.9" width="6.8" height="1.9" rx=".95" fill="currentColor" /><rect x="11.05" y="8.9" width="1.9" height="6.4" rx=".95" fill="currentColor" /></svg>
        </span>
        <span className="brand-name">Trackr</span>
      </div>
      <button className="nav-search" onClick={onSearch} title="Search (Ctrl+K)">
        <Icon name="search" size={16} />
        <span className="nav-label">Search</span>
        <kbd className="nav-label">Ctrl K</kbd>
      </button>
      <ul>
        {NAV.map((n) => (
          <li key={n.id}>
            <a href={href([n.id])} className={active === n.id ? "on" : ""} aria-current={active === n.id ? "page" : undefined} title={n.label}>
              <Icon name={n.icon} size={19} />
              <span className="nav-label">{n.label}</span>
            </a>
          </li>
        ))}
      </ul>
      <button className="nav-collapse" onClick={() => set("sidebarCollapsed", !collapsed)} title={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}>
        <Icon name={collapsed ? "expand" : "collapse"} size={16} />
      </button>
    </nav>
  );
}

export function TabBar({ active }: { active: string }) {
  return (
    <nav className="tabbar glass-nav" aria-label="Main">
      {NAV.map((n) => (
        <a key={n.id} href={href([n.id])} className={active === n.id ? "on" : ""} aria-current={active === n.id ? "page" : undefined}>
          <Icon name={n.icon} size={22} />
          <span>{n.label}</span>
        </a>
      ))}
    </nav>
  );
}

/** Opens the comparison page; sits in the header of the pages it makes sense from. */
export function CompareLink({ kind, period }: { kind: CompareKind; period?: string }) {
  return (
    <a className="btn sm compare-link" href={href(["compare", kind], { p: period })} title={`Compare two ${kind}`}>
      <Icon name="compare" size={15} /> Compare
    </a>
  );
}

/** Sticky glass header: title, period selector and Streams/Minutes toggle. */
export function Header({ title, sub, back, period, by, showControls = true, right }: {
  title: ReactNode;
  sub?: ReactNode;
  back?: boolean;
  period?: string;
  by?: RankBy;
  showControls?: boolean;
  right?: ReactNode;
}) {
  const setQuery = useSetQuery();
  return (
    <header className="topbar glass-bar">
      <div className="topbar-title">
        {back && (
          <button className="icon-btn" onClick={() => history.back()} aria-label="Back">
            <Icon name="back" size={20} />
          </button>
        )}
        <div className="tt">
          <h1>{title}</h1>
          {sub && <div className="tt-sub">{sub}</div>}
        </div>
        {right}
      </div>
      {showControls && by !== undefined && (
        <div className="topbar-ctl">
          {period !== undefined && <PeriodPicker value={period} onChange={(p) => setQuery({ p })} />}
          <Segmented size="sm" label="Rank by" value={by} onChange={(v) => setQuery({ by: v })}
            options={[{ value: "plays", label: "Streams" }, { value: "minutes", label: "Minutes" }]} />
        </div>
      )}
    </header>
  );
}

export function PeriodPicker({ value, onChange }: { value: string; onChange: (p: string) => void }) {
  const { source } = useData();
  const { settings } = useSettings();
  const years = useQuery(["years"], () => source.stats.years()).data ?? [];
  const [open, setOpen] = useState<null | "year" | "custom">(null);
  const today = todayIn(settings.timeZone);
  const cm = /^c(.+)_(.+)$/.exec(value);
  const [from, setFrom] = useState(cm?.[1] ?? addDays(today, -89));
  const [to, setTo] = useState(cm?.[2] ?? today);
  const pop = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !pop.current?.contains(e.target as Node) && setOpen(null);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    setTimeout(() => document.addEventListener("click", close));
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("click", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const isYear = /^y\d{4}$/.test(value);
  return (
    <div className="period" ref={pop}>
      <div className="chips" role="radiogroup" aria-label="Period">
        {PRESETS.map((p) => (
          <button key={p.id} role="radio" aria-checked={value === p.id} className={`chip ${value === p.id ? "on" : ""}`} onClick={() => onChange(p.id)}>
            {p.label}
          </button>
        ))}
        <button className={`chip ${isYear ? "on" : ""}`} aria-haspopup="listbox" aria-expanded={open === "year"} onClick={() => setOpen(open === "year" ? null : "year")}>
          {isYear ? value.slice(1) : "Year"} <Icon name="down" size={13} />
        </button>
        <button className={`chip ${cm ? "on" : ""}`} aria-expanded={open === "custom"} onClick={() => setOpen(open === "custom" ? null : "custom")}>
          {cm ? periodLabel(value) : "Custom"} <Icon name="calendar" size={13} />
        </button>
      </div>
      {open === "year" && (
        <div className="popover glass-pop" role="listbox">
          {years.slice().reverse().map((y) => (
            <button key={y} role="option" aria-selected={value === `y${y}`} className={value === `y${y}` ? "on" : ""} onClick={() => { onChange(`y${y}`); setOpen(null); }}>
              {y}
              {String(y) === today.slice(0, 4) && <small>so far</small>}
            </button>
          ))}
        </div>
      )}
      {open === "custom" && (
        <div className="popover glass-pop custom">
          <label>From<input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
          <label>To<input type="date" value={to} min={from} max={today} onChange={(e) => setTo(e.target.value)} /></label>
          <button className="btn primary" disabled={!from || !to || from > to} onClick={() => { onChange(`c${from}_${to}`); setOpen(null); }}>Apply</button>
        </div>
      )}
    </div>
  );
}

/** Ctrl+K search palette. Jumps straight to a detail page. */
export function SearchPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { source } = useData();
  const [q, setQ] = useState("");
  const [res, setRes] = useState<SearchResult | null>(null);
  const [idx, setIdx] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (open) {
      setQ("");
      setRes(null);
      setTimeout(() => input.current?.focus(), 10);
    }
  }, [open]);
  useEffect(() => {
    if (q.trim().length < 2) return setRes(null);
    let alive = true;
    const t = setTimeout(() => source.stats.search(q.trim()).then((r) => alive && (setRes(r), setIdx(0))), 120);
    return () => { alive = false; clearTimeout(t); };
  }, [q, source]);
  const items = useMemo(() => {
    if (!res) return [];
    return [
      ...res.artists.map((a) => ({ kind: "Artist", label: a.name, sub: "", img: a.imageSmall ?? null, round: true, go: () => navigate(["artist", a.name]) })),
      ...res.tracks.map((t) => ({ kind: "Track", label: t.name, sub: t.artistName, img: t.imageSmall ?? null, round: false, go: () => navigate(["track", t.trackKey]) })),
      ...res.albums.map((a) => ({ kind: "Album", label: a.name, sub: a.artistName, img: a.imageSmall ?? null, round: false, go: () => navigate(["album", a.artistName, a.name]) })),
    ];
  }, [res]);
  if (!open) return null;
  const pick = (i: number) => { items[i]?.go(); onClose(); };
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="palette glass-pop" role="dialog" aria-label="Search" onClick={(e) => e.stopPropagation()}>
        <div className="palette-in">
          <Icon name="search" size={18} />
          <input ref={input} autoFocus value={q} placeholder="Search artists, tracks, albums" onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClose();
              if (e.key === "ArrowDown") { e.preventDefault(); setIdx((i) => Math.min(items.length - 1, i + 1)); }
              if (e.key === "ArrowUp") { e.preventDefault(); setIdx((i) => Math.max(0, i - 1)); }
              if (e.key === "Enter") pick(idx);
            }} />
          <kbd>Esc</kbd>
        </div>
        <ul className="palette-list">
          {items.map((it, i) => (
            <li key={it.kind + it.label + it.sub}>
              <button className={i === idx ? "on" : ""} onMouseEnter={() => setIdx(i)} onClick={() => pick(i)}>
                <Art src={it.img} name={it.label} size={34} round={it.round} />
                <span className="pl-t"><b>{it.label}</b>{it.sub && <small>{it.sub}</small>}</span>
                <span className="pl-k">{it.kind}</span>
              </button>
            </li>
          ))}
          {res && items.length === 0 && <li className="palette-none">No matches for “{q}”</li>}
          {!res && <li className="palette-none">Type at least two letters</li>}
        </ul>
      </div>
    </div>
  );
}
