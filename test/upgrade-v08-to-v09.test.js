import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { openDb, getSetting } from '../src/db/index.js';
import { createUser } from '../src/services/auth.js';

const V6_MIGRATIONS = [
  { version: 1, file: 'schema.sql' },
  { version: 2, file: '002-instructor-role.sql' },
  { version: 3, file: '003-stripe-invoices.sql' },
  { version: 4, file: '004-payment-booking.sql' },
  { version: 5, file: '005-staff-totp.sql' },
  { version: 6, file: '006-calendar-reminders.sql' },
];

function buildPopulatedV6Db(dbPath) {
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    for (const m of V6_MIGRATIONS) {
      const sql = fs.readFileSync(new URL(`../src/db/${m.file}`, import.meta.url), 'utf8');
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(m.version, '2026-06-01T00:00:00Z');
    }

    const set = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
    set.run('studio_name', 'Legacy v08 Studio');
    set.run('timezone', 'America/New_York');
    set.run('currency', 'USD');
    set.run('setup_complete', '1');

    createUser(db, { email: 'owner@v08.test', password: 'password123', name: 'Owner V8', role: 'owner' });
    createUser(db, { email: 'staff@v08.test', password: 'password123', name: 'Staff V8', role: 'staff' });
    const instrUserId = createUser(db, { email: 'teach@v08.test', password: 'password123', name: 'Teach V8', role: 'instructor' });

    const instrId = db.prepare('INSERT INTO instructors (name, bio) VALUES (?, ?)')
      .run('Teach V8', 'Senior teacher').lastInsertRowid;
    const typeId = db.prepare(
      'INSERT INTO class_types (name, description, duration_min, capacity, drop_in_price_cents, credits_required) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('Legacy Yoga', 'Classic v0.8 flow', 60, 12, 2500, 1).lastInsertRowid;
    const ruleId = db.prepare(
      'INSERT INTO schedule_rules (class_type_id, instructor_id, weekday, start_time) VALUES (?, ?, ?, ?)'
    ).run(typeId, instrId, 1, '09:00').lastInsertRowid;
    const instId = db.prepare(
      "INSERT INTO class_instances (class_type_id, instructor_id, rule_id, starts_at, duration_min, capacity, status) VALUES (?, ?, ?, '2026-12-20T14:00:00Z', 60, 12, 'scheduled')"
    ).run(typeId, instrId, ruleId).lastInsertRowid;
    db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)')
      .run(instrUserId, instId);

    const aliceId = db.prepare(
      "INSERT INTO clients (name, email, phone, waiver_signed_at, source) VALUES ('Alice Legacy', 'alice@v08.test', '+12125550101', '2026-06-02T10:00:00Z', 'manual')"
    ).run().lastInsertRowid;
    const bobId = db.prepare(
      "INSERT INTO clients (name, email, phone, waiver_signed_at, source) VALUES ('Bob Legacy', 'bob@v08.test', '+12125550102', '2026-06-03T10:00:00Z', 'import')"
    ).run().lastInsertRowid;

    db.prepare('INSERT INTO pack_products (name, credits, price_cents, validity_days) VALUES (?, ?, ?, ?)')
      .run('10 Pack', 10, 20000, 90);
    const planId = db.prepare('INSERT INTO membership_plans (name, price_cents, unlimited) VALUES (?, ?, ?)')
      .run('Unlimited', 15000, 1).lastInsertRowid;

    const passId = db.prepare(
      "INSERT INTO passes (client_id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source) VALUES (?, '10 Pack', 10, 9, '2027-01-01', 20000, 'purchase')"
    ).run(aliceId).lastInsertRowid;
    const membershipId = db.prepare(
      "INSERT INTO memberships (client_id, plan_id, plan_name, status, started_on, unlimited, cycle_started_on) VALUES (?, ?, 'Unlimited', 'active', '2026-06-01', 1, '2026-06-01')"
    ).run(bobId, planId).lastInsertRowid;

    db.prepare(
      "INSERT INTO bookings (class_instance_id, client_id, status, paid_with, pass_id) VALUES (?, ?, 'booked', 'pack', ?)"
    ).run(instId, aliceId, passId);
    db.prepare(
      "INSERT INTO bookings (class_instance_id, client_id, status, paid_with, membership_id) VALUES (?, ?, 'booked', 'membership', ?)"
    ).run(instId, bobId, membershipId);

    db.prepare(
      "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 20000, 'USD', 'cash', '10 Pack', 'pack', 'paid')"
    ).run(aliceId);
    db.prepare(
      "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 15000, 'USD', 'stripe', 'Unlimited', 'membership', 'paid')"
    ).run(bobId);

    db.prepare(
      "INSERT INTO reminder_log (kind, target_id, milestone, sent_at) VALUES ('class', ?, '24h', '2026-12-19T14:00:00Z')"
    ).run(1);
  } finally {
    db.close();
  }
}

