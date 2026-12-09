import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSize, useTweenArray } from "../lib/hooks";
import { useFmt } from "../lib/format";
import { useSettings } from "../state/settings";
import { TipBox } from "./charts";
import {
  AreaWash, ChartEmpty, Crosshair, Dot, Key, LINE_W, XLabels, YGrid, barPath, barWidth, chartHeight, hbarPath,
  linePath, niceTicks, placeXLabels, timeLabeler, useSvgId, yPad,
} from "./kit";
import { Icon } from "../components/Icon";
import { Segmented } from "../components/ui";
import type { Granularity } from "../data/types";

/** Pointer x → nearest point index on a line chart whose points run edge to edge. */
const pointAt = (e: React.PointerEvent<SVGRectElement>, n: number) => {
  const r = e.currentTarget.getBoundingClientRect();
  const i = n <= 1 ? 0 : Math.round(((e.clientX - r.left) / r.width) * (n - 1));
  return Math.max(0, Math.min(n - 1, i));
};

/* ------------------------------------------------------------ colour */

/**
 * Categorical palette (dark-surface steps of the dataviz reference palette,
 * validated for colour-vision deficiency on adjacent pairs). Colour follows
 * the entity, never its rank: the caller fixes the order once per chart.
 * Anything past the eighth entity folds into a neutral "Other".
 */
export const CATEGORICAL = ["#338ced", "#e76624", "#00a888", "#d28e05", "#e24d8b", "#0aac23", "#9887ef", "#eb6263"];
export const OTHER = "#5c5c66";

/** Gives the first 8 ids (in importance order) a fixed colour each; the rest are "Other". */
export function colorMap(idsByImportance: string[]): (id: string | null | undefined) => string {
  const m = new Map<string, string>();
  for (const id of idsByImportance) {
    if (m.size >= CATEGORICAL.length) break;
    if (!m.has(id)) m.set(id, CATEGORICAL[m.size]!);
  }
  return (id) => (id && m.get(id)) || OTHER;
}

export function LegendRow({ items, other, line = false }: { items: { label: string; color: string; sub?: string }[]; other?: boolean; line?: boolean }) {
  return (
    <ul className="clegend">
      {items.map((it) => (
        <li key={it.label}><Key color={it.color} line={line} /><span>{it.label}</span>{it.sub && <small>{it.sub}</small>}</li>
      ))}
      {other && <li><Key color={OTHER} line={line} /><span>Other</span></li>}
    </ul>
  );
}

/* ------------------------------------------------------------ coloured bars */

export interface ColorBar {
  key: string;
  label: string;
  value: number;
  color: string;
  tip: ReactNode;
}

/** Vertical bars, one colour per bar (by entity), hover tooltip. Values must be zero or more. */
export function ColorBars({ data, height: fixedH, yFormat, yLabel, granularity }: {
  data: ColorBar[];
  height?: number;
  yFormat?: (v: number) => string;
  yLabel?: string;
  /** When the keys are time buckets, label the axis like every other time axis. */
  granularity?: Granularity;
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const vals = useTweenArray(data.map((d) => d.value));
  const f = yFormat ?? ((v: number) => fmt.compact(v));
  const height = fixedH ?? chartHeight(width, { min: 210, max: 280 });
  const { max, ticks } = niceTicks(Math.max(0, ...data.map((d) => d.value)));
  const tickLabels = ticks.map(f);
  const pad = { l: yPad(tickLabels), r: 4, t: 12, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const n = data.length;
  const slot = w / Math.max(1, n);
  const bw = barWidth(slot);
  const xl = placeXLabels(n, (i) => pad.l + slot * i + slot / 2, granularity ? timeLabeler(data.map((d) => d.key), granularity) : (i) => data[i]!.label, pad.l, width - pad.r);
  const y = (v: number) => pad.t + h - (v / max) * h;
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} role="img" aria-label={yLabel}>
          <YGrid ticks={ticks} labels={tickLabels} x0={pad.l} x1={width - pad.r} y={y} />
          {data.map((d, i) => {
            const cx = pad.l + slot * i + slot / 2;
            const v = Math.max(0, vals[i] ?? 0);
            const bh = v > 0 ? Math.max(2, (v / max) * h) : 0;
            return (
              <g key={d.key} onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)}>
                <rect x={pad.l + slot * i} y={pad.t} width={slot} height={h + pad.b} fill="transparent" />
                <path d={barPath(cx - bw / 2, pad.t + h - bh, bw, bh)} fill={d.color} className="cbar" opacity={hover === null || hover === i ? 1 : 0.4} />
              </g>
            );
          })}
          <XLabels labels={xl} y={height - 7} hover={hover} />
        </svg>
      )}
      {hover !== null && data[hover] && (
        <TipBox width={width} tip={{ x: pad.l + slot * hover + slot / 2, y: Math.max(0, y(Math.max(0, data[hover].value)) - 12), content: data[hover].tip }} />
      )}
      {n === 0 && <ChartEmpty />}
    </div>
  );
}

