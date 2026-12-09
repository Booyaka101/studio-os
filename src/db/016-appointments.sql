-- Private 1-on-1 sessions, instructor availability windows, and appointments.

CREATE TABLE IF NOT EXISTS appointment_types (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  duration_min INTEGER NOT NULL DEFAULT 60 CHECK (duration_min >= 15),
  price_cents INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
  buffer_min INTEGER NOT NULL DEFAULT 15 CHECK (buffer_min >= 0),
  color TEXT NOT NULL DEFAULT '#2d6a4f',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

CREATE TABLE IF NOT EXISTS instructor_availability (
  id INTEGER PRIMARY KEY,
  instructor_id INTEGER NOT NULL REFERENCES instructors(id),
  location_id INTEGER REFERENCES locations(id),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS appointments (
  id INTEGER PRIMARY KEY,
  appointment_type_id INTEGER NOT NULL REFERENCES appointment_types(id),
  instructor_id INTEGER NOT NULL REFERENCES instructors(id),
  location_id INTEGER REFERENCES locations(id),
  client_id INTEGER NOT NULL REFERENCES clients(id),
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked','attended','cancelled','no_show')),
  payment_status TEXT NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('paid','pending','comp')),
  amount_cents INTEGER NOT NULL DEFAULT 0,
  stripe_session_id TEXT UNIQUE,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  cancelled_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_availability_instructor ON instructor_availability(instructor_id, weekday);
CREATE INDEX IF NOT EXISTS idx_appointments_instructor_starts ON appointments(instructor_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_appointments_client ON appointments(client_id);
CREATE INDEX IF NOT EXISTS idx_appointments_starts ON appointments(starts_at);