test('upgrade from populated v0.8.0 (schema v6) to v0.9.0 (schema v19) preserves data and is idempotent', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v08-v09-'));
  const tmpFile = path.join(tmpDir, 'studio-v08.db');
  try {
    buildPopulatedV6Db(tmpFile);

    const db = openDb(tmpFile);
    try {
      const versionRow = db.prepare('SELECT MAX(version) AS maxVer, COUNT(*) AS total FROM schema_migrations').get();
      assert.equal(versionRow.maxVer, 19);
      assert.equal(versionRow.total, 19);

      assert.deepEqual(db.pragma('foreign_key_check'), []);
      assert.deepEqual(db.pragma('integrity_check'), [{ integrity_check: 'ok' }]);

      // Existing settings preserved
      assert.equal(getSetting(db, 'studio_name'), 'Legacy v08 Studio');
      assert.equal(getSetting(db, 'timezone'), 'America/New_York');
      assert.equal(getSetting(db, 'currency'), 'USD');
      assert.equal(getSetting(db, 'setup_complete'), '1');

      // Wave 1-3 DEFAULT_SETTINGS seeded
      assert.equal(getSetting(db, 'brand_color'), '#4f7cac');
      assert.equal(getSetting(db, 'sms_reminder_hours_before'), '2');
      assert.equal(getSetting(db, 'late_cancel_fee_cents'), '0');
      assert.equal(getSetting(db, 'no_show_fee_cents'), '0');
      assert.equal(getSetting(db, 'referral_reward_credits'), '1');
      assert.equal(getSetting(db, 'auto_welcome_enabled'), '1');
      assert.equal(getSetting(db, 'auto_winback_enabled'), '1');
      assert.equal(getSetting(db, 'auto_winback_days'), '21');
      assert.equal(getSetting(db, 'auto_milestone_enabled'), '1');

      // Pre-existing v0.8 data intact
      assert.equal(db.prepare('SELECT COUNT(*) c FROM users').get().c, 3);
      assert.equal(db.prepare('SELECT COUNT(*) c FROM instructors').get().c, 1);
      assert.equal(db.prepare('SELECT COUNT(*) c FROM class_types').get().c, 1);
      assert.equal(db.prepare('SELECT COUNT(*) c FROM schedule_rules').get().c, 1);
      assert.equal(db.prepare('SELECT COUNT(*) c FROM class_instances').get().c, 1);
      assert.equal(db.prepare('SELECT COUNT(*) c FROM instructor_class_assignments').get().c, 1);

      const clients = db.prepare('SELECT * FROM clients ORDER BY id').all();
      assert.equal(clients.length, 2);
      assert.equal(clients[0].email, 'alice@v08.test');
      assert.equal(clients[0].sms_reminders, 0);
      assert.equal(clients[1].email, 'bob@v08.test');

      const bookings = db.prepare('SELECT * FROM bookings ORDER BY id').all();
      assert.equal(bookings.length, 2);
      assert.equal(bookings[0].paid_with, 'pack');
      assert.equal(bookings[1].paid_with, 'membership');

      const passes = db.prepare('SELECT * FROM passes').all();
      assert.equal(passes.length, 1);
      assert.equal(passes[0].credits_remaining, 9);

      const memberships = db.prepare('SELECT * FROM memberships').all();
      assert.equal(memberships.length, 1);
      assert.equal(memberships[0].status, 'active');

      const payments = db.prepare('SELECT * FROM payments ORDER BY id').all();
      assert.equal(payments.length, 2);
      assert.equal(payments[0].amount_cents, 20000);
      assert.equal(payments[1].amount_cents, 15000);
    } finally {
      db.close();
    }

    // Re-running openDb(tmpFile) is idempotent
    const db2 = openDb(tmpFile);
    try {
      const versionRow2 = db2.prepare('SELECT MAX(version) AS maxVer, COUNT(*) AS total FROM schema_migrations').get();
      assert.equal(versionRow2.maxVer, 19);
      assert.equal(versionRow2.total, 19);
      assert.deepEqual(db2.pragma('foreign_key_check'), []);
      assert.deepEqual(db2.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
      assert.equal(getSetting(db2, 'studio_name'), 'Legacy v08 Studio');
      assert.equal(db2.prepare('SELECT COUNT(*) c FROM clients').get().c, 2);
      assert.equal(db2.prepare('SELECT COUNT(*) c FROM bookings').get().c, 2);
      assert.equal(db2.prepare('SELECT COUNT(*) c FROM passes').get().c, 1);
      assert.equal(db2.prepare('SELECT COUNT(*) c FROM payments').get().c, 2);
    } finally {
      db2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
