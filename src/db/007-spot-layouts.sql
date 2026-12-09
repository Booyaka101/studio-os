-- Studio OS schema v7: optional Reformer / Bike / Mat visual spot-map booking.

CREATE TABLE IF NOT EXISTS spot_layouts (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  rows       INTEGER NOT NULL CHECK (rows BETWEEN 1 AND 20),
  cols       INTEGER NOT NULL CHECK (cols BETWEEN 1 AND 20),
  spots_json TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

ALTER TABLE class_types ADD COLUMN spot_layout_id INTEGER REFERENCES spot_layouts(id);
ALTER TABLE class_instances ADD COLUMN spot_layout_id INTEGER REFERENCES spot_layouts(id);
ALTER TABLE bookings ADD COLUMN spot_label TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_booking_instance_spot
  ON bookings(class_instance_id, spot_label)
  WHERE status IN ('booked','attended','no_show') AND spot_label IS NOT NULL;
