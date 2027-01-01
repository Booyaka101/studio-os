// Rolling instance generator: materializes schedule_rules into class_instances
// over a horizon (default 8 weeks). Idempotent, keyed on (rule_id, starts_at).
// Respects per-location IANA timezones with studio-timezone fallback.

import { getSetting } from '../db/index.js';
import { zonedToUtc, localDateStr, addDays, weekdayOf, isValidTimeZone, formatInTz } from '../lib/time.js';

/** Format an instant in an effective timezone, appending the zone name when it differs from studioTz. */
export function formatWhenInTz(iso, effectiveTz, studioTz, fmtDt) {
  const effTz = resolveRuleTimezone(effectiveTz, studioTz);
  const formatted = (fmtDt && effTz === studioTz)
    ? fmtDt(iso)
    : formatInTz(effTz, iso);
  return effTz !== studioTz ? `${formatted} (${effTz})` : formatted;
}

/** Resolve the effective IANA timezone for a rule/location with studio fallback. */
export function resolveRuleTimezone(locationTimezone, studioTimezone) {
  const locTz = String(locationTimezone ?? '').trim();
  if (locTz && isValidTimeZone(locTz)) return locTz;
  const fallback = String(studioTimezone ?? '').trim();
  if (fallback && isValidTimeZone(fallback)) return fallback;
  return 'Asia/Hong_Kong';
}

/** Look up the effective IANA timezone for a given locationId (or studio default). */
export function resolveScheduleTimezone(db, locationId = null) {
  const studioTz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  if (locationId === null || locationId === undefined || locationId === '') {
    return resolveRuleTimezone('', studioTz);
  }
  const numId = Number(locationId);
  if (!Number.isInteger(numId) || numId <= 0) {
    return resolveRuleTimezone('', studioTz);
  }
  const row = db.prepare('SELECT timezone FROM locations WHERE id = ?').get(numId);
  return resolveRuleTimezone(row?.timezone, studioTz);
}

/**
 * Generate class_instances for all active rules from today through
 * today + horizonWeeks*7 in each rule's effective location IANA timezone
 * (falling back to studio timezone). Never touches existing rows.
 * Returns number of instances created.
 */
export function generateInstances(db, { now } = {}) {
  const studioTz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const horizonWeeks = Number(getSetting(db, 'horizon_weeks', '8'));
  const refNow = now instanceof Date ? now : (now ? new Date(now) : new Date());
  const rules = db.prepare(
    `SELECT sr.*, ct.capacity AS type_capacity, ct.duration_min, ct.spot_layout_id,
            l.timezone AS location_timezone
     FROM schedule_rules sr
     JOIN class_types ct ON ct.id = sr.class_type_id
     LEFT JOIN locations l ON l.id = sr.location_id
     WHERE sr.active = 1 AND ct.active = 1`
  ).all();
  if (!rules.length) return 0;

  const todayByTz = new Map();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO class_instances
     (class_type_id, instructor_id, rule_id, starts_at, duration_min, capacity, status, spot_layout_id, location_id)
     VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`
  );
  let created = 0;
  db.transaction(() => {
    for (const rule of rules) {
      const ruleTz = resolveRuleTimezone(rule.location_timezone, studioTz);
      let today = todayByTz.get(ruleTz);
      if (!today) {
        today = localDateStr(ruleTz, refNow);
        todayByTz.set(ruleTz, today);
      }
      const [hh, mm] = rule.start_time.split(':').map(Number);
      for (let i = 0; i < horizonWeeks * 7; i++) {
        const day = addDays(today, i);
        if (weekdayOf(day) !== rule.weekday) continue;
        if (rule.active_from && day < rule.active_from) continue;
        if (rule.active_until && day > rule.active_until) continue;
        const [y, m, d] = day.split('-').map(Number);
        const startsAt = zonedToUtc(ruleTz, y, m, d, hh, mm).toISOString().replace(/\.\d{3}Z$/, 'Z');
        const r = insert.run(
          rule.class_type_id, rule.instructor_id, rule.id, startsAt,
          rule.duration_min, rule.capacity_override ?? rule.type_capacity,
          rule.spot_layout_id ?? null, rule.location_id ?? null
        );
        created += r.changes;
      }
    }
  })();
  return created;
}

/** Upcoming scheduled instances joined with type + instructor + location, for listings. */
export function upcomingInstances(db, { days = 14, from, classTypeId, instructorId, locationId, includeCancelled = false } = {}) {
  const studioTz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const fromMs = new Date(from || new Date()).getTime();
  // Stored starts_at values have whole-second precision. Ceil both bounds to
  // preserve [from, to) semantics while keeping indexed text comparisons valid.
  const [fromIso, toIso] = [fromMs, fromMs + days * 86400000].map((ms) =>
    new Date(Math.ceil(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z')
  );
  let sql = `
    SELECT ci.*, ct.name AS class_name, ct.color, ct.credits_required, ct.drop_in_price_cents,
           ct.description AS class_description, i.name AS instructor_name,
           l.name AS location_name, l.address AS location_address,
           l.timezone AS location_timezone,
           (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
              AND b.status IN ('booked','attended','no_show')) AS booked_count,
           (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
              AND b.status = 'waitlist') AS waitlist_count
    FROM class_instances ci
    JOIN class_types ct ON ct.id = ci.class_type_id
    LEFT JOIN instructors i ON i.id = ci.instructor_id
    LEFT JOIN locations l ON l.id = ci.location_id
    WHERE ci.starts_at >= ? AND ci.starts_at < ?`;
  const params = [fromIso, toIso];
  if (!includeCancelled) sql += " AND ci.status = 'scheduled'";
  if (classTypeId) { sql += ' AND ci.class_type_id = ?'; params.push(classTypeId); }
  if (instructorId) { sql += ' AND ci.instructor_id = ?'; params.push(instructorId); }
  if (locationId) { sql += ' AND ci.location_id = ?'; params.push(locationId); }
  sql += ' ORDER BY ci.starts_at';
  return db.prepare(sql).all(...params).map((row) => ({
    ...row,
    effective_timezone: resolveRuleTimezone(row.location_timezone, studioTz),
  }));
}
