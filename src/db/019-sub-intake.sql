-- v19: Instructor substitute request board and digital client intake / safety profiles.

CREATE TABLE IF NOT EXISTS sub_requests (
  id                         INTEGER PRIMARY KEY,
  class_instance_id          INTEGER NOT NULL REFERENCES class_instances(id),
  requested_by_instructor_id INTEGER NOT NULL REFERENCES instructors(id),
  claimed_by_instructor_id   INTEGER REFERENCES instructors(id),
  note                       TEXT NOT NULL DEFAULT '',
  status                     TEXT NOT NULL DEFAULT 'open'
                             CHECK (status IN ('open','claimed','cancelled')),
  created_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  resolved_at                TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_open
  ON sub_requests(class_instance_id) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS idx_sub_requests_status
  ON sub_requests(status);

CREATE TABLE IF NOT EXISTS client_intake (
  client_id               INTEGER PRIMARY KEY REFERENCES clients(id),
  emergency_contact_name  TEXT NOT NULL DEFAULT '',
  emergency_contact_phone TEXT NOT NULL DEFAULT '',
  injuries_notes          TEXT NOT NULL DEFAULT '',
  experience_level        TEXT NOT NULL DEFAULT '',
  goals                   TEXT NOT NULL DEFAULT '',
  prenatal_postnatal      INTEGER NOT NULL DEFAULT 0,
  updated_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now'))
);
