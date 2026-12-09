import crypto from 'node:crypto';
import { getSetting, audit } from '../db/index.js';

const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_TAGS = 10;
const MAX_TAG_LEN = 30;

/**
 * Parse a comma-separated tag string (or array) into at most 10 unique,
 * trimmed tags of up to 30 characters each.
 */
export function parseTags(str) {
  if (!str) return [];
  const parts = Array.isArray(str) ? str : String(str).split(',');
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const tag = String(part ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, MAX_TAG_LEN).trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/** Normalize raw tag input into a clean comma-separated string. */
export function normalizeTags(raw) {
  return parseTags(raw).join(', ');
}

function generateReferralCode() {
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += REF_ALPHABET[crypto.randomInt(0, REF_ALPHABET.length)];
  }
  return `REF-${suffix}`;
}

/**
 * Return the client's existing referral code, or generate and persist a unique
 * REF-XXXXXX code using Node's crypto module.
 */
export function ensureReferralCode(db, clientId) {
  const client = db.prepare('SELECT id, referral_code FROM clients WHERE id = ?').get(clientId);
  if (!client) return null;
  if (client.referral_code) return client.referral_code;

  for (let attempt = 0; attempt < 16; attempt++) {
    const code = generateReferralCode();
    try {
      const r = db.prepare(
        'UPDATE clients SET referral_code = ? WHERE id = ? AND referral_code IS NULL'
      ).run(code, client.id);
      if (r.changes === 1) return code;
      const fresh = db.prepare('SELECT referral_code FROM clients WHERE id = ?').get(client.id);
      if (fresh && fresh.referral_code) return fresh.referral_code;
    } catch (err) {
      if (!err || err.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw err;
    }
  }
  throw new Error('Could not generate unique referral code');
}

/**
 * Link a newly referred client to the owner of referralCode and record a
 * pending referral row. Rejects self-referrals and is idempotent if the client
 * already has a referrer.
 */
export function applyReferral(db, referralCode, referredClientId) {
  const code = String(referralCode || '').trim().toUpperCase();
  if (!code) return { applied: false, reason: 'missing_code' };

  return db.transaction(() => {
    const referred = db.prepare(
      'SELECT id, referred_by_client_id FROM clients WHERE id = ?'
    ).get(referredClientId);
    if (!referred) return { applied: false, reason: 'client_not_found' };

    const existing = db.prepare(
      'SELECT * FROM referrals WHERE referred_client_id = ?'
    ).get(referred.id);
    if (referred.referred_by_client_id || existing) {
      return { applied: false, reason: 'already_referred', referral: existing || null };
    }

    const referrer = db.prepare(
      'SELECT id FROM clients WHERE UPPER(referral_code) = ?'
    ).get(code);
    if (!referrer) return { applied: false, reason: 'invalid_code' };
    if (referrer.id === referred.id) return { applied: false, reason: 'self_referral' };

    const configured = Math.max(0, Math.floor(Number(getSetting(db, 'referral_reward_credits', '1')) || 0));
    const rewardCredits = configured > 0 ? configured : 1;

    db.prepare(
      'UPDATE clients SET referred_by_client_id = ? WHERE id = ? AND referred_by_client_id IS NULL'
    ).run(referrer.id, referred.id);

    const info = db.prepare(
      `INSERT INTO referrals (referrer_client_id, referred_client_id, reward_credits, status)
       VALUES (?, ?, ?, 'pending')`
    ).run(referrer.id, referred.id, rewardCredits);

    return {
      applied: true,
      referralId: info.lastInsertRowid,
      referrerClientId: referrer.id,
      referredClientId: referred.id,
      rewardCredits,
    };
  })();
}

/**
 * Atomically reward a referrer with a "Referral bonus" pass when the referred
 * client completes their first qualifying action and referral rewards are enabled.
 */
export function rewardReferralIfEligible(db, referredClientId) {
  return db.transaction(() => {
    const settingCredits = Math.max(0, Math.floor(Number(getSetting(db, 'referral_reward_credits', '1')) || 0));
    if (settingCredits <= 0) return { rewarded: false, reason: 'disabled' };

    const ref = db.prepare(
      "SELECT * FROM referrals WHERE referred_client_id = ? AND status = 'pending'"
    ).get(referredClientId);
    if (!ref) return { rewarded: false, reason: 'no_pending_referral' };

    const credits = ref.reward_credits > 0 ? ref.reward_credits : settingCredits;
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const upd = db.prepare(
      "UPDATE referrals SET status = 'rewarded', reward_credits = ?, rewarded_at = ? WHERE id = ? AND status = 'pending'"
    ).run(credits, nowIso, ref.id);
    if (upd.changes !== 1) return { rewarded: false, reason: 'already_rewarded' };

    const passInfo = db.prepare(
      `INSERT INTO passes (client_id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source)
       VALUES (?, 'Referral bonus', ?, ?, NULL, 0, 'manual')`
    ).run(ref.referrer_client_id, credits, credits);

    audit(
      db,
      'system',
      'referral_rewarded',
      `referral:${ref.id} referrer:${ref.referrer_client_id} referred:${referredClientId} credits:${credits}`
    );

    return {
      rewarded: true,
      referralId: ref.id,
      referrerClientId: ref.referrer_client_id,
      referredClientId,
      credits,
      passId: passInfo.lastInsertRowid,
    };
  })();
}

/**
 * Build a GDPR-safe JSON export of a single client's personal data, containing
 * no secrets and no other clients' records or PII.
 */
export function exportClientData(db, clientId) {
  const id = Number(clientId);
  if (!Number.isInteger(id) || id <= 0) return null;

  const client = db.prepare(
    `SELECT id, name, email, phone, notes, tags, waiver_signed_at, source,
            email_reminders, referral_code, created_at
     FROM clients WHERE id = ?`
  ).get(id);
  if (!client) return null;

  const passes = db.prepare(
    `SELECT id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source, created_at
     FROM passes WHERE client_id = ? ORDER BY created_at DESC, id DESC`
  ).all(client.id);

  const memberships = db.prepare(
    `SELECT id, plan_id, plan_name, status, started_on, renews_on, unlimited,
            credits_per_month, credits_used_this_cycle, cycle_started_on
     FROM memberships WHERE client_id = ? ORDER BY id DESC`
  ).all(client.id);

  const bookings = db.prepare(
    `SELECT b.id, b.class_instance_id, b.status, b.paid_with, b.pass_id, b.membership_id,
            b.spot_label, b.created_at, b.cancelled_at, ci.starts_at, ct.name AS class_name
     FROM bookings b
     JOIN class_instances ci ON ci.id = b.class_instance_id
     JOIN class_types ct ON ct.id = ci.class_type_id
     WHERE b.client_id = ?
     ORDER BY ci.starts_at DESC, b.id DESC`
  ).all(client.id);

  const payments = db.prepare(
    `SELECT id, amount_cents, currency, method, reference, what, status, discount_cents, created_at
     FROM payments WHERE client_id = ? ORDER BY created_at DESC, id DESC`
  ).all(client.id);

  const referrals = db.prepare(
    `SELECT id,
            CASE WHEN referrer_client_id = ? THEN 'referrer' ELSE 'referred' END AS role,
            reward_credits, status, created_at, rewarded_at
     FROM referrals
     WHERE referrer_client_id = ? OR referred_client_id = ?
     ORDER BY id DESC`
  ).all(client.id, client.id, client.id);

  return {
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    client,
    passes,
    memberships,
    bookings,
    payments,
    referrals,
  };
}
