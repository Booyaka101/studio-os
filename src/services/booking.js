// Core booking engine. Pure DB logic — no email/HTTP side effects. Callers get
// back event objects (e.g. promoted bookings) and decide whether to notify.
// All mutating operations run inside a single better-sqlite3 transaction, so
// capacity checks and credit movements are atomic.

import { getSetting } from '../db/index.js';
import { localDateStr, hoursBetween, addDays, utcNow } from '../lib/time.js';
import { getInstanceSpotMap, firstAvailableSpot } from './spots.js';
import { assessFee, waivePendingBookingFee } from './fees.js';

export class BookingError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const OCCUPYING = "('booked','attended','no_show')"; // statuses that hold a spot

function bookedCount(db, instanceId) {
  return db.prepare(
    `SELECT COUNT(*) c FROM bookings WHERE class_instance_id = ? AND status IN ${OCCUPYING}`
  ).get(instanceId).c;
}

/** Lazy monthly-credit cycle reset for a credit-based membership. */
function refreshMembershipCycle(db, m, todayLocal) {
  if (m.unlimited || !m.credits_per_month) return m;
  // Cycles anchor on the join date rather than stepping from the previous
  // cycle. Stepping compounds February's day clamp: a membership joined on the
  // 31st becomes the 28th that month and then stays the 28th for good. From
  // the anchor it clamps only where it has to — 31 Jan, 28 Feb, 31 Mar.
  const anchor = m.started_on;
  const [ay, am] = anchor.split('-').map(Number);
  const [ty, tm] = todayLocal.split('-').map(Number);
  let n = (ty - ay) * 12 + (tm - am);
  if (n > 0 && addMonths(anchor, n) > todayLocal) n -= 1;
  const cycleStart = addMonths(anchor, Math.max(0, n));

  if (m.cycle_started_on === cycleStart) return m;
  // Only a new month refills credits. Correcting a drifted day inside the
  // current month must not hand the client a free reset.
  const newMonth = (m.cycle_started_on || anchor).slice(0, 7) !== cycleStart.slice(0, 7);
  if (newMonth) {
    db.prepare('UPDATE memberships SET cycle_started_on = ?, credits_used_this_cycle = 0 WHERE id = ?')
      .run(cycleStart, m.id);
    return { ...m, cycle_started_on: cycleStart, credits_used_this_cycle: 0 };
  }
  db.prepare('UPDATE memberships SET cycle_started_on = ? WHERE id = ?').run(cycleStart, m.id);
  return { ...m, cycle_started_on: cycleStart };
}

function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, lastDay));
  return dt.toISOString().slice(0, 10);
}

/**
 * Decide how a client would pay for a class, per spec priority:
 * active membership → soonest-expiring pack with credits → drop-in.
 * Returns { paidWith, passId?, membershipId? } without mutating anything.
 */
export function resolvePayment(db, clientId, instance, { now } = {}) {
  const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const nowIso = now || utcNow();
  const today = localDateStr(tz, nowIso);
  const classDay = localDateStr(tz, instance.starts_at);
  const creditsNeeded = instance.credits_required ?? 1;

  // 1. active membership
  const memberships = db.prepare(
    "SELECT * FROM memberships WHERE client_id = ? AND status = 'active' ORDER BY unlimited DESC, id"
  ).all(clientId);
  for (let m of memberships) {
    if (m.unlimited) return { paidWith: 'membership', membershipId: m.id };
    m = refreshMembershipCycle(db, m, today);
    if ((m.credits_per_month || 0) - m.credits_used_this_cycle >= creditsNeeded) {
      return { paidWith: 'membership', membershipId: m.id };
    }
  }

  // 2. pack with credits, soonest-expiring first (NULL expiry sorts last),
  //    must not be expired before the class date
  const pass = db.prepare(
    `SELECT * FROM passes
     WHERE client_id = ? AND credits_remaining >= ?
       AND (expires_on IS NULL OR expires_on >= ?)
     ORDER BY (expires_on IS NULL), expires_on, id LIMIT 1`
  ).get(clientId, creditsNeeded, classDay > today ? classDay : today);
  if (pass) return { paidWith: 'pack', passId: pass.id };

  // 3. drop-in (caller decides online vs manual)
  return { paidWith: 'drop_in' };
}

