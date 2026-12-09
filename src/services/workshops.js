// Core workshop registration and roster service.
// Pure DB logic; callers handle HTTP, Stripe redirects, and emails.

import { audit } from '../db/index.js';
import { utcNow } from '../lib/time.js';

export class WorkshopError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const VALID_STATUSES = new Set(['registered', 'waitlist', 'cancelled', 'attended']);
const VALID_PAYMENT_STATUSES = new Set(['paid', 'pending', 'comp']);

const WORKSHOP_SELECT = `
  SELECT w.*, i.name AS instructor_name, l.name AS location_name,
         (SELECT COUNT(*) FROM workshop_registrations wr
          WHERE wr.workshop_id = w.id AND wr.status IN ('registered', 'attended')) AS registered_count,
         (SELECT COUNT(*) FROM workshop_registrations wr
          WHERE wr.workshop_id = w.id AND wr.status = 'waitlist') AS waitlist_count
  FROM workshops w
  LEFT JOIN instructors i ON i.id = w.instructor_id
  LEFT JOIN locations l ON l.id = w.location_id
`;

function normalizeIso(iso) {
  const dt = iso ? new Date(iso) : new Date();
  return dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Fetch a single workshop with instructor name and registration counts. */
export function getWorkshop(db, workshopId) {
  return db.prepare(`${WORKSHOP_SELECT} WHERE w.id = ?`).get(workshopId) || null;
}

/**
 * List workshops with registered_count, waitlist_count, and instructor_name.
 * Defaults to active upcoming workshops ordered soonest-first.
 */
export function listWorkshops(db, { upcomingOnly = true, includeInactive = false, nowIso } = {}) {
  const clauses = [];
  const params = [];
  if (!includeInactive) clauses.push('w.active = 1');
  if (upcomingOnly) {
    clauses.push('w.starts_at >= ?');
    params.push(normalizeIso(nowIso));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`${WORKSHOP_SELECT} ${where} ORDER BY w.starts_at ASC, w.id ASC`).all(...params);
}

/**
 * Register a client for a workshop inside a single transaction.
 * Places into 'registered' when spots remain, or 'waitlist' when full.
 * Free workshops (price_cents = 0) default paymentStatus to 'comp'.
 */
export function registerWorkshop(db, clientId, workshopId, { paymentStatus, nowIso } = {}) {
  const now = normalizeIso(nowIso);
  return db.transaction(() => {
    const workshop = getWorkshop(db, workshopId);
    if (!workshop) throw new WorkshopError('not_found', 'Workshop not found.');
    if (!workshop.active) {
      throw new WorkshopError('inactive', 'This workshop is no longer open for registration.');
    }
    if (Date.parse(workshop.starts_at) <= Date.parse(now)) {
      throw new WorkshopError('in_past', 'This workshop has already started.');
    }

    const dup = db.prepare(
      "SELECT id FROM workshop_registrations WHERE workshop_id = ? AND client_id = ? AND status != 'cancelled'"
    ).get(workshopId, clientId);
    if (dup) {
      throw new WorkshopError('already_registered', 'You are already registered for this workshop.');
    }

    if (paymentStatus !== undefined && paymentStatus !== null && !VALID_PAYMENT_STATUSES.has(paymentStatus)) {
      throw new WorkshopError('invalid_payment_status', 'Invalid payment status.');
    }

    const occupied = db.prepare(
      "SELECT COUNT(*) AS c FROM workshop_registrations WHERE workshop_id = ? AND status IN ('registered', 'attended')"
    ).get(workshopId).c;
    const waitlisted = occupied >= workshop.capacity;
    const status = waitlisted ? 'waitlist' : 'registered';

    let resolvedPaymentStatus;
    if (workshop.price_cents === 0) {
      resolvedPaymentStatus = paymentStatus === 'paid' ? 'paid' : 'comp';
    } else {
      resolvedPaymentStatus = paymentStatus || 'pending';
    }
    const amountCents = resolvedPaymentStatus === 'comp' ? 0 : workshop.price_cents;

    const info = db.prepare(
      `INSERT INTO workshop_registrations (workshop_id, client_id, status, payment_status, amount_cents, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(workshopId, clientId, status, resolvedPaymentStatus, amountCents, now);

    const registration = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(info.lastInsertRowid);
    return {
      registration,
      workshop: getWorkshop(db, workshopId),
      waitlisted,
    };
  })();
}

/**
 * Cancel a workshop registration and FIFO-promote the first waitlisted registrant
 * when a confirmed spot opens up.
 */
export function cancelWorkshopRegistration(db, regId, { nowIso } = {}) {
  const now = normalizeIso(nowIso);
  return db.transaction(() => {
    const reg = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(regId);
    if (!reg) throw new WorkshopError('not_found', 'Registration not found.');
    if (reg.status === 'cancelled') {
      throw new WorkshopError('already_cancelled', 'Registration is already cancelled.');
    }

    const workshop = getWorkshop(db, reg.workshop_id);
    const wasOccupying = reg.status === 'registered' || reg.status === 'attended';

    db.prepare(
      "UPDATE workshop_registrations SET status = 'cancelled', cancelled_at = ? WHERE id = ?"
    ).run(now, regId);

    let promoted = null;
    if (wasOccupying && workshop && Date.parse(workshop.starts_at) > Date.parse(now)) {
      const occupied = db.prepare(
        "SELECT COUNT(*) AS c FROM workshop_registrations WHERE workshop_id = ? AND status IN ('registered', 'attended')"
      ).get(workshop.id).c;
      if (occupied < workshop.capacity) {
        const nextWait = db.prepare(
          `SELECT * FROM workshop_registrations
           WHERE workshop_id = ? AND status = 'waitlist'
           ORDER BY created_at ASC, id ASC LIMIT 1`
        ).get(workshop.id);
        if (nextWait) {
          db.prepare("UPDATE workshop_registrations SET status = 'registered' WHERE id = ?").run(nextWait.id);
          promoted = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(nextWait.id);
        }
      }
    }

    return {
      registration: db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(regId),
      workshop: getWorkshop(db, reg.workshop_id),
      promoted,
    };
  })();
}

/**
 * Update a workshop registration's attendance status and/or payment status.
 * Delegating status='cancelled' through cancelWorkshopRegistration preserves FIFO promotion.
 */
export function markWorkshopRegistration(db, regId, { status, paymentStatus } = {}) {
  return db.transaction(() => {
    const reg = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(regId);
    if (!reg) throw new WorkshopError('not_found', 'Registration not found.');

    if (status !== undefined && status !== null && status !== '' && !VALID_STATUSES.has(status)) {
      throw new WorkshopError('invalid_status', 'Invalid registration status.');
    }
    if (paymentStatus !== undefined && paymentStatus !== null && paymentStatus !== ''
        && !VALID_PAYMENT_STATUSES.has(paymentStatus)) {
      throw new WorkshopError('invalid_payment_status', 'Invalid payment status.');
    }

    let promoted = null;
    if (status === 'cancelled' && reg.status !== 'cancelled') {
      const res = cancelWorkshopRegistration(db, regId, { nowIso: utcNow() });
      promoted = res.promoted;
    } else if (status && status !== reg.status) {
      if (reg.status === 'cancelled') {
        const dup = db.prepare(
          "SELECT id FROM workshop_registrations WHERE workshop_id = ? AND client_id = ? AND status != 'cancelled' AND id != ?"
        ).get(reg.workshop_id, reg.client_id, reg.id);
        if (dup) {
          throw new WorkshopError('already_registered', 'Client already has an active registration for this workshop.');
        }
      }
      const wasOccupying = reg.status === 'registered' || reg.status === 'attended';
      const willOccupy = status === 'registered' || status === 'attended';
      if (!wasOccupying && willOccupy) {
        const workshop = getWorkshop(db, reg.workshop_id);
        const occupied = db.prepare(
          "SELECT COUNT(*) AS c FROM workshop_registrations WHERE workshop_id = ? AND status IN ('registered', 'attended')"
        ).get(reg.workshop_id).c;
        if (workshop && occupied >= workshop.capacity) {
          throw new WorkshopError('full', 'Workshop is at full capacity.');
        }
      }
      db.prepare(
        "UPDATE workshop_registrations SET status = ?, cancelled_at = CASE WHEN ? = 'cancelled' THEN COALESCE(cancelled_at, ?) ELSE NULL END WHERE id = ?"
      ).run(status, status, utcNow(), regId);
    }

    if (paymentStatus && paymentStatus !== reg.payment_status) {
      db.prepare('UPDATE workshop_registrations SET payment_status = ? WHERE id = ?').run(paymentStatus, regId);
    }

    return {
      registration: db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(regId),
      promoted,
    };
  })();
}

/**
 * Fulfill a Stripe Checkout session for a workshop registration.
 * Idempotent on stripe_session_id so replayed webhooks are safe no-ops.
 */
export function fulfillWorkshopCheckout(db, session) {
  if (session.payment_status === 'unpaid') {
    return { fulfilled: false, reason: 'awaiting_payment' };
  }
  return db.transaction(() => {
    const existing = db.prepare('SELECT id FROM workshop_registrations WHERE stripe_session_id = ?').get(session.id);
    if (existing) return { fulfilled: false, reason: 'already_processed' };

    const meta = session.metadata || {};
    const regId = Number(meta.registration_id);
    const reg = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(regId);
    if (!reg) return { fulfilled: false, reason: 'registration_not_found' };
    if (reg.stripe_session_id) return { fulfilled: false, reason: 'already_processed' };

    db.prepare(
      `UPDATE workshop_registrations
       SET payment_status = 'paid',
           stripe_session_id = ?,
           amount_cents = COALESCE(?, amount_cents)
       WHERE id = ?`
    ).run(session.id, session.amount_total ?? null, reg.id);

    audit(db, 'stripe-webhook', 'workshop_paid', `workshop:${reg.workshop_id} reg:${reg.id}`);
    return {
      fulfilled: true,
      kind: 'workshop',
      registrationId: reg.id,
      workshopId: reg.workshop_id,
      clientId: reg.client_id,
    };
  })();
}
