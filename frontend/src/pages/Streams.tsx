import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Header } from "../components/Shell";
import { Art, Card, Empty, Modal, Segmented, SkeletonRows } from "../components/ui";
import { Icon } from "../components/Icon";
import { useData, useQuery } from "../state/data";
import { useRoute, useSetQuery } from "../state/router";
import { useSettings } from "../state/settings";
import { useFmt } from "../lib/format";
import { LocalTimeConverter } from "@core/util/time";
import type { BulkEditResult, BulkPatch, EditListItem, PlayFilter, PlayRow, UndoToken } from "../data/types";
import { MAX_BULK } from "@core/edits/edits";
import { Duplicates, MergeHistory, type ShowToast } from "./Duplicates";

const PAGE = 150;

/** Local wall-clock ms (as if UTC) -> real UTC ms in a timezone. */
function localToUtc(localMs: number, tz: string): number {
  const c = new LocalTimeConverter(tz);
  const guess = localMs - c.offsetAt(localMs);
  return localMs - c.offsetAt(guess);
}
const pad2 = (n: number) => String(n).padStart(2, "0");
const localParts = (tsLocal: number) => {
  const d = new Date(tsLocal);
  return {
    date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
    time: `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
  };
};

/** Debounced value: the list re-queries 150 ms after typing stops. */
function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const plural = (n: number, one: string, many = one + "s") => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;

/**
 * "Edit library": the stream editor (find streams, select many, change or
 * delete them), duplicate merging (Duplicates.tsx) and the history of both.
 * Every change asks first where it matters, can be undone from a toast for
 * 10 seconds, and can be reverted later from History. Changes go to every
 * device via the sync server.
 */
export function Streams() {
  const route = useRoute();
  const setQuery = useSetQuery();
  const { source } = useData();
  const edits = source.edits;
  const v = route.query.get("view");
  const view = v === "edited" || v === "history" ? "history" : v === "dupes" ? "dupes" : "all";
  const trackKey = route.query.get("track") ?? undefined;
  const [toast, setToast] = useState<{ msg: string; undo: (() => Promise<void>) | null; id: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const note = useQuery(["editsNote"], async () => (edits?.syncNote ? edits.syncNote() : null));

  const showToast: ShowToast = useCallback((msg, undo) => setToast({ msg, undo: undo ?? null, id: Date.now() }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast((cur) => (cur?.id === toast.id ? null : cur)), 10_000);
    return () => clearTimeout(t);
  }, [toast]);
  const undo = async () => {
    if (!toast?.undo) return;
    const u = toast.undo;
    setToast(null);
    try {
      await u();
      showToast("Undone");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  if (!edits) {
    return (
      <>
        <Header back title="Streams" showControls={false} />
        <div className="page"><Empty title="Editing isn't available here" /></div>
      </>
    );
  }

  return (
    <>
      <Header back title="Edit library" sub="Fix, remove or merge. Changes reach all your devices and can be undone." showControls={false} />
      <div className="page">
        <div className="subnav">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={view === "all"} className={view === "all" ? "on" : ""} onClick={() => setQuery({ view: undefined })}>Streams</button>
            <button role="tab" aria-selected={view === "dupes"} className={view === "dupes" ? "on" : ""} onClick={() => setQuery({ view: "dupes", track: undefined })}>Duplicates</button>
            <button role="tab" aria-selected={view === "history"} className={view === "history" ? "on" : ""} onClick={() => setQuery({ view: "history", track: undefined })}>History</button>
          </div>
        </div>
        {note.data && <p className="pill warn note-pill"><Icon name="info" size={14} /> {note.data}</p>}
        {error && <p className="pill warn note-pill" role="alert"><Icon name="info" size={14} /> {error}</p>}

        {view === "dupes" ? <Duplicates showToast={showToast} onError={setError} />
          : view === "history" ? <History onReverted={(m) => showToast(m)} onError={setError} />
          : <StreamEditor trackKey={trackKey} initialQ={route.query.get("q") ?? ""} showToast={showToast} onError={setError} />}
      </div>

      {toast && (
        <div className="toast glass-pop" role="status">
          <Icon name={toast.undo ? "check" : "info"} size={16} />
          <span>{toast.msg}</span>
          {toast.undo && <button className="btn sm" onClick={undo}><Icon name="undo" size={14} /> Undo</button>}
          <button className="icon-btn sm" onClick={() => setToast(null)} aria-label="Dismiss"><Icon name="x" size={14} /></button>
        </div>
      )}
    </>
  );
}

type SrcFilter = "" | "export" | "api";

/**
 * The stream list with selection. Ways to select many at once:
 * - tick boxes; Shift+click (or long-press on a phone while selecting) ticks the whole run between;
 * - a day's header ticks every stream that day matching the filters (not just the loaded ones);
 * - "Select all N matching" ticks every stream the filters match (up to MAX_BULK);
 * - Ctrl/Cmd+A ticks every loaded stream, Esc clears, Delete deletes.
 * Long-press a row on a phone to start selecting; while anything is selected, a tap ticks.
 */
function StreamEditor({ trackKey, initialQ, showToast, onError }: { trackKey?: string; initialQ: string; showToast: ShowToast; onError: (e: string | null) => void }) {
  const setQuery = useSetQuery();
  const { source, version } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const edits = source.edits!;
  const [q, setQ] = useState(initialQ);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [src, setSrc] = useState<SrcFilter>("");
  const [short, setShort] = useState(false);
  const [editedOnly, setEditedOnly] = useState(false);
  const dq = useDebounced(q.trim(), 150);
  const minMs = settings.minPlaySec * 1000;
  const filter: PlayFilter = useMemo(() => ({
    q: dq || undefined, trackKey, range: { from: from || undefined, to: to || undefined },
    source: src || undefined, maxMs: short ? minMs : undefined, edited: editedOnly || undefined,
  }), [dq, trackKey, from, to, src, short, minMs, editedOnly]);
  const filterKey = JSON.stringify(filter);
  const filtered = !!(dq || trackKey || from || to || src || short || editedOnly);

  const [rows, setRows] = useState<PlayRow[] | null>(null);
  const [done, setDone] = useState(false);
  const [total, setTotal] = useState<number | null>(null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [allMatching, setAllMatching] = useState(false);
  const anchor = useRef<number | null>(null);
  const [confirm, setConfirm] = useState<{ ids: number[]; label: string } | null>(null);
  const [editing, setEditing] = useState<PlayRow | null>(null);
  const [bulk, setBulk] = useState(false);
  const [busy, setBusy] = useState(false);

  // A new filter starts a new selection: never act on streams you can no longer see.
  useEffect(() => { setSel(new Set()); setAllMatching(false); anchor.current = null; }, [filterKey]);

  // First page and total when filters or data change.
  useEffect(() => {
    let alive = true;
    void Promise.all([source.stats.listPlays({ ...filter, limit: PAGE }), source.stats.matchPlays(filter, 0)]).then(([r, m]) => {
      if (!alive) return;
      setRows(r);
      setDone(r.length < PAGE);
      setTotal(m.total);
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, version, source]);

  const loading = useRef(false);
  const more = useCallback(async () => {
    const last = rows?.[rows.length - 1];
    if (!last || done || loading.current) return;
    loading.current = true;
    try {
      const r = await source.stats.listPlays({ ...filter, beforeTs: last.ts, beforeId: last.playId, limit: PAGE });
      setRows((cur) => [...(cur ?? []), ...r]);
      setDone(r.length < PAGE);
    } finally {
      loading.current = false;
    }
  }, [rows, done, source, filter]);
  // Load the next page as the end of the list comes into view.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || done) return;
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) void more(); }, { rootMargin: "600px 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, [more, done]);

  const selecting = sel.size > 0;
  const toggle = (id: number, on?: boolean) => {
    setAllMatching(false);
    setSel((s) => {
      const n = new Set(s);
      if (on ?? !n.has(id)) n.add(id);
      else n.delete(id);
      return n;
    });
    anchor.current = id;
  };
  /** Ticks every loaded row between the anchor and `id` (inclusive), like Shift+click in a file list. */
  const range = (id: number) => {
    if (!rows) return;
    const a = rows.findIndex((r) => r.playId === anchor.current);
    const b = rows.findIndex((r) => r.playId === id);
    if (a < 0 || b < 0) return toggle(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    setAllMatching(false);
    setSel((s) => {
      const n = new Set(s);
      for (let i = lo; i <= hi; i++) n.add(rows[i]!.playId);
      return n;
    });
    anchor.current = id;
  };
  const clear = () => { setSel(new Set()); setAllMatching(false); anchor.current = null; };
  const selectMatching = async (f: PlayFilter, add = false) => {
    setBusy(true);
    try {
      const m = await source.stats.matchPlays(f, MAX_BULK);
      setSel((s) => new Set(add ? [...s, ...m.ids] : m.ids));
      if (!add) setAllMatching(true);
      if (m.total > MAX_BULK) showToast(`Selected the newest ${fmt.num(MAX_BULK)} of ${fmt.num(m.total)}, the most one change can cover. Narrow the dates to do the rest.`);
    } finally {
      setBusy(false);
    }
  };
  /** A day header: ticks (or unticks) every stream that day matching the filters. */
  const toggleDay = async (date: string, dayIds: number[], on: boolean) => {
    if (!on) {
      setAllMatching(false);
      setSel((s) => { const n = new Set(s); for (const id of dayIds) n.delete(id); return n; });
      // Unloaded plays of that day may be selected too (via "all matching"); fetch and drop them.
      const m = await source.stats.matchPlays({ ...filter, range: { from: date, to: date } }, MAX_BULK);
      setSel((s) => { const n = new Set(s); for (const id of m.ids) n.delete(id); return n; });
      return;
    }
    await selectMatching({ ...filter, range: { from: date, to: date } }, true);
    setAllMatching(false);
  };

  const ids = () => [...sel];
  const doDelete = async (list: number[]) => {
    onError(null);
    setBusy(true);
    try {
      const r = await edits.deletePlays(list);
      clear();
      showToast(`Deleted ${plural(r.deleted, "stream")}`, () => edits.undo(r));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const askDelete = (list: number[], label: string) => {
    if (list.length === 1 && !settings.confirmSingleDelete) void doDelete(list);
    else setConfirm({ ids: list, label });
  };
  const deleteSelected = () => askDelete(ids(), plural(sel.size, "stream"));

  // Keyboard: Ctrl/Cmd+A selects loaded rows, Esc clears, Delete deletes the selection.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && t.closest("input:not([type=checkbox]), textarea, select, [contenteditable]")) return;
      if (document.querySelector(".modal-back")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a" && rows?.length) {
        e.preventDefault();
        setAllMatching(false);
        setSel(new Set(rows.map((r) => r.playId)));
      } else if (e.key === "Escape" && sel.size) clear();
      else if ((e.key === "Delete" || e.key === "Backspace") && sel.size) { e.preventDefault(); setConfirm({ ids: ids(), label: plural(sel.size, "stream") }); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // Rows grouped by local day, newest first.
  const days = useMemo(() => {
    const out: { date: string; rows: PlayRow[] }[] = [];
    for (const r of rows ?? []) {
      const d = localParts(r.tsLocal).date;
      if (out.at(-1)?.date !== d) out.push({ date: d, rows: [] });
      out.at(-1)!.rows.push(r);
    }
    return out;
  }, [rows]);

  const loadedAll = !!rows?.length && rows.every((r) => sel.has(r.playId));
  const canSelectMore = total !== null && rows !== null && total > rows.length && !allMatching && loadedAll;

  return (
    <>
      <Card pad={false} className={`streams-card${selecting ? " selecting" : ""}`}>
        <div className="streams-bar">
          <div className="search-in grow"><Icon name="search" size={15} /><input type="search" placeholder="Search track, artist or album" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search streams" /></div>
          <div className="streams-dates">
            <label className="date-f">From<input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} /></label>
            <label className="date-f">To<input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label>
          </div>
          <div className="streams-chips" role="group" aria-label="Filters">
            {trackKey && <button className="chip on" onClick={() => setQuery({ track: undefined })} title="Show every track">{rows?.[0] && rows[0].trackKey ? `${rows[0].name}` : "One track"} <Icon name="x" size={12} /></button>}
            <button className={`chip${short ? " on" : ""}`} aria-pressed={short} onClick={() => setShort(!short)} title={`Streams under your ${settings.minPlaySec} s minimum, which don't count in stats`}>Under {settings.minPlaySec} s</button>
            <button className={`chip${src === "export" ? " on" : ""}`} aria-pressed={src === "export"} onClick={() => setSrc(src === "export" ? "" : "export")}>From export</button>
            <button className={`chip${src === "api" ? " on" : ""}`} aria-pressed={src === "api"} onClick={() => setSrc(src === "api" ? "" : "api")}>Live sync</button>
            <button className={`chip${editedOnly ? " on" : ""}`} aria-pressed={editedOnly} onClick={() => setEditedOnly(!editedOnly)}>Edited</button>
            {filtered && <button className="link-btn" onClick={() => { setQ(""); setFrom(""); setTo(""); setSrc(""); setShort(false); setEditedOnly(false); if (trackKey) setQuery({ track: undefined }); }}>Reset</button>}
          </div>
        </div>
        {rows === null ? <div className="pad"><SkeletonRows n={8} /></div> : rows.length === 0 ? <Empty title="No streams match">{filtered ? "Try fewer filters." : undefined}</Empty> : (
          <>
            <div className="stream-head">
              <label className="cb"><input type="checkbox" checked={loadedAll} ref={(el) => { if (el) el.indeterminate = selecting && !loadedAll; }} onChange={() => (selecting ? clear() : setSel(new Set(rows.map((r) => r.playId))))} aria-label={selecting ? "Clear selection" : "Select all shown"} /></label>
              {selecting ? (
                <span className="stream-head-sel">
                  {allMatching ? <>All <b className="num">{fmt.num(sel.size)}</b> matching selected</> : <><b className="num">{fmt.num(sel.size)}</b> selected</>}
                  {canSelectMore && <button className="link-btn accent" disabled={busy} onClick={() => selectMatching(filter)}>Select all {fmt.num(Math.min(total!, MAX_BULK))}{total! > MAX_BULK ? ` of ${fmt.num(total!)}` : ""} matching</button>}
                </span>
              ) : (
                <span>{total === null ? "" : `${plural(total, "stream")}${filtered ? " match" : ""}, newest first`}</span>
              )}
              {!selecting && total !== null && total > rows.length && <button className="link-btn accent" disabled={busy} onClick={() => selectMatching(filter)}>Select all</button>}
              <span className="stream-hint">{selecting
                ? <><span className="hint-fine">Shift+click selects a run · Esc clears</span><span className="hint-touch">Tap to add · long-press another for the run between</span></>
                : <><span className="hint-fine">Shift+click selects a run</span><span className="hint-touch">Long-press a stream to start selecting</span></>}</span>
            </div>
            <ul className="stream-list">
              {days.map((d) => {
                const dayIds = d.rows.map((r) => r.playId);
                const dayOn = dayIds.every((id) => sel.has(id));
                return (
                  <li key={d.date} className="stream-day">
                    <div className="stream-day-h">
                      <label className="cb"><input type="checkbox" checked={dayOn} onChange={() => void toggleDay(d.date, dayIds, !dayOn)} aria-label={`Select every stream on ${fmt.date(d.date)}`} disabled={busy} /></label>
                      <span>{fmt.date(d.date, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</span>
                    </div>
                    <ul>
                      {d.rows.map((r) => (
                        <StreamRow key={r.playId} r={r} on={sel.has(r.playId)} selecting={selecting} minMs={minMs}
                          onToggle={(shift) => (shift && anchor.current !== null ? range(r.playId) : toggle(r.playId))}
                          onLongPress={() => (selecting && anchor.current !== null && anchor.current !== r.playId ? range(r.playId) : toggle(r.playId, true))}
                          onOpen={() => setEditing(r)}
                          onDelete={() => { const lp = localParts(r.tsLocal); askDelete([r.playId], `“${r.name}” at ${lp.time.slice(0, 5)} on ${fmt.date(lp.date)}`); }} />
                      ))}
                    </ul>
                  </li>
                );
              })}
            </ul>
            {!done && <div className="ins-more" ref={sentinel}><button className="btn" onClick={() => void more()}>Load more</button></div>}
          </>
        )}
      </Card>

      {selecting && (
        <div className="sel-bar glass-pop" role="toolbar" aria-label="Selected streams">
          <button className="icon-btn sm" onClick={clear} aria-label="Clear selection" title="Clear (Esc)"><Icon name="x" size={16} /></button>
          <span className="sel-n"><b className="num">{fmt.num(sel.size)}</b> <span className="sel-word">selected</span></span>
          <button className="btn sm" disabled={busy} onClick={() => setBulk(true)}><Icon name="edit" size={14} /> Change…</button>
          <button className="btn sm danger" disabled={busy} onClick={deleteSelected}><Icon name="trash" size={14} /> Delete</button>
        </div>
      )}

      {confirm && (
        <Modal title={`Delete ${confirm.label}?`} onClose={() => setConfirm(null)}>
          <p>{confirm.ids.length === 1 ? "It" : "They"} will be removed from your stats{source.cloud ? " on every device" : ""} and won't come back when you re-import your export.</p>
          <p className="muted small">You can undo straight after, or restore {confirm.ids.length === 1 ? "it" : "them"} later from History.</p>
          <div className="modal-act">
            <button className="btn" onClick={() => setConfirm(null)} autoFocus>Cancel</button>
            <button className="btn danger" onClick={() => { const list = confirm.ids; setConfirm(null); void doDelete(list); }}><Icon name="trash" size={15} /> Delete</button>
          </div>
        </Modal>
      )}
      {editing && (
        <EditDialog play={editing} onClose={() => setEditing(null)}
          onDelete={() => { const r = editing; setEditing(null); const lp = localParts(r.tsLocal); askDelete([r.playId], `“${r.name}” at ${lp.time.slice(0, 5)} on ${fmt.date(lp.date)}`); }}
          onSaved={(t) => { setEditing(null); if (t) showToast("Stream updated", () => edits.undo(t)); }} />
      )}
      {bulk && (
        <BulkDialog ids={ids()} sample={rows?.find((r) => sel.has(r.playId)) ?? null} onClose={() => setBulk(false)}
          onDone={(r) => {
            setBulk(false);
            clear();
            const skipped = r.skipped ? ` ${fmt.num(r.skipped)} skipped: ${r.skipped === 1 ? "it" : "they"} would land on another stream of the same track.` : "";
            const same = r.unchanged ? ` ${fmt.num(r.unchanged)} left as ${r.unchanged === 1 ? "it was" : "they were"}.` : "";
            showToast(r.edited ? `Changed ${plural(r.edited, "stream")}.${same}${skipped}` : `Nothing to change.${same}${skipped}`, r.edited ? () => edits.undo(r) : undefined);
          }} />
      )}
    </>
  );
}

/** One stream. Long-press (touch) starts selecting; while selecting, a tap ticks; otherwise a tap opens the editor. */
function StreamRow({ r, on, selecting, minMs, onToggle, onLongPress, onOpen, onDelete }: {
  r: PlayRow; on: boolean; selecting: boolean; minMs: number;
  onToggle: (shift: boolean) => void; onLongPress: () => void; onOpen: () => void; onDelete: () => void;
}) {
  const fmt = useFmt();
  const lp = localParts(r.tsLocal);
  const press = useRef<{ t: ReturnType<typeof setTimeout>; x: number; y: number; fired: boolean } | null>(null);
  const cancel = () => { if (press.current) clearTimeout(press.current.t); };
  const counted = r.msPlayed >= minMs;
  return (
    <li className={on ? "on" : ""} aria-selected={on}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse") return;
        cancel();
        const st = { x: e.clientX, y: e.clientY, fired: false, t: setTimeout(() => { st.fired = true; navigator.vibrate?.(12); onLongPress(); }, 450) };
        press.current = st;
      }}
      onPointerMove={(e) => { const p = press.current; if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancel(); }}
      onPointerUp={cancel}
      onPointerCancel={cancel}
      onContextMenu={(e) => { if (press.current) e.preventDefault(); }}
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button, input, label")) return;
        if (press.current?.fired) { press.current = null; return; }
        press.current = null;
        if (selecting || e.shiftKey || e.ctrlKey || e.metaKey) onToggle(e.shiftKey);
        else onOpen();
      }}>
      <label className="cb">
        {/* Handled on click (not change) so Shift+click on the box selects a run too. */}
        <input type="checkbox" checked={on} onChange={() => {}} onClick={(e) => onToggle(e.shiftKey)} aria-label={`Select ${r.name} at ${lp.date} ${lp.time}`} />
      </label>
      <Art src={r.imageSmall} name={r.albumName ?? r.name} size={38} />
      <span className="rank-t">
        <span className="rank-name">{r.name}</span>
        <span className="rank-sub">{r.artistName}{r.albumName ? ` · ${r.albumName}` : ""}</span>
        <span className="rank-sub stream-sub-phone">
          <span className="num">{lp.time.slice(0, 5)}</span> · <span className="num">{fmt.mmss(r.msPlayed)}</span>{r.estimated ? " est." : ""} · {r.source === "export" ? "Export" : "Live"}
          {r.edited ? <span className="tag">Edited</span> : null}
          {!counted ? <span className="tag dim">Not counted</span> : null}
        </span>
      </span>
      <span className="stream-meta">
        <span className="num">{lp.time.slice(0, 5)}</span>
        <small>
          <span className="num">{fmt.mmss(r.msPlayed)}</span>{r.estimated ? " est." : ""}
          {" · "}{r.source === "export" ? "Export" : "Live sync"}
          {r.edited ? <span className="tag">Edited</span> : null}
          {!counted ? <span className="tag dim" title="Shorter than your minimum play length, so it doesn't count in stats">Not counted</span> : null}
        </small>
      </span>
      <span className="stream-act">
        <button className="icon-btn" onClick={onOpen} aria-label={`Edit ${r.name}`} title="Edit"><Icon name="edit" size={16} /></button>
        <button className="icon-btn" onClick={onDelete} aria-label={`Delete ${r.name}`} title="Delete"><Icon name="trash" size={16} /></button>
      </span>
    </li>
  );
}

