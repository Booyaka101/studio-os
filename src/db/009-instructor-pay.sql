ALTER TABLE instructors ADD COLUMN pay_per_class_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE instructors ADD COLUMN pay_per_attendee_cents INTEGER NOT NULL DEFAULT 0;
