import { useEffect, useState } from "react";
import { useData } from "../state/data";
import { Icon } from "./Icon";

const FIRST_CHECK_MS = 15_000;
const EVERY_MS = 6 * 3_600_000;

/** Desktop: offers a new version once GitHub Releases has one. One click installs it and restarts. */
export function UpdateBanner() {
  const { source } = useData();
  const u = source.updates;
  const [offer, setOffer] = useState<{ version: string } | null>(null);
  const [hidden, setHidden] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!u) return;
    let stop = false;
    const run = () => void u.check().then((r) => !stop && setOffer(r)).catch(() => {});
    const t = setTimeout(run, FIRST_CHECK_MS);
    const iv = setInterval(run, EVERY_MS);
    return () => { stop = true; clearTimeout(t); clearInterval(iv); };
  }, [u]);

  if (!u || !offer || hidden) return null;
  const install = async () => {
    setErr(null);
    setProgress(0);
    try {
      await u.install((done, total) => setProgress(total ? done / total : null));
    } catch (e) {
      setProgress(null);
      setErr(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="update-bar glass-bar" role="status">
      <Icon name="download" size={16} />
      <span>{progress !== null ? (progress > 0 ? `Downloading Trackr ${offer.version}… ${Math.round(progress * 100)}%` : `Installing Trackr ${offer.version}…`) : err ? `Update failed: ${err}` : `Trackr ${offer.version} is ready.`}</span>
      {progress === null && <button className="btn sm primary" onClick={install}>{err ? "Try again" : "Update and restart"}</button>}
      {progress === null && <button className="icon-btn sm" onClick={() => setHidden(true)} aria-label="Later"><Icon name="x" size={14} /></button>}
    </div>
  );
}