function deduct(db, resolution, creditsNeeded) {
  if (resolution.paidWith === 'pack') {
    const r = db.prepare(
      'UPDATE passes SET credits_remaining = credits_remaining - ? WHERE id = ? AND credits_remaining >= ?'
    ).run(creditsNeeded, resolution.passId, creditsNeeded);
    if (r.changes !== 1) throw new BookingError('no_credits', 'Pass no longer has enough credits');
  } else if (resolution.paidWith === 'membership') {
    db.prepare(
      'UPDATE memberships SET credits_used_this_cycle = credits_used_this_cycle + ? WHERE id = ? AND unlimited = 0'
    ).run(creditsNeeded, resolution.membershipId);
  }
}

function refund(db, booking, creditsNeeded) {
  if (booking.paid_with === 'pack' && booking.pass_id) {
    db.prepare('UPDATE passes SET credits_remaining = credits_remaining + ? WHERE id = ?')
      .run(creditsNeeded, booking.pass_id);
  } else if (booking.paid_with === 'membership' && booking.membership_id) {
    db.prepare(
      'UPDATE memberships SET credits_used_this_cycle = MAX(0, credits_used_this_cycle - ?) WHERE id = ? AND unlimited = 0'
    ).run(creditsNeeded, booking.membership_id);
  }
}

/** A pay-at-studio drop-in is owed once the client holds a spot. */
function recordDropInDue(db, booking, inst) {
  if (booking.paid_with !== 'drop_in_manual' || !(inst.drop_in_price_cents > 0)) return null;
  return db.prepare(
    `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, booking_id)
     VALUES (?, ?, ?, 'other', ?, 'drop_in', 'pending', ?)`
  ).run(booking.client_id, inst.drop_in_price_cents, getSetting(db, 'currency', 'HKD'),
    `Drop-in: ${inst.class_name} ${inst.starts_at}`, booking.id).lastInsertRowid;
}

function dropDropInDue(db, bookingId) {
  db.prepare("DELETE FROM payments WHERE booking_id = ? AND status = 'pending'").run(bookingId);
}

function loadInstance(db, instanceId) {
  const inst = db.prepare(
    `SELECT ci.*, ct.credits_required, ct.name AS class_name, ct.drop_in_price_cents,
            l.name AS location_name, l.address AS location_address
     FROM class_instances ci
     JOIN class_types ct ON ct.id = ci.class_type_id
     LEFT JOIN locations l ON l.id = ci.location_id
     WHERE ci.id = ?`
  ).get(instanceId);
  if (!inst) throw new BookingError('not_found', 'Class not found');
  return inst;
}

/**
 * Book a client into a class instance.
 * options: { paidWith } to force ('drop_in_online'|'drop_in_manual'|'comp'),
 *          { now } ISO override for tests, { allowPast } for admin walk-ins,
 *          { recordDue } to record a pending payment for a pay-at-studio drop-in.
 * Returns the booking row plus { waitlisted: bool, paymentId }.
 */
