ALTER TABLE clients ADD COLUMN sms_reminders INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS sms_log (
  id INTEGER PRIMARY KEY,
  client_id INTEGER REFERENCES clients(id),
  to_phone TEXT NOT NULL,
  body TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  provider_sid TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
