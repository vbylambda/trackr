/**
 * Email reminders, sent by the cron through Resend (https://resend.com).
 *
 * Why Resend: Cloudflare's own email sending needs a domain on Cloudflare,
 * which this project doesn't have. Resend's free plan can send from
 * onboarding@resend.dev to the address the Resend account was created with,
 * with no domain, which is exactly one person's reminders.
 *
 * Spotify refresh tokens die 6 months after sign-in and cannot be renewed
 * without the account owner logging in, so the server can only remind.
 */

export interface MailConfig {
  apiKey?: string;
  to?: string;
  from?: string;
}

export interface Mail {
  subject: string;
  text: string;
  html: string;
}

export const DEFAULT_FROM = "Trackr <onboarding@resend.dev>";

export function mailConfigured(cfg: MailConfig): boolean {
  return Boolean(cfg.apiKey && cfg.to);
}

/** "a***s@gmail.com", for status screens. */
export function maskEmail(e: string | undefined): string | null {
  if (!e) return null;
  const [user, domain] = e.split("@");
  if (!user || !domain) return "***";
  return `${user[0]}***${user.length > 1 ? user[user.length - 1] : ""}@${domain}`;
}

export async function sendMail(f: typeof fetch, cfg: MailConfig, mail: Mail): Promise<{ ok: boolean; detail: string }> {
  if (!mailConfigured(cfg)) return { ok: false, detail: "Email is not set up (RESEND_API_KEY and REMINDER_EMAIL secrets)." };
  let res: Response;
  try {
    res = await f("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: cfg.from || DEFAULT_FROM, to: [cfg.to], subject: mail.subject, text: mail.text, html: mail.html }),
    });
  } catch (e) {
    return { ok: false, detail: `Couldn't reach Resend: ${(e as Error).message}` };
  }
  const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
  if (!res.ok) return { ok: false, detail: `Resend ${res.status}: ${body.message ?? body.name ?? res.statusText}` };
  return { ok: true, detail: body.id ?? "sent" };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });

function layout(title: string, paras: string[], link: string | null, linkLabel: string): Mail["html"] {
  const button = link
    ? `<p style="margin:24px 0"><a href="${esc(link)}" style="background:#1DB954;color:#000;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600">${esc(linkLabel)}</a></p>`
    : "";
  return `<!doctype html><html><body style="font:15px/1.5 system-ui,sans-serif;color:#111;max-width:560px;margin:auto;padding:24px">
<h2 style="font-size:20px">${esc(title)}</h2>${paras.map((p) => `<p>${esc(p)}</p>`).join("")}${button}
<p style="color:#666;font-size:13px">Sent by your Trackr sync server.</p></body></html>`;
}

function textOf(paras: string[], link: string | null, linkLabel: string): string {
  return [...paras, ...(link ? [`${linkLabel}: ${link}`] : []), "", "Sent by your Trackr sync server."].join("\n\n");
}

const howTo = (link: string | null) =>
  link
    ? "Click the button and log in to Spotify as usual. It takes about 10 seconds and gives you another 6 months. The link only works for the Spotify account the server already uses, and expires in 14 days."
    : "Open Trackr, go to Settings → Sync and devices and click “Renew Spotify sign-in”. It takes about 10 seconds and gives you another 6 months.";

export function expiryMail(reauthBy: number, now: number, link: string | null): Mail {
  const daysLeft = Math.max(0, Math.ceil((reauthBy - now) / 86_400_000));
  const title = `Renew Trackr's Spotify sign-in by ${day(reauthBy)}`;
  const paras = [
    `Spotify ends app sign-ins 6 months after they're made, and yours runs out in about ${daysLeft} day${daysLeft === 1 ? "" : "s"} (${day(reauthBy)}).`,
    howTo(link),
    "If it lapses, the server stops recording plays until you sign in again. Spotify only keeps your last 50 plays, so anything older than that from the gap would need a fresh export import.",
  ];
  return { subject: title, text: textOf(paras, link, "Renew now"), html: layout(title, paras, link, "Renew now") };
}

export function authFailedMail(reason: string, link: string | null): Mail {
  const title = "Trackr has stopped recording: Spotify sign-in needed";
  const paras = [
    `Your sync server can no longer reach Spotify (${reason}). It is not recording plays.`,
    howTo(link),
    "Spotify only keeps your last 50 plays, so sign in soon. Plays older than that from the gap can be filled later by importing a fresh export.",
  ];
  return { subject: title, text: textOf(paras, link, "Sign in again"), html: layout(title, paras, link, "Sign in again") };
}

export function stalledMail(lastSuccessAt: number | null, error: string): Mail {
  const title = "Trackr's sync server is having trouble";
  const paras = [
    `The server hasn't fetched plays from Spotify successfully since ${lastSuccessAt ? new Date(lastSuccessAt).toUTCString() : "it was set up"}. Last error: ${error}.`,
    "It keeps retrying every 15 minutes, and this usually clears up by itself (for example after a Spotify outage). If it lasts more than a day, run `npm run status` in the cloud folder or check `npx wrangler tail`.",
  ];
  return { subject: title, text: textOf(paras, null, ""), html: layout(title, paras, null, "") };
}

export function testMail(reauthBy: number | null): Mail {
  const title = "Trackr email reminders are working";
  const paras = [
    "This is a test from your sync server. You will get one reminder 3 days before Spotify’s sign-in runs out, and an email if the server loses its Spotify sign-in or stops recording for 6 hours.",
    reauthBy ? `The current sign-in runs until ${day(reauthBy)}.` : "The server isn't signed in to Spotify yet.",
  ];
  return { subject: title, text: textOf(paras, null, ""), html: layout(title, paras, null, "") };
}
