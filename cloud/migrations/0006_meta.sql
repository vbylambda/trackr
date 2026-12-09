-- Artwork and track details shared between devices (core/src/cloud/meta-share.ts).
-- Each row is one upload from a device: a JSON body of a few hundred items,
-- stored and returned verbatim (no parsing beyond a size check, CPU budget).
-- seq is the devices' pull cursor.
CREATE TABLE meta_batches (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  body       TEXT NOT NULL,
  items      INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