type Shift = { n: string; unit: "m" | "h" | "d"; dir: 1 | -1 };
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** One change for every selected stream: move to a track, shift the time, or set the length. */
function BulkDialog({ ids, sample, onClose, onDone }: { ids: number[]; sample: PlayRow | null; onClose: () => void; onDone: (r: BulkEditResult) => void }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const [what, setWhat] = useState<"track" | "time" | "length">("time");
  const [track, setTrack] = useState<PickedTrack | null>(null);
  const [shift, setShift] = useState<Shift>({ n: "1", unit: "h", dir: 1 });
  const [lenMode, setLenMode] = useState<"full" | "set">("full");
  const [mins, setMins] = useState("0");
  const [secs, setSecs] = useState("0");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const shiftMs = Math.round((Number(shift.n) || 0) * UNIT_MS[shift.unit]) * shift.dir;
  const setMs = (Number(mins) || 0) * 60_000 + (Number(secs) || 0) * 1000;
  const patch: BulkPatch | null =
    what === "track" ? (track ? { trackKey: track.key } : null)
    : what === "time" ? (shiftMs && Math.abs(shiftMs) <= 366 * UNIT_MS.d ? { shiftMs } : null)
    : lenMode === "full" ? { fullLength: true }
    : setMs >= 0 && setMs <= 24 * UNIT_MS.h ? { msPlayed: setMs } : null;

  const example = sample && what === "time" && shiftMs ? (() => {
    const a = localParts(sample.tsLocal);
    const b = localParts(sample.tsLocal + shiftMs);
    return `${fmt.date(a.date, { day: "numeric", month: "short" })} ${a.time.slice(0, 5)} becomes ${fmt.date(b.date, { day: "numeric", month: "short" })} ${b.time.slice(0, 5)}`;
  })() : null;

  const apply = async () => {
    if (!patch || !source.edits) return;
    setBusy(true);
    setErr(null);
    try {
      onDone(await source.edits.editPlays(ids, patch));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <Modal title={`Change ${plural(ids.length, "stream")}`} onClose={onClose}>
      <div className="edit-form">
        <Segmented size="sm" label="Change" value={what} onChange={setWhat}
          options={[{ value: "time", label: "Time" }, { value: "length", label: "Length" }, { value: "track", label: "Track" }]} />
        {what === "time" && (
          <>
            <div className="bulk-shift">
              <Segmented size="sm" label="Direction" value={shift.dir} onChange={(dir) => setShift({ ...shift, dir })} options={[{ value: -1, label: "Earlier" }, { value: 1, label: "Later" }]} />
              <span>by</span>
              <input className="input" type="number" min={0} step="any" value={shift.n} onChange={(e) => setShift({ ...shift, n: e.target.value })} aria-label="Amount" />
              <Segmented size="sm" label="Unit" value={shift.unit} onChange={(unit) => setShift({ ...shift, unit })} options={[{ value: "m", label: "min" }, { value: "h", label: "hours" }, { value: "d", label: "days" }]} />
            </div>
            <p className="muted small">For streams logged with the wrong clock or timezone.{example ? ` ${example}.` : ""}</p>
          </>
        )}
        {what === "length" && (
          <>
            <Segmented size="sm" label="Length" value={lenMode} onChange={setLenMode} options={[{ value: "full", label: "Full track" }, { value: "set", label: "Set to" }]} />
            {lenMode === "set" ? (
              <div className="edit-len">
                <span className="edit-len-in">
                  <input className="input" type="number" min={0} max={1440} value={mins} onChange={(e) => setMins(e.target.value)} aria-label="Minutes" /><small>min</small>
                  <input className="input" type="number" min={0} max={59} value={secs} onChange={(e) => setSecs(e.target.value)} aria-label="Seconds" /><small>s</small>
                </span>
                {setMs < settings.minPlaySec * 1000 && <span className="muted small">Under {settings.minPlaySec} s, so they won't count in stats.</span>}
              </div>
            ) : (
              <p className="muted small">Each stream gets its track's full length. Streams of tracks with no known length keep theirs.</p>
            )}
          </>
        )}
        {what === "track" && (
          <>
            <TrackPicker value={track} onPick={setTrack} />
            <p className="muted small">Every selected stream counts as this track from now on. To make two tracks count as one everywhere, merge them in Duplicates instead.</p>
          </>
        )}
        {err && <p className="pill warn" role="alert">{err}</p>}
      </div>
      <div className="modal-act">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!patch || busy} onClick={apply}>{busy ? "Changing…" : `Change ${plural(ids.length, "stream")}`}</button>
      </div>
    </Modal>
  );
}

type PickedTrack = { key: string; name: string; artist: string };

/** Search the library and pick a track. */
function TrackPicker({ value, onPick, keepLabel }: { value: PickedTrack | null; onPick: (t: PickedTrack) => void; keepLabel?: string }) {
  const { source } = useData();
  const [picking, setPicking] = useState(!value);
  const [tq, setTq] = useState("");
  const [results, setResults] = useState<{ trackKey: string; name: string; artistName: string; imageSmall?: string | null }[]>([]);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (tq.trim().length < 2) return setResults([]);
    let alive = true;
    const t = setTimeout(() => source.stats.search(tq.trim()).then((r) => alive && setResults(r.tracks)), 120);
    return () => { alive = false; clearTimeout(t); };
  }, [tq, source]);
  useEffect(() => { if (picking) setTimeout(() => searchRef.current?.focus(), 10); }, [picking]);
  return (
    <div className="edit-track">
      <span className="set-l"><span>Track</span></span>
      {!picking && value ? (
        <div className="edit-track-cur">
          <span className="rank-t"><span className="rank-name">{value.name}</span><span className="rank-sub">{value.artist}</span></span>
          <button className="btn sm" onClick={() => setPicking(true)}>Change</button>
        </div>
      ) : (
        <div className="edit-pick">
          <div className="search-in"><Icon name="search" size={15} /><input ref={searchRef} placeholder="Search your library" value={tq} onChange={(e) => setTq(e.target.value)} aria-label="Search tracks" /></div>
          <ul>
            {results.map((r) => (
              <li key={r.trackKey}>
                <button onClick={() => { onPick({ key: r.trackKey, name: r.name, artist: r.artistName }); setPicking(false); setTq(""); }} className={r.trackKey === value?.key ? "on" : ""}>
                  <Art src={r.imageSmall ?? null} name={r.name} size={30} />
                  <span className="rank-t"><span className="rank-name">{r.name}</span><span className="rank-sub">{r.artistName}</span></span>
                </button>
              </li>
            ))}
            {tq.trim().length >= 2 && results.length === 0 && <li className="muted small">No tracks match</li>}
          </ul>
          {value && <button className="link-btn" onClick={() => setPicking(false)}>{keepLabel ?? "Keep"} {value.name}</button>}
        </div>
      )}
    </div>
  );
}

