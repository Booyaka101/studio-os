import { getSetting } from '../db/index.js';
import { localDateStr, zonedToUtc, resolveNow } from '../lib/time.js';

function isoFloor(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function emptyPayoutTotals() {
  return {
    classes_taught: 0,
    attended_count: 0,
    booked_count: 0,
    no_show_count: 0,
    base_pay_cents: 0,
    attendee_pay_cents: 0,
    total_pay_cents: 0,
  };
}

/**
 * Compute per-instructor teaching counts and payout totals for a studio-local YYYY-MM month.
 */
export function instructorPayoutReport(db, { month, tz, nowIso } = {}) {
  const timezone = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const nowDate = resolveNow(nowIso);
  const nowMs = nowDate.getTime();
  const targetMonth = (typeof month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(month))
    ? month
    : localDateStr(timezone, nowDate).slice(0, 7);

  const [year, mon] = targetMonth.split('-').map(Number);
  const monthStartMs = zonedToUtc(timezone, year, mon, 1, 0, 0).getTime();
  const nextYear = mon === 12 ? year + 1 : year;
  const nextMon = mon === 12 ? 1 : mon + 1;
  const nextMonthStartMs = zonedToUtc(timezone, nextYear, nextMon, 1, 0, 0).getTime();

  const totals = emptyPayoutTotals();
  if (monthStartMs > nowMs) {
    return { month: targetMonth, rows: [], totals };
  }

  // Pad SQL text bounds by 2s so .000Z vs Z lexical ordering never drops boundary rows,
  // then enforce exact millisecond and local-month checks in JS.
  const effectiveEndMs = Math.min(nowMs, nextMonthStartMs);
  const sqlMin = isoFloor(monthStartMs - 2000);
  const sqlMax = isoFloor(effectiveEndMs + 2000);

  const instances = db.prepare(
    `SELECT ci.id, ci.instructor_id, ci.starts_at,
            i.name AS instructor_name, i.pay_per_class_cents, i.pay_per_attendee_cents,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id AND b.status = 'attended') AS attended_count,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id AND b.status = 'booked') AS booked_count,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id AND b.status = 'no_show') AS no_show_count
     FROM class_instances ci
     JOIN instructors i ON i.id = ci.instructor_id
     WHERE ci.status = 'scheduled'
       AND ci.starts_at >= ?
       AND ci.starts_at <= ?`
  ).all(sqlMin, sqlMax);

  const byInstructor = new Map();
  for (const inst of instances) {
    const startMs = Date.parse(inst.starts_at);
    if (!Number.isFinite(startMs) || startMs > nowMs) continue;
    if (localDateStr(timezone, inst.starts_at).slice(0, 7) !== targetMonth) continue;

    let entry = byInstructor.get(inst.instructor_id);
    if (!entry) {
      entry = {
        instructor_id: inst.instructor_id,
        instructor_name: inst.instructor_name,
        pay_per_class_cents: inst.pay_per_class_cents || 0,
        pay_per_attendee_cents: inst.pay_per_attendee_cents || 0,
        classes_taught: 0,
        attended_count: 0,
        booked_count: 0,
        no_show_count: 0,
        base_pay_cents: 0,
        attendee_pay_cents: 0,
        total_pay_cents: 0,
      };
      byInstructor.set(inst.instructor_id, entry);
    }
    entry.classes_taught += 1;
    entry.attended_count += inst.attended_count;
    entry.booked_count += inst.booked_count;
    entry.no_show_count += inst.no_show_count;
  }

  const rows = [];
  for (const entry of byInstructor.values()) {
    entry.base_pay_cents = entry.classes_taught * entry.pay_per_class_cents;
    entry.attendee_pay_cents = entry.attended_count * entry.pay_per_attendee_cents;
    entry.total_pay_cents = entry.base_pay_cents + entry.attendee_pay_cents;

    totals.classes_taught += entry.classes_taught;
    totals.attended_count += entry.attended_count;
    totals.booked_count += entry.booked_count;
    totals.no_show_count += entry.no_show_count;
    totals.base_pay_cents += entry.base_pay_cents;
    totals.attendee_pay_cents += entry.attendee_pay_cents;
    totals.total_pay_cents += entry.total_pay_cents;
    rows.push(entry);
  }

  rows.sort((a, b) => (
    b.total_pay_cents - a.total_pay_cents
    || b.classes_taught - a.classes_taught
    || a.instructor_name.localeCompare(b.instructor_name)
  ));

  return { month: targetMonth, rows, totals };
}

/**
 * Find regular clients (>= 2 attended classes in lookbackDays) with no upcoming
 * booked/waitlisted class and last attendance older than inactiveDays.
 */
export function atRiskClients(db, { tz, nowIso, inactiveDays = 21, lookbackDays = 90, limit = 20 } = {}) {
  // Accept tz for signature consistency; retention windows are measured in elapsed UTC days.
  void tz;
  const nowDate = resolveNow(nowIso);
  const nowMs = nowDate.getTime();
  const lookbackCutoffMs = nowMs - lookbackDays * 86400000;
  const inactiveCutoffMs = nowMs - inactiveDays * 86400000;

  const sqlLookbackMin = isoFloor(lookbackCutoffMs - 2000);
  const sqlNowMin = isoFloor(nowMs - 2000);
  const sqlNowMax = isoFloor(nowMs + 2000);

  const attendedRows = db.prepare(
    `SELECT c.id, c.name, c.email, c.phone, ci.starts_at
     FROM bookings b
     JOIN clients c ON c.id = b.client_id
     JOIN class_instances ci ON ci.id = b.class_instance_id
     WHERE b.status = 'attended'
       AND ci.status = 'scheduled'
       AND ci.starts_at >= ?
       AND ci.starts_at <= ?
     ORDER BY c.id, ci.starts_at DESC`
  ).all(sqlLookbackMin, sqlNowMax);

  const upcomingClientIds = new Set(
    db.prepare(
      `SELECT b.client_id, ci.starts_at
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       WHERE b.status IN ('booked', 'waitlist')
         AND ci.status = 'scheduled'
         AND ci.starts_at >= ?`
    ).all(sqlNowMin)
      .filter((r) => Date.parse(r.starts_at) >= nowMs)
      .map((r) => r.client_id)
  );

  const grouped = new Map();
  for (const row of attendedRows) {
    const startMs = Date.parse(row.starts_at);
    if (!Number.isFinite(startMs) || startMs < lookbackCutoffMs || startMs > nowMs) continue;

    let entry = grouped.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        client_id: row.id,
        name: row.name,
        client_name: row.name,
        email: row.email,
        phone: row.phone,
        attended_count: 0,
        lastMs: -Infinity,
        last_attended_at: null,
      };
      grouped.set(row.id, entry);
    }
    entry.attended_count += 1;
    if (startMs > entry.lastMs) {
      entry.lastMs = startMs;
      entry.last_attended_at = row.starts_at;
    }
  }

  const out = [];
  for (const entry of grouped.values()) {
    if (entry.attended_count < 2) continue;
    if (upcomingClientIds.has(entry.id)) continue;
    if (!(entry.lastMs < inactiveCutoffMs)) continue;
    out.push({
      id: entry.id,
      client_id: entry.client_id,
      name: entry.name,
      client_name: entry.client_name,
      email: entry.email,
      phone: entry.phone,
      attended_count: entry.attended_count,
      last_attended_at: entry.last_attended_at,
    });
  }

  out.sort((a, b) => Date.parse(b.last_attended_at) - Date.parse(a.last_attended_at) || a.id - b.id);
  return out.slice(0, limit);
}

/**
 * Find non-expired active passes with 1..maxCredits remaining.
 */
export function lowCreditPasses(db, { tz, nowIso, maxCredits = 1, limit = 20 } = {}) {
  const timezone = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const nowDate = resolveNow(nowIso);
  const today = localDateStr(timezone, nowDate);

  return db.prepare(
    `SELECT p.*, c.name AS client_name, c.email AS client_email
     FROM passes p
     JOIN clients c ON c.id = p.client_id
     WHERE p.credits_remaining BETWEEN 1 AND ?
       AND (p.expires_on IS NULL OR p.expires_on >= ?)
     ORDER BY p.credits_remaining ASC, (p.expires_on IS NULL) ASC, p.expires_on ASC, p.id ASC
     LIMIT ?`
  ).all(maxCredits, today, limit);
}
