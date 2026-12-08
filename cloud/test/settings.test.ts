import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.js";

type Item = { key: string; value: string; updated_at: number };
const put = (items: unknown) => ({ method: "PUT", body: JSON.stringify({ items }), headers: { "Content-Type": "application/json" } });

test("settings: newer change per key wins, older is ignored", async () => {
  const s = setup();
  const t = Date.now() - 60_000;
  let r = await s.call("/v1/settings", put([{ key: "accent", value: '"#ff0000"', updated_at: t }, { key: "notableArtist", value: "50", updated_at: t }]));
  assert.equal(r.status, 200);
  // An older write for accent loses; a newer one for notableArtist wins.
  r = await s.call("/v1/settings", put([{ key: "accent", value: '"#00ff00"', updated_at: t - 1 }, { key: "notableArtist", value: "60", updated_at: t + 1 }]));
  const { items } = (await r.json()) as { items: Item[] };
  const m = Object.fromEntries(items.map((i) => [i.key, i.value]));
  assert.deepEqual(m, { accent: '"#ff0000"', notableArtist: "60" });
  const g = (await (await s.call("/v1/settings")).json()) as { items: Item[] };
  assert.equal(g.items.length, 2);
});

test("settings: bad keys, values and future timestamps are refused", async () => {
  const s = setup();
  assert.equal((await s.call("/v1/settings", put([{ key: "bad key!", value: "1", updated_at: 1 }]))).status, 400);
  assert.equal((await s.call("/v1/settings", put([{ key: "a", value: 1, updated_at: 1 }]))).status, 400);
  assert.equal((await s.call("/v1/settings", put([{ key: "a", value: "1", updated_at: Date.now() + 3_600_000 }]))).status, 400);
  assert.equal((await s.call("/v1/settings", { auth: false })).status, 401);
});

test("settings: a server without migration 0005 says not_migrated", async () => {
  const s = setup({ migrations: ["0001_init.sql", "0002_reminders.sql", "0003_edits.sql", "0004_devices.sql"] });
  assert.equal((await s.call("/v1/settings")).status, 404);
});

test("meta: uploads are stored as one row each and paged back verbatim", async () => {
  const s = setup();
  const post = (items: unknown) => s.call("/v1/meta", { method: "POST", body: JSON.stringify({ items }), headers: { "Content-Type": "application/json" } });
  for (let i = 0; i < 10; i++) assert.equal((await post([{ kind: "artist", item: { id: `a${i}`, name: `A${i}` } }])).status, 200);
  assert.equal((await post([])).status, 400);
  assert.equal((s.db.raw.prepare("SELECT COUNT(*) AS n FROM meta_batches").get() as { n: number }).n, 10);
  const p1 = (await (await s.call("/v1/meta?after=0")).json()) as { batches: { seq: number; body: string }[]; more: boolean };
  assert.equal(p1.batches.length, 8);
  assert.ok(p1.more);
  assert.equal(JSON.parse(p1.batches[0]!.body).items[0].item.id, "a0");
  const p2 = (await (await s.call(`/v1/meta?after=${p1.batches[7]!.seq}`)).json()) as { batches: unknown[]; more: boolean };
  assert.equal(p2.batches.length, 2);
  assert.equal(p2.more, false);
});
