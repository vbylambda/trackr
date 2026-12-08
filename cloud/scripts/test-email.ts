// Sends a test reminder email through the deployed server.
import { cloudFromEnv } from "./env.js";

const cloud = cloudFromEnv();
const res = await fetch(`${cloud.url}/v1/reminders/test`, { method: "POST", headers: { Authorization: `Bearer ${process.env.STATS_SYNC_TOKEN}` } });
const body = (await res.json().catch(() => ({}))) as { ok?: boolean; detail?: string; error?: { message?: string } };
if (body.ok) console.log("Sent. Check your inbox (and the spam folder, since it comes from onboarding@resend.dev).");
else console.log(`Not sent: ${body.detail ?? body.error?.message ?? res.status}`);
