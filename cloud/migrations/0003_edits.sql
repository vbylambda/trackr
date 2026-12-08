-- Manual stream edits and deletions, relayed between devices.
--
-- Devices store each edit as a record keyed by a random uid (see
-- core/src/edits/edits.ts). The server only relays them: `body` is the
-- device's JSON, stored and returned verbatim (no parsing, CPU budget).
-- Only the latest row per uid is kept; an undo leaves a revoked row so
-- devices that already applied the record can reverse it. seq is the
-- devices' pull cursor, like plays.seq.
CREATE TABLE edits (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  uid        TEXT NOT NULL,
  revoked    INTEGER NOT NULL DEFAULT 0,
  body       TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX edits_uid ON edits(uid);
