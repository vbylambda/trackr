import { useData } from "../state/data";
import { Icon } from "../components/Icon";

/** First launch with no plays: one screen, the steps to get the export. */
export function Onboarding() {
  const { source } = useData();
  return (
    <div className="page onboarding">
      <div className="onb card glass">
        <Icon name="upload" size={34} className="accent" />
        <h1>Import your Spotify history</h1>
        <p className="muted">Everything here is built from Spotify's own record of what you played.</p>
        <ol>
          <li>Open <b>spotify.com → Account → Privacy settings</b>.</li>
          <li>Tick <b>Extended streaming history</b> and request it. Spotify says it can take up to 30 days.</li>
          <li>{source.kind === "web" ? "When the email arrives, download the zip and choose it below. If another device already imported it, connect to your sync server instead and it arrives by itself." : "When the email arrives, unzip it and choose that folder below."}</li>
        </ol>
        {source.importExport ? <button className="btn primary lg" onClick={() => source.importExport!()}>{source.kind === "web" ? "Choose the zip or JSON files…" : "Choose export folder…"}</button> : <p className="muted">Importing needs the desktop app.</p>}
        {source.spotify && <button className="btn lg" onClick={() => source.spotify!.connect()}>Connect Spotify for live plays</button>}
      </div>
    </div>
  );
}
