import { useEffect, useMemo, useRef, useState } from "react";
import { Art, Card, Empty, Modal, Segmented, SkeletonRows } from "../components/ui";
import { Icon } from "../components/Icon";
import { links } from "../components/RankList";
import { useData, useQuery } from "../state/data";
import { useRoute, useSetQuery } from "../state/router";
import { useFmt } from "../lib/format";
import type { DuplicateItem, DuplicateSuggestion, MergeCandidate, MergeKind, MergeListItem, MergeRef, MergeUndoToken } from "../data/types";

export type ShowToast = (msg: string, undo?: (() => Promise<void>) | null) => void;

const KINDS: { value: MergeKind; one: string; many: string }[] = [
  { value: "track", one: "track", many: "Tracks" },
  { value: "album", one: "album", many: "Albums" },
  { value: "artist", one: "artist", many: "Artists" },
];
const kindOne = (k: MergeKind) => KINDS.find((x) => x.value === k)!.one;
const aKind = (k: MergeKind) => (k === "album" || k === "artist" ? "an " : "a ") + kindOne(k);
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const refId = (r: MergeRef) => (r.kind === "track" ? r.trackKey : r.kind === "artist" ? r.name.toLowerCase() : `${r.artistName.toLowerCase()}\u001f${r.name.toLowerCase()}`);
const joinTokens = (ts: MergeUndoToken[]): MergeUndoToken => ({ merges: ts.flatMap((t) => t.merges) });

/**
 * Duplicates tab of "Edit library". Trackr suggests duplicates; "likely"
 * ones can be merged one tap at a time or all at once, "check these" ones
 * (live versions, remixes, re-recordings, near spellings) one pair at a
 * time only. Any two items can also be merged by hand.
 */
