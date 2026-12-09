-- v14: Stripe customer ID for Billing Portal self-service + fee_charges for late-cancel and no-show fees.

ALTER TABLE clients ADD COLUMN stripe_customer_id TEXT;
CREATE INDEX IF NOT EXISTS idx_clients_stripe_customer ON clients(stripe_customer_id);

CREATE TABLE IF NOT EXISTS fee_charges (
  id                INTEGER PRIMARY KEY,
  client_id         INTEGER NOT NULL REFERENCES clients(id),
  booking_id        INTEGER REFERENCES bookings(id),
  kind              TEXT NOT NULL CHECK (kind IN ('late_cancel','no_show')),
  amount_cents      INTEGER NOT NULL CHECK (amount_cents > 0),
  currency          TEXT NOT NULL DEFAULT 'HKD',
  status            TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','waived')),
  method            TEXT NOT NULL DEFAULT '',
  stripe_session_id TEXT UNIQUE,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  resolved_at       TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_fee_booking_kind ON fee_charges(booking_id, kind) WHERE booking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_fee_charges_client ON fee_charges(client_id);