/* ------------------------------------------------------------ multi-line */

export interface LineSeries {
  id: string;
  name: string;
  color: string;
  values: number[];
}

/**
 * One or more lines on one shared y-axis (never two scales). Crosshair
 * tooltip lists every series at that point. Up to 5 series get direct
 * labels at the line end, and a legend is always shown for 2+.
 */
export function MultiLine({ keys, series, granularity, height: fixedH, yFormat, area = false, valueLabel = "Value" }: {
  keys: string[];
  series: LineSeries[];
  granularity: Granularity;
  height?: number;
  yFormat?: (v: number) => string;
  area?: boolean;
  valueLabel?: string;
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const fillId = useSvgId("ml");
  const [hover, setHover] = useState<number | null>(null);
  const f = yFormat ?? ((v: number) => fmt.compact(v));
  const direct = series.length > 1 && series.length <= 5;
  const height = fixedH ?? chartHeight(width);
  const { max, ticks } = niceTicks(Math.max(0, ...series.flatMap((s) => s.values)));
  const tickLabels = ticks.map(f);
  const pad = { l: yPad(tickLabels), r: direct ? 96 : 10, t: 12, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const n = keys.length;
  const x = (i: number) => pad.l + (n <= 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => pad.t + h - (v / max) * h;
  const xl = placeXLabels(n, x, timeLabeler(keys, granularity), pad.l, pad.l + w);
  const single = series.length === 1 ? series[0] : undefined;
  // Keep end labels from overlapping: sort by end value and push apart.
  const ends = useMemo(() => {
    if (!direct) return [];
    const e = series.map((s) => ({ s, y: y(s.values[n - 1] ?? 0) })).sort((a, b) => a.y - b.y);
    for (let i = 1; i < e.length; i++) if (e[i]!.y - e[i - 1]!.y < 13) e[i]!.y = e[i - 1]!.y + 13;
    return e;
  }, [series, n, max, h]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${valueLabel} over time`}>
          {single && <defs><AreaWash id={fillId} color={single.color} /></defs>}
          <YGrid ticks={ticks} labels={tickLabels} x0={pad.l} x1={pad.l + w} y={y} />
          {series.map((s) => {
            const d = linePath(s.values, x, y);
            return (
              <g key={s.id}>
                {area && single && n > 1 && <path d={`${d}L${x(n - 1)},${pad.t + h}L${x(0)},${pad.t + h}Z`} fill={`url(#${fillId})`} />}
                <path d={d} fill="none" stroke={s.color} strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round" />
              </g>
            );
          })}
          {ends.map(({ s, y: ly }) => (
            <text key={s.id} x={pad.l + w + 8} y={ly + 4} className="axis line-label">{s.name.length > 13 ? s.name.slice(0, 12) + "…" : s.name}</text>
          ))}
          <XLabels labels={xl} y={height - 7} hover={hover} />
          {hover !== null && (
            <g>
              <Crosshair x={x(hover)} y0={pad.t} y1={pad.t + h} />
              {series.map((s) => <Dot key={s.id} cx={x(hover)} cy={y(s.values[hover] ?? 0)} color={s.color} />)}
            </g>
          )}
          <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={(e) => setHover(pointAt(e, n))} onPointerDown={(e) => setHover(pointAt(e, n))} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
        </svg>
      )}
      {hover !== null && keys[hover] && (
        <TipBox width={width} tip={{
          x: x(hover),
          y: Math.max(0, Math.min(...series.map((s) => y(s.values[hover] ?? 0))) - 12),
          content: (
            <>
              <div className="tip-t">{fmt.dateKey(keys[hover], granularity)}</div>
              {series.slice().sort((a, b) => (b.values[hover] ?? 0) - (a.values[hover] ?? 0)).slice(0, 10).map((s) => (
                <div className="tip-r" key={s.id}><span>{series.length > 1 && <Key color={s.color} line />}{series.length > 1 ? s.name : valueLabel}</span><b>{f(s.values[hover] ?? 0)}</b></div>
              ))}
            </>
          ),
        }} />
      )}
      {n === 0 && <ChartEmpty />}
    </div>
  );
}

