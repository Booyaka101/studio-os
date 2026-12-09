-- Workshops, multi-day series, and special events (separate from class packs/payments).

CREATE TABLE IF NOT EXISTS workshops (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructor_id INTEGER REFERENCES instructors(id),
  location_id INTEGER,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  sessions_notes TEXT NOT NULL DEFAULT '',
  capacity INTEGER NOT NULL DEFAULT 16 CHECK (capacity >= 1),
  price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  stripe_price_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS workshop_registrations (
  id INTEGER PRIMARY KEY,
  workshop_id INTEGER NOT NULL REFERENCES workshops(id),
  client_id INTEGER NOT NULL REFERENCES clients(id),
  status TEXT NOT NULL DEFAULT 'registered' CHECK (status IN ('registered','waitlist','cancelled','attended')),
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('paid','pending','comp')),
  amount_cents INTEGER NOT NULL DEFAULT 0,
  stripe_session_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  cancelled_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_workshop_reg_active
  ON workshop_registrations(workshop_id, client_id) WHERE status != 'cancelled';

CREATE INDEX IF NOT EXISTS idx_workshops_starts ON workshops(starts_at);
CREATE INDEX IF NOT EXISTS idx_workshop_reg_workshop ON workshop_registrations(workshop_id);
CREATE INDEX IF NOT EXISTS idx_workshop_reg_client ON workshop_registrations(client_id);