export function Duplicates({ showToast, onError }: { showToast: ShowToast; onError: (e: string) => void }) {
  const { source } = useData();
  const edits = source.edits!;
  const route = useRoute();
  const setQuery = useSetQuery();
  const fmt = useFmt();
  const kind = (KINDS.find((k) => k.value === route.query.get("k"))?.value ?? "track") as MergeKind;
  const q = useQuery(["duplicates"], () => edits.duplicates());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [confirmAll, setConfirmAll] = useState(false);
  const [showCheck, setShowCheck] = useState(true);
  // Opened from a detail page's "Merge…" link, or with the button below.
  const preset = route.query.get("mk");
  const [sheet, setSheet] = useState<{ kind: MergeKind; target: MergeCandidate | null } | null>(null);
  useEffect(() => {
    if (!preset) return;
    const mk = preset as MergeKind;
    const name = route.query.get("mn") ?? "";
    const sub = route.query.get("ms") || null;
    const t = route.query.get("mt") ?? "";
    const ref: MergeRef | null = mk === "track" ? { kind: "track", trackKey: t } : mk === "artist" ? { kind: "artist", name: t } : mk === "album" ? { kind: "album", artistName: route.query.get("ma") ?? "", name: t } : null;
    if (ref) setSheet({ kind: mk, target: { ref, name, sub, plays: 0, imageSmall: null } });
    setQuery({ mk: undefined, mt: undefined, ma: undefined, mn: undefined, ms: undefined, k: mk });
  }, [preset]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fresh results replace the optimistic hiding.
  useEffect(() => setHidden(new Set()), [q.data]);

  const all = useMemo(() => (q.data?.suggestions ?? []).filter((s) => !hidden.has(s.id)), [q.data, hidden]);
  const mine = all.filter((s) => s.kind === kind);
  const likely = mine.filter((s) => s.confidence === "likely");
  const check = mine.filter((s) => s.confidence === "check");
  const count = (k: MergeKind) => all.filter((s) => s.kind === k).length;

  const hide = (ids: string[]) => setHidden((h) => new Set([...h, ...ids]));
  const merge = async (s: DuplicateSuggestion, keep: DuplicateItem, merged: DuplicateItem[], skipped: DuplicateItem[]) => {
    hide([s.id]);
    try {
      const tok = await edits.merge(keep.ref, merged.map((i) => i.ref), "suggested");
      // Items left unticked: don't suggest them with the kept one again.
      const apart = await Promise.all(skipped.map((i) => edits.keepApart([keep.ref, i.ref])));
      const token = joinTokens([tok, ...apart]);
      showToast(`Merged ${plural(merged.length, kindOne(s.kind))} into “${keep.name}”`, () => edits.undoMerge(token));
    } catch (e) {
      setHidden((h) => { const n = new Set(h); n.delete(s.id); return n; });
      onError(errText(e));
    }
  };
  const apart = async (s: DuplicateSuggestion) => {
    hide([s.id]);
    try {
      const token = await edits.keepApart(s.items.map((i) => i.ref));
      showToast("Won't suggest these again", () => edits.undoMerge(token));
    } catch (e) {
      onError(errText(e));
    }
  };
  const mergeAll = async () => {
    setConfirmAll(false);
    setBusy(true);
    const groups = likely;
    hide(groups.map((s) => s.id));
    try {
      const toks: MergeUndoToken[] = [];
      for (const s of groups) {
        const keep = s.items.find((i) => i.key === s.keep)!;
        toks.push(await edits.merge(keep.ref, s.items.filter((i) => i !== keep).map((i) => i.ref), "suggested"));
      }
      const token = joinTokens(toks);
      showToast(`Merged ${plural(groups.length, "group")} of duplicate ${KINDS.find((k) => k.value === kind)!.many.toLowerCase()}`, () => edits.undoMerge(token));
    } catch (e) {
      onError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dupes">
      <div className="dup-tools">
        <Segmented label="Kind" value={kind} onChange={(k) => setQuery({ k: k === "track" ? undefined : k })}
          options={KINDS.map((k) => ({ value: k.value, label: <>{k.many}{q.data && count(k.value) > 0 && <span className="seg-n num">{count(k.value)}</span>}</> }))} />
        <button className="btn" onClick={() => setSheet({ kind, target: null })}><Icon name="merge" size={15} /> Merge by hand</button>
      </div>
      <p className="muted small dup-intro">
        Trackr compares titles with version tags such as “Remastered” or “Deluxe Edition” set aside, along with lengths, recording codes and songs in common.
        A merge also applies to streams that arrive later, and you can undo it any time in History.
      </p>

      {!q.data ? <Card><SkeletonRows n={4} /></Card> : mine.length === 0 ? (
        <Card>
          <Empty icon="check" title={`No duplicate ${kindOne(kind)}s found`}>
            If two {kindOne(kind)}s should count as one and aren't listed, merge them by hand.
          </Empty>
        </Card>
      ) : (
        <>
          {likely.length > 0 && (
            <section className="dup-sec">
              <div className="dup-sec-h">
                <h3>Likely duplicates <span className="num muted">{likely.length}</span></h3>
                {likely.length > 1 && <button className="btn sm" disabled={busy} onClick={() => setConfirmAll(true)}><Icon name="merge" size={14} /> Merge all {likely.length}</button>}
              </div>
              <ul className="dup-list">{likely.map((s) => <SuggestionCard key={s.id} s={s} onMerge={merge} onApart={apart} />)}</ul>
            </section>
          )}
          {check.length > 0 && (
            <section className="dup-sec">
              <div className="dup-sec-h">
                <h3>Check these <span className="num muted">{check.length}</span></h3>
                <button className="link-btn" onClick={() => setShowCheck((v) => !v)} aria-expanded={showCheck}>{showCheck ? "Hide" : "Show"}</button>
              </div>
              <p className="muted small">Live versions, remixes, re-recordings and similar spellings. These are often meant to be separate, so they are only merged one at a time.</p>
              {showCheck && <ul className="dup-list">{check.map((s) => <SuggestionCard key={s.id} s={s} onMerge={merge} onApart={apart} />)}</ul>}
            </section>
          )}
        </>
      )}

      {confirmAll && (
        <Modal title={`Merge all ${likely.length} groups?`} onClose={() => setConfirmAll(false)}>
          <p>In each group, the {kindOne(kind)} marked <b>Keep</b> stays and the others count as it from now on, on every device.</p>
          <p className="muted small">Only the likely duplicates are merged; the ones to check are left alone. You can undo straight after, or unmerge any of them later in History.</p>
          <div className="modal-act">
            <button className="btn" onClick={() => setConfirmAll(false)} autoFocus>Cancel</button>
            <button className="btn primary" onClick={mergeAll}><Icon name="merge" size={15} /> Merge {fmt.num(likely.length)} groups</button>
          </div>
        </Modal>
      )}
      {sheet && (
        <MergeSheet initial={sheet} onClose={() => setSheet(null)}
          onMerged={(msg, token) => { setSheet(null); showToast(msg, () => edits.undoMerge(token)); }} />
      )}
    </div>
  );
}

function ItemMeta({ it, kind }: { it: DuplicateItem | MergeCandidate; kind: MergeKind }) {
  const fmt = useFmt();
  const d = "durationMs" in it ? it.durationMs : null;
  const parts = [it.sub, d ? fmt.mmss(d) : null, it.plays ? `${fmt.num(it.plays)} ${it.plays === 1 ? "stream" : "streams"}` : null].filter(Boolean);
  return <span className="rank-sub">{parts.join(" · ") || (kind === "artist" ? "Artist" : "")}</span>;
}

function SuggestionCard({ s, onMerge, onApart }: {
  s: DuplicateSuggestion;
  onMerge: (s: DuplicateSuggestion, keep: DuplicateItem, merged: DuplicateItem[], skipped: DuplicateItem[]) => void;
  onApart: (s: DuplicateSuggestion) => void;
}) {
  const [keep, setKeep] = useState(s.keep);
  const [off, setOff] = useState<Set<string>>(new Set());
  const kept = s.items.find((i) => i.key === keep)!;
  const merged = s.items.filter((i) => i.key !== keep && !off.has(i.key));
  const skipped = s.items.filter((i) => i.key !== keep && off.has(i.key));
  const toggle = (k: string) => setOff((o) => { const n = new Set(o); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const link = (it: DuplicateItem) => (it.ref.kind === "track" ? links.track(it.ref.trackKey) : it.ref.kind === "artist" ? links.artist(it.ref.name) : links.album(it.ref.artistName, it.ref.name));
  return (
    <li className={`dup ${s.confidence}`}>
      <ul className="dup-items">
        {s.items.map((it) => {
          const isKeep = it.key === keep;
          const on = isKeep || !off.has(it.key);
          return (
            <li key={it.key} className={`dup-row${isKeep ? " keep" : ""}${on ? "" : " off"}`}>
              {isKeep ? <span className="dup-ctl"><span className="keep-badge">Keep</span></span> : (
                <label className="dup-ctl cb" title="Include in the merge">
                  <input type="checkbox" checked={on} onChange={() => toggle(it.key)} aria-label={`Merge ${it.name} into ${kept.name}`} />
                </label>
              )}
              <Art src={it.imageSmall} name={it.name} size={40} round={s.kind === "artist"} />
              <span className="rank-t">
                <span className="rank-name"><a href={link(it)}>{it.name}</a>{it.variant && <span className="tag var">{it.variant}</span>}</span>
                <ItemMeta it={it} kind={s.kind} />
              </span>
              {!isKeep && <button className="link-btn dup-keep" onClick={() => { setKeep(it.key); setOff((o) => { const n = new Set(o); n.delete(it.key); return n; }); }}>Keep this</button>}
            </li>
          );
        })}
      </ul>
      <div className="dup-foot">
        <span className="dup-why"><Icon name="info" size={13} /> {s.reasons.join(" · ")}</span>
        <span className="dup-act">
          <button className="btn sm" onClick={() => onApart(s)}>Not duplicates</button>
          <button className="btn sm primary" disabled={!merged.length} onClick={() => onMerge(s, kept, merged, skipped)}>
            <Icon name="merge" size={14} /> {merged.length > 1 ? `Merge ${merged.length}` : "Merge"}
          </button>
        </span>
      </div>
    </li>
  );
}

/** Picks the item to keep and the items to merge into it, from the whole library. */
function MergeSheet({ initial, onClose, onMerged }: {
  initial: { kind: MergeKind; target: MergeCandidate | null };
  onClose: () => void;
  onMerged: (msg: string, token: MergeUndoToken) => void;
}) {
  const { source } = useData();
  const edits = source.edits!;
  const [kind, setKind] = useState<MergeKind>(initial.kind);
  const [target, setTarget] = useState<MergeCandidate | null>(initial.target);
  const [picked, setPicked] = useState<MergeCandidate[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fixedKind = !!initial.target;
  const artist = kind === "album" && target?.ref.kind === "album" ? target.ref.artistName : undefined;
  const save = async () => {
    if (!target || !picked.length) return;
    setBusy(true);
    setErr(null);
    try {
      const tok = await edits.merge(target.ref, picked.map((p) => p.ref), "manual");
      onMerged(`Merged ${plural(picked.length, kindOne(kind))} into “${target.name}”`, tok);
    } catch (e) {
      setErr(errText(e));
      setBusy(false);
    }
  };
  return (
    <Modal title="Merge by hand" onClose={onClose} wide>
      {!fixedKind && (
        <Segmented label="Kind" value={kind} onChange={(k) => { setKind(k); setTarget(null); setPicked([]); }}
          options={KINDS.map((k) => ({ value: k.value, label: k.many }))} />
      )}
      <div className="merge-step">
        <span className="set-l"><span>Keep</span></span>
        {target ? (
          <div className="merge-chosen keep">
            <Art src={target.imageSmall} name={target.name} size={36} round={kind === "artist"} />
            <span className="rank-t"><span className="rank-name">{target.name}</span><ItemMeta it={target} kind={kind} /></span>
            {!fixedKind && <button className="btn sm" onClick={() => { setTarget(null); setPicked([]); }}>Change</button>}
          </div>
        ) : <Picker kind={kind} placeholder={`Search for the ${kindOne(kind)} to keep`} exclude={[]} onPick={(c) => setTarget(c)} empty={() => "Nothing matches"} />}
      </div>
      {target && (
        <div className="merge-step">
          <span className="set-l"><span>Merge into it</span>{kind === "album" && <small className="muted">Albums by {artist} only. To combine artists, merge the artists first.</small>}</span>
          {picked.length > 0 && (
            <ul className="merge-picked">
              {picked.map((p) => (
                <li key={refId(p.ref)} className="merge-chosen">
                  <Art src={p.imageSmall} name={p.name} size={30} round={kind === "artist"} />
                  <span className="rank-t"><span className="rank-name">{p.name}</span><ItemMeta it={p} kind={kind} /></span>
                  <button className="icon-btn sm" onClick={() => setPicked((x) => x.filter((y) => y !== p))} aria-label={`Remove ${p.name}`}><Icon name="x" size={14} /></button>
                </li>
              ))}
            </ul>
          )}
          <Picker kind={kind} artistName={artist} placeholder={`Add ${aKind(kind)} that should count as “${target.name}”`}
            empty={(q0) => (q0 ? "Nothing matches" : artist ? `No other albums by ${artist}` : "Nothing to add")}
            exclude={[refId(target.ref), ...picked.map((p) => refId(p.ref))]} onPick={(c) => setPicked((x) => [...x, c])} />
        </div>
      )}
      {target && picked.length > 0 && (
        <p className="muted small">
          {plural(picked.length, kindOne(kind))} will count as “{target.name}” in every stat, on every device, including streams that arrive later. You can unmerge any time in History.
        </p>
      )}
      {err && <p className="pill warn note-pill" role="alert">{err}</p>}
      <div className="modal-act">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!target || !picked.length || busy} onClick={save}><Icon name="merge" size={15} /> Merge</button>
      </div>
    </Modal>
  );
}

function Picker({ kind, artistName, placeholder, exclude, onPick, empty }: { kind: MergeKind; artistName?: string; placeholder: string; exclude: string[]; onPick: (c: MergeCandidate) => void; empty: (q: string) => string }) {
  const { source } = useData();
  const [q, setQ] = useState("");
  const [res, setRes] = useState<MergeCandidate[] | null>(null);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let alive = true;
    const t = setTimeout(() => source.edits!.searchMergeable(kind, q, artistName).then((r) => alive && setRes(r)), 120);
    return () => { alive = false; clearTimeout(t); };
  }, [q, kind, artistName, source]);
  useEffect(() => { setTimeout(() => ref.current?.focus(), 10); }, []);
  const shown = (res ?? []).filter((r) => !exclude.includes(refId(r.ref)));
  return (
    <div className="edit-pick merge-pick">
      <div className="search-in"><Icon name="search" size={15} /><input ref={ref} placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} aria-label={placeholder} /></div>
      <ul>
        {shown.map((r) => (
          <li key={refId(r.ref)}>
            <button onClick={() => { onPick(r); setQ(""); }}>
              <Art src={r.imageSmall} name={r.name} size={30} round={kind === "artist"} />
              <span className="rank-t"><span className="rank-name">{r.name}</span><ItemMeta it={r} kind={kind} /></span>
            </button>
          </li>
        ))}
        {res && shown.length === 0 && <li className="muted small">{empty(q.trim())}</li>}
      </ul>
    </div>
  );
}

/** History → Merged duplicates: every merge, grouped by what was kept, each undoable. */
export function MergeHistory({ onDone, onError }: { onDone: (msg: string) => void; onError: (e: string) => void }) {
  const { source } = useData();
  const edits = source.edits!;
  const fmt = useFmt();
  const q = useQuery(["mergeList"], () => edits.merges());
  const [confirm, setConfirm] = useState<MergeListItem | null>(null);
  const groups = useMemo(() => {
    const m = new Map<string, { to: MergeListItem["to"]; target: MergeRef; kind: MergeKind; items: MergeListItem[] }>();
    for (const it of q.data?.items ?? []) {
      const k = `${it.kind}:${refId(it.target)}`;
      const g = m.get(k) ?? { to: it.to, target: it.target, kind: it.kind, items: [] };
      g.items.push(it);
      m.set(k, g);
    }
    return [...m.values()];
  }, [q.data]);
  const link = (r: MergeRef) => (r.kind === "track" ? links.track(r.trackKey) : r.kind === "artist" ? links.artist(r.name) : links.album(r.artistName, r.name));
  const run = async (p: Promise<unknown>, msg: string) => {
    try { await p; onDone(msg); } catch (e) { onError(errText(e)); }
  };
  return (
    <Card pad={false}>
      {!q.data ? <div className="pad"><SkeletonRows n={4} /></div> : groups.length === 0 ? (
        <Empty icon="merge" title="Nothing merged yet">Duplicates you merge show up here, so you can split them again.</Empty>
      ) : (
        <ul className="merge-hist">
          {groups.map((g) => (
            <li key={`${g.kind}:${refId(g.target)}`}>
              <div className="merge-hist-to">
                <span className="tag dim">{kindOne(g.kind)}</span>
                <a className="rank-name" href={link(g.target)}>{g.to.name}</a>
                {g.to.sub && <span className="rank-sub">{g.to.sub}</span>}
              </div>
              <ul>
                {g.items.map((it) => (
                  <li key={it.uid}>
                    <Icon name="merge" size={13} />
                    <span className="rank-t">
                      <span className="rank-name">{it.from.name}</span>
                      <span className="rank-sub">{[it.from.sub, it.reason === "suggested" ? "suggested" : "by hand", fmt.rel(it.updatedAt), it.pending && edits.syncs ? "not synced yet" : null].filter(Boolean).join(" · ")}</span>
                    </span>
                    <button className="btn sm" onClick={() => setConfirm(it)}><Icon name="undo" size={14} /> Unmerge</button>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {!!q.data?.keptApart && (
        <div className="merge-apart">
          <span className="muted small">{plural(q.data.keptApart, "pair")} marked as not duplicates.</span>
          <button className="link-btn" onClick={() => run(edits.clearKeptApart(), "Those suggestions will show again")}>Suggest them again</button>
        </div>
      )}
      {confirm && (
        <Modal title={`Unmerge “${confirm.from.name}”?`} onClose={() => setConfirm(null)}>
          <p>It counts as its own {kindOne(confirm.kind)} again, separate from “{confirm.to.name}”, on every device.</p>
          <div className="modal-act">
            <button className="btn" onClick={() => setConfirm(null)}>Cancel</button>
            <button className="btn primary" autoFocus onClick={() => { const c = confirm; setConfirm(null); void run(edits.unmerge(c.uid), `“${c.from.name}” unmerged`); }}><Icon name="undo" size={15} /> Unmerge</button>
          </div>
        </Modal>
      )}
    </Card>
  );
}
