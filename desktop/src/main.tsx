import { StrictMode, lazy, Suspense } from "react";
import ReactDOM from "react-dom/client";
import App from "../../frontend/src/App";
import { createTauriSource, tauriPersistence } from "../../frontend/src/data/tauri-source";
import * as be from "./backend";
import { TitleBar } from "./TitleBar";

// Lets the UI's "Mica" background option show the native Windows material.
document.documentElement.classList.add("tauri");

// Loaded on demand so its stylesheet never touches the real UI.
const Diagnostics = lazy(() => import("./Diagnostics"));

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);

// Ctrl+Shift+D (or a start-up failure) opens the backend diagnostics screen,
// which can run a full integrity check, back up and show errors.
const wantDiagnostics = () => sessionStorage.getItem("diagnostics") === "1";
window.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "d") {
    sessionStorage.setItem("diagnostics", wantDiagnostics() ? "0" : "1");
    location.reload();
  }
});

be.backend().then(
  (b) => {
    if (wantDiagnostics()) {
      root.render(<StrictMode><TitleBar /><Suspense fallback={null}><Diagnostics /></Suspense></StrictMode>);
      return;
    }
    root.render(
      <StrictMode>
        <TitleBar />
        <App source={createTauriSource(b, be)} persistence={tauriPersistence(b.settings)} />
      </StrictMode>,
    );
  },
  (e) => {
    root.render(<StrictMode><TitleBar /><Suspense fallback={null}><Diagnostics bootError={`The database could not be opened: ${e instanceof Error ? e.message : String(e)}`} /></Suspense></StrictMode>);
  },
);
