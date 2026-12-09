import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Header } from "../components/Shell";
import { Art, Card, Empty, Modal, Segmented, SkeletonRows } from "../components/ui";
import { Icon } from "../components/Icon";
import { useData, useQuery } from "../state/data";
import { useRoute, useSetQuery } from "../state/router";
import { useSettings } from "../state/settings";
import { useFmt } from "../lib/format";
import { LocalTimeConverter } from "@core/util/time";
import type { EditListItem, PlayRow, UndoToken } from "../data/types";
import { Duplicates, MergeHistory, type ShowToast } from "./Duplicates";

const PAGE = 100;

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

/**
 * "Edit library": the stream editor (find streams, edit one, delete one or
 * many), duplicate merging (Duplicates.tsx) and the history of both. Every
 * change asks first where it matters, can be undone from a toast for 10
 * seconds, and can be reverted later from History. Changes go to every
 * device via the sync server.
 */
export function Streams() {
  const route = useRoute();
  const setQuery = useSetQuery();
  const { source, version } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const edits = source.edits;
  const v = route.query.get("view");
  const view = v === "edited" || v === "history" ? "history" : v === "dupes" ? "dupes" : "all";
  const trackKey = route.query.get("track") ?? undefined;
  const [q, setQ] = useState(route.query.get("q") ?? "");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [rows, setRows] = useState<PlayRow[] | null>(null);
  const [done, setDone] = useState(false);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [confirm, setConfirm] = useState<{ ids: number[]; label: string } | null>(null);
  const [editing, setEditing] = useState<PlayRow | null>(null);
  const [toast, setToast] = useState<{ msg: string; undo: (() => Promise<void>) | null; id: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const note = useQuery(["editsNote"], async () => (edits?.syncNote ? edits.syncNote() : null));

  const filters = useMemo(() => ({ q: q.trim() || undefined, trackKey, range: { from: from || undefined, to: to || undefined } }), [q, trackKey, from, to]);

  // Reload the first page when filters or data change.
  useEffect(() => {
    if (view !== "all") return;
    let alive = true;
    const t = setTimeout(() => {
      source.stats.listPlays({ ...filters, limit: PAGE }).then((r) => {
        if (!alive) return;
        setRows(r);
        setDone(r.length < PAGE);
        setSel((s) => new Set([...s].filter((id) => r.some((x) => x.playId === id))));
      });
    }, 150);
    return () => { alive = false; clearTimeout(t); };
  }, [filters, version, source, view]);

  const more = async () => {
    const last = rows?.[rows.length - 1];
    if (!last) return;
    const r = await source.stats.listPlays({ ...filters, beforeTs: last.ts, beforeId: last.playId, limit: PAGE });
    setRows((cur) => [...(cur ?? []), ...r]);
    setDone(r.length < PAGE);
  };

  const showToast: ShowToast = useCallback((msg, undo) => setToast({ msg, undo: undo ?? null, id: Date.now() }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast((cur) => (cur?.id === toast.id ? null : cur)), 10_000);
    return () => clearTimeout(t);
  }, [toast]);

  const doDelete = async (ids: number[]) => {
    if (!edits) return;
    setError(null);
    try {
      const r = await edits.deletePlays(ids);
      setSel(new Set());
      showToast(`Deleted ${r.deleted} ${r.deleted === 1 ? "stream" : "streams"}`, () => edits.undo(r));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const askDelete = (ids: number[], label: string) => {
    if (ids.length === 1 && !settings.confirmSingleDelete) void doDelete(ids);
    else setConfirm({ ids, label });
  };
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

  const allOn = !!rows?.length && rows.every((r) => sel.has(r.playId));
  return (
    <>
      <Header back title="Edit library" sub={view === "all" && trackKey && rows?.[0] ? `${rows[0].name} · ${rows[0].artistName}` : "Fix, remove or merge. Changes reach all your devices and can be undone."} showControls={false} />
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

        {view === "dupes" ? <Duplicates showToast={showToast} onError={setError} /> : view === "history" ? <History onReverted={(m) => showToast(m)} onError={setError} /> : (
          <Card pad={false} className="streams-card">
            <div className="streams-bar">
              <div className="search-in grow"><Icon name="search" size={15} /><input placeholder="Search track, artist or album" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search streams" /></div>
              <label className="date-f">From<input type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} /></label>
              <label className="date-f">To<input type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label>
              {trackKey && <button className="chip on" onClick={() => setQuery({ track: undefined })}>One track <Icon name="x" size={12} /></button>}
            </div>
            {sel.size > 0 && (
              <div className="streams-sel" role="toolbar" aria-label="Selection">
                <span><b className="num">{sel.size}</b> selected</span>
                <button className="link-btn" onClick={() => setSel(new Set())}>Clear</button>
                <button className="btn danger" onClick={() => askDelete([...sel], `${sel.size} ${sel.size === 1 ? "stream" : "streams"}`)}><Icon name="trash" size={15} /> Delete</button>
              </div>
            )}
            {rows === null ? <div className="pad"><SkeletonRows n={8} /></div> : rows.length === 0 ? <Empty title="No streams match" /> : (
              <>
                <div className="stream-head">
                  <label className="cb"><input type="checkbox" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(rows.map((r) => r.playId)))} aria-label="Select all shown" /></label>
                  <span>{fmt.num(rows.length)}{done ? "" : "+"} streams, newest first</span>
                </div>
                <ul className="stream-list">
                  {rows.map((r) => {
                    const lp = localParts(r.tsLocal);
                    return (
                      <li key={r.playId} className={sel.has(r.playId) ? "on" : ""}>
                        <label className="cb"><input type="checkbox" checked={sel.has(r.playId)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(r.playId)) n.delete(r.playId); else n.add(r.playId); return n; })} aria-label={`Select ${r.name} at ${lp.date} ${lp.time}`} /></label>
                        <Art src={r.imageSmall} name={r.albumName ?? r.name} size={38} />
                        <span className="rank-t">
                          <span className="rank-name">{r.name}</span>
                          <span className="rank-sub">{r.artistName}{r.albumName ? ` · ${r.albumName}` : ""}</span>
                        </span>
                        <span className="stream-meta">
                          <span className="num">{fmt.date(lp.date, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}, {lp.time.slice(0, 5)}</span>
                          <small>
                            <span className="num">{fmt.mmss(r.msPlayed)}</span>{r.estimated ? " est." : ""}
                            {" · "}{r.source === "export" ? "Export" : "Live sync"}
                            {r.edited ? <span className="tag">Edited</span> : null}
                            {r.msPlayed < settings.minPlaySec * 1000 ? <span className="tag dim" title="Shorter than your minimum play length, so it doesn't count in stats">Not counted</span> : null}
                          </small>
                        </span>
                        <span className="stream-act">
                          <button className="icon-btn" onClick={() => setEditing(r)} aria-label={`Edit ${r.name}`} title="Edit"><Icon name="edit" size={16} /></button>
                          <button className="icon-btn" onClick={() => askDelete([r.playId], `“${r.name}” at ${lp.time.slice(0, 5)} on ${fmt.date(lp.date)}`)} aria-label={`Delete ${r.name}`} title="Delete"><Icon name="trash" size={16} /></button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
                {!done && <div className="ins-more"><button className="btn" onClick={more}>Load more</button></div>}
              </>
            )}
          </Card>
        )}
      </div>

      {confirm && (
        <Modal title={`Delete ${confirm.label}?`} onClose={() => setConfirm(null)}>
          <p>{confirm.ids.length === 1 ? "It" : "They"} will be removed from your stats{source.cloud ? " on every device" : ""} and won't come back when you re-import your export.</p>
          <p className="muted small">You can undo straight after, or restore {confirm.ids.length === 1 ? "it" : "them"} later from “Edited & deleted”.</p>
          <div className="modal-act">
            <button className="btn" onClick={() => setConfirm(null)} autoFocus>Cancel</button>
            <button className="btn danger" onClick={() => { const ids = confirm.ids; setConfirm(null); void doDelete(ids); }}><Icon name="trash" size={15} /> Delete</button>
          </div>
        </Modal>
      )}
      {editing && <EditDialog play={editing} onClose={() => setEditing(null)} onSaved={(t) => { setEditing(null); if (t) showToast("Stream updated", () => edits.undo(t)); }} />}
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

function EditDialog({ play, onClose, onSaved }: { play: PlayRow; onClose: () => void; onSaved: (t: UndoToken | null) => void }) {
  const { source } = useData();
  const { settings } = useSettings();
  const fmt = useFmt();
  const start = localParts(play.tsLocal);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [mins, setMins] = useState(String(Math.floor(play.msPlayed / 60_000)));
  const [secs, setSecs] = useState(String(Math.floor((play.msPlayed % 60_000) / 1000)));
  const [track, setTrack] = useState({ key: play.trackKey, name: play.name, artist: play.artistName });
  const [picking, setPicking] = useState(false);
  const [tq, setTq] = useState("");
  const [results, setResults] = useState<{ trackKey: string; name: string; artistName: string; imageSmall?: string | null }[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (tq.trim().length < 2) return setResults([]);
    let alive = true;
    const t = setTimeout(() => source.stats.search(tq.trim()).then((r) => alive && setResults(r.tracks)), 120);
    return () => { alive = false; clearTimeout(t); };
  }, [tq, source]);
  useEffect(() => { if (picking) setTimeout(() => searchRef.current?.focus(), 10); }, [picking]);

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
        <div className="edit-track">
          <span className="set-l"><span>Track</span></span>
          {!picking ? (
            <div className="edit-track-cur">
              <span className="rank-t"><span className="rank-name">{track.name}</span><span className="rank-sub">{track.artist}</span></span>
              <button className="btn sm" onClick={() => setPicking(true)}>Change</button>
            </div>
          ) : (
            <div className="edit-pick">
              <div className="search-in"><Icon name="search" size={15} /><input ref={searchRef} placeholder="Search your library" value={tq} onChange={(e) => setTq(e.target.value)} aria-label="Search tracks" /></div>
              <ul>
                {results.map((r) => (
                  <li key={r.trackKey}>
                    <button onClick={() => { setTrack({ key: r.trackKey, name: r.name, artist: r.artistName }); setPicking(false); setTq(""); }} className={r.trackKey === track.key ? "on" : ""}>
                      <Art src={r.imageSmall ?? null} name={r.name} size={30} />
                      <span className="rank-t"><span className="rank-name">{r.name}</span><span className="rank-sub">{r.artistName}</span></span>
                    </button>
                  </li>
                ))}
                {tq.trim().length >= 2 && results.length === 0 && <li className="muted small">No tracks match</li>}
              </ul>
              <button className="link-btn" onClick={() => setPicking(false)}>Keep {track.name}</button>
            </div>
          )}
        </div>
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

function EditedList({ onReverted, onError }: { onReverted: (msg: string) => void; onError: (e: string) => void }) {
  const { source } = useData();
  const fmt = useFmt();
  const q = useQuery(["editsList"], async () => (source.edits ? source.edits.list() : []));
  const [confirm, setConfirm] = useState<EditListItem | null>(null);
  const revert = async (e: EditListItem) => {
    setConfirm(null);
    try {
      await source.edits!.revert(e.uid);
      onReverted(e.kind === "delete" ? "Stream restored" : "Original stream restored");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };
  const when = (tsLocal: number) => { const p = localParts(tsLocal); return `${fmt.date(p.date)}, ${p.time.slice(0, 5)}`; };
  return (
    <Card pad={false}>
      {!q.data ? <div className="pad"><SkeletonRows n={4} /></div> : q.data.length === 0 ? <Empty icon="history" title="No edits yet">Streams you edit or delete show up here, so you can restore them.</Empty> : (
        <ul className="stream-list edited">
          {q.data.map((e) => (
            <li key={e.uid}>
              <span className={`tag ${e.kind === "delete" ? "del" : ""}`}>{e.kind === "delete" ? "Deleted" : "Edited"}</span>
              <span className="rank-t">
                <span className="rank-name">{e.original.track_name ?? e.original.track_key}</span>
                <span className="rank-sub">{e.original.artist_name} · {when(e.original.ts_local)} · {fmt.mmss(e.original.ms_played)}</span>
                {e.edited && (
                  <span className="rank-sub edited-to">
                    <Icon name="chevron" size={12} /> {e.edited.trackKey !== e.original.track_key ? `${e.edited.trackName} · ` : ""}{e.edited.tsLocal !== null ? when(e.edited.tsLocal) : ""} · {fmt.mmss(e.edited.msPlayed)}
                  </span>
                )}
              </span>
              <span className="stream-meta"><small>{fmt.rel(e.updatedAt)}{e.pending && source.edits?.syncs ? " · not synced yet" : ""}</small></span>
              <button className="btn sm" onClick={() => setConfirm(e)}><Icon name="undo" size={14} /> Restore</button>
            </li>
          ))}
        </ul>
      )}
      {confirm && (
        <Modal title="Restore the original stream?" onClose={() => setConfirm(null)}>
          <p>{confirm.kind === "delete" ? "The deleted stream comes back into your stats." : "Your edit is discarded and the stream goes back to how it was."}</p>
          <div className="modal-act">
            <button className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="btn primary" onClick={() => revert(confirm)} autoFocus>Restore</button>
          </div>
        </Modal>
      )}
    </Card>
  );
}