function EditDialog({ play, onClose, onSaved, onDelete }: { play: PlayRow; onClose: () => void; onSaved: (t: UndoToken | null) => void; onDelete: () => void }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const start = localParts(play.tsLocal);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [mins, setMins] = useState(String(Math.floor(play.msPlayed / 60_000)));
  const [secs, setSecs] = useState(String(Math.floor((play.msPlayed % 60_000) / 1000)));
  const [track, setTrack] = useState<PickedTrack>({ key: play.trackKey, name: play.name, artist: play.artistName });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const ms = (Number(mins) || 0) * 60_000 + (Number(secs) || 0) * 1000;
  const [y, mo, d] = date.split("-").map(Number);
  const [hh, mm, ss = 0] = time.split(":").map(Number);
  const localMs = Date.UTC(y!, (mo ?? 1) - 1, d ?? 1, hh ?? 0, mm ?? 0, ss ?? 0);
  const valid = !!date && !!time && Number.isFinite(localMs) && ms >= 0 && ms <= 24 * 3_600_000;
  const changedTime = localMs !== Math.floor(play.tsLocal / 1000) * 1000;
  const changed = changedTime || ms !== play.msPlayed || track.key !== play.trackKey;

  const save = async () => {
    if (!source.edits || !valid) return;
    setBusy(true);
    setErr(null);
    try {
      const patch = {
        trackKey: track.key !== play.trackKey ? track.key : undefined,
        ts: changedTime ? localToUtc(localMs, settings.timeZone) : undefined,
        msPlayed: ms !== play.msPlayed ? ms : undefined,
      };
      onSaved(await source.edits.editPlay(play.playId, patch));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="Edit stream" onClose={onClose}>
      <div className="edit-form">
        <TrackPicker value={track} onPick={setTrack} />
        <label>Date<input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label>Ended at<input type="time" step={1} value={time} onChange={(e) => setTime(e.target.value)} /></label>
        <div className="edit-len">
          <span>Listened</span>
          <span className="edit-len-in">
            <input className="input" type="number" min={0} max={1440} value={mins} onChange={(e) => setMins(e.target.value)} aria-label="Minutes" /><small>min</small>
            <input className="input" type="number" min={0} max={59} value={secs} onChange={(e) => setSecs(e.target.value)} aria-label="Seconds" /><small>s</small>
          </span>
          {play.durationMs ? <button className="link-btn" onClick={() => { setMins(String(Math.floor(play.durationMs! / 60_000))); setSecs(String(Math.floor((play.durationMs! % 60_000) / 1000))); }}>Full track ({fmt.mmss(play.durationMs)})</button> : null}
        </div>
        <p className="muted small">Times are in {settings.timeZone.replace(/_/g, " ")}. {ms < settings.minPlaySec * 1000 ? `Under ${settings.minPlaySec} s, this stream won't count in stats.` : ""}</p>
        {err && <p className="pill warn" role="alert">{err}</p>}
      </div>
      <div className="modal-act">
        <button className="btn danger act-left" onClick={onDelete}><Icon name="trash" size={15} /> Delete</button>
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!changed || !valid || busy} onClick={save}>Save</button>
      </div>
    </Modal>
  );
}

