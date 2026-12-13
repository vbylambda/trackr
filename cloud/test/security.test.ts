// Security checks on the Worker's public surface: who can call what, what
// the responses reveal, and that hostile input is stored as data, not run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, ORIGIN } from "./helpers.js";
import { handleRequest } from "../src/app.js";

/** Every authenticated route, with a method that reaches its handler. */
const PROTECTED: [string, string][] = [
  ["GET", "/v1/status"],
  ["GET", "/v1/changes"],
  ["POST", "/v1/poll"],
  ["POST", "/v1/edits"],
  ["GET", "/v1/settings"],
  ["PUT", "/v1/settings"],
  ["GET", "/v1/meta"],
  ["POST", "/v1/meta"],
  ["POST", "/v1/reminders/test"],
  ["POST", "/v1/auth/start"],
  ["POST", "/v1/auth/sign-out"],
  ["GET", "/v1/spotify/token"],
  ["POST", "/v1/devices/pairing"],
  ["GET", "/v1/devices"],
  ["DELETE", "/v1/devices/abc"],
  ["PUT", `/v1/exports/${"a".repeat(64)}/parts/0`],
  ["GET", `/v1/exports/${"a".repeat(64)}/parts/0`],
  ["POST", `/v1/exports/${"a".repeat(64)}/complete`],
  ["DELETE", `/v1/exports/${"a".repeat(64)}`],
];

test("every /v1 route except pairing refuses a missing, wrong or malformed token", async () => {
  const s = setup();
  const bad = [undefined, "Bearer ", "Bearer wrong", "Bearer dev_wrong", "Basic dGVzdA==", `Bearer ${"x".repeat(5000)}`, "Bearer ' OR 1=1 --"];
  for (const [method, path] of PROTECTED) {
    for (const auth of bad) {
      const headers: Record<string, string> = auth === undefined ? {} : { Authorization: auth };
      const res = await s.call(path, { method, headers, auth: false, body: method === "GET" || method === "DELETE" ? undefined : "{}" });
      assert.equal(res.status, 401, `${method} ${path} with ${String(auth).slice(0, 20)}`);
    }
  }
  // Pairing needs a valid one-time code instead; guesses are refused.
  const pair = await s.call("/v1/pair", { method: "POST", auth: false, body: JSON.stringify({ code: "' OR 1=1 --" }) });
  assert.equal(pair.status, 401);
});

test("responses carry hardening headers; sign-in pages forbid scripts and framing", async () => {
  const s = setup();
  for (const res of [await s.call("/health", { auth: false }), await s.call("/v1/status"), await s.call("/v1/status", { auth: false })]) {
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("X-Frame-Options"), "DENY");
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
  }
  const page = await s.call("/auth/callback?state=nope&code=x", { auth: false });
  assert.equal(page.status, 400);
  const csp = page.headers.get("Content-Security-Policy") ?? "";
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
});

test("reflected text on sign-in pages is escaped", async () => {
  const s = setup();
  const res = await s.call(`/auth/callback?error=${encodeURIComponent("<script>alert(1)</script>")}`, { auth: false });
  const body = await res.text();
  assert.ok(!body.includes("<script>"), "no raw tag in the page");
  assert.match(body, /&#60;script&#62;/);
});

test("internal errors don't leak details to the caller", async () => {
  const s = setup();
  const env = {
    ...s.env,
    DB: {
      prepare() {
        const fail = () => Promise.reject(new Error("D1_ERROR: no such column: secret_internal_column at offset 42"));
        const stmt = { bind: () => stmt, first: fail, all: fail, run: fail };
        return stmt;
      },
      batch: () => Promise.reject(new Error("D1_ERROR")),
    },
  };
  const res = await handleRequest(new Request(`${ORIGIN}/v1/status`, { headers: { Authorization: "Bearer test-api-token-123" } }), env as typeof s.env, s.deps);
  assert.equal(res.status, 500);
  const text = await res.text();
  assert.ok(!text.includes("secret_internal_column"), text);
  assert.match(text, /"code":"internal"/);
});

test("SQL-looking input is stored verbatim, never executed", async () => {
  const s = setup();
  const evil = "x'); DROP TABLE plays; --";
  const now = Date.now();
  // Settings values and edit bodies are free text: they must round-trip unchanged.
  const put = await s.call("/v1/settings", { method: "PUT", body: JSON.stringify({ items: [{ key: "ui.note", value: evil, updated_at: now - 1000 }] }) });
  assert.equal(put.status, 200);
  const got = (await put.json()) as { items: { key: string; value: string }[] };
  assert.equal(got.items.find((i) => i.key === "ui.note")?.value, evil);
  const ed = await s.call("/v1/edits", { method: "POST", body: JSON.stringify({ items: [{ uid: "u1", body: evil }] }) });
  assert.equal(ed.status, 200);
  // Identifiers are validated, so injection attempts there are refused outright.
  const badKey = await s.call("/v1/settings", { method: "PUT", body: JSON.stringify({ items: [{ key: evil, value: "1", updated_at: now - 1000 }] }) });
  assert.equal(badKey.status, 400);
  const badUid = await s.call("/v1/edits", { method: "POST", body: JSON.stringify({ items: [{ uid: evil, body: "{}" }] }) });
  assert.equal(badUid.status, 400);
  const badSha = await s.call(`/v1/exports/${encodeURIComponent(evil)}/complete`, { method: "POST" });
  assert.equal(badSha.status, 400);
  // Numeric cursors are clamped integers whatever is sent.
  const ch = await s.call(`/v1/changes?plays=${encodeURIComponent("0 OR 1=1")}&limit=${encodeURIComponent("1; DROP TABLE plays")}`);
  assert.equal(ch.status, 200);
  // And the tables are all still there.
  const tables = (s.db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  for (const t of ["plays", "tracks", "edits", "settings", "auth"]) assert.ok(tables.includes(t), t);
  const edit = s.db.raw.prepare("SELECT body FROM edits WHERE uid = 'u1'").get() as { body: string };
  assert.equal(edit.body, evil);
});
