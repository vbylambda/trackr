import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./TitleBar.css";

// The window has no native frame (tauri.conf.json: decorations false), so this
// strip is the drag area and holds the minimise / maximise / close buttons.
// It floats over the top of the UI; TitleBar.css makes room for it.
export function TitleBar() {
  const win = getCurrentWindow();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let off: (() => void) | undefined;
    const sync = () => win.isMaximized().then(setMaximized, () => {});
    sync();
    win.onResized(sync).then((u) => (off = u));
    return () => off?.();
  }, [win]);

  return (
    <div className="titlebar" data-tauri-drag-region>
      <div className="titlebar-controls">
        <button className="tb-btn" aria-label="Minimise" title="Minimise" onClick={() => win.minimize()}>
          <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" strokeWidth="1" /></svg>
        </button>
        <button className="tb-btn" aria-label={maximized ? "Restore" : "Maximise"} title={maximized ? "Restore" : "Maximise"} onClick={() => win.toggleMaximize()}>
          {maximized ? (
            <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1"><rect x="0.5" y="2.5" width="7" height="7" rx="1" /><path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1" /></svg>
          ) : (
            <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1"><rect x="0.5" y="0.5" width="9" height="9" rx="1" /></svg>
          )}
        </button>
        <button className="tb-btn tb-close" aria-label="Close" title="Close" onClick={() => win.close()}>
          <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" strokeWidth="1" /></svg>
        </button>
      </div>
    </div>
  );
}
