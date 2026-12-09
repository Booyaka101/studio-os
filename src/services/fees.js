// Automated late-cancel and no-show fee assessment and resolution.
// Pure DB logic; callers handle HTTP redirects, Stripe Checkout, and notifications.

import { audit, getSetting } from '../db/index.js';

const FEE_SETTING_KEYS = {
  late_cancel: 'late_cancel_fee_cents',
  no_show: 'no_show_fee_cents',
};

const VALID_RESOLVE_STATUSES = new Set(['paid', 'waived']);
const VALID_PAY_METHODS = new Set(['stripe', 'cash', 'fps', 'other']);

/**
 * Assess a late-cancel or no-show fee if the corresponding studio setting > 0.
 * Idempotent per (booking_id, kind) via uq_fee_booking_kind.
 * Returns the newly created feeId, or null if disabled or already assessed.
 */
export function assessFee(db, { clientId, bookingId = null, kind, nowIso, who = 'system' }) {
  const settingKey = FEE_SETTING_KEYS[kind];
  if (!settingKey) throw new Error(`Invalid fee kind: ${kind}`);
  const amountCents = Math.floor(Number(getSetting(db, settingKey, '0')) || 0);
  if (!(amountCents > 0)) return null;

  const currency = getSetting(db, 'currency', 'HKD') || 'HKD';
  const createdAt = nowIso || new Date().toISOString();
  const info = db.prepare(
    `INSERT OR IGNORE INTO fee_charges (client_id, booking_id, kind, amount_cents, currency, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?)`
  ).run(clientId, bookingId ?? null, kind, amountCents, currency, createdAt);

  if (info.changes !== 1) return null;
  const feeId = Number(info.lastInsertRowid);
  audit(db, who, 'fee_assessed', `fee:${feeId} client:${clientId} kind:${kind} amount:${amountCents}`);
  return feeId;
}

/**
 * Waive any pending fee of the given kind for a booking (e.g. when staff undo
 * a no-show mark back to booked or attended). Returns rows updated.
 */
export function waivePendingBookingFee(db, bookingId, kind = 'no_show', who = 'staff') {
  if (!FEE_SETTING_KEYS[kind]) throw new Error(`Invalid fee kind: ${kind}`);
  const nowIso = new Date().toISOString();
  const r = db.prepare(
    "UPDATE fee_charges SET status = 'waived', resolved_at = ? WHERE booking_id = ? AND kind = ? AND status = 'pending'"
  ).run(nowIso, bookingId, kind);
  if (r.changes > 0) {
    audit(db, who, 'fee_waived', `booking:${bookingId} kind:${kind}`);
  }
  return r.changes;
}

/**
 * Resolve a pending fee as 'paid' or 'waived'.
 * Returns true if the pending fee was resolved, false if not found or already resolved.
 */
export function resolveFee(db, feeId, { status, method = '', stripeSessionId = null, who = 'staff' }) {
  if (!VALID_RESOLVE_STATUSES.has(status)) {
    throw new Error(`Invalid fee resolution status: ${status}`);
  }
  const effectiveMethod = status === 'waived' ? '' : (method || 'cash');
  if (status === 'paid' && !VALID_PAY_METHODS.has(effectiveMethod)) {
    throw new Error(`Invalid fee payment method: ${effectiveMethod}`);
  }
  const nowIso = new Date().toISOString();
  const r = db.prepare(
    `UPDATE fee_charges
     SET status = ?, method = ?, stripe_session_id = COALESCE(?, stripe_session_id), resolved_at = ?
     WHERE id = ? AND status = 'pending'`
  ).run(status, effectiveMethod, stripeSessionId || null, nowIso, feeId);
  if (r.changes !== 1) return false;
  audit(db, who, `fee_${status}`, `fee:${feeId}${effectiveMethod ? ` method:${effectiveMethod}` : ''}`);
  return true;
}

/**
 * List pending fees joined with client and class info.
 * Optional clientId filters to a single client.
 */
export function pendingFees(db, { clientId, limit = 50 } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const whereClient = clientId ? 'AND f.client_id = ?' : '';
  const params = clientId ? [clientId, safeLimit] : [safeLimit];
  return db.prepare(
    `SELECT f.*, c.name AS client_name, c.email AS client_email,
            b.class_instance_id, ci.starts_at, ct.name AS class_name
     FROM fee_charges f
     JOIN clients c ON c.id = f.client_id
     LEFT JOIN bookings b ON b.id = f.booking_id
     LEFT JOIN class_instances ci ON ci.id = b.class_instance_id
     LEFT JOIN class_types ct ON ct.id = ci.class_type_id
     WHERE f.status = 'pending' ${whereClient}
     ORDER BY f.created_at DESC, f.id DESC
     LIMIT ?`
  ).all(...params);
}
