import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import App from "../App";
import { localPersistence } from "../state/settings";
import { createWebSource, type ImportProgress, type WebSourceHandle } from "./web-source";
import { Connect } from "./Connect";
import "@fontsource-variable/inter";
import "../styles.css";

/**
 * Entry point of the web app (GitHub Pages / home-screen app on iPhone).
 * Opens the database in the data worker, then shows the connect screen,
 * the first-load progress, or the app.
 */
const root = createRoot(document.getElementById("root")!);
const boot = document.createElement("div");
boot.className = "boot";
boot.innerHTML = `<div class="boot-mark"></div><p>Opening your library…</p>`;
document.body.appendChild(boot);
const say = (m: string) => { const p = boot.querySelector("p"); if (p) p.textContent = m; };

// A link from a pairing QR code: #pair=<code>&server=<url>
const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
const pairCode = hash.get("pair") ?? undefined;
const pairServer = hash.get("server") ?? undefined;
if (pairCode) history.replaceState(null, "", location.pathname + location.search);

// The app refuses to run inside a frame (GitHub Pages can't send X-Frame-Options).
if (window.top !== window.self) {
  document.body.textContent = "Trackr can't be shown inside another page.";
  throw new Error("framed");
}

const PHASE: Record<ImportProgress["phase"], string> = {
  parse: "Reading your history", tracks: "Adding tracks", stage: "Saving plays", merge: "Merging", done: "Finishing", upload: "Sharing with your other devices",
};

function Root({ handle, connected }: { handle: WebSourceHandle; connected: boolean }) {
  const [stage, setStage] = useState<"connect" | "loading" | "app">(connected ? "app" : "connect");
  const [progress, setProgress] = useState<string>("Asking the server for your history…");
  if (stage === "connect") {
    return (
      <Connect handle={handle} initialCode={pairCode} initialServer={pairServer} onDone={async () => {
        if (!(await handle.worker.connection())) return setStage("app"); // chose "import on this device"
        setStage("loading");
        const off = handle.onProgress((p) => setProgress(`${PHASE[p.phase] ?? p.phase}… ${p.total ? Math.round((100 * p.done) / p.total) + "%" : ""}`));
        try {
          await handle.syncNow();
        } catch (e) {
          setProgress(`The first sync failed: ${e instanceof Error ? e.message : e}. Trackr will retry when you reopen it.`);
          await new Promise((r) => setTimeout(r, 4000));
        } finally {
          off();
        }
        location.reload(); // start fresh: now playing, schedules and settings all pick up the connection
      }} />
    );
  }
  if (stage === "loading") {
    return (
      <div className="page onboarding">
        <div className="onb card glass">
          <div className="boot-mark" />
          <h1>Loading your history</h1>
          <p className="muted">{progress}</p>
          <p className="small muted">Keep Trackr open. If you leave, it carries on from where it stopped next time.</p>
        </div>
      </div>
    );
  }
  return <App source={handle.source} persistence={localPersistence} />;
}

/** Offline support and updates. A new version waits until the user taps "Reload". */
function registerServiceWorker() {
  if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;
  const offer = (w: ServiceWorker) => {
    if (document.querySelector(".update-ready")) return;
    const bar = document.createElement("div");
    bar.className = "update-ready card glass";
    bar.setAttribute("role", "status");
    bar.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(96px + env(safe-area-inset-bottom));z-index:60;display:flex;gap:12px;align-items:center;padding:10px 14px;color:#fff";
    bar.innerHTML = `<span>A new version of Trackr is ready.</span>`;
    const btn = document.createElement("button");
    btn.className = "btn primary sm";
    btn.textContent = "Reload";
    btn.onclick = () => w.postMessage("skip-waiting");
    bar.appendChild(btn);
    document.body.appendChild(bar);
  };
  navigator.serviceWorker.register("./sw.js").then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener("updatefound", () => {
      const w = reg.installing;
      w?.addEventListener("statechange", () => {
        if (w.state === "installed" && navigator.serviceWorker.controller) offer(w);
      });
    });
    // Check for a new version whenever the app comes back on screen.
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void reg.update().catch(() => {}));
  }, () => {});
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!reloaded) {
      reloaded = true;
      location.reload();
    }
  });
}

(async () => {
  registerServiceWorker();
  // Ask the browser not to clear this site's storage under pressure.
  void navigator.storage?.persist?.().catch(() => false);
  const saved = localPersistence.load();
  const handle = await createWebSource({
    settings: {
      minPlayMs: (saved?.minPlaySec ?? 30) * 1000,
      includeEstimated: saved?.includeEstimated ?? true,
      includeIncognito: saved?.includeIncognito ?? true,
      timeZone: "Europe/London",
    },
  });
  const connected = !!(await handle.worker.connection());
  if (import.meta.env.DEV) (window as unknown as { __trackr: WebSourceHandle }).__trackr = handle; // browser tests
  boot.classList.add("done");
  setTimeout(() => boot.remove(), 400);
  root.render(<StrictMode><Root handle={handle} connected={connected && !pairCode} /></StrictMode>);
})().catch((e: Error & { code?: string }) => {
  say(e?.code === "OTHER_TAB" || /another tab/.test(e?.message ?? "")
    ? "Trackr is already open in another tab or window. Close it there, then reload this page."
    : /transient reason|SecurityError|NotAllowedError|getDirectory/i.test(`${e?.name ?? ""} ${e?.message ?? ""}`)
    ? "This browser won't let Trackr keep its data here. Private Browsing does this: open Trackr in a normal tab, or from the Home Screen icon."
    : `Trackr couldn't start: ${e?.message ?? e}`);
  boot.querySelector(".boot-mark")?.remove();
});
