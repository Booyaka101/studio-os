// Automated pre-class and expiring-pass email reminders.
// Deduplicated in SQLite `reminder_log` so repeated ticks or restarts never double-send.
import { getSetting, audit } from '../db/index.js';
import { makeMagicToken } from './auth.js';
import { emails } from './mailer.js';
import { normalizePhone, smsTemplates } from './sms.js';
import { buildBookingIcs, instanceFromBookingRow } from '../lib/ics.js';
import { localDateStr, addDays, formatInTz, resolveNow } from '../lib/time.js';
import { withBrandedHtml } from '../lib/branding.js';
import { runLifecycleAutomations } from './campaigns.js';

async function trySend(mailer, payload) {
  try {
    const ok = await mailer.send(payload);
    return ok !== false;
  } catch (err) {
    console.error('[reminders] mailer failed:', err.message);
    return false;
  }
}

async function trySendSms(sms, payload) {
  try {
    const ok = await sms.send(payload);
    return ok !== false;
  } catch (err) {
    console.error('[reminders] sms failed:', err.message);
    return false;
  }
}

/**
 * Send due class, pass-expiry, and SMS reminders.
 * Options: { mailer?, sms?, baseUrl?, now? } where `now` may be a Date, ISO string, ms, or () => Date|number.
 */
