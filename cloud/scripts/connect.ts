// Connects the deployed server to your Spotify account (one time, and again
// every 6 months when Spotify expires the sign-in).
import { spawn } from "node:child_process";
import { cloudFromEnv } from "./env.js";

const cloud = cloudFromEnv();
const before = await cloud.status();
console.log(`Server reachable. Redirect URI to register in the Spotify dashboard (exactly):\n  ${before.redirect_uri}\n`);
const { url } = await cloud.startSignIn();
console.log(`Opening Spotify sign-in. If no browser opens, paste this link into one (valid 10 minutes):\n  ${url}\n`);
const opener = process.platform === "win32" ? ["cmd", ["/c", "start", "", url.replace(/&/g, "^&")]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
try {
  spawn(opener[0] as string, opener[1] as string[], { stdio: "ignore", detached: true }).unref();
} catch {
  /* printed above */
}
for (let i = 0; i < 120; i++) {
  await new Promise((r) => setTimeout(r, 5000));
  const s = await cloud.status();
  if (s.signed_in && s.authorized_at && s.authorized_at > Date.now() - 15 * 60_000) {
    console.log(`Connected. Last poll: ${JSON.stringify(s.last_poll)}`);
    console.log(`Spotify will expire this sign-in around ${new Date(s.reauth_by!).toDateString()}; run this again before then.`);
    process.exit(0);
  }
}
console.log("Timed out waiting for the sign-in. Run `npm run status` to check.");
