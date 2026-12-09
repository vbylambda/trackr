import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSize, useTweenArray, useMedia } from "../lib/hooks";
import { useFmt } from "../lib/format";
import { useSettings } from "../state/settings";
import { rampColor } from "../lib/color";
import { Art } from "../components/ui";
import type { Bucket, Granularity, RankBy } from "../data/types";

/* ------------------------------------------------------------ tooltip */

interface Tip {
  x: number;
  y: number;
  content: ReactNode;
}

export function TipBox({ tip, width }: { tip: Tip | null; width: number }) {
  if (!tip) return null;
  const left = Math.min(Math.max(tip.x, 70), Math.max(70, width - 70));
  return (
    <div className="tip glass-pop" style={{ left, top: tip.y }} role="status">
      {tip.content}
    </div>
  );
}

function TipBody({ title, plays, ms, extra }: { title: ReactNode; plays: number; ms: number; extra?: ReactNode }) {
  const fmt = useFmt();
  return (
    <>
      <div className="tip-t">{title}</div>
      <div className="tip-r"><span>Streams</span><b>{fmt.num(plays)}</b></div>
      <div className="tip-r"><span>Minutes</span><b>{fmt.num(ms / 60_000)}</b></div>
      {extra}
    </>
  );
}

const val = (b: { plays: number; ms: number }, by: RankBy) => (by === "plays" ? b.plays : b.ms / 60_000);

export function niceMax(v: number) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
}

/* ------------------------------------------------------------ time series */

