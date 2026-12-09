-- v8: intro-only offers on packs and membership plans, promo codes, and payment discount tracking.

ALTER TABLE pack_products ADD COLUMN intro_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE membership_plans ADD COLUMN intro_only INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS promo_codes (
  id             INTEGER PRIMARY KEY,
  code           TEXT NOT NULL UNIQUE COLLATE NOCASE,
  discount_type  TEXT NOT NULL CHECK (discount_type IN ('percent','fixed')),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  applies_to     TEXT NOT NULL DEFAULT 'all' CHECK (applies_to IN ('all','pack','membership','drop_in')),
  max_uses       INTEGER,
  uses_count     INTEGER NOT NULL DEFAULT 0,
  expires_on     TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

ALTER TABLE payments ADD COLUMN promo_code_id INTEGER REFERENCES promo_codes(id);
ALTER TABLE payments ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0;