export async function runReminders(db, { mailer, sms, baseUrl = '', now } = {}) {
  if (!mailer && !sms) {
    const empty = { classReminders: 0, passReminders: 0 };
    Object.defineProperty(empty, 'automationsSent', { value: 0, enumerable: false, configurable: true, writable: true });
    return empty;
  }

  const nowDate = resolveNow(now);
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString();
  const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const studio = getSetting(db, 'studio_name', 'the studio');
  const hoursBefore = Number(getSetting(db, 'reminder_hours_before', '24'));
  const smsHoursBefore = Number(getSetting(db, 'sms_reminder_hours_before', '2'));
  const noticeDays = Math.floor(Number(getSetting(db, 'pass_expiry_notice_days', '7')));

  const cleanBase = baseUrl ? baseUrl.replace(/\/$/, '') : '';
  const magicUrlFor = (clientId) => (
    cleanBase ? `${cleanBase}/me?token=${makeMagicToken(db, clientId, { now: nowMs })}` : ''
  );

  const insertLog = db.prepare(
    'INSERT OR IGNORE INTO reminder_log (kind, target_id, milestone, sent_at) VALUES (?, ?, ?, ?)'
  );

  let classReminders = 0;
  if (mailer && Number.isFinite(hoursBefore) && hoursBefore > 0) {
    const maxMs = nowMs + hoursBefore * 3600000;
    // Pad SQL text bounds by 2s so .000Z vs Z lexical ordering never drops boundary rows,
    // then check exact millisecond bounds in JS.
    const sqlMin = new Date(nowMs - 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sqlMax = new Date(maxMs + 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');

    const rows = db.prepare(
      `SELECT b.*, ci.starts_at, ci.duration_min, ci.status AS instance_status, ci.notes,
              ct.name AS class_name, i.name AS instructor_name,
              l.name AS location_name, l.address AS location_address,
              c.name AS client_name, c.email AS client_email
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       JOIN clients c ON c.id = b.client_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       LEFT JOIN locations l ON l.id = ci.location_id
       WHERE b.status = 'booked'
         AND ci.status = 'scheduled'
         AND c.email_reminders = 1
         AND ci.starts_at >= ?
         AND ci.starts_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM reminder_log rl
           WHERE rl.kind = 'class_reminder' AND rl.target_id = b.id AND rl.milestone = 'pre_class'
         )
       ORDER BY ci.starts_at, b.id`
    ).all(sqlMin, sqlMax);

    for (const row of rows) {
      const startMs = Date.parse(row.starts_at);
      if (!(startMs > nowMs && startMs <= maxMs)) continue;

      const magicUrl = magicUrlFor(row.client_id);
      const when = formatInTz(tz, row.starts_at);
      const ics = buildBookingIcs({
        booking: row,
        instance: instanceFromBookingRow(row),
        client: { id: row.client_id, name: row.client_name, email: row.client_email },
        studio,
        baseUrl: cleanBase,
        method: 'REQUEST',
        now: nowDate,
      });

      const tpl = withBrandedHtml(
        db,
        emails.classReminder({ studio, clientName: row.client_name, className: row.class_name, when, magicUrl }),
        { ctaUrl: magicUrl, ctaLabel: magicUrl ? 'Manage booking' : '' },
      );
      const sent = await trySend(mailer, {
        to: row.client_email,
        ...tpl,
        ics,
      });
      if (sent) {
        insertLog.run('class_reminder', row.id, 'pre_class', nowIso);
        classReminders += 1;
      }
    }
  }

  let passReminders = 0;
  if (mailer && Number.isFinite(noticeDays) && noticeDays > 0) {
    const today = localDateStr(tz, nowDate);
    const horizon = addDays(today, noticeDays);

    const passes = db.prepare(
      `SELECT p.*, c.name AS client_name, c.email AS client_email
       FROM passes p
       JOIN clients c ON c.id = p.client_id
       WHERE p.credits_remaining > 0
         AND p.expires_on IS NOT NULL
         AND p.expires_on BETWEEN ? AND ?
         AND c.email_reminders = 1
         AND NOT EXISTS (
           SELECT 1 FROM reminder_log rl
           WHERE rl.kind = 'pass_expiry' AND rl.target_id = p.id AND rl.milestone = p.expires_on
         )
       ORDER BY p.expires_on, p.id`
    ).all(today, horizon);

    for (const p of passes) {
      const magicUrl = magicUrlFor(p.client_id);
      const tpl = withBrandedHtml(
        db,
        emails.passExpiring({
          studio,
          clientName: p.client_name,
          passName: p.name,
          creditsRemaining: p.credits_remaining,
          expiresOn: p.expires_on,
          magicUrl,
        }),
        { ctaUrl: magicUrl, ctaLabel: magicUrl ? 'View passes & book' : '' },
      );
      const sent = await trySend(mailer, {
        to: p.client_email,
        ...tpl,
      });
      if (sent) {
        insertLog.run('pass_expiry', p.id, p.expires_on, nowIso);
        passReminders += 1;
      }
    }
  }

  let smsReminders = 0;
  if (sms && Number.isFinite(smsHoursBefore) && smsHoursBefore > 0) {
    const maxSmsMs = nowMs + smsHoursBefore * 3600000;
    const sqlMin = new Date(nowMs - 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sqlMax = new Date(maxSmsMs + 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');

    const smsRows = db.prepare(
      `SELECT b.*, ci.starts_at, ct.name AS class_name,
              c.name AS client_name, c.phone AS client_phone
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       JOIN clients c ON c.id = b.client_id
       WHERE b.status = 'booked'
         AND ci.status = 'scheduled'
         AND c.sms_reminders = 1
         AND c.phone != ''
         AND ci.starts_at >= ?
         AND ci.starts_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM reminder_log rl
           WHERE rl.kind = 'sms_class_reminder' AND rl.target_id = b.id AND rl.milestone = 'pre_class'
         )
       ORDER BY ci.starts_at, b.id`
    ).all(sqlMin, sqlMax);

    for (const row of smsRows) {
      const startMs = Date.parse(row.starts_at);
      if (!(startMs > nowMs && startMs <= maxSmsMs)) continue;
      const phone = normalizePhone(row.client_phone);
      if (!phone) continue;

      const when = formatInTz(tz, row.starts_at);
      const body = smsTemplates.classReminder({ studio, className: row.class_name, when });
      const sent = await trySendSms(sms, {
        to: phone,
        body,
        clientId: row.client_id,
        kind: 'class_reminder',
      });
      if (sent) {
        insertLog.run('sms_class_reminder', row.id, 'pre_class', nowIso);
        smsReminders += 1;
      }
    }
  }

  let automationsSent = 0;
  try {
    const autoRes = await runLifecycleAutomations(db, { mailer, sms, baseUrl, now: nowDate });
    automationsSent = autoRes.total || 0;
  } catch (err) {
    console.error('[reminders] lifecycle automations failed:', err.message);
  }

  if (classReminders > 0 || passReminders > 0 || smsReminders > 0) {
    const detail = sms
      ? `class:${classReminders} pass:${passReminders} sms:${smsReminders}`
      : `class:${classReminders} pass:${passReminders}`;
    audit(db, 'system', 'reminders_sent', detail);
  }

  const result = sms
    ? { classReminders, passReminders, smsReminders }
    : { classReminders, passReminders };
  if (automationsSent > 0) {
    result.automationsSent = automationsSent;
  } else {
    Object.defineProperty(result, 'automationsSent', {
      value: 0, enumerable: false, configurable: true, writable: true,
    });
  }
  return result;
}

/** Run reminders immediately when setup is complete and on a recurring unref'd interval. */
export function startReminderScheduler(db, { mailer, sms, baseUrl = '', intervalMs = 3600000, now } = {}) {
  let running = false;
  const tick = () => {
    if (running || getSetting(db, 'setup_complete', '0') !== '1') return;
    running = true;
    runReminders(db, { mailer, sms, baseUrl, now })
      .then(({ classReminders, passReminders, smsReminders = 0, automationsSent = 0 }) => {
        if (classReminders || passReminders || smsReminders || automationsSent) {
          console.log(`[reminders] sent ${classReminders} class, ${passReminders} pass, ${smsReminders} sms, ${automationsSent} automation(s)`);
        }
      })
      .catch((err) => console.error('[reminders] failed:', err.message))
      .finally(() => { running = false; });
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