export function TimeChart({ data, by, granularity, cumulative = false, height = 240, gaps = [], partialLast = false }: {
  data: Bucket[];
  by: RankBy;
  granularity: Granularity;
  cumulative?: boolean;
  height?: number;
  /** Bucket keys covered by a sync gap, drawn as hatched bands. */
  gaps?: string[];
  /** The last bucket is still in progress (e.g. this week), so draw it dashed. */
  partialLast?: boolean;
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const raw = useMemo(() => {
    const v = data.map((d) => val(d, by));
    if (!cumulative) return v;
    let s = 0;
    return v.map((x) => (s += x));
  }, [data, by, cumulative]);
  const vals = useTweenArray(raw);
  const pad = { l: 44, r: 8, t: 12, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const max = niceMax(Math.max(1, ...raw));
  const n = data.length;
  const x = (i: number) => pad.l + (n <= 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => pad.t + h - (v / max) * h;
  const dashLast = partialLast && !cumulative && n > 2;
  const solidN = dashLast ? n - 1 : n;
  const line = vals.slice(0, solidN).map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const tail = dashLast ? `M${x(n - 2).toFixed(1)},${y(vals[n - 2]).toFixed(1)}L${x(n - 1).toFixed(1)},${y(vals[n - 1]).toFixed(1)}` : "";
  const full = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const area = n ? `${full}L${x(n - 1)},${pad.t + h}L${x(0)},${pad.t + h}Z` : "";
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(w / 90))));
  const short = (k: string) =>
    granularity === "year" ? k : granularity === "month"
      ? new Date(k + "-01T00:00:00Z").toLocaleDateString(undefined, { month: "short", year: "2-digit", timeZone: "UTC" })
      : new Date(k + "T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = (e.currentTarget as SVGRectElement).getBoundingClientRect();
    const px = e.clientX - r.left;
    const i = n <= 1 ? 0 : Math.round((px / r.width) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  };

  const hi = hover !== null ? data[hover] : null;
  const gapSet = new Set(gaps);
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${cumulative ? "Cumulative " : ""}${by === "plays" ? "streams" : "minutes"} over time`}>
          <defs>
            <linearGradient id="tc-fill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="var(--accent)" stopOpacity="0.35" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity="0.02" />
            </linearGradient>
            <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,0.12)" strokeWidth="2" />
            </pattern>
          </defs>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={width - pad.r} y1={y(t)} y2={y(t)} className="grid" />
              <text x={pad.l - 8} y={y(t) + 4} className="axis" textAnchor="end">{fmt.compact(t)}</text>
            </g>
          ))}
          {data.map((d, i) => gapSet.has(d.key) && (
            <rect key={"g" + d.key} x={x(i) - w / Math.max(1, n - 1) / 2} width={w / Math.max(1, n - 1)} y={pad.t} height={h} fill="url(#hatch)" />
          ))}
          <path d={area} fill="url(#tc-fill)" />
          <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {tail && <path d={tail} fill="none" stroke="var(--accent)" strokeWidth={2} strokeDasharray="3 4" strokeLinecap="round" opacity={0.7} />}
          {data.map((d, i) => i % labelEvery === 0 && (
            <text key={d.key} x={x(i)} y={height - 6} className="axis" textAnchor={i === 0 ? "start" : "middle"}>{short(d.key)}</text>
          ))}
          {hover !== null && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + h} className="cursor" />
              <circle cx={x(hover)} cy={y(vals[hover] ?? 0)} r={4.5} fill="var(--accent)" stroke="var(--card)" strokeWidth={2} />
            </g>
          )}
          <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
        </svg>
      )}
      {hi && (
        <TipBox width={width} tip={{
          x: x(hover!),
          y: Math.max(0, y(vals[hover!] ?? 0) - 12),
          content: <TipBody title={fmt.dateKey(hi.key, granularity)} plays={hi.plays} ms={hi.ms}
            extra={cumulative ? <div className="tip-r muted"><span>Running total</span><b>{fmt.num(raw[hover!])}</b></div> : gapSet.has(hi.key) ? <div className="tip-r warn">Sync gap: plays may be missing</div> : dashLast && hover === n - 1 ? <div className="tip-r muted">In progress</div> : null} />,
        }} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------ item history */

/** Integer-friendly axis: a 1/2/5×10ⁿ step giving at most `target` intervals. */
export function niceTicks(maxV: number, target = 4): { max: number; ticks: number[] } {
  if (maxV <= 0) return { max: 1, ticks: [0, 1] };
  const raw = maxV / target;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = Math.max(maxV < 10 ? 1 : 0, [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? 10 * p);
  const max = Math.ceil(maxV / step) * step;
  const ticks: number[] = [];
  for (let t = 0; t <= max + 1e-9; t += step) ticks.push(t);
  return { max, ticks };
}

const UNIT: Record<Granularity, string> = { day: "day", week: "week", month: "month", year: "year" };

/**
 * Per-period bars (or a running total) for one artist, track or album.
 * Expects dense buckets (see densify) so the x axis is real time.
 * Height follows width so it never looks squashed on wide windows or cramped
 * on narrow ones.
 */
export function HistoryChart({ data, by, granularity, cumulative = false, partialLast = false }: {
  data: Bucket[];
  by: RankBy;
  granularity: Granularity;
  cumulative?: boolean;
  partialLast?: boolean;
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const per = useMemo(() => data.map((d) => val(d, by)), [data, by]);
  const raw = useMemo(() => {
    if (!cumulative) return per;
    let s = 0;
    return per.map((x) => (s += x));
  }, [per, cumulative]);
  const vals = useTweenArray(raw);
  const height = Math.round(Math.min(300, Math.max(190, width * 0.3)));
  const n = data.length;
  const { max, ticks } = niceTicks(Math.max(1, ...raw));
  const tickLabels = ticks.map((t) => fmt.compact(t));
  const pad = { l: Math.max(...tickLabels.map((t) => t.length)) * 6.5 + 14, r: 10, t: 16, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const slot = w / Math.max(1, n);
  const cx = (i: number) => pad.l + slot * i + slot / 2;
  const y = (v: number) => pad.t + h - (v / max) * h;
  const bw = Math.max(1, Math.min(28, slot * (slot > 6 ? 0.7 : 0.85)));
  const partial = partialLast && n > 1;
  // Average over finished buckets only, so an in-progress week doesn't drag it down.
  const doneN = partial ? n - 1 : n;
  const avg = doneN ? per.slice(0, doneN).reduce((a, b) => a + b, 0) / doneN : 0;
  const peakIdx = per.indexOf(Math.max(...per));

  const label = (k: string, i: number) => {
    if (granularity === "year") return k;
    if (granularity === "month") {
      const d = new Date(k + "-01T00:00:00Z");
      const showYear = i === 0 || k.endsWith("-01");
      return d.toLocaleDateString(undefined, showYear ? { month: "short", year: "numeric", timeZone: "UTC" } : { month: "short", timeZone: "UTC" });
    }
    return new Date(k + "T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
  };
  const labelW = granularity === "month" ? 64 : 52;
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(w / labelW))));

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = (e.currentTarget as SVGRectElement).getBoundingClientRect();
    const i = Math.floor(((e.clientX - r.left) / r.width) * n);
    setHover(Math.max(0, Math.min(n - 1, i)));
  };

  const line = cumulative ? vals.map((v, i) => `${i ? "L" : "M"}${cx(i).toFixed(1)},${y(v).toFixed(1)}`).join("") : "";
  const area = cumulative && n ? `${line}L${cx(n - 1)},${pad.t + h}L${cx(0)},${pad.t + h}Z` : "";
  const hi = hover !== null ? data[hover] : null;
  const unit = UNIT[granularity];

  return (
    <div className="chart history-chart" ref={ref} style={{ height }}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${cumulative ? "Running total of " : ""}${by === "plays" ? "streams" : "minutes"} per ${unit}`}>
          <defs>
            <linearGradient id="hc-fill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="var(--accent)" stopOpacity="0.32" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity="0.02" />
            </linearGradient>
          </defs>
          {ticks.map((t, i) => (
            <g key={t}>
              <line x1={pad.l} x2={width - pad.r} y1={y(t)} y2={y(t)} className="grid" />
              <text x={pad.l - 8} y={y(t) + 3.5} className="axis" textAnchor="end">{tickLabels[i]}</text>
            </g>
          ))}
          {cumulative ? (
            <>
              <path d={area} fill="url(#hc-fill)" />
              <path d={line} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            </>
          ) : (
            data.map((d, i) => {
              const v = vals[i] ?? 0;
              if (raw[i] <= 0) return null;
              const bh = Math.max(2, (v / max) * h);
              const isPartial = partial && i === n - 1;
              const on = hover === i || (hover === null && i === peakIdx);
              return (
                <rect key={d.key} x={cx(i) - bw / 2} y={pad.t + h - bh} width={bw} height={bh} rx={Math.min(3, bw / 3)}
                  className={`bar ${on ? "on" : ""} ${isPartial ? "partial" : ""}`} />
              );
            })
          )}
          {!cumulative && avg > 0 && n > 2 && <line className="avg-line" x1={pad.l} x2={width - pad.r} y1={y(avg)} y2={y(avg)} />}
          {!cumulative && hover === null && peakIdx >= 0 && per[peakIdx] > 0 && n > 1 && (
            <text x={Math.min(Math.max(cx(peakIdx), pad.l + 12), width - pad.r - 12)} y={y(raw[peakIdx]) - 6} textAnchor="middle" className="axis strong">{fmt.compact(raw[peakIdx])}</text>
          )}
          {data.map((d, i) => {
            if (i % labelEvery !== 0) return null;
            const x0 = cx(i);
            const anchor = x0 - labelW / 2 < pad.l - 6 ? "start" : x0 + labelW / 2 > width ? "end" : "middle";
            return <text key={"l" + d.key} x={anchor === "start" ? Math.max(x0 - slot / 2, pad.l) : anchor === "end" ? width - pad.r : x0} y={height - 7} className={`axis ${hover === i ? "strong" : ""}`} textAnchor={anchor}>{label(d.key, i)}</text>;
          })}
          {hover !== null && cumulative && (
            <g>
              <line x1={cx(hover)} x2={cx(hover)} y1={pad.t} y2={pad.t + h} className="cursor" />
              <circle cx={cx(hover)} cy={y(vals[hover] ?? 0)} r={4.5} fill="var(--accent)" stroke="var(--card)" strokeWidth={2} />
            </g>
          )}
          <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
        </svg>
      )}
      {hi && (
        <TipBox width={width} tip={{
          x: cx(hover!),
          y: Math.max(0, y(raw[hover!] ?? 0) - 12),
          content: <TipBody title={fmt.dateKey(hi.key, granularity)} plays={hi.plays} ms={hi.ms}
            extra={cumulative ? <div className="tip-r muted"><span>Running total</span><b>{fmt.num(raw[hover!])}</b></div> : partial && hover === n - 1 ? <div className="tip-r muted">In progress</div> : null} />,
        }} />
      )}
      <span className="sr-only">{data.filter((d) => d.plays > 0).map((d) => `${d.key}: ${fmt.num(val(d, by))}`).join(", ")}</span>
    </div>
  );
}

