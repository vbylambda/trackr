import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";

const post = (body: unknown) => ({ method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });

test("pairing: a one-time code buys a device token that works, once, and can be revoked", async () => {
  const s = setup();
  const pc = (await (await s.call("/v1/devices/pairing", { method: "POST" })).json()) as { code: string; expires_at: number };
  assert.ok(pc.code.length >= 20);
  const claim = await s.call("/v1/pair", { ...post({ code: pc.code, name: "Alex's iPhone" }), auth: false });
  assert.equal(claim.status, 200);
  const { token, device_id } = (await claim.json()) as { token: string; device_id: string };
  assert.match(token, /^dev_/);
  // Single use.
  assert.equal((await s.call("/v1/pair", { ...post({ code: pc.code }), auth: false })).status, 401);
  // Only the hash is stored.
  const row = s.db.raw.prepare("SELECT token_hash, name FROM devices").get() as { token_hash: string; name: string };
  assert.ok(!row.token_hash.includes(token) && row.name === "Alex's iPhone");

  const asDevice = (path: string, init: RequestInit = {}) => s.call(path, { ...init, auth: false, headers: { Authorization: `Bearer ${token}` } });
  assert.equal((await asDevice("/v1/status")).status, 200);
  // A device can't revoke other devices, but the main token can revoke it.
  assert.equal((await asDevice("/v1/devices/someone-else", { method: "DELETE" })).status, 403);
  assert.equal((await s.call(`/v1/devices/${device_id}`, { method: "DELETE" })).status, 200);
  assert.equal((await asDevice("/v1/status")).status, 401);
});

test("pairing: wrong and expired codes are refused", async () => {
  const s = setup();
  assert.equal((await s.call("/v1/pair", { ...post({ code: "nope" }), auth: false })).status, 401);
  const pc = (await (await s.call("/v1/devices/pairing", { method: "POST" })).json()) as { code: string };
  s.db.raw.prepare("UPDATE pairing_codes SET expires_at = 0").run();
  assert.equal((await s.call("/v1/pair", { ...post({ code: pc.code }), auth: false })).status, 401);
});

test("pairing endpoints report not_migrated on a server without migration 0004, and the API still works", async () => {
  const s = setup({ migrations: ["0001_init.sql", "0002_reminders.sql", "0003_edits.sql"] });
  assert.equal((await s.call("/v1/devices/pairing", { method: "POST" })).status, 404);
  assert.equal((await s.call("/v1/status")).status, 200);
  assert.equal((await s.call("/v1/status", { auth: false, headers: { Authorization: "Bearer dev_whatever" } })).status, 401);
});

test("CORS: with ALLOWED_ORIGINS set, only listed origins get the header", async () => {
  const s = setup();
  s.env.ALLOWED_ORIGINS = "https://me.github.io, http://tauri.localhost";
  const ok = await s.call("/v1/status", { headers: { Origin: "https://me.github.io" } });
  assert.equal(ok.headers.get("Access-Control-Allow-Origin"), "https://me.github.io");
  const bad = await s.call("/v1/status", { headers: { Origin: "https://evil.example" } });
  assert.equal(bad.headers.get("Access-Control-Allow-Origin"), null);
  const pre = await s.call("/v1/status", { method: "OPTIONS", auth: false, headers: { Origin: "http://tauri.localhost" } });
  assert.equal(pre.headers.get("Access-Control-Allow-Origin"), "http://tauri.localhost");
  delete s.env.ALLOWED_ORIGINS;
  assert.equal((await s.call("/v1/status", { headers: { Origin: "https://evil.example" } })).headers.get("Access-Control-Allow-Origin"), "*");
});