/* ------------------------------------------------------------ stacked area */

export function StackedArea({ keys, layers, granularity, height: fixedH, yFormat, totalLabel = "Total" }: {
  keys: string[];
  layers: { id: string; label: string; color: string; values: number[] }[];
  granularity: Granularity;
  height?: number;
  yFormat?: (v: number) => string;
  totalLabel?: string;
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const f = yFormat ?? ((v: number) => fmt.compact(v));
  const height = fixedH ?? chartHeight(width);
  const n = keys.length;
  const totals = keys.map((_, i) => layers.reduce((a, l) => a + (l.values[i] ?? 0), 0));
  const { max, ticks } = niceTicks(Math.max(0, ...totals));
  const tickLabels = ticks.map(f);
  const pad = { l: yPad(tickLabels), r: 10, t: 12, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const x = (i: number) => pad.l + (n <= 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => pad.t + h - (v / max) * h;
  const xl = placeXLabels(n, x, timeLabeler(keys, granularity), pad.l, pad.l + w);
  const base = new Array(n).fill(0) as number[];
  const paths = layers.map((l) => {
    const lo = base.slice();
    const hi = lo.map((b, i) => b + (l.values[i] ?? 0));
    for (let i = 0; i < n; i++) base[i] = hi[i]!;
    const top = linePath(hi, x, y);
    const bottom = lo.map((_v, i) => `L${x(n - 1 - i).toFixed(1)},${y(lo[n - 1 - i]!).toFixed(1)}`).join("");
    return { l, d: `${top}${bottom}Z`, top };
  });
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} role="img" aria-label="Stacked area chart">
          <YGrid ticks={ticks} labels={tickLabels} x0={pad.l} x1={pad.l + w} y={y} />
          {paths.map(({ l, d }) => <path key={l.id} d={d} fill={l.color} fillOpacity={0.88} />)}
          {/* 2px surface gap between bands, drawn on each band's top edge */}
          {paths.map(({ l, top }) => <path key={"e" + l.id} d={top} fill="none" stroke="var(--card)" strokeWidth={2} strokeLinejoin="round" />)}
          <XLabels labels={xl} y={height - 7} hover={hover} />
          {hover !== null && <Crosshair x={x(hover)} y0={pad.t} y1={pad.t + h} />}
          <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={(e) => setHover(pointAt(e, n))} onPointerDown={(e) => setHover(pointAt(e, n))} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
        </svg>
      )}
      {hover !== null && keys[hover] && (
        <TipBox width={width} tip={{
          x: x(hover), y: Math.max(0, y(totals[hover]!) - 12),
          content: (
            <>
              <div className="tip-t">{fmt.dateKey(keys[hover], granularity)}</div>
              {layers.slice().reverse().filter((l) => (l.values[hover] ?? 0) > 0).map((l) => (
                <div className="tip-r" key={l.id}><span><Key color={l.color} />{l.label}</span><b>{f(l.values[hover] ?? 0)}</b></div>
              ))}
              <div className="tip-r muted"><span>{totalLabel}</span><b>{f(totals[hover]!)}</b></div>
            </>
          ),
        }} />
      )}
      {n === 0 && <ChartEmpty />}
    </div>
  );
}

/* ------------------------------------------------------------ xy scatter */

export interface XYPoint {
  id: string;
  x: number;
  y: number;
  label: string;
  tip: ReactNode;
  href?: string;
  highlight?: boolean;
}

