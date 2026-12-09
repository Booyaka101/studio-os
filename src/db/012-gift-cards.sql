-- v12: digital gift cards and redemption tracking.

CREATE TABLE IF NOT EXISTS gift_cards (
  id                INTEGER PRIMARY KEY,
  code              TEXT NOT NULL UNIQUE COLLATE NOCASE,
  initial_cents     INTEGER NOT NULL CHECK (initial_cents > 0),
  balance_cents     INTEGER NOT NULL CHECK (balance_cents >= 0),
  currency          TEXT NOT NULL DEFAULT 'HKD',
  purchaser_email   TEXT NOT NULL DEFAULT '',
  recipient_name    TEXT NOT NULL DEFAULT '',
  recipient_email   TEXT NOT NULL DEFAULT '',
  message           TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','redeemed','void','pending')),
  stripe_session_id TEXT UNIQUE,
  expires_on        TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS gift_card_redemptions (
  id           INTEGER PRIMARY KEY,
  gift_card_id INTEGER NOT NULL REFERENCES gift_cards(id),
  client_id    INTEGER REFERENCES clients(id),
  reference    TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE INDEX IF NOT EXISTS idx_gift_card_redemptions_card ON gift_card_redemptions(gift_card_id);
