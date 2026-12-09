ALTER TABLE clients ADD COLUMN email_reminders INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS reminder_log (
  id        INTEGER PRIMARY KEY,
  kind      TEXT NOT NULL,
  target_id INTEGER NOT NULL,
  milestone TEXT NOT NULL,
  sent_at   TEXT NOT NULL,
  UNIQUE(kind, target_id, milestone)
);