/** Scatter on log-log axes (counts spanning 1 to 10,000 are unreadable on linear ones). */
export function XYScatter({ points, xLabel, yLabel, height: fixedH, yFormat }: { points: XYPoint[]; xLabel: string; yLabel: string; height?: number; yFormat?: (v: number) => string }) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const f = yFormat ?? ((v: number) => fmt.compact(v));
  const height = fixedH ?? chartHeight(width, { min: 280, max: 380, ratio: 0.34 });
  const lx = (v: number) => Math.log10(Math.max(1, v));
  // Axis ends on the next 1/2/5 tick so the top and right gridlines are labelled.
  const logEnd = (v: number) => {
    const p = 10 ** Math.floor(Math.log10(Math.max(1, v)));
    const n = Math.max(1, v) / p;
    return Math.max(1, Math.log10((n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p));
  };
  // Axis starts on the 1/2/5 tick at or below the smallest value, so the plot isn't half empty.
  const logStart = (v: number) => {
    const p = 10 ** Math.floor(Math.log10(Math.max(1, v)));
    const n = Math.max(1, v) / p;
    return Math.log10((n >= 5 ? 5 : n >= 2 ? 2 : 1) * p);
  };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const xMin = points.length ? logStart(Math.min(...xs)) : 0;
  const yMin = points.length ? logStart(Math.min(...ys)) : 0;
  const xMax = Math.max(xMin + 1, logEnd(Math.max(1, ...xs)));
  const yMax = Math.max(yMin + 1, logEnd(Math.max(1, ...ys)));
  // 1, 2, 5, 10, 20, 50... when the axis spans under three decades, else powers of ten.
  function decades(lo: number, hi: number) {
    const out: number[] = [];
    const fine = hi - lo <= 3;
    for (let i = Math.floor(lo); i <= Math.ceil(hi); i++) for (const k of fine ? [1, 2, 5] : [1]) {
      const v = k * 10 ** i;
      const l = Math.log10(v);
      if (l >= lo - 1e-9 && l <= hi + 1e-9) out.push(v);
    }
    return out;
  }
  const yTicks = decades(yMin, yMax);
  const xTicks = decades(xMin, xMax);
  const pad = { l: yPad(yTicks.map(f)), r: 14, t: 12, b: 40 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const X = (v: number) => pad.l + ((lx(v) - xMin) / (xMax - xMin)) * w;
  const Y = (v: number) => pad.t + h - ((lx(v) - yMin) / (yMax - yMin)) * h;
  // Name the biggest points, skipping any label that would overlap one already placed.
  const labelled = useMemo(() => {
    const placed: { x: number; y: number; w: number }[] = [];
    const ids = new Set<string>();
    for (const p of points.slice().sort((a, b) => b.y - a.y).slice(0, 12)) {
      const x = X(p.x) + 7;
      const y = Y(p.y);
      const w = Math.min(16, p.label.length) * 6.4;
      if (x + w > width) continue;
      if (placed.some((q) => Math.abs(q.y - y) < 13 && x < q.x + q.w && q.x < x + w)) continue;
      placed.push({ x, y, w });
      ids.add(p.id);
      if (ids.size >= 6) break;
    }
    return ids;
  }, [points, width, height]); // eslint-disable-line react-hooks/exhaustive-deps
  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - r.left + pad.l;
    const my = e.clientY - r.top + pad.t;
    let best = -1;
    let bd = 400;
    points.forEach((p, i) => {
      const d = (X(p.x) - mx) ** 2 + (Y(p.y) - my) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
    setHover(best >= 0 ? best : null);
  };
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${yLabel} against ${xLabel}`}>
          {yTicks.map((d, i) => (
            <g key={"y" + d}>
              <line x1={pad.l} x2={pad.l + w} y1={Math.round(Y(d)) + 0.5} y2={Math.round(Y(d)) + 0.5} className={i === 0 ? "grid base" : "grid"} />
              <text x={pad.l - 8} y={Y(d) + 3.5} className="axis" textAnchor="end">{f(d)}</text>
            </g>
          ))}
          {xTicks.map((d, i) => (
            <g key={"x" + d}>
              <line x1={Math.round(X(d)) + 0.5} x2={Math.round(X(d)) + 0.5} y1={pad.t} y2={pad.t + h} className={i === 0 ? "grid base" : "grid"} />
              <text x={X(d)} y={pad.t + h + 16} className="axis" textAnchor="middle">{fmt.compact(d)}</text>
            </g>
          ))}
          <text x={pad.l + w / 2} y={height - 4} className="axis-title" textAnchor="middle">{xLabel} (log scale)</text>
          {points.map((p, i) => hover !== i && (
            <circle key={p.id} cx={X(p.x)} cy={Y(p.y)} r={4} fill="var(--accent)" fillOpacity={0.7} stroke="var(--card)" strokeWidth={2} />
          ))}
          {hover !== null && points[hover] && <Dot cx={X(points[hover].x)} cy={Y(points[hover].y)} color="var(--accent)" r={6} />}
          {points.map((p) => labelled.has(p.id) && (
            <text key={"l" + p.id} x={X(p.x) + 7} y={Y(p.y) + 4} className="axis strong">{p.label.length > 16 ? p.label.slice(0, 15) + "…" : p.label}</text>
          ))}
          <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)}
            onClick={() => { const p = hover !== null ? points[hover] : null; if (p?.href) location.hash = p.href.slice(1); }} style={{ cursor: hover !== null && points[hover]?.href ? "pointer" : "default" }} />
        </svg>
      )}
      {hover !== null && points[hover] && <TipBox width={width} tip={{ x: X(points[hover].x), y: Math.max(0, Y(points[hover].y) - 10), content: points[hover].tip }} />}
      {points.length === 0 && <ChartEmpty />}
    </div>
  );
}

/* ------------------------------------------------------------ every stream (canvas) */

/**
 * One dot per stream: x = date, y = time of day (midnight at the top).
 * Canvas, not SVG: 100k+ DOM nodes would freeze the window. Dots are tiny
 * and translucent so density reads as brightness.
 */
export function StreamsCanvas({ ts, ms, artist, artistName, colorOf, height = 420 }: {
  ts: Float64Array;
  ms: Int32Array;
  artist: Int32Array;
  artistName: (i: number) => string;
  colorOf?: (artistIdx: number) => string | null;
  height?: number;
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const fmt = useFmt();
  const { accent } = useSettings();
  const [hover, setHover] = useState<{ x: number; y: number; i: number } | null>(null);
  const pad = { l: yPad([fmt.hour(0)]), r: 10, t: 8, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const n = ts.length;
  const t0 = n ? ts[0]! : 0;
  const t1 = n ? ts[n - 1]! : 1;
  const X = (t: number) => pad.l + ((t - t0) / Math.max(1, t1 - t0)) * w;
  const Y = (t: number) => pad.t + ((t % 86_400_000) / 86_400_000) * h;
  useEffect(() => {
    const c = canvas.current;
    if (!c || !width) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = width * dpr;
    c.height = height * dpr;
    const g = c.getContext("2d")!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, width, height);
    // Alpha scales with density so a sparse history is still visible.
    const density = n / Math.max(1, w * h);
    const alpha = Math.max(0.12, Math.min(0.7, 0.06 / Math.max(density, 1e-6)));
    const r = n > 50_000 ? 0.9 : n > 10_000 ? 1.1 : 1.6;
    g.globalAlpha = alpha;
    let last = "";
    for (let i = 0; i < n; i++) {
      const col = (colorOf && colorOf(artist[i]!)) || accent.accent;
      if (col !== last) { g.fillStyle = col; last = col; }
      g.fillRect(X(ts[i]!) - r / 2, Y(ts[i]!) - r / 2, r, r);
    }
  }, [ts, artist, width, height, accent.accent, colorOf]); // eslint-disable-line react-hooks/exhaustive-deps
  const years: { x: number; label: string }[] = [];
  if (n) {
    const y0 = new Date(t0).getUTCFullYear();
    const y1 = new Date(t1).getUTCFullYear();
    const every = Math.max(1, Math.ceil((y1 - y0 + 1) / Math.max(1, Math.floor(w / 60))));
    for (let y = y0 + 1; y <= y1; y += every) years.push({ x: X(Date.UTC(y, 0, 1)), label: String(y) });
  }
  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!n) return;
    const r = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    if (mx < pad.l || mx > pad.l + w || my < pad.t || my > pad.t + h) return setHover(null);
    // Binary search on time, then scan nearby points for the closest dot.
    const tAt = t0 + ((mx - 6 - pad.l) / w) * (t1 - t0);
    let lo = 0;
    let hi = n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ts[m]! < tAt) lo = m + 1; else hi = m; }
    let best = -1;
    let bd = 64;
    for (let i = lo; i < n && X(ts[i]!) <= mx + 6; i++) {
      const d = (X(ts[i]!) - mx) ** 2 + (Y(ts[i]!) - my) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    setHover(best >= 0 ? { x: X(ts[best]!), y: Y(ts[best]!), i: best } : null);
  };
  return (
    <div className="chart" ref={ref} style={{ height }} onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      {width > 0 && (
        <>
          <svg width={width} height={height} style={{ position: "absolute", inset: 0 }} aria-hidden="true">
            {[0, 6, 12, 18, 24].map((hr) => (
              <g key={hr}>
                <line x1={pad.l} x2={pad.l + w} y1={Math.round(pad.t + (hr / 24) * h) + 0.5} y2={Math.round(pad.t + (hr / 24) * h) + 0.5} className="grid" />
                <text x={pad.l - 8} y={pad.t + (hr / 24) * h + 4} className="axis" textAnchor="end">{fmt.hour(hr % 24)}</text>
              </g>
            ))}
            {years.map((y) => (
              <g key={y.label}>
                <line x1={Math.round(y.x) + 0.5} x2={Math.round(y.x) + 0.5} y1={pad.t} y2={pad.t + h} className="grid" />
                <text x={y.x} y={height - 6} className="axis" textAnchor="middle">{y.label}</text>
              </g>
            ))}
          </svg>
          <canvas ref={canvas} style={{ position: "absolute", inset: 0, width, height }} role="img" aria-label={`${n} streams by date and time of day`} />
          {hover && (
            <svg width={width} height={height} style={{ position: "absolute", inset: 0, pointerEvents: "none" }} aria-hidden="true">
              <circle cx={hover.x} cy={hover.y} r={5} fill="none" stroke="#fff" strokeWidth={1.5} />
            </svg>
          )}
        </>
      )}
      {hover && (
        <TipBox width={width} tip={{
          x: hover.x, y: Math.max(0, hover.y - 10),
          content: (
            <>
              <div className="tip-t">{artistName(artist[hover.i]!)}</div>
              <div className="tip-r"><span>Ended</span><b>{new Date(ts[hover.i]!).toLocaleString(undefined, { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" })}</b></div>
              <div className="tip-r"><span>Listened</span><b>{fmt.mmss(ms[hover.i]!)}</b></div>
            </>
          ),
        }} />
      )}
      {n === 0 && <ChartEmpty />}
    </div>
  );
}

/* ------------------------------------------------------------ bar chart race */

export interface RaceProps {
  frames: { key: string; ids: number[]; values: number[] }[];
  label: (id: number) => string;
  sub?: (id: number) => string | null;
  image?: (id: number) => string | null;
  colorOf: (id: number) => string;
  topN: number;
  frameMs: number;
  granularity: Granularity;
  unit: string;
}

/**
 * Animated ranking of cumulative totals. Bars glide between ranks and
 * values interpolate between frames. Play/pause, scrub, speed. With reduced
 * motion it steps frame by frame without gliding.
 */
export function BarRace({ frames, label, sub, colorOf, topN, frameMs, granularity, unit }: RaceProps) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const { reducedMotion } = useSettings();
  const [pos, setPos] = useState(0); // fractional frame index
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const last = Math.max(0, frames.length - 1);
  const raf = useRef(0);
  useEffect(() => { setPos(last); setPlaying(false); }, [frames, last]);
  useEffect(() => {
    if (!playing) return;
    let prev = performance.now();
    const tick = (now: number) => {
      const dt = now - prev;
      prev = now;
      setPos((p) => {
        const next = p + (dt / frameMs) * speed;
        if (next >= last) { setPlaying(false); return last; }
        return reducedMotion ? Math.floor(next) + (next % 1 > 0.999 ? 1 : 0) : next;
      });
      raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf.current);
  }, [playing, frameMs, speed, last, reducedMotion]);

  const rowH = 30;
  const height = topN * rowH + 16;
  const fi = Math.floor(pos);
  const t = reducedMotion ? 0 : pos - fi;
  const A = frames[fi];
  const B = frames[Math.min(last, fi + 1)] ?? A;
  const bars = useMemo(() => {
    if (!A || !B) return [];
    const ids = new Set([...A.ids, ...B.ids]);
    const out: { id: number; rank: number; value: number }[] = [];
    for (const id of ids) {
      const ia = A.ids.indexOf(id);
      const ib = B.ids.indexOf(id);
      const va = ia >= 0 ? A.values[ia]! : (B.values[ib] ?? 0) * 0.98;
      const vb = ib >= 0 ? B.values[ib]! : va;
      const ra = ia >= 0 ? ia : topN;
      const rb = ib >= 0 ? ib : topN;
      out.push({ id, rank: ra + (rb - ra) * t, value: va + (vb - va) * t });
    }
    return out.filter((b) => b.rank < topN + 0.999);
  }, [A, B, t, topN]);
  const max = Math.max(1e-9, ...bars.map((b) => b.value));
  const labelW = Math.min(170, Math.max(90, width * 0.26));
  const barMax = Math.max(0, width - labelW - 70);
  const frameKey = (t > 0.5 ? B : A)?.key;
  if (!frames.length) return <div className="chart" style={{ height: 120 }}><ChartEmpty /></div>;
  return (
    <div className="race">
      <div className="race-ctl">
        <button className="btn primary race-play" onClick={() => { if (pos >= last) setPos(0); setPlaying((p) => !p); }} aria-label={playing ? "Pause" : "Play"}>
          <Icon name={playing ? "pause" : "play"} size={15} fill /> {playing ? "Pause" : pos >= last ? "Replay" : "Play"}
        </button>
        <input type="range" className="race-scrub" min={0} max={last} step={0.01} value={pos} onChange={(e) => { setPlaying(false); setPos(Number(e.target.value)); }} aria-label="Scrub through time" />
        <span className="race-date num">{frameKey ? fmt.dateKey(frameKey, granularity) : ""}</span>
        <Segmented size="sm" label="Speed" value={speed} onChange={setSpeed} options={[{ value: 0.5, label: "½×" }, { value: 1, label: "1×" }, { value: 2, label: "2×" }, { value: 4, label: "4×" }]} />
      </div>
      <div className="chart" ref={ref} style={{ height }}>
        {width > 0 && (
          <svg width={width} height={height} role="img" aria-label={`Top ${topN} by cumulative ${unit}, ${frameKey ?? ""}`}>
            {bars.map((b) => {
              const y = 8 + b.rank * rowH;
              const bw = Math.max(2, (b.value / max) * barMax);
              const s = sub?.(b.id);
              return (
                <g key={b.id} transform={`translate(0 ${y.toFixed(2)})`} opacity={b.rank > topN - 0.5 ? Math.max(0, topN + 0.5 - b.rank) : 1}>
                  <text x={labelW - 10} y={rowH / 2 - (s ? 2 : -4)} textAnchor="end" className="race-name">{trim(label(b.id), (labelW - 14) / 7.4)}</text>
                  {s && <text x={labelW - 10} y={rowH / 2 + 10} textAnchor="end" className="axis">{trim(s, (labelW - 14) / 6.6)}</text>}
                  <path d={hbarPath(labelW, 4, bw, rowH - 8)} fill={colorOf(b.id)} />
                  <text x={labelW + bw + 8} y={rowH / 2 + 4} className="axis strong num">{fmt.num(b.value)}</text>
                </g>
              );
            })}
          </svg>
        )}
        <div className="race-watermark num" aria-hidden="true">{frameKey ? (granularity === "month" ? frameKey.slice(0, 4) : frameKey.slice(0, 7)) : ""}</div>
      </div>
    </div>
  );
}

function trim(s: string, n: number) {
  const k = Math.max(4, Math.floor(n));
  return s.length > k ? s.slice(0, k - 1) + "…" : s;
}
