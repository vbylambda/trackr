// Reads the server URL and API token for the helper scripts.
// Set them once per terminal session:
//   PowerShell:  $env:STATS_SYNC_URL="https://trackr-sync.<you>.workers.dev"; $env:STATS_SYNC_TOKEN="<API_TOKEN>"
//   bash:        export STATS_SYNC_URL=... STATS_SYNC_TOKEN=...
import { CloudClient } from "../../core/src/cloud/client.js";

export function cloudFromEnv(): CloudClient {
  const url = process.env.STATS_SYNC_URL;
  const apiToken = process.env.STATS_SYNC_TOKEN;
  if (!url || !apiToken) {
    console.error("Set STATS_SYNC_URL and STATS_SYNC_TOKEN first (see cloud/README.md).");
    process.exit(1);
  }
  return new CloudClient({ url, apiToken });
}
