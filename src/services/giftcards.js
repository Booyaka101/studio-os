// Digital gift card generation, creation, validation, activation, and atomic redemption.
import crypto from 'node:crypto';
import { getSetting } from '../db/index.js';
import { localDateStr } from '../lib/time.js';
import { withBrandedHtml } from '../lib/branding.js';
import { emails } from './mailer.js';

const GIFT_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const VALID_STATUSES = new Set(['active', 'redeemed', 'void', 'pending']);

function randomCodeGroup(length = 4) {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += GIFT_CODE_ALPHABET[crypto.randomInt(0, GIFT_CODE_ALPHABET.length)];
  }
  return out;
}

/**
 * Generate a cryptographic gift card code in GC-XXXX-XXXX-XXXX format using
 * an unambiguous uppercase alphanumeric alphabet (excluding 0/O and 1/I).
 */
export function generateGiftCode() {
  return `GC-${randomCodeGroup(4)}-${randomCodeGroup(4)}-${randomCodeGroup(4)}`;
}

/** Format an integer cents amount in the given ISO currency code. */
export function formatGiftCardAmount(cents, currency = 'HKD') {
  return new Intl.NumberFormat('en', {
    style: 'currency',
    currency: (currency || 'HKD').toUpperCase(),
    minimumFractionDigits: 0,
  }).format((cents || 0) / 100);
}

/**
 * Create a new digital gift card with a unique generated code.
 */
