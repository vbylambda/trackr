import { cloudFromEnv } from "./env.js";

const s = await cloudFromEnv().status();
const t = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : "never");
console.log(`Signed in to Spotify: ${s.signed_in ? "yes" : "NO"}${s.auth_error ? ` (${s.auth_error.message})` : ""}
Re-sign-in needed by: ${t(s.reauth_by)}
Last poll:            ${s.last_poll ? `${t(s.last_poll.at)} via ${s.last_poll.trigger}, ${s.last_poll.fetched} fetched, ${s.last_poll.inserted} new${s.last_poll.error ? `, ERROR: ${s.last_poll.error}` : ""}` : "never"}
Last success:         ${t(s.last_success_at)}
Plays stored:         ${s.latest_seq}
Polls every:          ${s.poll_every_minutes} min
Email reminders:      ${s.reminders?.configured ? `on, to ${s.reminders.to}` : "off (see README: Email reminders)"}`);
