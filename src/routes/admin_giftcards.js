import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import { audit, getSetting } from '../db/index.js';
import { isEmail } from '../lib/email.js';
import { activatePendingGiftCard, createGiftCard, sendGiftCardRecipientEmail } from '../services/giftcards.js';

export default function adminGiftCardRoutes(services) {
  const { db, mailer } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  r.get('/', (req, res) => {
    const cards = db.prepare(
      'SELECT * FROM gift_cards ORDER BY created_at DESC, id DESC'
    ).all();
    const redemptions = db.prepare(
      `SELECT r.*, c.name AS client_name, c.email AS client_email
       FROM gift_card_redemptions r
       LEFT JOIN clients c ON c.id = r.client_id
       ORDER BY r.created_at DESC, r.id DESC`
    ).all();
    const byCard = new Map();
    for (const red of redemptions) {
      if (!byCard.has(red.gift_card_id)) byCard.set(red.gift_card_id, []);
      byCard.get(red.gift_card_id).push(red);
    }
    let activeCount = 0;
    let outstandingCents = 0;
    const enriched = cards.map((card) => {
      if (card.status === 'active') {
        activeCount++;
        outstandingCents += card.balance_cents;
      }
      return { ...card, redemptions: byCard.get(card.id) || [] };
    });
    res.render('admin/gift_cards', {
      title: 'Gift cards',
      cards: enriched,
      activeCount,
      outstandingCents,
    });
  });

  r.post('/', (req, res) => {
    const b = req.body || {};
    const parsedAmt = Number(b.amount);
    const initialCents = Math.round(parsedAmt * 100);
    if (!Number.isFinite(parsedAmt) || initialCents < 100 || initialCents > 10000000) {
      req.session.flash = 'Amount must be at least 1.00.';
      return res.redirect('/admin/gift-cards');
    }
    const purchaserEmail = String(b.purchaser_email || '').trim().toLowerCase();
    if (purchaserEmail && !isEmail(purchaserEmail)) {
      req.session.flash = 'Purchaser email is invalid.';
      return res.redirect('/admin/gift-cards');
    }
    const recipientEmail = String(b.recipient_email || '').trim().toLowerCase();
    if (recipientEmail && !isEmail(recipientEmail)) {
      req.session.flash = 'Recipient email is invalid.';
      return res.redirect('/admin/gift-cards');
    }
    const expiresOn = String(b.expires_on || '').trim();
    if (expiresOn && !/^\d{4}-\d{2}-\d{2}$/.test(expiresOn)) {
      req.session.flash = 'Expiry date must be YYYY-MM-DD, or left blank.';
      return res.redirect('/admin/gift-cards');
    }

    const card = createGiftCard(db, {
      initialCents,
      currency: getSetting(db, 'currency', 'HKD'),
      purchaserEmail,
      recipientName: b.recipient_name,
      recipientEmail,
      message: b.message,
      status: 'active',
      expiresOn: expiresOn || null,
    });
    audit(db, who(req), 'gift_card_issue', `gift_card:${card.id} code:${card.code}`);
    sendGiftCardRecipientEmail(db, mailer, card, services.baseUrl(req));
    req.session.flash = `Gift card ${card.code} issued${card.recipient_email ? ` and emailed to ${card.recipient_email}` : ''}.`;
    res.redirect('/admin/gift-cards');
  });

  r.post('/:id/activate', (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(id);
    if (!existing) {
      req.session.flash = 'Gift card not found.';
      return res.redirect('/admin/gift-cards');
    }
    const result = activatePendingGiftCard(db, id);
    if (result.activated) {
      audit(db, who(req), 'gift_card_activate', `gift_card:${id} code:${result.card.code}`);
      sendGiftCardRecipientEmail(db, mailer, result.card, services.baseUrl(req));
      req.session.flash = `Gift card ${result.card.code} activated.`;
    } else {
      req.session.flash = `Gift card ${result.card.code} could not be activated (status: ${result.card.status}).`;
    }
    res.redirect('/admin/gift-cards');
  });

  r.post('/:id/void', (req, res) => {
    const id = Number(req.params.id);
    const existing = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(id);
    if (!existing) {
      req.session.flash = 'Gift card not found.';
      return res.redirect('/admin/gift-cards');
    }
    if (existing.status === 'void') {
      req.session.flash = `Gift card ${existing.code} is already void.`;
      return res.redirect('/admin/gift-cards');
    }
    if (existing.status === 'redeemed') {
      req.session.flash = `Gift card ${existing.code} is already fully redeemed.`;
      return res.redirect('/admin/gift-cards');
    }
    db.prepare("UPDATE gift_cards SET status = 'void' WHERE id = ? AND status IN ('active', 'pending')").run(id);
    audit(db, who(req), 'gift_card_void', `gift_card:${id} code:${existing.code}`);
    req.session.flash = `Gift card ${existing.code} voided.`;
    res.redirect('/admin/gift-cards');
  });

  return r;
}
