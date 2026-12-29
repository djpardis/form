ALTER TABLE submissions ADD COLUMN notification_status TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE submissions ADD COLUMN notification_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE submissions ADD COLUMN notification_error TEXT;
ALTER TABLE submissions ADD COLUMN notified_at TEXT;

CREATE INDEX IF NOT EXISTS submissions_notification_retry_idx
  ON submissions (status, notification_status, notification_attempts, submitted_at);
