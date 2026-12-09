import 'dotenv/config';
import { openDb, getSetting } from './db/index.js';
import { createApp } from './app.js';
import { generateInstances } from './services/schedule.js';
import { runReminders } from './services/reminders.js';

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
let remindersRunning = false;
function tickReminders() {
  if (remindersRunning || getSetting(db, 'setup_complete', '0') !== '1') return;
  remindersRunning = true;
  runReminders(db, { mailer: app.locals.services.mailer, baseUrl: reminderBaseUrl })
    .then(({ classReminders, passReminders }) => {
      if (classReminders || passReminders) {
        console.log(`[reminders] sent ${classReminders} class, ${passReminders} pass reminder(s)`);
      }
    })
    .catch((err) => console.error('[reminders] failed:', err.message))
    .finally(() => { remindersRunning = false; });
}
tickReminders();
const hourly = setInterval(tickReminders, 3600000);
hourly.unref();

app.listen(port, () => {
  console.log(`Studio OS listening on http://localhost:${port}`);
  if (getSetting(db, 'setup_complete', '0') !== '1') {
    console.log(`First run: open http://localhost:${port}/setup to create your studio.`);
  }
});
