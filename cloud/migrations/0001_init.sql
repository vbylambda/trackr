-- Always-on sync server schema (Cloudflare D1).
--
-- The server stores only what devices cannot get by themselves:
--   * every recently-played item it has polled from Spotify (append-only),
--   * gaps it detected (plays Spotify dropped before a poll ran),
--   * extended-history export files uploaded by any device, stored as
--     opaque gzip+base64 parts so the Worker never parses them (free plan:
--     10 ms CPU per request, 100k D1 rows written per day).
-- Devices keep their own full SQLite database and pull from here.

CREATE TABLE tracks (
  track_key  TEXT PRIMARY KEY,      -- spotify:track:<id> or local:<artist>|<name>
  json       TEXT NOT NULL,         -- trimmed Spotify Track object
  updated_at INTEGER NOT NULL
);

-- seq is AUTOINCREMENT so it never goes backwards or gets reused: devices
-- use it as their pull cursor.
CREATE TABLE plays (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  played_at   INTEGER NOT NULL,     -- epoch ms, from Spotify's played_at
  track_key   TEXT NOT NULL,
  context_type TEXT,
  context_uri TEXT,
  fetched_at  INTEGER NOT NULL,
  UNIQUE (track_key, played_at)
);

CREATE TABLE gaps (
  gap_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  gap_from    INTEGER NOT NULL,     -- newest play we had
  gap_to      INTEGER NOT NULL,     -- oldest play in the page that skipped past it
  detected_at INTEGER NOT NULL
);

CREATE TABLE poll_log (
  poll_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  at       INTEGER NOT NULL,
  trigger  TEXT NOT NULL,           -- cron | manual | sign-in
  fetched  INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  error    TEXT
);

-- One row: the server's Spotify sign-in. Tokens are AES-GCM encrypted with
-- the TOKEN_KEY secret. lock_until is a short lease so two requests never
-- refresh (and rotate) the refresh token at the same time.
CREATE TABLE auth (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  refresh_enc      TEXT,
  access_enc       TEXT,
  access_expires_at INTEGER,
  scope            TEXT,
  authorized_at    INTEGER,
  lock_until       INTEGER,
  error            TEXT,
  error_at         INTEGER
);

CREATE TABLE auth_pending (
  state      TEXT PRIMARY KEY,
  verifier   TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE exports (
  sha256      TEXT PRIMARY KEY,     -- of the raw (uncompressed) file text
  name        TEXT NOT NULL,
  raw_bytes   INTEGER NOT NULL,
  parts       INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  export_seq  INTEGER UNIQUE        -- set when complete; devices' cursor
);

CREATE TABLE export_parts (
  sha256 TEXT NOT NULL,
  n      INTEGER NOT NULL,
  data   TEXT NOT NULL,             -- base64 of gzip bytes, <= ~1.34 MB
  PRIMARY KEY (sha256, n)
) WITHOUT ROWID;

CREATE TABLE kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
