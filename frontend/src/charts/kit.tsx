/**
 * The shared chart kit: every chart in the app draws its axes, gridlines,
 * bars, area fills, crosshair and hover dots through these, so they all
 * share one look. Change the look here, not in a single chart.
 *
 * The rules (from the dataviz method the app follows):
 * - gridlines are solid 1px hairlines, one step off the card; the zero line a step stronger
 * - y ticks land on round 1/2/5 steps, compact only from 10,000 up
 * - bars are at most 24px wide, 4px rounded at the data end, square on the baseline
 * - lines are 2px with round joins; area under a single line is a soft wash of its colour
 * - hover dots are 8px with a 2px ring in the card colour
 * - text never wears a series colour: axis text is muted, values are the text colour
 */
import { useId, type ReactNode } from "react";
import type { Granularity } from "../data/types";

export const BAR_MAX = 24;
export const BAR_R = 4;
export const LINE_W = 2;
export const DOT_R = 4;
/** Approximate px per character of axis text (11px Inter, tabular figures). */
export const CHAR_PX = 6.4;

function ticksFor(maxV: number, target: number): { max: number; ticks: number[] } {
  const raw = maxV / target;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = Math.max(maxV < 10 ? 1 : 0, [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw - 1e-12) ?? 10 * p);
  const max = Math.ceil(maxV / step - 1e-9) * step;
  const ticks: number[] = [];
  for (let k = 0; k * step <= max + step * 1e-9; k++) ticks.push(+(k * step).toPrecision(12));
  return { max, ticks };
}

/**
 * Integer-friendly axis on a 1/2/5×10ⁿ step with 3 to 5 intervals,
 * picking whichever leaves the least empty headroom above the data.
 */
export function niceTicks(maxV: number, target = 4): { max: number; ticks: number[] } {
  if (!(maxV > 0)) return { max: 1, ticks: [0, 1] };
  const opts = [ticksFor(maxV, target), ticksFor(maxV, target + 1)].filter((o) => o.ticks.length <= 6);
  return opts.sort((a, b) => a.max - b.max || Math.abs(a.ticks.length - 5) - Math.abs(b.ticks.length - 5))[0] ?? ticksFor(maxV, target);
}

/** Height that follows width, so charts never look squashed on wide windows or cramped on phones. */
export function chartHeight(width: number, { min = 200, max = 300, ratio = 0.3 }: { min?: number; max?: number; ratio?: number } = {}) {
  return Math.round(Math.min(max, Math.max(min, width * ratio)));
}

/** Left padding that fits the widest y label. */
export function yPad(labels: string[]) {
  return Math.round(Math.max(2, ...labels.map((l) => l.length)) * CHAR_PX + 14);
}

/** A vertical bar: rounded at the data end, square on the baseline. */
export function barPath(x: number, top: number, w: number, h: number) {
  if (h <= 0 || w <= 0) return "";
  const r = Math.min(BAR_R, w / 2, h);
  const b = top + h;
  return `M${x},${b}V${top + r}Q${x},${top} ${x + r},${top}H${x + w - r}Q${x + w},${top} ${x + w},${top + r}V${b}Z`;
}

/** A horizontal bar growing right from x: square at the start, rounded at the end. */
export function hbarPath(x: number, y: number, w: number, h: number) {
  if (h <= 0 || w <= 0) return "";
  const r = Math.min(BAR_R, h / 2, w);
  const e = x + w;
  return `M${x},${y}H${e - r}Q${e},${y} ${e},${y + r}V${y + h - r}Q${e},${y + h} ${e - r},${y + h}H${x}Z`;
}

/** Bar width for a slot: capped, with air between bars (never touching blocks). */
export function barWidth(slot: number) {
  return Math.max(1, Math.min(BAR_MAX, slot * (slot > 8 ? 0.62 : 0.8)));
}

export function linePath(vals: number[], x: (i: number) => number, y: (v: number) => number) {
  return vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
}

/** Horizontal gridlines with their labels. The zero line is the baseline, a step stronger. */
export function YGrid({ ticks, labels, x0, x1, y }: { ticks: number[]; labels: string[]; x0: number; x1: number; y: (v: number) => number }) {
  return (
    <g>
      {ticks.map((t, i) => (
        <g key={t}>
          <line x1={x0} x2={x1} y1={Math.round(y(t)) + 0.5} y2={Math.round(y(t)) + 0.5} className={t === 0 ? "grid base" : "grid"} />
          <text x={x0 - 8} y={y(t) + 3.5} className="axis" textAnchor="end">{labels[i]}</text>
        </g>
      ))}
    </g>
  );
}

export interface XLabel { i: number; x: number; text: string; anchor: "start" | "middle" | "end" }

/**
 * X-axis labels that never overlap or run off the plot: a regular stride
 * first (so labels land on a rhythm), then any label that would still touch
 * its neighbour or the edge is dropped. `at(i)` is the label's centre.
 */
