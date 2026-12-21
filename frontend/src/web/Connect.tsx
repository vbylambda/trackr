import { useState } from "react";
import type { WebSourceHandle } from "./web-source";

/** Saved so the next device on this browser doesn't have to retype it. */
export const DEFAULT_SERVER = "https://trackr-sync.raphnet.workers.dev";

function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Mac/.test(ua)) return "Mac browser";
  if (/Windows/.test(ua)) return "Windows browser";
  return "Browser";
}

/** True in Safari on iPhone/iPad when Trackr is not yet on the Home Screen. */
export function needsInstall(): boolean {
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = (navigator as unknown as { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches;
  return ios && !standalone;
}

/**
 * First screen of the web app when it isn't connected to a sync server.
 * Pairing (a code made on the desktop app) is the recommended way; pasting
 * the main API token still works for the first device or as a fallback.
 */
export function Connect({ handle, onDone, initialCode, initialServer }: { handle: WebSourceHandle; onDone: () => void; initialCode?: string; initialServer?: string }) {
  const [server, setServer] = useState(initialServer ?? DEFAULT_SERVER);
  const [code, setCode] = useState(initialCode ?? "");
  const [token, setToken] = useState("");
  const [mode, setMode] = useState<"pair" | "token">("pair");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page onboarding">
      <form className="onb card glass" onSubmit={(e) => { e.preventDefault(); void run(() => (mode === "pair" ? handle.worker.pair(server, code, deviceName()) : handle.worker.connect(server, token))); }}>
        <h1>Connect Trackr</h1>
        {needsInstall() && (
          <div className="card" style={{ padding: 12, display: "grid", gap: 6, width: "100%" }}>
            <strong>Add Trackr to your Home Screen first</strong>
            <span className="small muted">On iPhone, the Home Screen app keeps its own storage, separate from Safari. Set it up there so your history isn't loaded twice: tap the Share button, then “Add to Home Screen”, then open Trackr from its new icon.</span>
          </div>
        )}
        <p className="muted">Trackr on this device gets your listening history from your sync server, and keeps it in this browser so it works offline.</p>
        <label className="small muted" htmlFor="srv">Sync server</label>
        <input id="srv" className="input" style={{ width: "100%" }} value={server} onChange={(e) => setServer(e.target.value)} inputMode="url" autoComplete="url" spellCheck={false} />
        {mode === "pair" ? (
          <>
            <label className="small muted" htmlFor="code">Pairing code</label>
            <input id="code" className="input" style={{ width: "100%" }} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" spellCheck={false} placeholder="From Settings → Sync and devices → Add a device" />
            <p className="small muted">In the desktop app, open Settings → Sync and devices → Add a device, and type the code here. Codes work once, for 10 minutes. (Scanning the QR code also works, but on iPhone it opens Safari rather than the Home Screen app.)</p>
          </>
        ) : (
          <>
            <label className="small muted" htmlFor="tok">API token</label>
            <input id="tok" className="input" style={{ width: "100%" }} type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} />
            <p className="small muted">The API_TOKEN you set on the server. Pairing is safer: a paired device can be removed on its own if you lose it.</p>
          </>
        )}
        {error && <p className="small" role="alert" style={{ color: "#ff8a8a" }}>{error}</p>}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button className="btn primary lg" type="submit" disabled={busy || !server || (mode === "pair" ? !code : !token)}>{busy ? "Connecting…" : "Connect"}</button>
          <button className="btn lg" type="button" onClick={() => setMode(mode === "pair" ? "token" : "pair")}>{mode === "pair" ? "Use the API token instead" : "Use a pairing code"}</button>
        </div>
        <p className="small muted">No server yet? You can still <a href="#" onClick={(e) => { e.preventDefault(); onDone(); }}>import your Spotify zip on this device</a>, or look at the <a href="./demo.html">demo</a>.</p>
      </form>
    </div>
  );
}
