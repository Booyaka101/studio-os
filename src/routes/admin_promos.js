import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import { audit } from '../db/index.js';

const SCOPES = new Set(['all', 'pack', 'membership', 'drop_in']);
const TYPES = new Set(['percent', 'fixed']);

function parsePromoInput(body) {
  const code = String(body.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,40}$/.test(code)) {
    return { error: 'Code must be 2-40 characters (letters, numbers, hyphen, underscore).' };
  }
  const discountType = TYPES.has(body.discount_type) ? body.discount_type : 'percent';
  const rawVal = Number(body.discount_value);
  let discountValue;
  if (discountType === 'percent') {
    discountValue = Math.round(rawVal);
    if (!Number.isFinite(rawVal) || discountValue < 1 || discountValue > 100) {
      return { error: 'Percent discount must be a whole number from 1 to 100.' };
    }
  } else {
    discountValue = Math.round(rawVal * 100);
    if (!Number.isFinite(rawVal) || discountValue <= 0) {
      return { error: 'Fixed discount amount must be greater than 0.' };
    }
  }
  const appliesTo = SCOPES.has(body.applies_to) ? body.applies_to : 'all';
  let maxUses = null;
  if (String(body.max_uses || '').trim() !== '') {
    maxUses = Math.floor(Number(body.max_uses));
    if (!Number.isInteger(maxUses) || maxUses < 1) {
      return { error: 'Max uses must be a whole number of at least 1, or left blank.' };
    }
  }
  const rawExp = String(body.expires_on || '').trim();
  if (rawExp && !/^\d{4}-\d{2}-\d{2}$/.test(rawExp)) {
    return { error: 'Expiry date must be YYYY-MM-DD, or left blank.' };
  }
  return {
    value: {
      code,
      discountType,
      discountValue,
      appliesTo,
      maxUses,
      expiresOn: rawExp || null,
    },
  };
}

export default function adminPromoRoutes({ db }) {
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  r.get('/', (req, res) => {
    const promos = db.prepare(
      'SELECT * FROM promo_codes ORDER BY active DESC, created_at DESC, id DESC'
    ).all();
    res.render('admin/promos', { title: 'Promo codes', promos });
  });

  r.post('/', (req, res) => {
    const parsed = parsePromoInput(req.body);
    if (parsed.error) {
      req.session.flash = parsed.error;
      return res.redirect('/admin/promos');
    }
    const { code, discountType, discountValue, appliesTo, maxUses, expiresOn } = parsed.value;
    try {
      db.prepare(
        `INSERT INTO promo_codes (code, discount_type, discount_value, applies_to, max_uses, expires_on)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(code, discountType, discountValue, appliesTo, maxUses, expiresOn);
      audit(db, who(req), 'promo_create', code);
      req.session.flash = `Promo code ${code} created.`;
    } catch (err) {
      req.session.flash = err.message.includes('UNIQUE')
        ? 'A promo code with that code already exists.'
        : err.message;
    }
    res.redirect('/admin/promos');
  });

  r.post('/:id', (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(id);
    if (!existing) {
      req.session.flash = 'Promo code not found.';
      return res.redirect('/admin/promos');
    }
    if (req.body.action === 'toggle') {
      db.prepare('UPDATE promo_codes SET active = 1 - active WHERE id = ?').run(id);
      audit(db, who(req), 'promo_toggle', `promo:${id}`);
      req.session.flash = existing.active ? `Promo ${existing.code} deactivated.` : `Promo ${existing.code} reactivated.`;
      return res.redirect('/admin/promos');
    }
    if (req.body.action === 'delete') {
      const used = db.prepare('SELECT 1 FROM payments WHERE promo_code_id = ? LIMIT 1').get(id);
      if (used) {
        req.session.flash = 'This promo code has been used on payments and cannot be deleted; deactivate it instead.';
      } else {
        db.prepare('DELETE FROM promo_codes WHERE id = ?').run(id);
        audit(db, who(req), 'promo_delete', existing.code);
        req.session.flash = `Promo ${existing.code} deleted.`;
      }
      return res.redirect('/admin/promos');
    }

    const parsed = parsePromoInput(req.body);
    if (parsed.error) {
      req.session.flash = parsed.error;
      return res.redirect('/admin/promos');
    }
    const { code, discountType, discountValue, appliesTo, maxUses, expiresOn } = parsed.value;
    try {
      db.prepare(
        `UPDATE promo_codes
         SET code = ?, discount_type = ?, discount_value = ?, applies_to = ?, max_uses = ?, expires_on = ?
         WHERE id = ?`
      ).run(code, discountType, discountValue, appliesTo, maxUses, expiresOn, id);
      audit(db, who(req), 'promo_update', `promo:${id}`);
      req.session.flash = `Promo code ${code} updated.`;
    } catch (err) {
      req.session.flash = err.message.includes('UNIQUE')
        ? 'Another promo code already uses that code.'
        : err.message;
    }
    res.redirect('/admin/promos');
  });

  return r;
}
