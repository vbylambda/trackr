// A small database with rows in every table that matters, including an
// export part longer than D1's statement limit.
import type { DatabaseSync } from "node:sqlite";

export const LONG = "Aé'😀".repeat(60_000);

export function seedSql(): string {
  return `
INSERT INTO tracks VALUES ('spotify:track:a', '{"name":"It''s ok"}', 1);
INSERT INTO plays(played_at, track_key, fetched_at) VALUES (100, 'spotify:track:a', 1), (200, 'spotify:track:a', 1);
INSERT INTO gaps(gap_from, gap_to, detected_at) VALUES (1, 2, 3);
INSERT INTO auth(id, refresh_enc, authorized_at) VALUES (1, 'old-token', 5);
INSERT INTO exports VALUES ('aa', 'x.json', 10, 1, 1, 1);
INSERT INTO edits(uid, revoked, body, created_at) VALUES ('u1', 0, '{}', 1);
INSERT INTO devices VALUES ('d1', 'Phone', 'hash', 1, 1, NULL);
INSERT INTO settings VALUES ('accent', '"green"', 1);
INSERT INTO meta_batches(body, items, created_at) VALUES ('{}', 1, 1);`;
}

export function seed(db: DatabaseSync): void {
  db.exec(seedSql());
  db.prepare("INSERT INTO export_parts VALUES ('aa', 0, ?)").run(LONG);
}
