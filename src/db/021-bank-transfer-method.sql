-- v21: allow 'bank_transfer' in payments.method and retail_sales.method CHECK
-- constraints so offline bank transfers persist cleanly alongside invoice_ledger.
-- Runs with foreign_keys = OFF (managed by src/db/index.js migrate()).

CREATE TABLE payments_v21 (
  id                INTEGER PRIMARY KEY,
  client_id         INTEGER REFERENCES clients(id),
  amount_cents      INTEGER NOT NULL,
  currency          TEXT NOT NULL DEFAULT 'HKD',
  method            TEXT NOT NULL CHECK (method IN ('stripe','cash','fps','bank_transfer','other')),
  reference         TEXT NOT NULL DEFAULT '',
  what              TEXT NOT NULL CHECK (what IN ('drop_in','pack','membership')),
  status            TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','pending')),
  stripe_session_id TEXT UNIQUE,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  stripe_invoice_id TEXT,
  booking_id        INTEGER REFERENCES bookings(id),
  promo_code_id     INTEGER REFERENCES promo_codes(id),
  discount_cents    INTEGER NOT NULL DEFAULT 0
);

INSERT INTO payments_v21 (
  id, client_id, amount_cents, currency, method, reference, what, status,
  stripe_session_id, created_at, stripe_invoice_id, booking_id, promo_code_id, discount_cents
)
SELECT
  id, client_id, amount_cents, currency, method, reference, what, status,
  stripe_session_id, created_at, stripe_invoice_id, booking_id, promo_code_id, discount_cents
FROM payments;

DROP TABLE payments;
ALTER TABLE payments_v21 RENAME TO payments;

CREATE INDEX IF NOT EXISTS idx_payments_created ON payments(created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_invoice
  ON payments(stripe_invoice_id) WHERE stripe_invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_booking
  ON payments(booking_id) WHERE booking_id IS NOT NULL;

CREATE TABLE retail_sales_v21 (
  id                      INTEGER PRIMARY KEY,
  client_id               INTEGER REFERENCES clients(id),
  total_cents             INTEGER NOT NULL CHECK (total_cents >= 0),
  currency                TEXT NOT NULL DEFAULT 'HKD',
  method                  TEXT NOT NULL CHECK (method IN ('cash','fps','bank_transfer','card','gift_card','other')),
  gift_card_id            INTEGER REFERENCES gift_cards(id),
  gift_card_applied_cents INTEGER NOT NULL DEFAULT 0,
  staff_email             TEXT NOT NULL DEFAULT '',
  notes                   TEXT NOT NULL DEFAULT '',
  status                  TEXT NOT NULL DEFAULT 'paid' CHECK (status IN ('paid','refunded')),
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

INSERT INTO retail_sales_v21 (
  id, client_id, total_cents, currency, method, gift_card_id,
  gift_card_applied_cents, staff_email, notes, status, created_at
)
SELECT
  id, client_id, total_cents, currency, method, gift_card_id,
  gift_card_applied_cents, staff_email, notes, status, created_at
FROM retail_sales;

DROP TABLE retail_sales;
ALTER TABLE retail_sales_v21 RENAME TO retail_sales;

CREATE INDEX IF NOT EXISTS idx_retail_sales_created ON retail_sales(created_at);
CREATE INDEX IF NOT EXISTS idx_retail_sales_client ON retail_sales(client_id);
