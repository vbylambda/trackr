import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSettings } from "../state/settings";

/** Element width/height via ResizeObserver. */
export function useSize<T extends HTMLElement>(): [React.RefObject<T | null>, { width: number; height: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ width: Math.round(e.contentRect.width), height: Math.round(e.contentRect.height) }));
    ro.observe(el);
    setSize({ width: el.clientWidth, height: el.clientHeight });
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

const ease = (t: number) => 1 - Math.pow(1 - t, 3);

/**
 * Tweens an array of numbers from its previous value to the new one (ease-out,
 * ~450 ms). If lengths differ it snaps, since the shapes aren't comparable.
 */
export function useTweenArray(target: number[], duration = 450): number[] {
  const { reducedMotion } = useSettings();
  const [cur, setCur] = useState(target);
  const from = useRef(target);
  const curRef = useRef(target);
  curRef.current = cur;
  const key = target.join(",");
  useEffect(() => {
    if (reducedMotion || curRef.current.length !== target.length) {
      setCur(target);
      from.current = target;
      return;
    }
    from.current = curRef.current;
    const start = performance.now();
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const e = ease(t);
      setCur(target.map((v, i) => from.current[i] + (v - from.current[i]) * e));
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [key, reducedMotion]); // eslint-disable-line react-hooks/exhaustive-deps
  return cur;
}

export function useTween(target: number, duration = 600): number {
  return useTweenArray([target], duration)[0];
}

export function useMedia(q: string): boolean {
  const [m, setM] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const mq = matchMedia(q);
    const on = () => setM(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [q]);
  return m;
}

/** Re-renders every `ms` (for progress bars and relative times). */
export function useNow(ms: number, active = true): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms, active]);
  return now;
}
