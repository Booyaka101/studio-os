// Commerce helpers: intro-offer eligibility, promo validation, and atomic redemption.
import { getSetting } from '../db/index.js';
import { localDateStr } from '../lib/time.js';

/**
 * Return true iff no client with this email has any rows in passes, memberships,
 * or paid payments.
 */
export function isEligibleForIntro(db, email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) return false;
  const client = db.prepare('SELECT id FROM clients WHERE email = ?').get(clean);
  if (!client) return true;

  if (db.prepare('SELECT 1 FROM passes WHERE client_id = ? LIMIT 1').get(client.id)) return false;
  if (db.prepare('SELECT 1 FROM memberships WHERE client_id = ? LIMIT 1').get(client.id)) return false;
  if (db.prepare("SELECT 1 FROM payments WHERE client_id = ? AND status = 'paid' LIMIT 1").get(client.id)) {
    return false;
  }
  return true;
}

/**
 * Validate a promo code against scope, active flag, expiry date, and usage cap.
 * Returns { valid, promo?, discountCents, finalCents, error? }.
 */
export function validatePromo(db, rawCode, kind, baseAmountCents, { tz, nowIso } = {}) {
  const base = Math.max(0, Math.round(Number(baseAmountCents) || 0));
  const code = String(rawCode || '').trim();
  if (!code) {
    return { valid: false, discountCents: 0, finalCents: base, error: 'Please enter a promo code.' };
  }

  const promo = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code);
  if (!promo) {
    return { valid: false, discountCents: 0, finalCents: base, error: 'Promo code not found.' };
  }
  if (!promo.active) {
    return { valid: false, promo, discountCents: 0, finalCents: base, error: 'This promo code is inactive.' };
  }

  const studioTz = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const todayLocal = localDateStr(studioTz, nowIso || new Date());
  if (promo.expires_on && promo.expires_on < todayLocal) {
    return { valid: false, promo, discountCents: 0, finalCents: base, error: 'This promo code has expired.' };
  }
  if (promo.max_uses !== null && promo.uses_count >= promo.max_uses) {
    return {
      valid: false,
      promo,
      discountCents: 0,
      finalCents: base,
      error: 'This promo code has reached its maximum number of uses.',
    };
  }
  if (promo.applies_to !== 'all' && promo.applies_to !== kind) {
    return {
      valid: false,
      promo,
      discountCents: 0,
      finalCents: base,
      error: 'This promo code does not apply to this purchase.',
    };
  }

  let discountCents = 0;
  if (promo.discount_type === 'percent') {
    const pct = Math.min(100, Math.max(1, Number(promo.discount_value) || 0));
    discountCents = Math.round((base * pct) / 100);
  } else {
    discountCents = Math.min(base, Math.max(0, Number(promo.discount_value) || 0));
  }
  const finalCents = Math.max(0, base - discountCents);

  return { valid: true, promo, discountCents, finalCents };
}

/**
 * Atomically increment uses_count if under max_uses. Returns true iff updated.
 */
export function redeemPromo(db, promoId) {
  if (!promoId) return false;
  const r = db.prepare(
    'UPDATE promo_codes SET uses_count = uses_count + 1 WHERE id = ? AND (max_uses IS NULL OR uses_count < max_uses)'
  ).run(promoId);
  return r.changes === 1;
}
