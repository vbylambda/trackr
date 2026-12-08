-- Email reminders before Spotify's 6-month sign-in expiry, and safe renew links.

-- The Spotify account the server is signed in as. A renew link from an email
-- may only re-authorise this same account.
ALTER TABLE auth ADD COLUMN spotify_user_id TEXT;

-- Set when a sign-in started from an emailed renew link: the callback then
-- refuses any other Spotify account.
ALTER TABLE auth_pending ADD COLUMN require_user TEXT;

-- One row per reminder sent, so each is sent once.
CREATE TABLE reminders_sent (
  key     TEXT PRIMARY KEY,   -- e.g. expiry-7d:<authorized_at>, auth-failed:<error_at>
  sent_at INTEGER NOT NULL,
  ok      INTEGER NOT NULL,
  detail  TEXT
);
