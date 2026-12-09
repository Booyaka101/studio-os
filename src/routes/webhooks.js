import { Router } from 'express';
import { handleStripeEvent } from '../services/stripe.js';
import { sendGiftCardRecipientEmail } from '../services/giftcards.js';

export default function webhookRoutes(services) {
  const { db, stripe, mailer } = services;
  const r = Router();

  r.post('/', async (req, res) => {
    if (!stripe.configured || !stripe.webhookConfigured) {
      return res.status(501).json({ error: 'Stripe not configured' });
    }
    let event;
    try {
      event = await stripe.parseWebhook(req.body, req.headers['stripe-signature']);
    } catch (err) {
      return res.status(400).json({ error: `Signature verification failed: ${err.message}` });
    }
    try {
      const result = handleStripeEvent(db, event);
      if (result.fulfilled && result.kind === 'gift_card' && result.cardId && mailer) {
        const card = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(result.cardId);
        if (card) sendGiftCardRecipientEmail(db, mailer, card, services.baseUrl(req));
      }
      return res.json({ received: true, ...result });
    } catch (err) {
      console.error('[webhook] fulfillment failed:', err.message);
      // 500 so Stripe retries
      return res.status(500).json({ error: err.message });
    }
  });

  return r;
}
