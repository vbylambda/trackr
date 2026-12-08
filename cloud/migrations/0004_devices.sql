-- Per-device tokens (Phase 2 of the web app plan).
--
-- Each device can get its own token by pairing, so a lost phone can be
-- revoked without changing the shared API_TOKEN on every other device.
-- Only SHA-256 hashes are stored; the token itself is shown once.
CREATE TABLE devices (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at   INTEGER
);

-- One-time pairing codes (10 minutes, single use). Hashes only.
CREATE TABLE pairing_codes (
  code_hash  TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_by TEXT NOT NULL
);