/** History: edited and deleted streams, and merged duplicates, each restorable. */
function History({ onReverted, onError }: { onReverted: (msg: string) => void; onError: (e: string) => void }) {
  const route = useRoute();
  const setQuery = useSetQuery();
  const what = route.query.get("h") === "merges" ? "merges" : "streams";
  return (
    <>
      <div className="hist-switch">
        <Segmented size="sm" label="Show" value={what} onChange={(v) => setQuery({ h: v === "streams" ? undefined : v })}
          options={[{ value: "streams", label: "Edited & deleted streams" }, { value: "merges", label: "Merged duplicates" }]} />
      </div>
      {what === "merges" ? <MergeHistory onDone={onReverted} onError={onError} /> : <EditedList onReverted={onReverted} onError={onError} />}
    </>
  );
}

/** History rows: one bulk action (same kind, same moment) shows as one group. */
type HistRow = { kind: "one"; e: EditListItem } | { kind: "group"; key: string; items: EditListItem[] };

function groupEdits(items: readonly EditListItem[]): HistRow[] {
  const out: HistRow[] = [];
  for (let i = 0; i < items.length; ) {
    const e = items[i]!;
    let j = i + 1;
    while (j < items.length && items[j]!.updatedAt === e.updatedAt && items[j]!.kind === e.kind) j++;
    out.push(j - i > 1 ? { kind: "group", key: `${e.kind}-${e.updatedAt}-${e.uid}`, items: items.slice(i, j) } : { kind: "one", e });
    i = j;
  }
  return out;
}

