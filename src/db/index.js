import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIGRATIONS = [
  { version: 1, file: 'schema.sql' },
  { version: 2, file: '002-instructor-role.sql' },
  { version: 3, file: '003-stripe-invoices.sql' },
  { version: 4, file: '004-payment-booking.sql' },
  { version: 5, file: '005-staff-totp.sql' },
  { version: 6, file: '006-calendar-reminders.sql' },
  { version: 7, file: '007-spot-layouts.sql' },
  { version: 8, file: '008-promos-intro.sql' },
  { version: 9, file: '009-instructor-pay.sql' },
  { version: 10, file: '010-locations.sql' },
  { version: 11, file: '011-workshops.sql' },
  { version: 12, file: '012-gift-cards.sql' },
  { version: 13, file: '013-sms-reminders.sql' },
  { version: 14, file: '014-fees-portal.sql' },
  { version: 15, file: '015-growth-crm.sql' },
  { version: 16, file: '016-appointments.sql' },
  { version: 17, file: '017-retail-pos.sql' },
  { version: 18, file: '018-campaigns.sql' },
  { version: 19, file: '019-sub-intake.sql' },
  { version: 20, file: '020-invoice-ledger.sql' },
  { version: 21, file: '021-bank-transfer-method.sql', disableForeignKeys: true },
];

const DEFAULT_SETTINGS = {
  studio_name: '',
  timezone: 'Asia/Hong_Kong',
  currency: 'HKD',
  cancellation_window_hours: '12',
  late_cancel_policy: 'forfeit', // forfeit | refund
  late_cancel_fee_cents: '0',
  no_show_fee_cents: '0',
  waiver_markdown: '## Liability Waiver\n\nI understand that participation in classes involves physical activity and I take part at my own risk. I confirm I am in good health and will inform the instructor of any injuries or conditions.\n\nBy checking the box I agree to this waiver.',
  setup_complete: '0',
  horizon_weeks: '8',
  reminder_hours_before: '24',
  sms_reminder_hours_before: '2',
  pass_expiry_notice_days: '7',
  brand_color: '#4f7cac',
  studio_tagline: '',
  studio_address: '',
  studio_website: '',
  logo_url: '',
  referral_reward_credits: '1',
  auto_welcome_enabled: '1',
  auto_winback_enabled: '1',
  auto_winback_days: '21',
  auto_winback_promo: '',
  auto_milestone_enabled: '1',
};

/**
 * Open (or create) the database, enable WAL, run migrations, seed defaults.
 * @param {string} [dbPath] file path or ':memory:' (tests)
 */
export function openDb(dbPath) {
  const file = dbPath || process.env.DB_PATH || path.join(process.cwd(), 'data', 'studio.db');
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  for (const m of MIGRATIONS) {
    if (applied.has(m.version)) continue;
    const sql = fs.readFileSync(path.join(__dirname, m.file), 'utf8');
    // PRAGMA foreign_keys is a no-op inside a transaction in SQLite.
    if (m.disableForeignKeys) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(sql);
        if (m.disableForeignKeys) {
          const fkErrors = db.pragma('foreign_key_check');
          if (fkErrors.length > 0) {
            throw new Error(`Foreign key check failed in migration ${m.version}: ${JSON.stringify(fkErrors)}`);
          }
        }
        db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
          .run(m.version, new Date().toISOString());
      })();
    } finally {
      if (m.disableForeignKeys) db.pragma('foreign_keys = ON');
    }
  }
  // seed default settings (INSERT OR IGNORE keeps existing values)
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) ins.run(k, v);
  // app secret: generated once, persisted, overridable via env
  if (!process.env.APP_SECRET) {
    ins.run('app_secret', crypto.randomBytes(32).toString('hex'));
  }
}

export function getSetting(db, key, fallback = '') {
  if (key === 'app_secret' && process.env.APP_SECRET) return process.env.APP_SECRET;
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value));
}

export function allSettings(db) {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings').all()) out[r.key] = r.value;
  if (process.env.APP_SECRET) out.app_secret = process.env.APP_SECRET;
  return out;
}

export function audit(db, who, action, entity = '') {
  db.prepare('INSERT INTO audit_log (who, action, entity, at) VALUES (?, ?, ?, ?)')
    .run(who || '', action, entity, new Date().toISOString());
}
