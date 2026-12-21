import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useSize, useTweenArray, useMedia } from "../lib/hooks";
import { useFmt } from "../lib/format";
import { useSettings } from "../state/settings";
import { rampColor } from "../lib/color";
import { Art } from "../components/ui";
import type { Bucket, Granularity, RankBy } from "../data/types";
import {
  AreaWash, ChartEmpty, Crosshair, Dot, Key, LINE_W, XLabels, YGrid, barPath, barWidth, chartHeight,
  linePath, niceTicks, placeXLabels, timeLabeler, useSvgId, yPad,
} from "./kit";

export { niceTicks } from "./kit";

/* ------------------------------------------------------------ tooltip */

interface Tip {
  x: number;
  y: number;
  content: ReactNode;
}

export function TipBox({ tip, width }: { tip: Tip | null; width: number }) {
  if (!tip) return null;
  const left = Math.min(Math.max(tip.x, 76), Math.max(76, width - 76));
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

const UNIT: Record<Granularity, string> = { day: "day", week: "week", month: "month", year: "year" };

/** Pointer x → nearest point index on a line chart whose points run edge to edge. */
const pointAt = (e: React.PointerEvent<SVGRectElement>, n: number) => {
  const r = e.currentTarget.getBoundingClientRect();
  const i = n <= 1 ? 0 : Math.round(((e.clientX - r.left) / r.width) * (n - 1));
  return Math.max(0, Math.min(n - 1, i));
};
/** Pointer x → slot index on a bar chart. */
const slotAt = (e: React.PointerEvent<SVGRectElement>, n: number) => {
  const r = e.currentTarget.getBoundingClientRect();
  return Math.max(0, Math.min(n - 1, Math.floor(((e.clientX - r.left) / r.width) * n)));
};

/* ------------------------------------------------------------ time series */

/** Listening over time on the Stats page: one line, edge to edge. */
export function TimeChart({ data, by, granularity, cumulative = false, height: fixedH, gaps = [], partialLast = false }: {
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
  const fillId = useSvgId("tc");
  const hatchId = useSvgId("hatch");
  const [hover, setHover] = useState<number | null>(null);
  const raw = useMemo(() => {
    const v = data.map((d) => val(d, by));
    if (!cumulative) return v;
    let s = 0;
    return v.map((x) => (s += x));
  }, [data, by, cumulative]);
  const vals = useTweenArray(raw);
  const height = fixedH ?? chartHeight(width);
  const { max, ticks } = niceTicks(Math.max(1, ...raw));
  const tickLabels = ticks.map((t) => fmt.compact(t));
  const pad = { l: yPad(tickLabels), r: 10, t: 12, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const n = data.length;
  const x = (i: number) => pad.l + (n <= 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => pad.t + h - (v / max) * h;
  const dashLast = partialLast && !cumulative && n > 2;
  const solidN = dashLast ? n - 1 : n;
  const line = linePath(vals.slice(0, solidN), x, y);
  const tail = dashLast ? linePath([vals[n - 2]!, vals[n - 1]!], (i) => x(n - 2 + i), y) : "";
  const full = linePath(vals, x, y);
  const area = n ? `${full}L${x(n - 1)},${pad.t + h}L${x(0)},${pad.t + h}Z` : "";
  const xl = placeXLabels(n, x, timeLabeler(data.map((d) => d.key), granularity), pad.l, width - pad.r);
  const hi = hover !== null ? data[hover] : null;
  const gapSet = new Set(gaps);
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${cumulative ? "Cumulative " : ""}${by === "plays" ? "streams" : "minutes"} over time`}>
          <defs>
            <AreaWash id={fillId} color="var(--accent)" />
            <pattern id={hatchId} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <line x1="0" y1="0" x2="0" y2="6" stroke="rgba(255,255,255,0.12)" strokeWidth="2" />
            </pattern>
          </defs>
          <YGrid ticks={ticks} labels={tickLabels} x0={pad.l} x1={width - pad.r} y={y} />
          {data.map((d, i) => gapSet.has(d.key) && (
            <rect key={"g" + d.key} x={x(i) - w / Math.max(1, n - 1) / 2} width={w / Math.max(1, n - 1)} y={pad.t} height={h} fill={`url(#${hatchId})`} />
          ))}
          <path d={area} fill={`url(#${fillId})`} />
          <path d={line} fill="none" stroke="var(--accent)" strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round" />
          {tail && <path d={tail} fill="none" stroke="var(--accent)" strokeWidth={LINE_W} strokeDasharray="3 4" strokeLinecap="round" opacity={0.7} />}
          <XLabels labels={xl} y={height - 7} hover={hover} />
          {hover !== null && (
            <g>
              <Crosshair x={x(hover)} y0={pad.t} y1={pad.t + h} />
              <Dot cx={x(hover)} cy={y(vals[hover] ?? 0)} color="var(--accent)" />
            </g>
          )}
          <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={(e) => setHover(pointAt(e, n))} onPointerDown={(e) => setHover(pointAt(e, n))} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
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
      {n === 0 && <ChartEmpty />}
    </div>
  );
}

/* ------------------------------------------------------------ item history */

/**
 * Per-period bars (or a running total) for one artist, track or album.
 * Expects dense buckets (see densify) so the x axis is real time.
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
  const fillId = useSvgId("hc");
  const [hover, setHover] = useState<number | null>(null);
  const per = useMemo(() => data.map((d) => val(d, by)), [data, by]);
  const raw = useMemo(() => {
    if (!cumulative) return per;
    let s = 0;
    return per.map((x) => (s += x));
  }, [per, cumulative]);
  const vals = useTweenArray(raw);
  const height = chartHeight(width, { min: 190 });
  const n = data.length;
  const { max, ticks } = niceTicks(Math.max(1, ...raw));
  const tickLabels = ticks.map((t) => fmt.compact(t));
  const pad = { l: yPad(tickLabels), r: 10, t: 16, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const slot = w / Math.max(1, n);
  const cx = (i: number) => pad.l + slot * i + slot / 2;
  const y = (v: number) => pad.t + h - (v / max) * h;
  const bw = barWidth(slot);
  const partial = partialLast && n > 1;
  // Average over finished buckets only, so an in-progress week doesn't drag it down.
  const doneN = partial ? n - 1 : n;
  const avg = doneN ? per.slice(0, doneN).reduce((a, b) => a + b, 0) / doneN : 0;
  const peakIdx = per.indexOf(Math.max(...per));
  const xl = placeXLabels(n, cx, timeLabeler(data.map((d) => d.key), granularity), pad.l, width - pad.r);

  const line = cumulative ? linePath(vals, cx, y) : "";
  const area = cumulative && n ? `${line}L${cx(n - 1)},${pad.t + h}L${cx(0)},${pad.t + h}Z` : "";
  const hi = hover !== null ? data[hover] : null;
  const unit = UNIT[granularity];

  return (
    <div className="chart history-chart" ref={ref} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} role="img" aria-label={`${cumulative ? "Running total of " : ""}${by === "plays" ? "streams" : "minutes"} per ${unit}`}>
          <defs><AreaWash id={fillId} color="var(--accent)" /></defs>
          <YGrid ticks={ticks} labels={tickLabels} x0={pad.l} x1={width - pad.r} y={y} />
          {cumulative ? (
            <>
              <path d={area} fill={`url(#${fillId})`} />
              <path d={line} fill="none" stroke="var(--accent)" strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round" />
            </>
          ) : (
            data.map((d, i) => {
              const v = vals[i] ?? 0;
              if (raw[i]! <= 0) return null;
              const bh = Math.max(2, (v / max) * h);
              const isPartial = partial && i === n - 1;
              const on = hover === i || (hover === null && i === peakIdx);
              return <path key={d.key} d={barPath(cx(i) - bw / 2, pad.t + h - bh, bw, bh)} className={`bar ${on ? "on" : ""} ${isPartial ? "partial" : ""}`} />;
            })
          )}
          {!cumulative && avg > 0 && n > 2 && <line className="avg-line" x1={pad.l} x2={width - pad.r} y1={y(avg)} y2={y(avg)} />}
          {!cumulative && hover === null && peakIdx >= 0 && per[peakIdx]! > 0 && n > 1 && (
            <text x={Math.min(Math.max(cx(peakIdx), pad.l + 12), width - pad.r - 12)} y={y(raw[peakIdx]!) - 7} textAnchor="middle" className="axis strong">{fmt.compact(raw[peakIdx]!)}</text>
          )}
          <XLabels labels={xl} y={height - 7} hover={hover} />
          {hover !== null && cumulative && (
            <g>
              <Crosshair x={cx(hover)} y0={pad.t} y1={pad.t + h} />
              <Dot cx={cx(hover)} cy={y(vals[hover] ?? 0)} color="var(--accent)" />
            </g>
          )}
          <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={(e) => setHover(slotAt(e, n))} onPointerDown={(e) => setHover(slotAt(e, n))} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
        </svg>
      )}
      {hi && (
        <TipBox width={width} tip={{
          x: cx(hover!),
          y: Math.max(0, y(raw[hover!] ?? 0) - 12),
          content: <TipBody title={fmt.dateKey(hi.key, granularity)} plays={hi.plays} ms={hi.ms}
            extra={cumulative ? <div className="tip-r muted"><span>Running total</span><b>{fmt.num(raw[hover!]!)}</b></div> : partial && hover === n - 1 ? <div className="tip-r muted">In progress</div> : null} />,
        }} />
      )}
      {n === 0 && <ChartEmpty />}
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

/** Bars over a short categorical axis (weekdays, months, years). Same marks and axis as HistoryChart. */
export function Bars({ data, height = 200, highlightMax = true, valueLabel }: { data: BarDatum[]; height?: number; highlightMax?: boolean; valueLabel?: (v: number) => string }) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const [hover, setHover] = useState<number | null>(null);
  const vals = useTweenArray(data.map((d) => d.value));
  const dataMax = Math.max(0, ...data.map((d) => d.value));
  const { max, ticks } = niceTicks(Math.max(dataMax, 1e-9) < 1 ? 1 : dataMax);
  const tickLabels = ticks.map((t) => fmt.compact(t));
  const pad = { l: yPad(tickLabels), r: 4, t: 18, b: 24 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const n = data.length;
  const slot = w / Math.max(1, n);
  const bw = barWidth(slot);
  const y = (v: number) => pad.t + h - (v / max) * h;
  const maxIdx = data.findIndex((d) => d.value === dataMax);
  const xl = placeXLabels(n, (i) => pad.l + slot * i + slot / 2, (i) => data[i]!.label, pad.l, width - pad.r);
  return (
    <div className="chart" ref={ref} style={{ height }}>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} role="img">
          <YGrid ticks={ticks} labels={tickLabels} x0={pad.l} x1={width - pad.r} y={y} />
          {data.map((d, i) => {
            const bh = Math.max(d.value > 0 ? 2 : 0, ((vals[i] ?? 0) / max) * h);
            const cx = pad.l + slot * i + slot / 2;
            const on = hover === i || (highlightMax && i === maxIdx && hover === null);
            return (
              <g key={d.key} onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)}>
                <rect x={pad.l + slot * i} y={pad.t} width={slot} height={h + pad.b} fill="transparent" />
                <path d={barPath(cx - bw / 2, pad.t + h - bh, bw, bh)} className={`bar ${on ? "on" : ""}`} />
                {i === maxIdx && valueLabel && hover === null && <text x={cx} y={pad.t + h - bh - 7} textAnchor="middle" className="axis strong">{valueLabel(d.value)}</text>}
              </g>
            );
          })}
          <XLabels labels={xl} y={height - 7} hover={hover ?? (highlightMax ? maxIdx : null)} />
        </svg>
      )}
      {hover !== null && data[hover] && (
        <TipBox width={width} tip={{
          x: pad.l + slot * hover + slot / 2,
          y: Math.max(0, pad.t + h - ((vals[hover] ?? 0) / max) * h - 12),
          content: <TipBody title={data[hover].tipTitle ?? data[hover].label} plays={data[hover].plays} ms={data[hover].ms}
            extra={data[hover].note && <div className="tip-r muted">{data[hover].note}</div>} />,
        }} />
      )}
      {n === 0 && <ChartEmpty />}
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
  const fillId = useSvgId("sp");
  const v = useTweenArray(values);
  const max = Math.max(1e-9, ...values);
  const n = v.length;
  const x = (i: number) => 4 + (n <= 1 ? (width - 8) / 2 : (i / (n - 1)) * (width - 8));
  const y = (val: number) => 5 + (height - 8) * (1 - val / max);
  const line = linePath(v, x, y);
  return (
    <div ref={ref} style={{ height }} className="spark">
      {width > 0 && n > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          <defs><AreaWash id={fillId} color="var(--accent)" /></defs>
          <path d={`${line}L${x(n - 1)},${height}L${x(0)},${height}Z`} fill={`url(#${fillId})`} />
          <path d={line} fill="none" stroke="var(--accent)" strokeWidth={LINE_W} strokeLinejoin="round" strokeLinecap="round" />
          <Dot cx={x(n - 1)} cy={y(v[n - 1]!)} color="var(--accent)" />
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
          <span className="share-b"><i style={{ width: `${(it.value / total) * 100}%`, background: i === 0 ? "var(--accent)" : "rgba(255, 255, 255, 0.34)" }} /></span>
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
  /** Leave out for things without artwork, such as periods. */
  image?: string | null;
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
export function RankLines({ keys, series, by, granularity, cumulative, axis }: {
  keys: string[];
  /** A series may stop short of `keys` (a period still in progress); its line then ends there. */
  series: RankLineSeries[];
  by: RankBy;
  granularity: Granularity;
  cumulative: boolean;
  /** Labels for an x axis that isn't calendar dates, such as "Day 12". `tick` goes under the axis, `full` in the readout. */
  axis?: { tick: (i: number) => string; full: (i: number) => string };
}) {
  const [ref, { width }] = useSize<HTMLDivElement>();
  const fmt = useFmt();
  const fillId = useSvgId("rl");
  const [hover, setHover] = useState<number | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const lines = useMemo(() => series.map((s) => {
    if (!cumulative) return s.values;
    let acc = 0;
    return s.values.map((v) => (acc += v));
  }), [series, cumulative]);
  const n = keys.length;
  const height = chartHeight(width);
  const { max, ticks } = niceTicks(Math.max(1, ...lines.flat()));
  const tickLabels = ticks.map((t) => fmt.compact(t));
  const pad = { l: yPad(tickLabels), r: 10, t: 12, b: 26 };
  const w = Math.max(0, width - pad.l - pad.r);
  const h = height - pad.t - pad.b;
  const x = (i: number) => pad.l + (n <= 1 ? w / 2 : (i / (n - 1)) * w);
  const y = (v: number) => pad.t + h - (v / max) * h;
  const xl = placeXLabels(n, x, axis ? axis.tick : timeLabeler(keys, granularity), pad.l, pad.l + w, true);
  const endOf = (i: number) => lines[i]!.length - 1;
  const order = series.map((s, i) => ({ s, v: lines[i]![hover ?? endOf(i)] ?? null })).sort((a, b) => (b.v ?? -1) - (a.v ?? -1));
  const unit = by === "plays" ? "streams" : "min";
  const focused = series.find((s) => s.id === focus);

  return (
    <div className="rank-lines">
      <div className="chart" ref={ref} style={{ height }}>
        {width > 0 && n > 0 && (
          <svg width={width} height={height} role="img" aria-label={`${cumulative ? "Running total" : "Per " + UNIT[granularity]} of ${unit} for the top ${series.length}`}>
            <defs>{focused && <AreaWash id={fillId} color={focused.color} />}</defs>
            <YGrid ticks={ticks} labels={tickLabels} x0={pad.l} x1={pad.l + w} y={y} />
            {series.map((s, i) => {
              const d = linePath(lines[i]!, x, y);
              const on = focus === s.id;
              const dim = focus !== null && !on;
              return (
                <g key={s.id} className="rl-line" style={{ opacity: dim ? 0.22 : 1 }}>
                  {on && n > 1 && <path d={`${d}L${x(endOf(i))},${pad.t + h}L${x(0)},${pad.t + h}Z`} fill={`url(#${fillId})`} />}
                  <path d={d} fill="none" stroke={s.color} strokeWidth={on ? 3 : LINE_W} strokeLinejoin="round" strokeLinecap="round" />
                  {hover === null && endOf(i) >= 0 && <Dot cx={x(endOf(i))} cy={y(lines[i]![endOf(i)]!)} color={s.color} />}
                </g>
              );
            })}
            <XLabels labels={xl} y={height - 7} hover={hover} />
            {hover !== null && (
              <g pointerEvents="none">
                <Crosshair x={x(hover)} y0={pad.t} y1={pad.t + h} />
                {series.map((s, i) => hover <= endOf(i) && <Dot key={s.id} cx={x(hover)} cy={y(lines[i]![hover]!)} color={s.color} />)}
              </g>
            )}
            <rect x={pad.l} y={pad.t} width={w} height={h} fill="transparent" onPointerMove={(e) => setHover(pointAt(e, n))} onPointerDown={(e) => setHover(pointAt(e, n))} onPointerLeave={(e) => e.pointerType === "mouse" && setHover(null)} />
          </svg>
        )}
        {n === 0 && <ChartEmpty />}
      </div>
      <div className="rl-head small muted">
        {hover !== null ? <span>{axis ? axis.full(hover) : fmt.dateKey(keys[hover]!, granularity)}</span> : <span>{cumulative ? "Running total at the end of the period" : `Latest ${UNIT[granularity]}`}</span>}
        {hover !== null && <button className="link-btn" onClick={() => setHover(null)}>Back to latest</button>}
      </div>
      <ol className="rl-legend">
        {order.map(({ s, v }, i) => (
          <li key={s.id}>
            <button className={`rl-item ${focus === s.id ? "on" : ""}`} aria-pressed={focus === s.id}
              onClick={() => setFocus((f) => (f === s.id ? null : s.id))}
              onPointerEnter={(e) => e.pointerType === "mouse" && setFocus(s.id)} onPointerLeave={(e) => e.pointerType === "mouse" && setFocus(null)}>
              <Key color={s.color} line />
              <span className="rl-pos num">{i + 1}</span>
              {s.image !== undefined && <Art src={s.image} name={s.name} size={26} round={s.round} />}
              <span className="rl-name">{s.name}</span>
              <span className="rl-v num"><b>{fmt.num(v)}</b> {unit}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}
