import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { createDemoSource } from "./data/demo";
import { localPersistence } from "./state/settings";

// Browser entry: the demo source (sql.js + real core engine + synthetic data).
const root = createRoot(document.getElementById("root")!);
const boot = document.createElement("div");
boot.className = "boot";
boot.innerHTML = `<div class="boot-mark"></div><p>Loading…</p>`;
document.body.appendChild(boot);
const saved = localPersistence.load();

createDemoSource({
  onProgress: (m) => { const p = boot.querySelector("p"); if (p) p.textContent = m + "…"; },
  settings: {
    minPlayMs: (saved?.minPlaySec ?? 30) * 1000,
    includeEstimated: saved?.includeEstimated ?? true,
    includeIncognito: saved?.includeIncognito ?? true,
    timeZone: saved?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  },
}).then((source) => {
  boot.classList.add("done");
  setTimeout(() => boot.remove(), 400);
  root.render(<StrictMode><App source={source} /></StrictMode>);
}, (e) => {
  boot.querySelector("p")!.textContent = `Couldn't start the demo: ${e instanceof Error ? e.message : String(e)}`;
});
