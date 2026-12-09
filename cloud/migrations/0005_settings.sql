-- Settings shared between devices (accent, counting rules, insight
-- thresholds...). One row per setting key; `value` is the device's JSON,
-- stored verbatim. A write only wins if its updated_at is newer than the
-- stored one, so two devices editing at once settle on the later change.
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
