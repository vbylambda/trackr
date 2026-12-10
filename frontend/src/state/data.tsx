import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { DataSource } from "../data/types";

interface Ctx {
  source: DataSource;
  /** Bumps whenever the source reports new data or settings change. */
  version: number;
}
const DataCtx = createContext<Ctx | null>(null);

export function DataProvider({ source, children }: { source: DataSource; children: ReactNode }) {
  const [version, setVersion] = useState(0);
  useEffect(() => source.onChange(() => { cache.clear(); setVersion((v) => v + 1); }), [source]);
  return <DataCtx.Provider value={{ source, version }}>{children}</DataCtx.Provider>;
}

export function useData(): Ctx {
  const c = useContext(DataCtx);
  if (!c) throw new Error("useData outside DataProvider");
  return c;
}

/**
 * Query results by key, least recently used first. Capped so browsing many
 * periods and detail pages doesn't keep every result in memory for the
 * whole session; the engine below caches the expensive ones too.
 */
const cache = new Map<string, unknown>();
const CACHE_MAX = 150;
function cacheGet(k: string): unknown {
  const v = cache.get(k);
  if (v !== undefined) {
    cache.delete(k);
    cache.set(k, v);
  }
  return v;
}
function cachePut(k: string, v: unknown): void {
  cache.delete(k);
  cache.set(k, v);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

export interface QueryState<T> {
  data: T | undefined;
  /** True while a newer result is loading; `data` then holds the previous result. */
  loading: boolean;
  error: Error | null;
}

/**
 * Runs `fn` when `key` or the data version changes. Results are cached per
 * key, and while a new key loads the previous data stays visible (dimmed by
 * the caller) so charts can animate from old to new values.
 */
export function useQuery<T>(key: unknown[], fn: () => Promise<T>, enabled = true): QueryState<T> {
  const { version } = useData();
  const k = JSON.stringify(key);
  const cached = cache.get(k) as T | undefined;
  const [state, setState] = useState<QueryState<T>>({ data: cached, loading: cached === undefined, error: null });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const hit = cacheGet(k) as T | undefined;
    if (hit !== undefined) {
      setState({ data: hit, loading: false, error: null });
      return;
    }
    setState((s) => ({ ...s, loading: true }));
    fnRef.current().then(
      (data) => {
        cachePut(k, data);
        if (alive) setState({ data, loading: false, error: null });
      },
      (error: Error) => {
        // Most screens show a skeleton until data arrives, so log failures or they look like endless loading.
        console.error(`Query ${k} failed:`, error);
        if (alive) setState((s) => ({ ...s, loading: false, error }));
      },
    );
    return () => { alive = false; };
  }, [k, version, enabled]);
  return state;
}
