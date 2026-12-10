import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, getSetting } from './db/index.js';
import { createApp } from './app.js';
import { generateInstances } from './services/schedule.js';
import { startReminderScheduler } from './services/reminders.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoMode = process.env.DEMO_MODE === '1';

if (demoMode) {
  let probe = openDb();
  const ready = getSetting(probe, 'setup_complete', '0') === '1';
  probe.close();
  if (!ready) {
    console.log('[demo] seeding demo studio database...');
    execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'seed.mjs'), '--force'], {
      env: process.env,
      stdio: 'inherit',
    });
  }
}

const db = openDb();
const app = createApp({ db });
const port = Number(process.env.PORT || 3000);
const reminderBaseUrl = process.env.BASE_URL || `http://localhost:${port}`;

// Materialize the rolling schedule at boot and daily thereafter.
if (getSetting(db, 'setup_complete', '0') === '1') {
  const created = generateInstances(db);
  if (created) console.log(`[schedule] materialized ${created} class instances`);
}
const daily = setInterval(() => {
  try {
    if (getSetting(db, 'setup_complete', '0') === '1') generateInstances(db);
  } catch (err) {
    console.error('[schedule] generator failed:', err.message);
  }
}, 24 * 3600000);
daily.unref();

// Send automated pre-class and expiring-pass reminders at boot and hourly.
startReminderScheduler(db, {
  mailer: app.locals.services.mailer,
  sms: app.locals.services.sms,
  baseUrl: reminderBaseUrl,
});

app.listen(port, () => {
  console.log(`Studio OS listening on http://localhost:${port}`);
  if (getSetting(db, 'setup_complete', '0') !== '1') {
    console.log(`First run: open http://localhost:${port}/setup to create your studio.`);
  }
});

if (demoMode) {
  const resetHours = Math.max(1, Number(process.env.DEMO_RESET_HOURS || 6));
  const resetTimer = setTimeout(() => {
    console.log('[demo] scheduled reset: clearing demo database and restarting');
    try { db.close(); } catch {}
    const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'studio.db');
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.unlinkSync(`${dbPath}${suffix}`); } catch {}
    }
    process.exit(0);
  }, resetHours * 3600000);
  resetTimer.unref();
}
