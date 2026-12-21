import { useEffect, useState, useCallback } from "react";

/**
 * Hash router: works from file://, in Tauri, and on any static host.
 *   #/home  #/top/artists?p=6m&by=minutes  #/stats?p=all
 *   #/artist/<name>  #/track/<key>  #/album/<artist>/<album>
 *   #/settings  #/settings/insights?at=sessionGapMin
 */
export interface Route {
  path: string[];
  query: URLSearchParams;
}

function parse(): Route {
  const h = location.hash.replace(/^#\/?/, "");
  const [p, q = ""] = h.split("?");
  return { path: p.split("/").filter(Boolean).map(decodeURIComponent), query: new URLSearchParams(q) };
}

export function href(path: (string | number)[], query?: Record<string, string | undefined>): string {
  const p = path.map((x) => encodeURIComponent(String(x))).join("/");
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") q.set(k, v);
  const qs = q.toString();
  return `#/${p}${qs ? "?" + qs : ""}`;
}

export function navigate(path: (string | number)[], query?: Record<string, string | undefined>, replace = false) {
  const h = href(path, query);
  if (replace) history.replaceState(null, "", h);
  else history.pushState(null, "", h);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export function useRoute(): Route {
  const [r, setR] = useState(parse);
  useEffect(() => {
    const on = () => setR(parse());
    window.addEventListener("hashchange", on);
    window.addEventListener("popstate", on);
    return () => {
      window.removeEventListener("hashchange", on);
      window.removeEventListener("popstate", on);
    };
  }, []);
  return r;
}

/** Updates one query param on the current route. */
export function useSetQuery() {
  return useCallback((patch: Record<string, string | undefined>, replace = true) => {
    const r = parse();
    const q: Record<string, string | undefined> = Object.fromEntries(r.query.entries());
    Object.assign(q, patch);
    navigate(r.path, q, replace);
  }, []);
}

const memKey = (tab: string) => `stats.period.${tab}`;
export function rememberPeriod(tab: string, p: string) {
  try { sessionStorage.setItem(memKey(tab), p); } catch { /* ignore */ }
}
export function recallPeriod(tab: string): string | null {
  try { return sessionStorage.getItem(memKey(tab)); } catch { return null; }
}
