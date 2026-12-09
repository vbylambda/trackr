import { useEffect, useRef } from "react";
import type { DataSource, SharedSetting } from "../data/types";
import { DEFAULTS, useSettings, type Settings } from "./settings";

/**
 * Keeps settings the same on every device through the sync server.
 *
 * Each setting carries the time it was last changed on this device
 * (localStorage). Changes go up after a short pause; the server keeps the
 * newer change per setting, and every device takes whatever is newer than
 * its own copy. Settings that only make sense on one device stay local.
 */
export const DEVICE_ONLY: ReadonlySet<keyof Settings> = new Set<keyof Settings>([
  "sidebarCollapsed", // window width differs per device
  "fontScale", // phone vs monitor
  "density",
  "background", // "mica" exists only on Windows
  "pollMinutes", // desktop-only direct polling
  "nowPlayingSec",
  "timeZone", // always UK time anyway
  "closeToTray", // desktop only
]);

const SHARED = (Object.keys(DEFAULTS) as (keyof Settings)[]).filter((k) => !DEVICE_ONLY.has(k));
const STAMPS_KEY = "trackr.settings.stamps.v1";
const PUSH_DELAY_MS = 1500;
const PULL_EVERY_MS = 5 * 60_000;

type Stamps = Partial<Record<keyof Settings, number>>;

function loadStamps(): Stamps {
  try {
    return JSON.parse(localStorage.getItem(STAMPS_KEY) ?? "{}") as Stamps;
  } catch {
    return {};
  }
}
function saveStamps(s: Stamps) {
  try {
    localStorage.setItem(STAMPS_KEY, JSON.stringify(s));
  } catch {
    /* private mode: stamps last for this session */
  }
}

/** Parses a remote value and checks it has the same shape as the default; null if it doesn't. */
export function acceptRemote<K extends keyof Settings>(key: K, json: string): Settings[K] | null {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  const def = DEFAULTS[key] as unknown;
  if (Array.isArray(def)) {
    if (!Array.isArray(v)) return null;
    // Module lists: keep known ids in the remote order, add any this version has that the other lacks.
    const known = def as { id: string }[];
    const list = (v as { id?: unknown; on?: unknown }[]).filter((x) => known.some((d) => d.id === x?.id) && typeof x.on === "boolean") as { id: string; on: boolean }[];
    return [...list, ...known.filter((d) => !list.some((x) => x.id === d.id))] as Settings[K];
  }
  return typeof v === typeof def && v !== null ? (v as Settings[K]) : null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Mount once inside SettingsProvider. Does nothing without a sync server. */
export function useSettingsSync(source: DataSource): void {
  const { settings, patch } = useSettings();
  const api = source.cloud?.settings;
  const prev = useRef<Settings>(settings);
  const stamps = useRef<Stamps>(loadStamps());
  const dirty = useRef(new Set<keyof Settings>());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(settings);
  latest.current = settings;

  // Applies server values that are newer than ours. Returns keys the server lacks.
  const applyRemote = useRef((items: SharedSetting[]) => {
    const p: Partial<Settings> = {};
    const st = stamps.current;
    for (const it of items) {
      const k = it.key as keyof Settings;
      if (!SHARED.includes(k) || dirty.current.has(k)) continue;
      if (it.updated_at <= (st[k] ?? 0)) continue;
      const v = acceptRemote(k, it.value);
      st[k] = it.updated_at;
      if (v !== null && !same(v, latest.current[k])) (p as Record<string, unknown>)[k] = v;
    }
    saveStamps(st);
    if (Object.keys(p).length) {
      // Record them as already seen, so the change effect below doesn't send them back.
      prev.current = { ...prev.current, ...p };
      patch(p);
    }
  });

  const push = useRef(async () => {
    if (!api || !dirty.current.size) return;
    const keys = [...dirty.current];
    const items: SharedSetting[] = keys.map((k) => ({ key: k, value: JSON.stringify(latest.current[k]), updated_at: stamps.current[k] ?? Date.now() }));
    try {
      const back = await api.put(items);
      for (const k of keys) dirty.current.delete(k);
      applyRemote.current(back);
    } catch {
      // Offline, not connected or an older server: keep them dirty and try again later.
    }
  });

  const schedule = useRef(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void push.current(), PUSH_DELAY_MS);
  });

  // Local changes: stamp and queue.
  useEffect(() => {
    const before = prev.current;
    prev.current = settings;
    if (!api) return;
    let changed = false;
    for (const k of SHARED) {
      if (!same(before[k], settings[k])) {
        stamps.current[k] = Date.now();
        dirty.current.add(k);
        changed = true;
      }
    }
    if (changed) {
      saveStamps(stamps.current);
      schedule.current();
    }
  }, [settings, api]);

  // Pulls: at start, every few minutes while visible, and when the app comes back.
  useEffect(() => {
    if (!api) return;
    let stopped = false;
    const pull = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      try {
        const items = await api.get();
        if (stopped) return;
        applyRemote.current(items);
        // First sync of this device: send what it set before syncing, where the server has nothing.
        const have = new Set(items.map((i) => i.key));
        for (const k of SHARED) {
          if (!have.has(k) && !stamps.current[k] && !same(latest.current[k], DEFAULTS[k])) {
            stamps.current[k] = 1; // older than any real change
            dirty.current.add(k);
          }
        }
        saveStamps(stamps.current);
        if (dirty.current.size) await push.current();
      } catch {
        /* not connected or offline */
      }
    };
    void pull();
    const iv = setInterval(() => void pull(), PULL_EVERY_MS);
    const vis = () => void pull();
    document.addEventListener("visibilitychange", vis);
    return () => {
      stopped = true;
      clearInterval(iv);
      document.removeEventListener("visibilitychange", vis);
      if (timer.current) {
        clearTimeout(timer.current);
        void push.current();
      }
    };
  }, [api]);
}