export function placeXLabels(n: number, at: (i: number) => number, text: (i: number, prev: number | null) => string, x0: number, x1: number, keepLast = false): XLabel[] {
  if (n <= 0) return [];
  const wOf = (t: string) => t.length * CHAR_PX;
  const slot = n <= 1 ? x1 - x0 : Math.abs(at(1) - at(0));
  const widest = Math.max(...[0, 1, 2, Math.floor(n / 2), n - 1].filter((i) => i < n).map((i) => wOf(text(i, i))));
  const every = Math.max(1, Math.ceil((widest + 24) / Math.max(1, slot)));
  const want: number[] = [];
  for (let i = 0; i < n; i += every) want.push(i);
  if (keepLast && want[want.length - 1] !== n - 1) want.push(n - 1);
  const out: XLabel[] = [];
  let right = -Infinity;
  for (const i of want) {
    const t = text(i, out.length ? out[out.length - 1]!.i : null);
    const w = wOf(t);
    const cx = at(i);
    let x = cx;
    let anchor: XLabel["anchor"] = "middle";
    if (cx - w / 2 < x0 - 6) { x = Math.max(x0 - 6, cx - 6); anchor = "start"; }
    else if (cx + w / 2 > x1 + 6) { x = Math.min(x1 + 6, cx + 6); anchor = "end"; }
    const l = anchor === "start" ? x : anchor === "end" ? x - w : x - w / 2;
    if (l < right + 10) {
      // The forced last label wins over the one before it.
      if (keepLast && i === n - 1 && out.length) { out.pop(); right = -Infinity; }
      else continue;
    }
    out.push({ i, x, text: t, anchor });
    right = l + w;
  }
  return out;
}

/**
 * Date labels for a time axis: short, with the year on the first label and
 * wherever the year changes, so a multi-year axis always says which year.
 */
export function timeLabeler(keys: string[], g: Granularity): (i: number, prev: number | null) => string {
  if (g === "year") return (i) => keys[i]!;
  const multiYear = keys.length > 0 && keys[0]!.slice(0, 4) !== keys[keys.length - 1]!.slice(0, 4);
  return (i, prev) => {
    const k = keys[i]!;
    const showYear = (g === "month" || multiYear) && (prev === null || keys[prev]!.slice(0, 4) !== k.slice(0, 4));
    return axisDate(k, g, showYear);
  };
}

/** Date label for a bucket key, the same on every time axis. */
export function axisDate(k: string, g: Granularity, withYear = false): string {
  if (g === "year") return k;
  if (g === "month") {
    const d = new Date(k + "-01T00:00:00Z");
    return d.toLocaleDateString(undefined, withYear ? { month: "short", year: "numeric", timeZone: "UTC" } : { month: "short", timeZone: "UTC" });
  }
  return new Date(k + "T00:00:00Z").toLocaleDateString(undefined, withYear ? { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" } : { day: "numeric", month: "short", timeZone: "UTC" });
}

/** Unique, CSS-safe id for SVG defs (two charts on a page must not share a gradient id). */
export function useSvgId(prefix: string) {
  return prefix + useId().replace(/[^\w-]/g, "");
}

/** The soft wash under a single line: its own colour, fading to nothing at the baseline. */
export function AreaWash({ id, color }: { id: string; color: string }) {
  return (
    <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
      <stop offset="0" stopColor={color} stopOpacity={0.24} />
      <stop offset="1" stopColor={color} stopOpacity={0.02} />
    </linearGradient>
  );
}

export function Crosshair({ x, y0, y1 }: { x: number; y0: number; y1: number }) {
  return <line x1={Math.round(x) + 0.5} x2={Math.round(x) + 0.5} y1={y0} y2={y1} className="cursor" />;
}

export function Dot({ cx, cy, color, r = DOT_R }: { cx: number; cy: number; color: string; r?: number }) {
  return <circle cx={cx} cy={cy} r={r} fill={color} stroke="var(--card)" strokeWidth={2} pointerEvents="none" />;
}

export function ChartEmpty({ children = "No plays in this period" }: { children?: ReactNode }) {
  return <div className="chart-empty">{children}</div>;
}

/** Colour key for legends and tooltips: a short line for line series, a rounded square for filled marks. */
export function Key({ color, line = false }: { color: string; line?: boolean }) {
  return <i className={`key ${line ? "line" : ""}`} style={{ background: color }} aria-hidden="true" />;
}

export function XLabels({ labels, y, hover = null }: { labels: XLabel[]; y: number; hover?: number | null }) {
  return (
    <g>
      {labels.map((l) => <text key={l.i} x={l.x} y={y} className={`axis ${hover === l.i ? "strong" : ""}`} textAnchor={l.anchor}>{l.text}</text>)}
    </g>
  );
}