export function createGiftCard(db, {
  initialCents,
  currency,
  purchaserEmail = '',
  recipientName = '',
  recipientEmail = '',
  message = '',
  status = 'active',
  expiresOn = null,
} = {}) {
  const amount = Math.round(Number(initialCents));
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('Gift card amount must be a positive integer in cents.');
  }
  if (!VALID_STATUSES.has(status)) {
    throw new Error(`Invalid gift card status: ${status}`);
  }
  const curr = String(currency || getSetting(db, 'currency', 'HKD') || 'HKD').trim().toUpperCase();
  const pEmail = String(purchaserEmail || '').trim().toLowerCase();
  const rName = String(recipientName || '').trim().slice(0, 120);
  const rEmail = String(recipientEmail || '').trim().toLowerCase();
  const msg = String(message || '').trim().slice(0, 500);
  const exp = expiresOn ? String(expiresOn).trim() : null;

  const insert = db.prepare(
    `INSERT INTO gift_cards
       (code, initial_cents, balance_cents, currency, purchaser_email, recipient_name, recipient_email, message, status, expires_on)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateGiftCode();
    try {
      const info = insert.run(code, amount, amount, curr, pEmail, rName, rEmail, msg, status, exp);
      return db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(info.lastInsertRowid);
    } catch (err) {
      if (!String(err.message).includes('UNIQUE') || attempt === 4) throw err;
    }
  }
  throw new Error('Could not generate a unique gift card code.');
}

/**
 * Validate a gift card code against status, balance, and studio-local expiry date.
 * Returns { valid, card?, appliedCents, remainingDueCents, error? }.
 */
export function validateGiftCard(db, rawCode, amountCents, { tz, nowIso } = {}) {
  const due = Math.max(0, Math.round(Number(amountCents) || 0));
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) {
    return { valid: false, appliedCents: 0, remainingDueCents: due, error: 'Please enter a gift card code.' };
  }

  const card = db.prepare('SELECT * FROM gift_cards WHERE code = ?').get(code);
  if (!card) {
    return { valid: false, appliedCents: 0, remainingDueCents: due, error: 'Gift card not found.' };
  }
  if (card.status === 'pending') {
    return { valid: false, card, appliedCents: 0, remainingDueCents: due, error: 'This gift card is awaiting payment confirmation.' };
  }
  if (card.status === 'void') {
    return { valid: false, card, appliedCents: 0, remainingDueCents: due, error: 'This gift card has been voided.' };
  }
  if (card.status === 'redeemed' || card.balance_cents <= 0) {
    return { valid: false, card, appliedCents: 0, remainingDueCents: due, error: 'This gift card has no remaining balance.' };
  }
  if (card.status !== 'active') {
    return { valid: false, card, appliedCents: 0, remainingDueCents: due, error: 'This gift card is not active.' };
  }

  const studioTz = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const todayLocal = localDateStr(studioTz, nowIso || new Date());
  if (card.expires_on && card.expires_on < todayLocal) {
    return { valid: false, card, appliedCents: 0, remainingDueCents: due, error: 'This gift card has expired.' };
  }

  const appliedCents = Math.min(card.balance_cents, due);
  const remainingDueCents = Math.max(0, due - appliedCents);
  return { valid: true, card, appliedCents, remainingDueCents };
}

/**
 * Atomically deduct amountCents from an active gift card and record the redemption.
 * Sets status to 'redeemed' when balance reaches 0.
 */
export function redeemGiftCard(db, cardId, { clientId = null, amountCents, reference = '' } = {}) {
  const amount = Math.round(Number(amountCents) || 0);
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error('Redemption amount must be a positive integer in cents.');
  }

  return db.transaction(() => {
    const r = db.prepare(
      `UPDATE gift_cards
       SET balance_cents = balance_cents - ?,
           status = CASE WHEN balance_cents - ? = 0 THEN 'redeemed' ELSE 'active' END
       WHERE id = ? AND status = 'active' AND balance_cents >= ?`
    ).run(amount, amount, cardId, amount);

    if (r.changes !== 1) {
      const err = new Error('Gift card cannot be redeemed (inactive or insufficient balance).');
      err.code = 'gift_card_unavailable';
      throw err;
    }

    const info = db.prepare(
      `INSERT INTO gift_card_redemptions (gift_card_id, client_id, reference, amount_cents)
       VALUES (?, ?, ?, ?)`
    ).run(cardId, clientId || null, String(reference || '').slice(0, 200), amount);

    return {
      card: db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(cardId),
      redemption: db.prepare('SELECT * FROM gift_card_redemptions WHERE id = ?').get(info.lastInsertRowid),
    };
  })();
}

/**
 * Idempotently activate a pending gift card (for Stripe webhook or studio-paid activation).
 */
export function activatePendingGiftCard(db, cardId, stripeSessionId = null) {
  return db.transaction(() => {
    if (stripeSessionId) {
      const bySession = db.prepare('SELECT * FROM gift_cards WHERE stripe_session_id = ?').get(stripeSessionId);
      if (bySession) {
        return { activated: false, alreadyProcessed: true, card: bySession };
      }
    }

    const card = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(cardId);
    if (!card) {
      throw new Error(`Unknown gift card ${cardId}`);
    }
    if (card.status === 'active' || card.status === 'redeemed') {
      return { activated: false, alreadyProcessed: true, card };
    }
    if (card.status !== 'pending') {
      return { activated: false, reason: card.status, card };
    }

    db.prepare(
      `UPDATE gift_cards
       SET status = 'active',
           stripe_session_id = COALESCE(?, stripe_session_id)
       WHERE id = ? AND status = 'pending'`
    ).run(stripeSessionId || null, card.id);

    return {
      activated: true,
      card: db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(card.id),
    };
  })();
}

/**
 * Send the gift card delivery email to the recipient when recipient_email is set
 * and the card is active. Safe fire-and-forget.
 */
export function sendGiftCardRecipientEmail(db, mailer, card, baseUrl) {
  if (!mailer || !card || !card.recipient_email || card.status !== 'active') return false;
  const studio = getSetting(db, 'studio_name', 'the studio') || 'the studio';
  const buyUrl = `${baseUrl}/buy`;
  const amountFormatted = formatGiftCardAmount(card.initial_cents, card.currency);
  const baseTpl = emails.giftCardReceived({
    studio,
    recipientName: card.recipient_name,
    purchaserEmail: card.purchaser_email,
    code: card.code,
    amountFormatted,
    message: card.message,
    buyUrl,
  });
  const tpl = withBrandedHtml(db, baseTpl, { ctaUrl: buyUrl, ctaLabel: 'Browse passes' });
  mailer.send({ to: card.recipient_email, ...tpl });
  return true;
}