export function book(db, clientId, instanceId, options = {}) {
  const nowIso = options.now || utcNow();
  return db.transaction(() => {
    const inst = loadInstance(db, instanceId);
    if (inst.status !== 'scheduled') throw new BookingError('class_cancelled', 'Class is cancelled');
    if (!options.allowPast && Date.parse(inst.starts_at) <= Date.parse(nowIso)) {
      throw new BookingError('in_past', 'Class has already started');
    }
    const dup = db.prepare(
      "SELECT id FROM bookings WHERE class_instance_id = ? AND client_id = ? AND status != 'cancelled'"
    ).get(instanceId, clientId);
    if (dup) throw new BookingError('already_booked', 'Client already has a booking for this class');

    const creditsNeeded = inst.credits_required ?? 1;
    let resolution;
    if (options.paidWith && options.paidWith !== 'auto') {
      resolution = { paidWith: options.paidWith };
    } else {
      resolution = resolvePayment(db, clientId, inst, { now: nowIso });
      if (resolution.paidWith === 'drop_in') {
        resolution.paidWith = options.dropInMode === 'online' ? 'drop_in_online' : 'drop_in_manual';
      }
    }

    const spotMap = inst.spot_layout_id ? getInstanceSpotMap(db, instanceId) : null;
    const activeSpots = spotMap ? spotMap.cells.filter((c) => c.active) : null;
    const effectiveCapacity = activeSpots ? Math.min(inst.capacity, activeSpots.length) : inst.capacity;
    const full = bookedCount(db, instanceId) >= effectiveCapacity;
    const status = full ? 'waitlist' : 'booked';
    let spotLabel = null;
    if (status === 'booked' && inst.spot_layout_id) {
      const hasExplicitSpot = options.spotLabel !== undefined && options.spotLabel !== null && options.spotLabel !== '';
      if (hasExplicitSpot) {
        const requested = String(options.spotLabel).trim();
        const cell = spotMap && spotMap.cells.find((c) => c.active && c.label === requested);
        if (!cell) {
          throw new BookingError('invalid_spot', 'Selected spot is not valid for this class');
        }
        if (cell.taken) {
          throw new BookingError('spot_taken', 'That spot was just taken. Please pick another.');
        }
        spotLabel = cell.label;
      } else {
        spotLabel = spotMap ? (spotMap.availableLabels[0] ?? null) : firstAvailableSpot(db, instanceId);
        if (!spotLabel) {
          throw new BookingError('spot_taken', 'That spot was just taken. Please pick another.');
        }
      }
    }

    // Credits are deducted at booking time for confirmed spots only; waitlisted
    // bookings deduct when promoted (spec is silent — pragmatic choice).
    if (status === 'booked') deduct(db, resolution, creditsNeeded);

    let info;
    try {
      info = db.prepare(
        `INSERT INTO bookings (class_instance_id, client_id, status, paid_with, pass_id, membership_id, spot_label, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(instanceId, clientId, status, resolution.paidWith,
        status === 'booked' ? resolution.passId ?? null : null,
        status === 'booked' ? resolution.membershipId ?? null : null,
        spotLabel,
        nowIso);
    } catch (err) {
      if (err && err.code === 'SQLITE_CONSTRAINT_UNIQUE' && /spot_label|uq_booking_instance_spot/i.test(err.message)) {
        throw new BookingError('spot_taken', 'That spot was just taken. Please pick another.');
      }
      throw err;
    }
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(info.lastInsertRowid);
    const paymentId = options.recordDue && !full ? recordDropInDue(db, booking, inst) : null;
    return { booking, waitlisted: full, instance: inst, paymentId };
  })();
}

/** Promote the first FIFO waitlisted booking of an instance. Internal + reused by cancelBooking. */
function promoteNext(db, inst, nowIso) {
  const next = db.prepare(
    "SELECT * FROM bookings WHERE class_instance_id = ? AND status = 'waitlist' ORDER BY created_at, id LIMIT 1"
  ).get(inst.id);
  if (!next) return null;
  let spotLabel = null;
  if (inst.spot_layout_id) {
    spotLabel = firstAvailableSpot(db, inst.id);
    if (!spotLabel) return null;
  }
  const creditsNeeded = inst.credits_required ?? 1;
  // Re-resolve payment at promotion time (their pass may have expired meanwhile).
  let resolution = resolvePayment(db, next.client_id, inst, { now: nowIso });
  if (resolution.paidWith === 'drop_in') resolution.paidWith = 'drop_in_manual';
  deduct(db, resolution, creditsNeeded);
  db.prepare(
    'UPDATE bookings SET status = ?, paid_with = ?, pass_id = ?, membership_id = ?, spot_label = ? WHERE id = ?'
  ).run('booked', resolution.paidWith, resolution.passId ?? null, resolution.membershipId ?? null, spotLabel, next.id);
  const promoted = db.prepare('SELECT * FROM bookings WHERE id = ?').get(next.id);
  recordDropInDue(db, promoted, inst);
  return promoted;
}

/**
 * Cancel a booking. Within the cancellation window → credit refunded; late →
 * per policy (default forfeit). Auto-promotes the first waitlisted booking
 * while the class has yet to start. { allowPast } lets staff tidy a roster
 * after the fact.
 * Returns { booking, refunded, late, promoted } (promoted = booking row or null).
 */
export function cancelBooking(db, bookingId, options = {}) {
  const nowIso = options.now || utcNow();
  return db.transaction(() => {
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(bookingId);
    if (!booking) throw new BookingError('not_found', 'Booking not found');
    if (!['booked', 'waitlist'].includes(booking.status)) {
      throw new BookingError('not_cancellable', `Cannot cancel a ${booking.status} booking`);
    }
    const inst = loadInstance(db, booking.class_instance_id);
    const started = Date.parse(inst.starts_at) <= Date.parse(nowIso);
    if (started && !options.allowPast) throw new BookingError('in_past', 'Class has already started');
    const windowHours = Number(getSetting(db, 'cancellation_window_hours', '12'));
    const policy = getSetting(db, 'late_cancel_policy', 'forfeit');
    const hoursToStart = hoursBetween(nowIso, inst.starts_at);
    const late = hoursToStart < windowHours;
    const wasBooked = booking.status === 'booked';
    const creditsNeeded = inst.credits_required ?? 1;

    const excused = !late || policy === 'refund' || options.forceRefund;
    let refunded = false;
    if (wasBooked && excused) {
      refund(db, booking, creditsNeeded);
      refunded = booking.paid_with === 'pack' || booking.paid_with === 'membership';
    }
    // A forfeited late cancel still owes its drop-in, as it would lose a credit.
    if (excused) dropDropInDue(db, bookingId);
    db.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = ? WHERE id = ?")
      .run(nowIso, bookingId);

    let feeId = null;
    if (wasBooked && late && !options.forceRefund) {
      feeId = assessFee(db, {
        clientId: booking.client_id,
        bookingId: booking.id,
        kind: 'late_cancel',
        nowIso,
      });
    }

    // A freed confirmed spot promotes the first waitlisted booking, but not
    // into a class that's already running: they'd be charged for missing it.
    let promoted = null;
    if (wasBooked && !started && bookedCount(db, inst.id) < inst.capacity) {
      promoted = promoteNext(db, inst, nowIso);
    }
    return {
      booking: { ...booking, status: 'cancelled', cancelled_at: nowIso },
      refunded,
      late,
      promoted,
      instance: inst,
      feeId,
    };
  })();
}

/**
 * Staff edit of a single class. Extra capacity before the class starts is
 * filled from the waitlist, first come first served. Lowering it below the
 * booked count cancels nobody. Returns { instance, promoted } (promoted = rows).
 */
export function updateInstance(db, instanceId, changes, options = {}) {
  const nowIso = options.now || utcNow();
  return db.transaction(() => {
    const inst = { ...loadInstance(db, instanceId), ...changes };
    if (!Number.isInteger(inst.capacity) || inst.capacity < 1) {
      throw new BookingError('bad_capacity', 'Capacity must be a whole number, at least 1');
    }
    db.prepare('UPDATE class_instances SET capacity = ?, instructor_id = ?, notes = ? WHERE id = ?')
      .run(inst.capacity, inst.instructor_id, inst.notes, instanceId);
    const promoted = [];
    if (inst.status === 'scheduled' && Date.parse(inst.starts_at) > Date.parse(nowIso)) {
      while (bookedCount(db, instanceId) < inst.capacity) {
        const next = promoteNext(db, inst, nowIso);
        if (!next) break;
        promoted.push(next);
      }
    }
    return { instance: inst, promoted };
  })();
}

/** Staff roster actions. */
export function markAttendance(db, bookingId, status) {
  if (!['attended', 'no_show', 'booked'].includes(status)) {
    throw new BookingError('bad_status', 'Invalid attendance status');
  }
  return db.transaction(() => {
    const booking = db.prepare(
      "SELECT * FROM bookings WHERE id = ? AND status IN ('booked','attended','no_show')"
    ).get(bookingId);
    if (!booking) throw new BookingError('not_found', 'Booking not found or not markable');
    db.prepare('UPDATE bookings SET status = ? WHERE id = ?').run(status, bookingId);

    let feeId = null;
    if (status === 'no_show') {
      feeId = assessFee(db, { clientId: booking.client_id, bookingId, kind: 'no_show' });
    } else if (booking.status === 'no_show') {
      waivePendingBookingFee(db, bookingId, 'no_show');
    }
    return { feeId };
  })();
}

/**
 * Cancel a whole class: refund credits of every confirmed booking (always,
 * regardless of window — the studio cancelled), cancel all active bookings,
 * mark the instance cancelled. Returns affected bookings for notification.
 */
export function cancelClass(db, instanceId, options = {}) {
  const nowIso = options.now || utcNow();
  return db.transaction(() => {
    const inst = loadInstance(db, instanceId);
    if (inst.status === 'cancelled') throw new BookingError('already_cancelled', 'Class already cancelled');
    const creditsNeeded = inst.credits_required ?? 1;
    const affected = db.prepare(
      "SELECT * FROM bookings WHERE class_instance_id = ? AND status IN ('booked','waitlist')"
    ).all(instanceId);
    for (const b of affected) {
      if (b.status === 'booked') refund(db, b, creditsNeeded);
      dropDropInDue(db, b.id);
      db.prepare("UPDATE bookings SET status = 'cancelled', cancelled_at = ? WHERE id = ?")
        .run(nowIso, b.id);
    }
    db.prepare("UPDATE class_instances SET status = 'cancelled' WHERE id = ?").run(instanceId);
    return {
      instance: inst,
      affected: affected.map((b) => ({ ...b, cancelled_at: nowIso })),
    };
  })();
}
