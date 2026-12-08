// Backend diagnostics screen (Ctrl+Shift+D, or shown if the database fails to
// open). It can run a full integrity check, back up, import and show errors.
import { useCallback, useEffect, useState } from "react";
import type { Totals, TopTrack, TopArtist, NowPlaying } from "stats-app-core";
import { backend, pickAndImportExport, spotifySignIn, syncNow, enrich, backupNow, fullIntegrityCheck, CLIENT_ID } from "./backend";
import "./Diagnostics.css";

const minutes = (ms: number) => Math.round(ms / 60_000).toLocaleString();

export default function Diagnostics({ bootError }: { bootError?: string }) {
  const [status, setStatus] = useState("Starting…");
  const [error, setError] = useState<string | null>(bootError ?? null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [tracks, setTracks] = useState<TopTrack[]>([]);
  const [artists, setArtists] = useState<TopArtist[]>([]);
  const [signedIn, setSignedIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [now, setNow] = useState<NowPlaying | null>(null);

  const note = (s: string) => setLog((l) => [`${new Date().toLocaleTimeString()}  ${s}`, ...l].slice(0, 50));

  const refresh = useCallback(async () => {
    const b = await backend();
    setStatus(`Database ready (schema v${b.schemaVersion}) · start-up check: ${b.integrity.ok ? "ok" : "PROBLEMS: " + b.integrity.problems.slice(0, 3).join("; ")}`);
    setTotals(await b.stats.totals());
    setTracks(await b.stats.topTracks({}, "plays", 10));
    setArtists(await b.stats.topArtists({}, "minutes", 10));
    setSignedIn(await b.tokens.isSignedIn());
  }, []);

  useEffect(() => {
    refresh().catch((e) => setError(String(e)));
    let unsub = () => {};
    backend().then((b) => (unsub = b.nowPlaying.subscribe(setNow))).catch(() => {});
    return () => unsub();
  }, [refresh]);

  const run = (label: string, fn: () => Promise<string | null>) => async () => {
    setBusy(true);
    setError(null);
    try {
      const msg = await fn();
      if (msg) note(`${label}: ${msg}`);
      await refresh();
    } catch (e) {
      setError(`${label} failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="diag wrap">
      <header>
        <h1>Trackr</h1>
        <span className="tag">backend diagnostics</span>
      </header>
      <p className="status">{status}</p>
      {error && <p className="error">{error}</p>}

      <section className="actions">
        <button disabled={busy} onClick={run("Import", async () => {
          const r = await pickAndImportExport({ onProgress: (p) => setStatus(`Importing: ${p.phase} ${p.done.toLocaleString()}/${p.total.toLocaleString()}`) });
          return r && `${r.filesRead.length} files, ${r.inserted.toLocaleString()} new plays, ${r.duplicates.toLocaleString()} duplicates, ${r.episodes} podcast plays, ${r.skipped} skipped`;
        })}>Import export folder…</button>
        <button disabled={busy || !CLIENT_ID} title={CLIENT_ID ? "" : "Set VITE_SPOTIFY_CLIENT_ID in desktop/.env.local"}
          onClick={run("Sign in", async () => { await spotifySignIn(); return "signed in"; })}>
          {signedIn ? "Signed in ✓ (sign in again)" : "Sign in to Spotify"}
        </button>
        <button disabled={busy || !signedIn} onClick={run("Sync", async () => {
          const r = await syncNow();
          return `${r.fetched} fetched, ${r.inserted} new${r.gap ? " (gap detected)" : ""}`;
        })}>Sync recently played</button>
        <button disabled={busy || !signedIn} onClick={run("Enrich", async () => {
          const r = await enrich(100);
          return `${r.tracksDone} tracks, ${r.artistsDone} artists, ${r.failed} failed; ${r.remainingTracks} tracks left` + (r.pausedForMs ? `, rate-limited for ${Math.round(r.pausedForMs / 1000)} s` : "");
        })}>Enrich 100 items</button>
        <button disabled={busy} onClick={run("Backup", async () => {
          const b = await backupNow();
          return `${b.path} (${Math.round(b.bytes / 1024).toLocaleString()} KB)`;
        })}>Back up now</button>
        <button disabled={busy} onClick={run("Integrity check", async () => {
          const r = await fullIntegrityCheck();
          return r.ok ? "database is healthy" : `problems: ${r.problems.join("; ")}; FK violations: ${r.foreignKeyViolations}`;
        })}>Full integrity check</button>
      </section>

      {now && (
        <section className="now">
          {now.imageUrl && <img src={now.imageUrl} alt="" />}
          <div>
            <small>{now.state}</small>
            <b>{now.name ?? "Nothing playing"}</b>
            <span>{now.artistName ?? ""}</span>
          </div>
        </section>
      )}

      {totals && (
        <section className="tiles">
          <div><b>{totals.plays.toLocaleString()}</b><span>plays</span></div>
          <div><b>{minutes(totals.ms)}</b><span>minutes</span></div>
          <div><b>{totals.tracks.toLocaleString()}</b><span>tracks</span></div>
          <div><b>{totals.artists.toLocaleString()}</b><span>artists</span></div>
          <div><b>{totals.activeDays.toLocaleString()}</b><span>active days</span></div>
        </section>
      )}

      <section className="cols">
        <div>
          <h2>Top tracks (plays)</h2>
          <ol>{tracks.map((t) => <li key={t.trackKey}>{t.imageSmall && <img src={t.imageSmall} alt="" />}<span>{t.name}<small>{t.artistName}</small></span><em>{t.plays}</em></li>)}</ol>
        </div>
        <div>
          <h2>Top artists (minutes)</h2>
          <ol>{artists.map((a) => <li key={a.name}>{a.imageSmall && <img src={a.imageSmall} alt="" />}<span>{a.name}</span><em>{minutes(a.ms)}</em></li>)}</ol>
        </div>
      </section>

      {log.length > 0 && <pre className="log">{log.join("\n")}</pre>}
    </main>
  );
}
