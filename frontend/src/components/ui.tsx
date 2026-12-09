import { useEffect, useState, type ReactNode, type CSSProperties } from "react";
import { useTween } from "../lib/hooks";
import { useFmt } from "../lib/format";
import { Icon } from "./Icon";
import { href } from "../state/router";

/* ------------------------------------------------------------ artwork */

function hash(s: string) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function initials(name: string) {
  const w = name.replace(/^the\s+/i, "").replace(/[^\p{L}\p{N}\s]/gu, "").split(/\s+/).filter(Boolean);
  return ((w[0]?.[0] ?? "?") + (w[1]?.[0] ?? "")).toUpperCase();
}

/** Square (tracks/albums) or round (artists) art, with a generated placeholder when missing. */
export function Art({ src, name, size = 40, round = false, className = "" }: { src?: string | null; name: string; size?: number | string; round?: boolean; className?: string }) {
  const [failed, setFailed] = useState(false);
  const style: CSSProperties = { width: size, height: size };
  const cls = `art ${round ? "round" : ""} ${className}`;
  if (src && !failed) return <img className={cls} style={style} src={src} alt="" loading="lazy" onError={() => setFailed(true)} draggable={false} />;
  const h = hash(name) % 60;
  return (
    <div className={`${cls} ph`} style={{ ...style, ["--ph-shift" as string]: `${h - 30}deg` }} aria-hidden="true">
      <span style={{ fontSize: typeof size === "number" ? Math.max(10, size * 0.34) : undefined }}>{initials(name)}</span>
    </div>
  );
}

/* ------------------------------------------------------------ layout */

export function Card({ title, action, children, className = "", glass = false, pad = true, loading = false }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; glass?: boolean; pad?: boolean; loading?: boolean }) {
  return (
    <section className={`card ${glass ? "glass" : ""} ${pad ? "" : "nopad"} ${loading ? "is-loading" : ""} ${className}`}>
      {(title || action) && (
        <header className="card-h">
          {title && <h2>{title}</h2>}
          {action && <div className="card-a">{action}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Segmented<T extends string | number>({ value, options, onChange, size = "md", label }: { value: T; options: { value: T; label: ReactNode; title?: string }[]; onChange: (v: T) => void; size?: "sm" | "md"; label?: string }) {
  const idx = Math.max(0, options.findIndex((o) => o.value === value));
  return (
    <div className={`seg seg-${size}`} role="radiogroup" aria-label={label} style={{ ["--n" as string]: options.length, ["--i" as string]: idx }}>
      <span className="seg-thumb" aria-hidden="true" />
      {options.map((o) => (
        <button key={String(o.value)} role="radio" aria-checked={o.value === value} className={o.value === value ? "on" : ""} title={o.title} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Skeleton({ w = "100%", h = 14, r = 6, style }: { w?: number | string; h?: number | string; r?: number; style?: CSSProperties }) {
  return <span className="skel" style={{ width: w, height: h, borderRadius: r, ...style }} />;
}

export function SkeletonRows({ n = 5, art = 40 }: { n?: number; art?: number }) {
  return (
    <div className="skel-rows">
      {Array.from({ length: n }, (_, i) => (
        <div className="skel-row" key={i}>
          <Skeleton w={18} h={12} />
          <Skeleton w={art} h={art} r={6} />
          <div style={{ flex: 1, display: "grid", gap: 6 }}>
            <Skeleton w={`${60 - i * 5}%`} h={12} />
            <Skeleton w={`${35 - i * 3}%`} h={10} />
          </div>
          <Skeleton w={48} h={12} />
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ numbers */

/** Number that counts toward its new value. */
export function Ticker({ value, digits = 0, format }: { value: number; digits?: number; format?: (n: number) => string }) {
  const fmt = useFmt();
  const v = useTween(value);
  return <span className="num">{format ? format(v) : fmt.num(v, digits)}</span>;
}

export function Delta({ cur, prev, invert = false }: { cur: number; prev: number | null | undefined; invert?: boolean }) {
  const fmt = useFmt();
  if (prev === null || prev === undefined) return null;
  if (prev === 0) return cur > 0 ? <span className="delta up">new</span> : null;
  const d = (cur - prev) / prev;
  const up = d >= 0;
  const good = invert ? !up : up;
  return (
    <span className={`delta ${good ? "up" : "down"}`} title={`Previous period: ${fmt.num(prev)}`}>
      <Icon name={up ? "up" : "down"} size={12} />
      {fmt.pct(Math.abs(d), Math.abs(d) < 0.1 ? 1 : 0)}
    </span>
  );
}

/** Rank movement vs the previous equal period. */
export function RankMove({ rank, prev }: { rank: number; prev: number | null | undefined }) {
  if (prev === undefined) return <span className="rmove" />;
  if (prev === null) return <span className="rmove new" title="New entry this period">NEW</span>;
  const d = prev - rank;
  if (d === 0) return <span className="rmove same" title="Same rank as previous period" />;
  return (
    <span className={`rmove ${d > 0 ? "up" : "down"}`} title={`${d > 0 ? "Up" : "Down"} ${Math.abs(d)} from #${prev}`}>
      <Icon name={d > 0 ? "up" : "down"} size={11} />
      {Math.abs(d)}
    </span>
  );
}

export function Stat({ label, value, sub, title, big = false }: { label: string; value: ReactNode; sub?: ReactNode; title?: string; big?: boolean }) {
  return (
    <div className={`stat ${big ? "big" : ""}`} title={title}>
      <div className="stat-l">{label}</div>
      <div className="stat-v">{value}</div>
      {sub && <div className="stat-s">{sub}</div>}
    </div>
  );
}

export function Empty({ icon = "music", title, children }: { icon?: string; title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Icon name={icon} size={28} />
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
  );
}

export function SeeAll({ to, label = "See all" }: { to: [(string | number)[], Record<string, string | undefined>?]; label?: string }) {
  return (
    <a className="see-all" href={href(to[0], to[1])}>
      {label}
      <Icon name="chevron" size={14} />
    </a>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button role="switch" aria-checked={checked} aria-label={label} className={`toggle ${checked ? "on" : ""}`} onClick={() => onChange(!checked)}>
      <span />
    </button>
  );
}

/** Centred dialog over a dimmed page; Escape or a click outside closes it. */
export function Modal({ title, children, onClose, wide = false }: { title: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [onClose]);
  return (
    <div className="modal-back" onClick={onClose}>
      <div className={`dialog glass-pop${wide ? " wide" : ""}`} role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}
