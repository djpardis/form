ALTER TABLE submissions ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted';

CREATE INDEX IF NOT EXISTS submissions_form_status_submitted_at_idx
  ON submissions (form_id, status, submitted_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hit_count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS rate_limits_expires_at_idx
  ON rate_limits (expires_at);
