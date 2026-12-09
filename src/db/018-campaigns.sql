CREATE TABLE IF NOT EXISTS campaigns (
  id              INTEGER PRIMARY KEY,
  subject         TEXT NOT NULL,
  body_markdown   TEXT NOT NULL,
  sms_text        TEXT NOT NULL DEFAULT '',
  channel         TEXT NOT NULL DEFAULT 'email' CHECK (channel IN ('email','sms','both')),
  segment         TEXT NOT NULL,
  segment_value   TEXT NOT NULL DEFAULT '',
  recipient_count INTEGER NOT NULL DEFAULT 0,
  sent_count      INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent')),
  created_by      TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  sent_at         TEXT
);

CREATE TABLE IF NOT EXISTS campaign_recipients (
  id          INTEGER PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id),
  client_id   INTEGER NOT NULL REFERENCES clients(id),
  channel     TEXT NOT NULL,
  sent_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE(campaign_id, client_id)
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('welcome','winback','milestone')),
  client_id   INTEGER NOT NULL REFERENCES clients(id),
  trigger_key TEXT NOT NULL,
  sent_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE(kind, client_id, trigger_key)
);

CREATE INDEX IF NOT EXISTS idx_campaign_recipients_campaign ON campaign_recipients(campaign_id);
CREATE INDEX IF NOT EXISTS idx_automation_runs_kind_client ON automation_runs(kind, client_id);
