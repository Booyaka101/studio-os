import { Router } from 'express';
import { getSetting, audit } from '../db/index.js';
import { isEmail } from '../lib/email.js';
import { localDateStr, resolveNow } from '../lib/time.js';
import { createGiftCard } from '../services/giftcards.js';

const PRESET_AMOUNTS = [250, 500, 1000, 2000];

export default function giftCardRoutes(services) {
  const { db } = services;
  const r = Router();

  const renderPage = (res, opts = {}, status = 200) => {
    res.status(status).render('public/gift_cards', {
      title: 'Gift cards',
      presets: PRESET_AMOUNTS,
      purchased: false,
      pendingCard: null,
      lookup: null,
      lookupError: null,
      buyError: null,
      form: {},
      ...opts,
    });
  };

  r.get('/', (req, res) => {
    renderPage(res, { purchased: req.query.purchased === '1' });
  });

  r.post('/balance', (req, res) => {
    const rawCode = String(req.body.code || '').trim().toUpperCase();
    if (!rawCode) {
      return renderPage(res, { lookupError: 'Please enter a gift card code.' }, 400);
    }
    const card = db.prepare(
      `SELECT id, code, initial_cents, balance_cents, currency, status, expires_on, created_at
       FROM gift_cards WHERE code = ?`
    ).get(rawCode);
    if (!card) {
      return renderPage(res, {
        lookupError: 'Gift card not found. Please check the code and try again.',
        form: { lookup_code: rawCode },
      });
    }
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const todayLocal = localDateStr(tz, resolveNow(services.now));
    const expired = Boolean(card.expires_on && card.expires_on < todayLocal);
    return renderPage(res, {
      lookup: { card, expired },
      form: { lookup_code: card.code },
    });
  });

  r.post('/buy', async (req, res, next) => {
    const b = req.body || {};
    const rawAmt = (b.amount === 'custom' || !String(b.amount || '').trim())
      ? b.custom_amount
      : b.amount;
    const parsedAmt = Number(rawAmt);
    const initialCents = Math.round(parsedAmt * 100);

    const purchaserEmail = String(b.purchaser_email || '').trim().toLowerCase();
    const recipientName = String(b.recipient_name || '').trim().slice(0, 120);
    const recipientEmail = String(b.recipient_email || '').trim().toLowerCase();
    const message = String(b.message || '').trim().slice(0, 500);
    const form = {
      amount: b.amount,
      custom_amount: b.custom_amount,
      purchaser_email: b.purchaser_email,
      recipient_name: b.recipient_name,
      recipient_email: b.recipient_email,
      message: b.message,
    };

    if (!Number.isFinite(parsedAmt) || initialCents < 100 || initialCents > 10000000) {
      return renderPage(res, {
        buyError: 'Please choose or enter a gift card amount of at least 1.00.',
        form,
      }, 400);
    }
    if (!isEmail(purchaserEmail)) {
      return renderPage(res, {
        buyError: 'A valid purchaser email is required.',
        form,
      }, 400);
    }
    if (recipientEmail && !isEmail(recipientEmail)) {
      return renderPage(res, {
        buyError: 'Please enter a valid recipient email, or leave it blank.',
        form,
      }, 400);
    }

    const currency = getSetting(db, 'currency', 'HKD');
    const card = createGiftCard(db, {
      initialCents,
      currency,
      purchaserEmail,
      recipientName,
      recipientEmail,
      message,
      status: 'pending',
    });
    audit(db, purchaserEmail, 'gift_card_create_pending', `gift_card:${card.id}`);

    if (services.stripe.checkoutReady) {
      try {
        const session = await services.stripe.createGiftCardCheckout({
          card,
          baseUrl: services.baseUrl(req),
          currency,
        });
        return res.redirect(303, session.url);
      } catch (err) {
        return next(err);
      }
    }

    return renderPage(res, { pendingCard: card });
  });

  return r;
}
