CREATE TABLE IF NOT EXISTS stamp_nonces (
  salt TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS stamp_nonces_expires_at_idx
  ON stamp_nonces (expires_at);
