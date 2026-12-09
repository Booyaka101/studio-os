-- Studio OS schema v10: multi-location / multi-studio support.

CREATE TABLE IF NOT EXISTS locations (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  address    TEXT NOT NULL DEFAULT '',
  timezone   TEXT NOT NULL DEFAULT '',
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);

ALTER TABLE schedule_rules ADD COLUMN location_id INTEGER REFERENCES locations(id);
ALTER TABLE class_instances ADD COLUMN location_id INTEGER REFERENCES locations(id);
ALTER TABLE spot_layouts ADD COLUMN location_id INTEGER REFERENCES locations(id);