function EditedList({ onReverted, onError }: { onReverted: (msg: string) => void; onError: (e: string) => void }) {
  const { source } = useData();
  const fmt = useFmt();
  const q = useQuery(["editsList"], async () => (source.edits ? source.edits.list() : []));
  const [confirm, setConfirm] = useState<{ items: EditListItem[] } | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [shown, setShown] = useState(200);
  const rows = useMemo(() => groupEdits(q.data ?? []), [q.data]);
  const revert = async (items: EditListItem[]) => {
    setConfirm(null);
    try {
      if (items.length === 1) await source.edits!.revert(items[0]!.uid);
      else await source.edits!.revertMany(items.map((e) => e.uid));
      onReverted(items.length > 1 ? `Restored ${plural(items.length, "stream")}` : items[0]!.kind === "delete" ? "Stream restored" : "Original stream restored");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };
  const when = (tsLocal: number) => { const p = localParts(tsLocal); return `${fmt.date(p.date)}, ${p.time.slice(0, 5)}`; };
  const one = (e: EditListItem, inGroup = false) => (
    <li key={e.uid} className={inGroup ? "in-group" : ""}>
      {!inGroup && <span className={`tag ${e.kind === "delete" ? "del" : ""}`}>{e.kind === "delete" ? "Deleted" : "Edited"}</span>}
      <span className="rank-t">
        <span className="rank-name">{e.original.track_name ?? e.original.track_key}</span>
        <span className="rank-sub">{e.original.artist_name} · {when(e.original.ts_local)} · {fmt.mmss(e.original.ms_played)}</span>
        {e.edited && (
          <span className="rank-sub edited-to">
            <Icon name="chevron" size={12} /> {e.edited.trackKey !== e.original.track_key ? `${e.edited.trackName} · ` : ""}{e.edited.tsLocal !== null ? when(e.edited.tsLocal) : ""} · {fmt.mmss(e.edited.msPlayed)}
          </span>
        )}
      </span>
      {!inGroup && <span className="stream-meta"><small>{fmt.rel(e.updatedAt)}{e.pending && source.edits?.syncs ? " · not synced yet" : ""}</small></span>}
      <button className="btn sm" onClick={() => setConfirm({ items: [e] })}><Icon name="undo" size={14} /> Restore</button>
    </li>
  );
  return (
    <Card pad={false}>
      {!q.data ? <div className="pad"><SkeletonRows n={4} /></div> : q.data.length === 0 ? <Empty icon="history" title="No edits yet">Streams you edit or delete show up here, so you can restore them.</Empty> : (
        <>
          <ul className="stream-list edited">
            {rows.slice(0, shown).map((r) => {
              if (r.kind === "one") return one(r.e);
              const e = r.items[0]!;
              const isOpen = open.has(r.key);
              const pending = r.items.some((x) => x.pending);
              return (
                <li key={r.key} className="hist-group">
                  <div className="hist-group-h">
                    <span className={`tag ${e.kind === "delete" ? "del" : ""}`}>{e.kind === "delete" ? "Deleted" : "Edited"}</span>
                    <button className="hist-group-t" aria-expanded={isOpen} onClick={() => setOpen((s) => { const n = new Set(s); if (n.has(r.key)) n.delete(r.key); else n.add(r.key); return n; })}>
                      <span className="rank-t">
                        <span className="rank-name">{plural(r.items.length, "stream")} at once</span>
                        <span className="rank-sub">{[...new Set(r.items.slice(0, 40).map((x) => x.original.track_name ?? x.original.track_key))].slice(0, 3).join(", ")}{r.items.length > 3 ? "…" : ""}</span>
                      </span>
                      <Icon name={isOpen ? "up" : "down"} size={14} />
                    </button>
                    <span className="stream-meta"><small>{fmt.rel(e.updatedAt)}{pending && source.edits?.syncs ? " · not synced yet" : ""}</small></span>
                    <button className="btn sm" onClick={() => setConfirm({ items: r.items })}><Icon name="undo" size={14} /> Restore all</button>
                  </div>
                  {isOpen && <ul>{r.items.slice(0, 300).map((x) => one(x, true))}{r.items.length > 300 && <li className="muted small in-group">and {fmt.num(r.items.length - 300)} more</li>}</ul>}
                </li>
              );
            })}
          </ul>
          {rows.length > shown && <div className="ins-more"><button className="btn" onClick={() => setShown(shown + 200)}>Show more</button></div>}
        </>
      )}
      {confirm && (
        <Modal title={confirm.items.length > 1 ? `Restore ${plural(confirm.items.length, "stream")}?` : "Restore the original stream?"} onClose={() => setConfirm(null)}>
          <p>{confirm.items.length > 1
            ? (confirm.items[0]!.kind === "delete" ? "The deleted streams come back into your stats." : "These edits are discarded and the streams go back to how they were.")
            : confirm.items[0]!.kind === "delete" ? "The deleted stream comes back into your stats." : "Your edit is discarded and the stream goes back to how it was."}</p>
          <div className="modal-act">
            <button className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="btn primary" onClick={() => revert(confirm.items)} autoFocus>Restore</button>
          </div>
        </Modal>
      )}
    </Card>
  );
}
