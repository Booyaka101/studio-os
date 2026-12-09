// Private 1-on-1 appointments, availability windows, slot generation, and booking service.
// Pure DB logic; callers handle HTTP, Stripe redirects, and emails.

import { audit, getSetting } from '../db/index.js';
import { addDays, localDateStr, localTimeStr, utcNow, utcToZoned, weekdayOf, zonedToUtc } from '../lib/time.js';

export class AppointmentError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const VALID_STATUSES = new Set(['booked', 'attended', 'cancelled', 'no_show']);
const VALID_PAYMENT_STATUSES = new Set(['paid', 'pending', 'comp']);
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function normalizeIso(iso) {
  const dt = iso ? new Date(iso) : new Date();
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseTimeMinutes(hhmm) {
  const m = TIME_RE.exec(String(hhmm || '').trim());
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && aEnd > bStart;
}

const APPOINTMENT_SELECT = `
  SELECT a.*,
         at.name AS type_name,
         at.description AS type_description,
         at.duration_min,
         at.buffer_min,
         at.color,
         at.price_cents,
         i.name AS instructor_name,
         l.name AS location_name,
         l.address AS location_address,
         c.name AS client_name,
         c.email AS client_email
  FROM appointments a
  JOIN appointment_types at ON at.id = a.appointment_type_id
  JOIN instructors i ON i.id = a.instructor_id
  LEFT JOIN locations l ON l.id = a.location_id
  JOIN clients c ON c.id = a.client_id
`;

const AVAILABILITY_SELECT = `
  SELECT ia.*, i.name AS instructor_name, l.name AS location_name
  FROM instructor_availability ia
  JOIN instructors i ON i.id = ia.instructor_id
  LEFT JOIN locations l ON l.id = ia.location_id
`;

// --- Appointment types CRUD -------------------------------------------------

/** List appointment types ordered by active state and name. */
export function listAppointmentTypes(db, { includeInactive = false } = {}) {
  const where = includeInactive ? '' : 'WHERE active = 1';
  return db.prepare(
    `SELECT * FROM appointment_types ${where} ORDER BY active DESC, name ASC, id ASC`
  ).all();
}

/** Fetch a single appointment type by ID, or null if not found. */
export function getAppointmentType(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  return db.prepare('SELECT * FROM appointment_types WHERE id = ?').get(numId) || null;
}

/** Create a new private session / appointment type. */
export function createAppointmentType(db, {
  name,
  description = '',
  durationMin = 60,
  priceCents = 0,
  bufferMin = 15,
  color = '#2d6a4f',
} = {}) {
  const cleanName = String(name ?? '').trim().slice(0, 120);
  if (!cleanName) {
    throw new AppointmentError('invalid_name', 'Appointment type name is required.');
  }
  const cleanDesc = String(description ?? '').trim().slice(0, 500);
  const dur = Math.floor(Number(durationMin));
  if (!Number.isInteger(dur) || dur < 15) {
    throw new AppointmentError('invalid_duration', 'Duration must be at least 15 minutes.');
  }
  const price = Math.floor(Number(priceCents));
  if (!Number.isInteger(price) || price < 0) {
    throw new AppointmentError('invalid_price', 'Price must be 0 or greater.');
  }
  const buf = Math.floor(Number(bufferMin));
  if (!Number.isInteger(buf) || buf < 0) {
    throw new AppointmentError('invalid_buffer', 'Buffer minutes must be 0 or greater.');
  }
  const rawColor = String(color || '').trim();
  const cleanColor = HEX_COLOR_RE.test(rawColor) ? rawColor : '#2d6a4f';

  const info = db.prepare(
    `INSERT INTO appointment_types (name, description, duration_min, price_cents, buffer_min, color, active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`
  ).run(cleanName, cleanDesc, dur, price, buf, cleanColor);
  return getAppointmentType(db, info.lastInsertRowid);
}

/** Toggle active flag on an appointment type. Returns updated row or null if missing. */
export function toggleAppointmentType(db, id) {
  const existing = getAppointmentType(db, id);
  if (!existing) return null;
  db.prepare('UPDATE appointment_types SET active = 1 - active WHERE id = ?').run(existing.id);
  return getAppointmentType(db, existing.id);
}

// --- Instructor availability CRUD -------------------------------------------

/** List instructor availability windows joined with instructor and location names. */
export function listAvailability(db, { instructorId, includeInactive = false } = {}) {
  const clauses = [];
  const params = [];
  if (!includeInactive) clauses.push('ia.active = 1');
  if (instructorId) {
    clauses.push('ia.instructor_id = ?');
    params.push(Number(instructorId));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(
    `${AVAILABILITY_SELECT} ${where} ORDER BY ia.weekday ASC, ia.start_time ASC, i.name ASC, ia.id ASC`
  ).all(...params);
}

/** Add a recurring weekly availability window for an instructor. */
export function addAvailability(db, {
  instructorId,
  locationId = null,
  weekday,
  startTime,
  endTime,
} = {}) {
  const instId = Number(instructorId);
  if (!Number.isInteger(instId) || instId <= 0
      || !db.prepare('SELECT id FROM instructors WHERE id = ?').get(instId)) {
    throw new AppointmentError('invalid_instructor', 'Selected instructor was not found.');
  }

  let locId = null;
  if (locationId !== undefined && locationId !== null && locationId !== '') {
    locId = Number(locationId);
    if (!Number.isInteger(locId) || locId <= 0
        || !db.prepare('SELECT id FROM locations WHERE id = ?').get(locId)) {
      throw new AppointmentError('invalid_location', 'Selected location was not found.');
    }
  }

  const wd = Number(weekday);
  if (!Number.isInteger(wd) || wd < 0 || wd > 6) {
    throw new AppointmentError('invalid_weekday', 'Weekday must be between 0 (Sun) and 6 (Sat).');
  }

  const startStr = String(startTime || '').trim();
  const endStr = String(endTime || '').trim();
  const startMin = parseTimeMinutes(startStr);
  const endMin = parseTimeMinutes(endStr);
  if (startMin === null || endMin === null) {
    throw new AppointmentError('invalid_time', 'Start and end times must use HH:MM format.');
  }
  if (startMin >= endMin) {
    throw new AppointmentError('invalid_time_range', 'End time must be after start time.');
  }

  const info = db.prepare(
    `INSERT INTO instructor_availability (instructor_id, location_id, weekday, start_time, end_time, active)
     VALUES (?, ?, ?, ?, ?, 1)`
  ).run(instId, locId, wd, startStr, endStr);
  return db.prepare(`${AVAILABILITY_SELECT} WHERE ia.id = ?`).get(info.lastInsertRowid);
}

/** Delete an instructor availability window by ID. Returns true if deleted. */
export function deleteAvailability(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return false;
  return db.prepare('DELETE FROM instructor_availability WHERE id = ?').run(numId).changes > 0;
}

// --- Slot generation & collision checks -------------------------------------

function loadInstructorBusyIntervals(db, { instructorIds, fromIso, toIso }) {
  if (!instructorIds.length) return new Map();
  const placeholders = instructorIds.map(() => '?').join(',');
  const busyByInstructor = new Map(instructorIds.map((id) => [id, []]));
  const seenClasses = new Set();

  const recordClass = (instructorId, classId, startsAt, durationMin) => {
    const key = `${instructorId}:${classId}`;
    if (seenClasses.has(key)) return;
    seenClasses.add(key);
    const startMs = Date.parse(startsAt);
    if (!Number.isFinite(startMs)) return;
    const endMs = startMs + Math.max(1, Number(durationMin) || 60) * 60000;
    busyByInstructor.get(instructorId).push({ startMs, endMs, bufferMin: 0 });
  };

  const classes = db.prepare(
    `SELECT id, instructor_id, starts_at, duration_min
     FROM class_instances
     WHERE instructor_id IN (${placeholders})
       AND status != 'cancelled'
       AND starts_at >= ? AND starts_at <= ?`
  ).all(...instructorIds, fromIso, toIso);

  for (const ci of classes) {
    recordClass(ci.instructor_id, ci.id, ci.starts_at, ci.duration_min);
  }

  const assignedClasses = db.prepare(
    `SELECT ci.id, i.id AS instructor_id, ci.starts_at, ci.duration_min
     FROM instructors i
     JOIN users u ON u.role = 'instructor'
       AND LOWER(TRIM(COALESCE(NULLIF(TRIM(u.name), ''), u.email))) = LOWER(TRIM(i.name))
     JOIN instructor_class_assignments ica ON ica.instructor_id = u.id
     JOIN class_instances ci ON ci.id = ica.class_id
     WHERE i.id IN (${placeholders})
       AND ci.status != 'cancelled'
       AND ci.starts_at >= ? AND ci.starts_at <= ?`
  ).all(...instructorIds, fromIso, toIso);

  for (const ci of assignedClasses) {
    recordClass(ci.instructor_id, ci.id, ci.starts_at, ci.duration_min);
  }

  const appts = db.prepare(
    `SELECT a.instructor_id, a.starts_at, a.ends_at, at.buffer_min
     FROM appointments a
     JOIN appointment_types at ON at.id = a.appointment_type_id
     WHERE a.instructor_id IN (${placeholders})
       AND a.status != 'cancelled'
       AND a.starts_at >= ? AND a.starts_at <= ?`
  ).all(...instructorIds, fromIso, toIso);

  for (const a of appts) {
    const startMs = Date.parse(a.starts_at);
    const endMs = Date.parse(a.ends_at);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    busyByInstructor.get(a.instructor_id).push({
      startMs,
      endMs,
      bufferMin: Math.max(0, Number(a.buffer_min) || 0),
    });
  }

  return busyByInstructor;
}

function hasBusyCollision(busyIntervals, slotStartMs, slotEndMs, typeBufferMin) {
  for (const item of busyIntervals) {
    const bufMs = Math.max(typeBufferMin, item.bufferMin || 0) * 60000;
    if (intervalsOverlap(slotStartMs, slotEndMs, item.startMs - bufMs, item.endMs + bufMs)) {
      return true;
    }
  }
  return false;
}

/**
 * Generate available 1-on-1 booking slots inside active instructor_availability windows,
 * converted from studio timezone to UTC ISO, excluding past slots and any slot overlapping
 * [starts_at - buffer_min, ends_at + buffer_min] of non-cancelled class_instances or appointments.
 */
export function getAvailableSlots(db, {
  appointmentTypeId,
  instructorId = null,
  locationId = null,
  days = 14,
  nowIso,
} = {}) {
  const type = getAppointmentType(db, appointmentTypeId);
  if (!type || !type.active) return [];

  const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong') || 'Asia/Hong_Kong';
  const nowStr = normalizeIso(nowIso) || utcNow();
  const nowDate = new Date(nowStr);
  const nowMs = nowDate.getTime();
  const todayLocal = localDateStr(tz, nowDate);
  const horizonDays = Math.max(1, Math.floor(Number(days) || 14));

  const clauses = ['ia.active = 1', 'i.active = 1'];
  const params = [];
  if (instructorId) {
    clauses.push('ia.instructor_id = ?');
    params.push(Number(instructorId));
  }
  if (locationId) {
    clauses.push('(ia.location_id = ? OR ia.location_id IS NULL)');
    params.push(Number(locationId));
  }

  const windows = db.prepare(
    `${AVAILABILITY_SELECT} WHERE ${clauses.join(' AND ')} ORDER BY ia.weekday ASC, ia.start_time ASC, ia.id ASC`
  ).all(...params);
  if (!windows.length) return [];

  const byWeekday = new Map();
  const instructorIds = new Set();
  for (const w of windows) {
    instructorIds.add(w.instructor_id);
    if (!byWeekday.has(w.weekday)) byWeekday.set(w.weekday, []);
    byWeekday.get(w.weekday).push({
      ...w,
      startMin: parseTimeMinutes(w.start_time),
      endMin: parseTimeMinutes(w.end_time),
    });
  }

  // Pad the busy-interval query by 24h on both ends to catch classes/appointments crossing midnight UTC.
  const rangeStartIso = normalizeIso(nowMs - 86400000);
  const rangeEndIso = normalizeIso(nowMs + (horizonDays + 2) * 86400000);
  const busyByInstructor = loadInstructorBusyIntervals(db, {
    instructorIds: [...instructorIds],
    fromIso: rangeStartIso,
    toIso: rangeEndIso,
  });

  const stepMin = type.duration_min < 30 ? type.duration_min : 30;
  const typeBufferMin = Math.max(0, Number(type.buffer_min) || 0);
  const seen = new Set();
  const slots = [];

  for (let offset = 0; offset < horizonDays; offset++) {
    const dateStr = addDays(todayLocal, offset);
    const wd = weekdayOf(dateStr);
    const dayWindows = byWeekday.get(wd);
    if (!dayWindows || !dayWindows.length) continue;

    const [y, m, d] = dateStr.split('-').map(Number);

    for (const w of dayWindows) {
      if (w.startMin === null || w.endMin === null) continue;
      const busy = busyByInstructor.get(w.instructor_id) || [];

      for (let min = w.startMin; min + type.duration_min <= w.endMin; min += stepMin) {
        const hh = Math.floor(min / 60);
        const mm = min % 60;
        const startUtc = zonedToUtc(tz, y, m, d, hh, mm);
        const zonedStart = utcToZoned(tz, startUtc);
        if (zonedStart.y !== y || zonedStart.m !== m || zonedStart.d !== d
            || zonedStart.hh !== hh || zonedStart.mm !== mm) {
          continue;
        }
        const slotStartMs = startUtc.getTime();
        if (slotStartMs <= nowMs) continue;

        const slotEndMs = slotStartMs + type.duration_min * 60000;
        const zonedEnd = utcToZoned(tz, new Date(slotEndMs));
        const endMin = zonedEnd.hh * 60 + zonedEnd.mm;
        if (zonedEnd.y !== y || zonedEnd.m !== m || zonedEnd.d !== d || endMin > w.endMin) {
          continue;
        }
        if (hasBusyCollision(busy, slotStartMs, slotEndMs, typeBufferMin)) continue;

        const startsAt = normalizeIso(startUtc);
        const dedupeKey = `${w.instructor_id}|${startsAt}|${w.location_id ?? ''}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        slots.push({
          appointmentTypeId: type.id,
          instructorId: w.instructor_id,
          instructorName: w.instructor_name,
          locationId: w.location_id ?? null,
          locationName: w.location_name ?? null,
          startsAt,
          endsAt: normalizeIso(slotEndMs),
          localDate: localDateStr(tz, startUtc),
          localTime: localTimeStr(tz, startUtc),
          durationMin: type.duration_min,
        });
      }
    }
  }

  slots.sort((a, b) => (
    a.startsAt.localeCompare(b.startsAt)
    || a.instructorName.localeCompare(b.instructorName)
    || a.instructorId - b.instructorId
  ));
  return slots;
}

// --- Booking & management ---------------------------------------------------

/**
 * Atomically book a 1-on-1 appointment inside a transaction, re-verifying availability
 * and buffer collisions against non-cancelled appointments and class_instances.
 */
export function bookAppointment(db, {
  appointmentTypeId,
  instructorId,
  locationId = null,
  clientId,
  startsAt,
  notes = '',
  paymentStatus,
  nowIso,
} = {}) {
  const nowStr = normalizeIso(nowIso) || utcNow();
  const nowMs = Date.parse(nowStr);

  return db.transaction(() => {
    const type = getAppointmentType(db, appointmentTypeId);
    if (!type) throw new AppointmentError('not_found', 'Appointment type not found.');
    if (!type.active) throw new AppointmentError('inactive', 'This appointment type is currently unavailable.');

    const instId = Number(instructorId);
    const instructor = Number.isInteger(instId) && instId > 0
      ? db.prepare('SELECT * FROM instructors WHERE id = ?').get(instId)
      : null;
    if (!instructor) throw new AppointmentError('instructor_not_found', 'Instructor not found.');
    if (!instructor.active) throw new AppointmentError('instructor_inactive', 'Instructor is not currently active.');

    const cid = Number(clientId);
    const client = Number.isInteger(cid) && cid > 0
      ? db.prepare('SELECT * FROM clients WHERE id = ?').get(cid)
      : null;
    if (!client) throw new AppointmentError('client_not_found', 'Client not found.');

    const startIso = normalizeIso(startsAt);
    if (!startIso) throw new AppointmentError('invalid_time', 'Invalid start time.');
    const startMs = Date.parse(startIso);
    if (startMs <= nowMs) {
      throw new AppointmentError('in_past', 'This time slot has already passed.');
    }

    const endMs = startMs + type.duration_min * 60000;
    const endIso = normalizeIso(endMs);

    if (paymentStatus !== undefined && paymentStatus !== null && !VALID_PAYMENT_STATUSES.has(paymentStatus)) {
      throw new AppointmentError('invalid_payment_status', 'Invalid payment status.');
    }

    let requestedLocId = null;
    if (locationId !== undefined && locationId !== null && locationId !== '') {
      requestedLocId = Number(locationId);
      if (!Number.isInteger(requestedLocId) || requestedLocId <= 0
          || !db.prepare('SELECT id FROM locations WHERE id = ?').get(requestedLocId)) {
        throw new AppointmentError('invalid_location', 'Selected location was not found.');
      }
    }

    // Verify slot fits within an active availability window in studio timezone.
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong') || 'Asia/Hong_Kong';
    const zonedStart = utcToZoned(tz, startIso);
    const zonedEnd = utcToZoned(tz, endIso);
    const startMin = zonedStart.hh * 60 + zonedStart.mm;
    const endMin = zonedEnd.hh * 60 + zonedEnd.mm;
    const sameLocalDay = zonedEnd.y === zonedStart.y
      && zonedEnd.m === zonedStart.m
      && zonedEnd.d === zonedStart.d;

    const dayWindows = db.prepare(
      `SELECT * FROM instructor_availability
       WHERE instructor_id = ? AND weekday = ? AND active = 1`
    ).all(instId, zonedStart.weekday);

    const matchingWindow = dayWindows.find((w) => {
      const ws = parseTimeMinutes(w.start_time);
      const we = parseTimeMinutes(w.end_time);
      if (ws === null || we === null) return false;
      if (!sameLocalDay) return false;
      if (startMin < ws || endMin > we) return false;
      if (requestedLocId !== null && w.location_id !== null && Number(w.location_id) !== requestedLocId) {
        return false;
      }
      return true;
    });

    if (!matchingWindow) {
      throw new AppointmentError('outside_availability', 'Instructor is not available for that time slot.');
    }

    const resolvedLocationId = requestedLocId !== null ? requestedLocId : (matchingWindow.location_id ?? null);

    // Re-check collisions against non-cancelled class_instances and appointments.
    const busyMap = loadInstructorBusyIntervals(db, {
      instructorIds: [instId],
      fromIso: normalizeIso(startMs - 86400000),
      toIso: normalizeIso(endMs + 86400000),
    });
    const busy = busyMap.get(instId) || [];
    const typeBufferMin = Math.max(0, Number(type.buffer_min) || 0);
    if (hasBusyCollision(busy, startMs, endMs, typeBufferMin)) {
      throw new AppointmentError('slot_taken', 'That time slot is no longer available.');
    }

    let resolvedPaymentStatus;
    if (type.price_cents === 0) {
      resolvedPaymentStatus = paymentStatus === 'paid' ? 'paid' : 'comp';
    } else {
      resolvedPaymentStatus = paymentStatus || 'pending';
    }
    const amountCents = resolvedPaymentStatus === 'comp' ? 0 : type.price_cents;
    const cleanNotes = String(notes ?? '').trim().slice(0, 500);

    const info = db.prepare(
      `INSERT INTO appointments
       (appointment_type_id, instructor_id, location_id, client_id, starts_at, ends_at,
        status, payment_status, amount_cents, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'booked', ?, ?, ?, ?)`
    ).run(
      type.id, instId, resolvedLocationId, cid, startIso, endIso,
      resolvedPaymentStatus, amountCents, cleanNotes, nowStr,
    );

    return getAppointment(db, info.lastInsertRowid);
  })();
}

/** Fetch a single appointment with joined type, instructor, location, and client details. */
export function getAppointment(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  return db.prepare(`${APPOINTMENT_SELECT} WHERE a.id = ?`).get(numId) || null;
}

/** List appointments with optional filters. */
export function listAppointments(db, {
  instructorId,
  clientId,
  status,
  fromIso,
  toIso,
  limit,
} = {}) {
  const clauses = [];
  const params = [];
  if (instructorId) {
    clauses.push('a.instructor_id = ?');
    params.push(Number(instructorId));
  }
  if (clientId) {
    clauses.push('a.client_id = ?');
    params.push(Number(clientId));
  }
  if (status) {
    clauses.push('a.status = ?');
    params.push(status);
  }
  if (fromIso) {
    clauses.push('a.starts_at >= ?');
    params.push(normalizeIso(fromIso));
  }
  if (toIso) {
    clauses.push('a.starts_at <= ?');
    params.push(normalizeIso(toIso));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const limSql = hasLimit ? ' LIMIT ?' : '';
  if (hasLimit) params.push(Number(limit));
  return db.prepare(
    `${APPOINTMENT_SELECT} ${where} ORDER BY a.starts_at ASC, a.id ASC${limSql}`
  ).all(...params);
}

/** Cancel an appointment by ID. */
export function cancelAppointment(db, id, { nowIso } = {}) {
  const nowStr = normalizeIso(nowIso) || utcNow();
  return db.transaction(() => {
    const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(Number(id));
    if (!appt) throw new AppointmentError('not_found', 'Appointment not found.');
    if (appt.status === 'cancelled') {
      throw new AppointmentError('already_cancelled', 'Appointment is already cancelled.');
    }
    db.prepare(
      "UPDATE appointments SET status = 'cancelled', cancelled_at = ? WHERE id = ?"
    ).run(nowStr, appt.id);
    return getAppointment(db, appt.id);
  })();
}

/** Update appointment attendance status and/or payment status. */
export function markAppointmentStatus(db, id, { status, paymentStatus, nowIso } = {}) {
  const nowStr = normalizeIso(nowIso) || utcNow();
  return db.transaction(() => {
    const appt = db.prepare('SELECT * FROM appointments WHERE id = ?').get(Number(id));
    if (!appt) throw new AppointmentError('not_found', 'Appointment not found.');

    if (status !== undefined && status !== null && status !== '' && !VALID_STATUSES.has(status)) {
      throw new AppointmentError('invalid_status', 'Invalid appointment status.');
    }
    if (paymentStatus !== undefined && paymentStatus !== null && paymentStatus !== ''
        && !VALID_PAYMENT_STATUSES.has(paymentStatus)) {
      throw new AppointmentError('invalid_payment_status', 'Invalid payment status.');
    }

    if (status && status !== appt.status) {
      if (appt.status === 'cancelled' && status !== 'cancelled') {
        const startMs = Date.parse(appt.starts_at);
        const endMs = Date.parse(appt.ends_at);
        if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
          const type = getAppointmentType(db, appt.appointment_type_id);
          const typeBufferMin = Math.max(0, Number(type?.buffer_min) || 0);
          const busyMap = loadInstructorBusyIntervals(db, {
            instructorIds: [appt.instructor_id],
            fromIso: normalizeIso(startMs - 86400000),
            toIso: normalizeIso(endMs + 86400000),
          });
          const busy = busyMap.get(appt.instructor_id) || [];
          if (hasBusyCollision(busy, startMs, endMs, typeBufferMin)) {
            throw new AppointmentError('conflict', 'That time slot conflicts with another class or appointment.');
          }
        }
      }
      db.prepare(
        `UPDATE appointments
         SET status = ?,
             cancelled_at = CASE WHEN ? = 'cancelled' THEN COALESCE(cancelled_at, ?) ELSE NULL END
         WHERE id = ?`
      ).run(status, status, nowStr, appt.id);
    }

    if (paymentStatus && paymentStatus !== appt.payment_status) {
      db.prepare('UPDATE appointments SET payment_status = ? WHERE id = ?').run(paymentStatus, appt.id);
    }

    return getAppointment(db, appt.id);
  })();
}

/**
 * Fulfill a Stripe Checkout session for a private appointment.
 * Idempotent on stripe_session_id; never touches the payments table.
 */
export function fulfillAppointmentCheckout(db, session) {
  if (session.payment_status === 'unpaid') {
    return { fulfilled: false, reason: 'awaiting_payment' };
  }
  return db.transaction(() => {
    const existing = db.prepare('SELECT id FROM appointments WHERE stripe_session_id = ?').get(session.id);
    if (existing) return { fulfilled: false, reason: 'already_processed' };

    const meta = session.metadata || {};
    const apptId = Number(meta.appointment_id);
    const appt = Number.isInteger(apptId) && apptId > 0
      ? db.prepare('SELECT * FROM appointments WHERE id = ?').get(apptId)
      : null;
    if (!appt) return { fulfilled: false, reason: 'appointment_not_found' };
    if (appt.stripe_session_id) return { fulfilled: false, reason: 'already_processed' };

    db.prepare(
      `UPDATE appointments
       SET status = CASE WHEN status = 'cancelled' THEN status ELSE 'booked' END,
           payment_status = 'paid',
           stripe_session_id = ?,
           amount_cents = COALESCE(?, amount_cents)
       WHERE id = ?`
    ).run(session.id, session.amount_total ?? null, appt.id);

    audit(db, 'stripe-webhook', 'appointment_paid', `appointment:${appt.id}`);
    return {
      fulfilled: true,
      kind: 'appointment',
      appointmentId: appt.id,
      appointmentTypeId: appt.appointment_type_id,
      clientId: appt.client_id,
    };
  })();
}