/* ------------------------------------------------------------ bars */

export interface BarDatum {
  key: string;
  label: string;
  value: number;
  plays: number;
  ms: number;
  tipTitle?: string;
  note?: string;
}

export function Bars({ data, height = 180, highlightMax = true, valueLabel }: { data: BarDatum[]; height?: number; highlightMax?: boolean; valueLabel?: (v: number) => string }) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const vals = useTweenArray(data.map((d) => d.value));
  const max = Math.max(1e-9, ...data.map((d) => d.value));
  const pad = { t: 18, b: 22 };
  const h = height - pad.t - pad.b;
  const n = data.length;
  const slot = width / Math.max(1, n);
  const bw = Math.min(46, slot * 0.68);
  const maxIdx = data.findIndex((d) => d.value === max);
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(width / 34))));
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && (
        <svg width={width} height={height} role="img">
          <line x1={0} x2={width} y1={pad.t + h} y2={pad.t + h} className="grid" />
          {data.map((d, i) => {
            const bh = Math.max(d.value > 0 ? 2 : 0, ((vals[i] ?? 0) / max) * h);
            const cx = slot * i + slot / 2;
            const on = hover === i || (highlightMax && i === maxIdx && hover === null);
            return (
              <g key={d.key} onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)}>
                <rect x={slot * i} y={pad.t} width={slot} height={h + pad.b} fill="transparent" />
                <rect x={cx - bw / 2} y={pad.t + h - bh} width={bw} height={bh} rx={Math.min(4, bw / 4)} className={`bar ${on ? "on" : ""}`} />
                {i === maxIdx && valueLabel && <text x={cx} y={pad.t + h - bh - 6} textAnchor="middle" className="axis strong">{valueLabel(d.value)}</text>}
                {i % labelEvery === 0 && <text x={cx} y={height - 6} textAnchor="middle" className={`axis ${on ? "strong" : ""}`}>{d.label}</text>}
              </g>
            );
          })}
        </svg>
      )}
      {hover !== null && data[hover] && (
        <TipBox width={width} tip={{
          x: slot * hover + slot / 2,
          y: Math.max(0, pad.t + h - ((vals[hover] ?? 0) / max) * h - 12),
          content: <TipBody title={data[hover].tipTitle ?? data[hover].label} plays={data[hover].plays} ms={data[hover].ms}
            extra={data[hover].note && <div className="tip-r muted">{data[hover].note}</div>} />,
        }} />
      )}
      {n === 0 && <div className="chart-empty">No plays in this period</div>}
      <span className="sr-only">{data.map((d) => `${d.label}: ${fmt.num(d.value)}`).join(", ")}</span>
    </div>
  );
}

/* ------------------------------------------------------------ listening clock */

export function RadialClock({ data, by, size = 300 }: { data: { hour: number; plays: number; ms: number }[]; by: RankBy; size?: number }) {
  const fmt = useFmt();
  const { accent } = useSettings();
  const [hover, setHover] = useState<number | null>(null);
  const raw = data.map((d) => val(d, by));
  const vals = useTweenArray(raw);
  const max = Math.max(1e-9, ...raw);
  const peak = raw.indexOf(Math.max(...raw));
  const c = size / 2;
  const r0 = size * 0.2;
  const r1 = size * 0.47;
  const total = raw.reduce((a, b) => a + b, 0);
  const seg = (i: number, v: number) => {
    const a0 = ((i / 24) * 360 - 90 + 1.2) * (Math.PI / 180);
    const a1 = (((i + 1) / 24) * 360 - 90 - 1.2) * (Math.PI / 180);
    const r = r0 + 4 + (v / max) * (r1 - r0 - 4);
    const p = (rad: number, a: number) => `${(c + rad * Math.cos(a)).toFixed(2)},${(c + rad * Math.sin(a)).toFixed(2)}`;
    return `M${p(r0, a0)}L${p(r, a0)}A${r},${r} 0 0 1 ${p(r, a1)}L${p(r0, a1)}A${r0},${r0} 0 0 0 ${p(r0, a0)}Z`;
  };
  const sel = hover ?? peak;
  const d = data[sel];
  return (
    <div className="clock">
      <svg viewBox={`-18 -18 ${size + 36} ${size + 36}`} width="100%" style={{ maxWidth: size + 36 }} role="img" aria-label={`Listening clock; peak at ${fmt.hour(peak)}`}>
        <circle cx={c} cy={c} r={r1} className="clock-ring" />
        <circle cx={c} cy={c} r={(r0 + r1) / 2} className="clock-ring" />
        {vals.map((v, i) => (
          <path key={i} d={seg(i, v)} fill={rampColor(accent.ramp, raw[i] / max)} className={`clock-seg ${hover === i ? "on" : ""}`}
            onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
        ))}
        {[0, 6, 12, 18].map((h) => {
          const a = ((h / 24) * 360 - 90) * (Math.PI / 180);
          const r = r1 + size * 0.03;
          return <text key={h} x={c + r * Math.cos(a)} y={c + r * Math.sin(a) + 4} textAnchor="middle" className="axis">{fmt.hour(h).replace(":00", "")}</text>;
        })}
        <text x={c} y={c - 4} textAnchor="middle" className="clock-big">{fmt.hour(sel)}</text>
        <text x={c} y={c + 14} textAnchor="middle" className="axis">{hover === null ? "peak hour" : `${fmt.pct(total ? raw[sel] / total : 0)} of ${by === "plays" ? "streams" : "time"}`}</text>
      </svg>
      <div className="readout">
        <span>{fmt.hour(sel)}–{fmt.hour((sel + 1) % 24)}</span>
        <span><b>{fmt.num(d?.plays ?? 0)}</b> streams</span>
        <span><b>{fmt.num((d?.ms ?? 0) / 60_000)}</b> min</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ weekday × hour */

const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function HourHeatmap({ data, by, weekStart }: { data: { weekday: number; hour: number; plays: number; ms: number }[]; by: RankBy; weekStart: 0 | 1 }) {
  const fmt = useFmt();
  const { accent } = useSettings();
  const [sel, setSel] = useState<{ weekday: number; hour: number; plays: number; ms: number } | null>(null);
  const max = Math.max(1e-9, ...data.map((d) => val(d, by)));
  const days = weekStart === 1 ? [1, 2, 3, 4, 5, 6, 0] : [0, 1, 2, 3, 4, 5, 6];
  const get = (w: number, h: number) => data[w * 24 + h];
  // Phones: days across, hours down, so each cell is big enough to tap.
  const tall = useMedia("(max-width: 699px)");
  const cell = (w: number, h: number) => {
    const d = get(w, h);
    const on = sel && sel.weekday === w && sel.hour === h;
    return (
      <button key={`${w}-${h}`} className={`hh-c ${on ? "on" : ""}`} style={{ background: rampColor(accent.ramp, d ? val(d, by) / max : 0) }}
        onPointerEnter={() => d && setSel(d)} onFocus={() => d && setSel(d)} onClick={() => d && setSel(d)}
        aria-label={`${DOW[w]} ${fmt.hour(h)}: ${fmt.num(d?.plays ?? 0)} streams`} />
    );
  };
  const readout = (
    <div className="readout">
      {sel ? (
        <>
          <span>{DOW[sel.weekday]} {fmt.hour(sel.hour)}</span>
          <span><b>{fmt.num(sel.plays)}</b> streams</span>
          <span><b>{fmt.num(sel.ms / 60_000)}</b> min</span>
        </>
      ) : <span className="muted">Hover or tap a cell</span>}
      <Legend />
    </div>
  );
  if (tall) {
    return (
      <div className="hh">
        <div className="hh-grid tall" role="grid" aria-label="Listening by weekday and hour">
          <span />
          {days.map((w) => <span key={w} className="hh-x">{DOW[w]}</span>)}
          {Array.from({ length: 24 }, (_, h) => (
            <div className="hh-row" key={h} role="row">
              <span className="hh-y">{fmt.hour(h).replace(":00", "")}</span>
              {days.map((w) => cell(w, h))}
            </div>
          ))}
        </div>
        {readout}
      </div>
    );
  }
  return (
    <div className="hh">
      <div className="hh-grid" role="grid" aria-label="Listening by weekday and hour">
        <span />
        {Array.from({ length: 24 }, (_, h) => <span key={h} className="hh-x">{h % 3 === 0 ? fmt.hour(h).replace(":00", "") : ""}</span>)}
        {days.map((w) => (
          <div className="hh-row" key={w} role="row">
            <span className="hh-y">{DOW[w]}</span>
            {Array.from({ length: 24 }, (_, h) => {
              const d = get(w, h);
              const on = sel && sel.weekday === w && sel.hour === h;
              return (
                <button key={h} className={`hh-c ${on ? "on" : ""}`} style={{ background: rampColor(accent.ramp, d ? val(d, by) / max : 0) }}
                  onPointerEnter={() => d && setSel(d)} onFocus={() => d && setSel(d)} onClick={() => d && setSel(d)}
                  aria-label={`${DOW[w]} ${fmt.hour(h)}: ${fmt.num(d?.plays ?? 0)} streams`} />
              );
            })}
          </div>
        ))}
      </div>
      <div className="readout">
        {sel ? (
          <>
            <span>{DOW[sel.weekday]} {fmt.hour(sel.hour)}</span>
            <span><b>{fmt.num(sel.plays)}</b> streams</span>
            <span><b>{fmt.num(sel.ms / 60_000)}</b> min</span>
          </>
        ) : <span className="muted">Hover or tap a cell</span>}
        <Legend />
      </div>
    </div>
  );
}

export function Legend() {
  const { accent } = useSettings();
  return (
    <span className="legend" aria-hidden="true">
      less {accent.ramp.slice(1).map((c) => <i key={c} style={{ background: c }} />)} more
    </span>
  );
}

/* ------------------------------------------------------------ calendar */

export function CalendarHeatmap({ year, days, by, weekStart }: { year: number; days: Bucket[]; by: RankBy; weekStart: 0 | 1 }) {
  const fmt = useFmt();
  const { accent } = useSettings();
  const [sel, setSel] = useState<Bucket | null>(null);
  const map = useMemo(() => new Map(days.map((d) => [d.key, d])), [days]);
  const max = Math.max(1e-9, ...days.map((d) => val(d, by)));
  const start = Date.UTC(year, 0, 1);
  const lead = (new Date(start).getUTCDay() - weekStart + 7) % 7;
  const nDays = (Date.UTC(year + 1, 0, 1) - start) / 86_400_000;
  const cells: (string | null)[] = [...Array(lead).fill(null)];
  for (let i = 0; i < nDays; i++) cells.push(new Date(start + i * 86_400_000).toISOString().slice(0, 10));
  const weeks = Math.ceil(cells.length / 7);
  const months: { label: string; col: number }[] = [];
  for (let m = 0; m < 12; m++) {
    const idx = lead + (Date.UTC(year, m, 1) - start) / 86_400_000;
    months.push({ label: new Date(Date.UTC(year, m, 1)).toLocaleDateString(undefined, { month: "short", timeZone: "UTC" }), col: Math.floor(idx / 7) });
  }
  const active = days.filter((d) => d.key.startsWith(String(year))).length;
  // On narrow screens the grid scrolls; start at the most recent weeks.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [year]);
  return (
    <div className="cal">
      <div className="cal-scroll" ref={scroller}>
        <div className="cal-grid" style={{ gridTemplateColumns: `repeat(${weeks}, 1fr)` }}>
          {months.map((m) => <span key={m.label} className="cal-m" style={{ gridColumn: m.col + 1 }}>{m.label}</span>)}
          {Array.from({ length: weeks }, (_, wk) => (
            <div key={wk} className="cal-col">
              {Array.from({ length: 7 }, (_, d) => {
                const k = cells[wk * 7 + d];
                if (!k) return <span key={d} className="cal-c none" />;
                const b = map.get(k);
                return (
                  <button key={d} className={`cal-c ${sel?.key === k ? "on" : ""}`} style={{ background: rampColor(accent.ramp, b ? val(b, by) / max : 0) }}
                    onPointerEnter={() => setSel(b ?? { key: k, plays: 0, ms: 0 })} onClick={() => setSel(b ?? { key: k, plays: 0, ms: 0 })}
                    aria-label={`${k}: ${fmt.num(b?.plays ?? 0)} streams`} />
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <div className="readout">
        {sel ? (
          <>
            <span>{fmt.date(sel.key, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</span>
            <span><b>{fmt.num(sel.plays)}</b> streams</span>
            <span><b>{fmt.num(sel.ms / 60_000)}</b> min</span>
          </>
        ) : <span className="muted">Listened on {fmt.num(active)} days in {year}</span>}
        <Legend />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ sparkline */

export function Sparkline({ values, height = 44 }: { values: number[]; height?: number }) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const v = useTweenArray(values);
  const max = Math.max(1e-9, ...values);
  const n = v.length;
  const x = (i: number) => (n <= 1 ? width / 2 : (i / (n - 1)) * width);
  const y = (val: number) => 3 + (height - 6) * (1 - val / max);
  const line = v.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p).toFixed(1)}`).join("");
  return (
    <div ref={ref} style={{ height }} className="spark">
      {width > 0 && n > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            <linearGradient id="sp-fill" x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="var(--accent)" stopOpacity="0.3" />
              <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={`${line}L${x(n - 1)},${height}L0,${height}Z`} fill="url(#sp-fill)" />
          <path d={line} fill="none" stroke="var(--accent)" strokeWidth={1.6} />
          <circle cx={x(n - 1)} cy={y(v[n - 1])} r={2.8} fill="var(--accent)" />
        </svg>
      )}
    </div>
  );
}

/** Horizontal share bars (platforms etc.): accent for the top item, greys for the rest. */
export function ShareBars({ items }: { items: { label: string; value: number; sub?: string }[] }) {
  const fmt = useFmt();
  const total = items.reduce((a, b) => a + b.value, 0) || 1;
  return (
    <div className="share">
      {items.map((it, i) => (
        <div className="share-r" key={it.label}>
          <span className="share-l">{it.label}</span>
          <span className="share-b"><i style={{ width: `${(it.value / total) * 100}%`, background: i === 0 ? "var(--accent)" : `rgba(255,255,255,${0.42 - i * 0.06})` }} /></span>
          <span className="share-v num">{fmt.pct(it.value / total)}</span>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ top items over time (Top page) */

export interface RankLineSeries {
  id: string;
  name: string;
  color: string;
  image: string | null;
  round?: boolean;
  /** Per-period values in display units (streams or minutes), not summed. */
  values: number[];
}

/**
 * The Top page's "how the top items got there" chart, in the same style as
 * the detail-page HistoryChart: height follows width, ticks on round
 * numbers, tap or hover for a readout. A legend under the chart (not labels
 * at the line ends) keeps the plot full width on a phone; tapping a legend
 * entry picks that line out and shades the area under it.
 */
export function RankLines({ keys, series, by, granularity, cumulative }: {
  keys: string[];
  series: RankLineSeries[];
  by: RankBy;
  granularity: Granularity;
  cumulative: boolean;
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const lines = useMemo(() => series.map((s) => {
    if (!cumulative) return s.values;
    let acc = 0;
    return s.values.map((v) => (acc += v));
  }), [series, cumulative]);
  const n = keys.length;
  const height = Math.round(Math.min(300, Math.max(200, width * 0.32)));
  const { max, ticks } = niceTicks(Math.max(1, ...lines.flat()));
  const tickLabels = ticks.map((t) => fmt.compact(t));
  const pad = { l: Math.max(...tickLabels.map((t) => t.length)) * 6.5 + 14, r: 12, t: 14, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const x = (i: number) => pad.l + (n <= 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => pad.t + h - (v / max) * h;
  const label = (k: string) => granularity === "year" ? k : granularity === "month"
    ? new Date(k + "-01T00:00:00Z").toLocaleDateString(undefined, { month: "short", year: "2-digit", timeZone: "UTC" })
    : new Date(k + "T00:00:00Z").toLocaleDateString(undefined, { day: "numeric", month: "short", timeZone: "UTC" });
  const lw = (keys[0] ? label(keys[0]).length : 6) * 6.5 + 12;
  const labelEvery = n <= 1 ? 1 : Math.max(1, Math.ceil((1.5 * lw * (n - 1)) / Math.max(1, w)));
  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const i = n <= 1 ? 0 : Math.round(((e.clientX - r.left) / r.width) * (n - 1));
    setHover(Math.max(0, Math.min(n - 1, i)));
  };
  const path = (vals: number[]) => vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const at = hover ?? n - 1;
  const order = series.map((s, i) => ({ s, v: lines[i]![at] ?? 0 })).sort((a, b) => b.v - a.v);
  const unit = by === "plays" ? "streams" : "min";
  const fmtV = (v: number) => fmt.num(v);

  return (
    <div className="rank-lines">
      <div className="chart history-chart" ref={ref} style={{ height }}>
        {width > 0 && n > 0 && (
          <svg width={width} height={height} role="img" aria-label={`${cumulative ? "Running total" : "Per " + UNIT[granularity]} of ${unit} for the top ${series.length}`}>
            <defs>
              {series.map((s) => (
                <linearGradient key={s.id} id={`rl-${s.id.replace(/\W/g, "")}`} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor={s.color} stopOpacity={0.28} />
                  <stop offset="100%" stopColor={s.color} stopOpacity={0} />
                </linearGradient>
              ))}
            </defs>
            {ticks.map((t, i) => (
              <g key={t}>
                <line x1={pad.l} x2={pad.l + w} y1={y(t)} y2={y(t)} className="grid" />
                <text x={pad.l - 8} y={y(t) + 4} className="axis" textAnchor="end">{tickLabels[i]}</text>
              </g>
            ))}
            {series.map((s, i) => {
              const d = path(lines[i]!);
              const on = focus === s.id;
              const dim = focus !== null && !on;
              return (
                <g key={s.id} className="rl-line" style={{ opacity: dim ? 0.22 : 1 }}>
                  {on && n > 1 && <path d={`${d}L${x(n - 1)},${pad.t + h}L${x(0)},${pad.t + h}Z`} fill={`url(#rl-${s.id.replace(/\W/g, "")})`} />}
                  <path d={d} fill="none" stroke={s.color} strokeWidth={on ? 3 : 2} strokeLinejoin="round" strokeLinecap="round" />
                  {n > 0 && <circle cx={x(n - 1)} cy={y(lines[i]![n - 1] ?? 0)} r={on ? 4.5 : 3.5} fill={s.color} stroke="var(--card-solid, #141418)" strokeWidth={2} />}
                </g>
              );
            })}
            {keys.map((k, i) => {
              if (i % labelEvery !== 0 && i !== n - 1) return null;
              if (i === n - 1 && i % labelEvery !== 0 && (n - 1) % labelEvery < labelEvery * 0.6) return null;
              return <text key={k} x={x(i)} y={height - 6} className="axis" textAnchor={i === 0 ? "start" : i === n - 1 ? "end" : "middle"}>{label(k)}</text>;
            })}
            {hover !== null && (
              <g pointerEvents="none">
                <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + h} className="cursor" />
                {series.map((s, i) => <circle key={s.id} cx={x(hover)} cy={y(lines[i]![hover] ?? 0)} r={4} fill={s.color} stroke="var(--card-solid, #141418)" strokeWidth={2} />)}
              </g>
            )}
            <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
          </svg>
        )}
      </div>
      <div className="rl-head small muted">
        {hover !== null ? <span>{fmt.dateKey(keys[hover]!, granularity)}</span> : <span>{cumulative ? "Running total at the end of the period" : `Latest ${UNIT[granularity]}`}</span>}
        {hover !== null && <button className="link-btn" onClick={() => setHover(null)}>Back to latest</button>}
      </div>
      <ol className="rl-legend">
        {order.map(({ s, v }, i) => (
          <li key={s.id}>
            <button className={`rl-item ${focus === s.id ? "on" : ""}`} aria-pressed={focus === s.id}
              onClick={() => setFocus((f) => (f === s.id ? null : s.id))}
              onPointerEnter={(e) => e.pointerType === "mouse" && setFocus(s.id)} onPointerLeave={(e) => e.pointerType === "mouse" && setFocus(null)}>
              <span className="rl-swatch" style={{ background: s.color }} aria-hidden="true" />
              <span className="rl-pos num">{i + 1}</span>
              <Art src={s.image} name={s.name} size={26} round={s.round} />
              <span className="rl-name">{s.name}</span>
              <span className="rl-v num"><b>{fmtV(v)}</b> {unit}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
