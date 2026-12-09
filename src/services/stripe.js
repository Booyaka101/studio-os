// All Stripe interaction lives here. The service is constructed with an
// injectable client so tests never touch the network. When env keys are absent
// the service reports unconfigured and every purchase flow falls back to manual.
import { audit, getSetting } from '../db/index.js';
import { addDays, localDateStr } from '../lib/time.js';
import { redeemPromo } from './commerce.js';
import { fulfillWorkshopCheckout } from './workshops.js';
import { fulfillAppointmentCheckout } from './appointments.js';
import { activatePendingGiftCard, redeemGiftCard } from './giftcards.js';
import { resolveFee } from './fees.js';
import { applyReferral, rewardReferralIfEligible } from './growth.js';

export async function createStripeClient(secretKey) {
  const Stripe = (await import('stripe')).default;
  // Keep the API contract used by stripe 22.6.2; SDK upgrades must not silently
  // change live Checkout/subscription behavior or the webhook schema we expect.
  return new Stripe(secretKey, { apiVersion: '2026-08-26.dahlia' });
}

export function createStripeService({ env = process.env, client } = {}) {
  const secretKey = env.STRIPE_SECRET_KEY || '';
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET || '';
  const publishableKey = env.STRIPE_PUBLISHABLE_KEY || '';
  let stripe = client || null;

  async function getClient() {
    if (!secretKey) throw new Error('Stripe not configured');
    if (!stripe) {
      stripe = await createStripeClient(secretKey);
    }
    return stripe;
  }

  return {
    configured: Boolean(secretKey),
    webhookConfigured: Boolean(webhookSecret),
    // Checkout is only safe to offer when the webhook that fulfils it will be
    // accepted. With a secret key but no webhook secret the client pays at
    // Stripe and /webhooks/stripe answers 501, so no pass is ever created and
    // no payment is recorded — the money lands in Stripe with nothing to show
    // for it. Half-configured falls back to the manual pay-at-studio flow.
    checkoutReady: Boolean(secretKey && webhookSecret),
    publishableKey,

    /** One-time Checkout for a class pack. Returns the session (url etc). */
    async createPackCheckout({
      product, clientEmail, baseUrl, currency,
      finalAmountCents, promoCode, promoCodeId, discountCents = 0,
      giftCardId = null, giftCardAppliedCents = 0, refCode,
    }) {
      const s = await getClient();
      const hasGiftCard = Boolean(giftCardId) && giftCardAppliedCents > 0;
      const hasDiscount = (Number.isFinite(finalAmountCents)
        && (finalAmountCents < product.price_cents || Boolean(promoCodeId)))
        || hasGiftCard;
      const unitAmount = hasDiscount ? finalAmountCents : product.price_cents;
      const tags = [];
      if (promoCode) tags.push(`Promo: ${promoCode}`);
      if (hasGiftCard) tags.push('Gift card applied');
      const itemName = (hasDiscount && tags.length)
        ? `${product.name} (${tags.join(', ')})`
        : product.name;
      const metadata = {
        kind: 'pack',
        pack_product_id: String(product.id),
        client_email: clientEmail,
        promo_code_id: promoCodeId ? String(promoCodeId) : '',
        discount_cents: String(discountCents || 0),
      };
      if (hasGiftCard) {
        metadata.gift_card_id = String(giftCardId);
        metadata.gift_card_applied_cents = String(giftCardAppliedCents);
      }
      if (refCode) {
        metadata.ref_code = String(refCode).trim().toUpperCase();
      }
      return s.checkout.sessions.create({
        mode: 'payment',
        customer_email: clientEmail,
        line_items: (!hasDiscount && product.stripe_price_id)
          ? [{ price: product.stripe_price_id, quantity: 1 }]
          : [{
              price_data: {
                currency: currency.toLowerCase(),
                unit_amount: unitAmount,
                product_data: { name: itemName },
              },
              quantity: 1,
            }],
        metadata,
        success_url: `${baseUrl}/buy/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/buy`,
      });
    },

    /** One-time Checkout for a digital gift card. Returns the session (url etc). */
    async createGiftCardCheckout({ card, baseUrl, currency }) {
      const s = await getClient();
      const curr = (currency || card.currency || 'HKD').toLowerCase();
      const itemName = card.recipient_name
        ? `Gift card for ${card.recipient_name}`
        : 'Digital gift card';
      return s.checkout.sessions.create({
        mode: 'payment',
        customer_email: card.purchaser_email || undefined,
        line_items: [{
          price_data: {
            currency: curr,
            unit_amount: card.initial_cents,
            product_data: { name: itemName },
          },
          quantity: 1,
        }],
        metadata: {
          kind: 'gift_card',
          gift_card_id: String(card.id),
          client_email: card.purchaser_email || '',
        },
        success_url: `${baseUrl}/gift-cards?purchased=1&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/gift-cards`,
      });
    },

    /** One-time Checkout for a drop-in class booking. Returns the session (url etc). */
    async createDropInCheckout({
      inst, paymentId, clientEmail, amountCents, promo, discountCents = 0, baseUrl, currency,
    }) {
      const s = await getClient();
      const itemName = promo
        ? `${inst.class_name} Drop-in (Promo: ${promo.code})`
        : `${inst.class_name} Drop-in`;
      return s.checkout.sessions.create({
        mode: 'payment',
        customer_email: clientEmail,
        line_items: [{
          price_data: {
            currency: currency.toLowerCase(),
            unit_amount: amountCents,
            product_data: { name: itemName },
          },
          quantity: 1,
        }],
        metadata: {
          kind: 'drop_in',
          payment_id: String(paymentId),
          client_email: clientEmail,
          promo_code_id: promo ? String(promo.id) : '',
          discount_cents: String(discountCents || 0),
        },
        success_url: `${baseUrl}/buy/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/class/${inst.id}`,
      });
    },

    /** Subscription Checkout for a membership plan (needs stripe_price_id). */
    async createMembershipCheckout({ plan, clientEmail, baseUrl, promoCodeId, discountCents = 0, refCode }) {
      const s = await getClient();
      if (!plan.stripe_price_id) throw new Error('Plan has no Stripe Price ID');
      return s.checkout.sessions.create({
        mode: 'subscription',
        customer_email: clientEmail,
        line_items: [{ price: plan.stripe_price_id, quantity: 1 }],
        metadata: {
          kind: 'membership',
          plan_id: String(plan.id),
          client_email: clientEmail,
          promo_code_id: promoCodeId ? String(promoCodeId) : '',
          discount_cents: String(discountCents || 0),
          ...(refCode ? { ref_code: String(refCode).trim().toUpperCase() } : {}),
        },
        success_url: `${baseUrl}/buy/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/buy`,
      });
    },

    /** One-time Checkout for a workshop registration. Returns the session (url etc). */
    async createWorkshopCheckout({ workshop, registrationId, clientEmail, baseUrl, currency }) {
      const s = await getClient();
      return s.checkout.sessions.create({
        mode: 'payment',
        customer_email: clientEmail,
        line_items: workshop.stripe_price_id
          ? [{ price: workshop.stripe_price_id, quantity: 1 }]
          : [{
              price_data: {
                currency: (currency || 'HKD').toLowerCase(),
                unit_amount: workshop.price_cents,
                product_data: { name: workshop.title },
              },
              quantity: 1,
            }],
        metadata: {
          kind: 'workshop',
          registration_id: String(registrationId),
          workshop_id: String(workshop.id),
          client_email: clientEmail,
        },
        success_url: `${baseUrl}/buy/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/workshops/${workshop.id}`,
      });
    },

    /** One-time Checkout for a private 1-on-1 appointment. Returns the session (url etc). */
    async createAppointmentCheckout({ appointment, appointmentType, clientEmail, baseUrl, currency }) {
      const s = await getClient();
      const amount = appointment.amount_cents ?? appointmentType.price_cents;
      return s.checkout.sessions.create({
        mode: 'payment',
        customer_email: clientEmail,
        line_items: [{
          price_data: {
            currency: (currency || 'HKD').toLowerCase(),
            unit_amount: amount,
            product_data: { name: appointmentType.name },
          },
          quantity: 1,
        }],
        metadata: {
          kind: 'appointment',
          appointment_id: String(appointment.id),
          appointment_type_id: String(appointmentType.id),
          client_email: clientEmail,
        },
        success_url: `${baseUrl}/buy/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${baseUrl}/appointments/${appointmentType.id}`,
      });
    },

    /** One-time Checkout for a late-cancel or no-show fee. Returns the session. */
    async createFeeCheckout({ fee, clientEmail, baseUrl, cancelUrl }) {
      const s = await getClient();
      const label = fee.kind === 'no_show' ? 'No-show fee' : 'Late cancellation fee';
      const itemName = fee.class_name ? `${label}: ${fee.class_name}` : label;
      return s.checkout.sessions.create({
        mode: 'payment',
        customer_email: clientEmail,
        line_items: [{
          price_data: {
            currency: (fee.currency || 'HKD').toLowerCase(),
            unit_amount: fee.amount_cents,
            product_data: { name: itemName },
          },
          quantity: 1,
        }],
        metadata: {
          kind: 'fee',
          fee_id: String(fee.id),
          client_email: clientEmail,
        },
        success_url: `${baseUrl}/buy/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: cancelUrl || `${baseUrl}/magic-link`,
      });
    },

    /** Stripe Customer Billing Portal session for self-service card/billing management. */
    async createBillingPortalSession({ customerId, returnUrl }) {
      if (!customerId) throw new Error('Customer ID required');
      const s = await getClient();
      return s.billingPortal.sessions.create({
        customer: customerId,
        return_url: returnUrl,
      });
    },

    /**
     * Carry a staff status change over to the membership's subscription, so a
     * cancelled or paused member stops being billed. Pausing voids invoices
     * rather than deferring them.
     */
    async setSubscriptionStatus(subscriptionId, status) {
      const s = await getClient();
      if (status !== 'cancelled') {
        return s.subscriptions.update(subscriptionId, {
          pause_collection: status === 'paused' ? { behavior: 'void' } : '',
        });
      }
      try {
        return await s.subscriptions.cancel(subscriptionId);
      } catch (err) {
        // Already cancelled at Stripe's end is what we wanted anyway.
        if (err.code === 'resource_missing') return null;
        const sub = await s.subscriptions.retrieve(subscriptionId);
        if (sub.status !== 'canceled') throw err;
        return sub;
      }
    },

    /** Verify webhook signature and return the event. Throws on bad signature. */
    async parseWebhook(rawBody, signature) {
      const s = await getClient();
      if (!webhookSecret) throw new Error('STRIPE_WEBHOOK_SECRET not set');
      return s.webhooks.constructEvent(rawBody, signature, webhookSecret);
    },
  };
}

/**
 * Fulfill a completed Checkout session: create the pass or activate the
 * membership, and record the payment. Idempotent via payments.stripe_session_id
 * UNIQUE — a replayed webhook is a no-op. Pure DB logic (testable sans Stripe).
 */
export function fulfillCheckoutSession(db, session) {
  const meta = session.metadata || {};
  const email = (meta.client_email || session.customer_email
    || (session.customer_details && session.customer_details.email) || '').toLowerCase();
  if (!email) throw new Error('Checkout session has no client email');
  // Bank debits and other delayed methods complete the session before the money
  // arrives. checkout.session.async_payment_succeeded brings it back as 'paid'.
  if (session.payment_status === 'unpaid') return { fulfilled: false, reason: 'awaiting_payment' };
  if (meta.kind === 'workshop') return fulfillWorkshopCheckout(db, session);
  if (meta.kind === 'appointment') return fulfillAppointmentCheckout(db, session);

  return db.transaction(() => {
    const existing = db.prepare('SELECT id FROM payments WHERE stripe_session_id = ?').get(session.id);
    if (existing) return { fulfilled: false, reason: 'already_processed' };
    const existingFee = db.prepare('SELECT id FROM fee_charges WHERE stripe_session_id = ?').get(session.id);
    if (existingFee) return { fulfilled: false, reason: 'already_processed' };

    if (meta.kind === 'gift_card') {
      const giftCardId = Number(meta.gift_card_id);
      if (!giftCardId) throw new Error('Missing gift_card_id in checkout metadata');
      const res = activatePendingGiftCard(db, giftCardId, session.id);
      if (res.alreadyProcessed) return { fulfilled: false, reason: 'already_processed' };
      if (!res.activated) return { fulfilled: false, reason: res.reason || 'not_pending' };
      audit(db, 'stripe-webhook', 'gift_card_fulfilled', `gift_card:${res.card.id}`);
      return { fulfilled: true, kind: 'gift_card', cardId: res.card.id, card: res.card };
    }

    let client = db.prepare('SELECT * FROM clients WHERE email = ?').get(email);
    if (!client) {
      const info = db.prepare(
        "INSERT INTO clients (name, email, source) VALUES (?, ?, 'self')"
      ).run(email.split('@')[0], email);
      client = db.prepare('SELECT * FROM clients WHERE id = ?').get(info.lastInsertRowid);
      if (meta.ref_code) {
        applyReferral(db, meta.ref_code, client.id);
      }
    }

    const customerId = typeof session.customer === 'string'
      ? session.customer
      : (session.customer && session.customer.id ? session.customer.id : null);
    if (customerId && client.stripe_customer_id !== customerId) {
      db.prepare('UPDATE clients SET stripe_customer_id = ? WHERE id = ?').run(customerId, client.id);
      client = { ...client, stripe_customer_id: customerId };
    }

    const currency = (session.currency || getSetting(db, 'currency', 'HKD')).toUpperCase();
    const amount = session.amount_total ?? 0;
    const promoId = Number(meta.promo_code_id) || null;
    const discountCents = Math.max(0, Number(meta.discount_cents) || 0);

    if (meta.kind === 'pack') {
      const product = db.prepare('SELECT * FROM pack_products WHERE id = ?').get(Number(meta.pack_product_id));
      if (!product) throw new Error(`Unknown pack product ${meta.pack_product_id}`);
      const giftCardId = Number(meta.gift_card_id) || null;
      const giftCardAppliedCents = Math.max(0, Number(meta.gift_card_applied_cents) || 0);
      if (giftCardId && giftCardAppliedCents > 0) {
        try {
          redeemGiftCard(db, giftCardId, {
            clientId: client.id,
            amountCents: giftCardAppliedCents,
            reference: `pack:${product.name}`,
          });
        } catch (err) {
          db.prepare(
            `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, stripe_session_id, promo_code_id, discount_cents)
             VALUES (?, ?, ?, 'stripe', ?, 'pack', 'paid', ?, ?, ?)`
          ).run(
            client.id,
            amount,
            currency,
            `${product.name} (gift card conflict - needs review)`,
            session.id,
            promoId,
            discountCents,
          );
          audit(
            db,
            'stripe-webhook',
            'gift_card_conflict',
            `client:${client.id} product:${product.id} gift_card:${giftCardId} session:${session.id}`,
          );
          return {
            fulfilled: false,
            reason: 'gift_card_conflict',
            clientId: client.id,
            needsReview: true,
          };
        }
      }
      const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
      const expiresOn = product.validity_days
        ? addDays(localDateStr(tz), product.validity_days) : null;
      db.prepare(
        `INSERT INTO passes (client_id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source)
         VALUES (?, ?, ?, ?, ?, ?, 'purchase')`
      ).run(client.id, product.name, product.credits, product.credits, expiresOn, amount + giftCardAppliedCents);
      db.prepare(
        `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, stripe_session_id, promo_code_id, discount_cents)
         VALUES (?, ?, ?, 'stripe', ?, 'pack', 'paid', ?, ?, ?)`
      ).run(client.id, amount, currency, product.name, session.id, promoId, discountCents);
      if (promoId) {
        const redeemed = redeemPromo(db, promoId);
        if (!redeemed) {
          audit(db, 'stripe-webhook', 'promo_limit_exceeded', `promo:${promoId} client:${client.id} session:${session.id}`);
        }
      }
      rewardReferralIfEligible(db, client.id);
      audit(db, 'stripe-webhook', 'pack_fulfilled', `client:${client.id} product:${product.id}`);
      return { fulfilled: true, kind: 'pack', clientId: client.id };
    }

    if (meta.kind === 'membership') {
      const plan = db.prepare('SELECT * FROM membership_plans WHERE id = ?').get(Number(meta.plan_id));
      if (!plan) throw new Error(`Unknown membership plan ${meta.plan_id}`);
      const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
      const today = localDateStr(tz);
      db.prepare(
        `INSERT INTO memberships (client_id, plan_id, plan_name, status, started_on, renews_on,
                                  stripe_subscription_id, unlimited, credits_per_month, cycle_started_on)
         VALUES (?, ?, ?, 'active', ?, NULL, ?, ?, ?, ?)`
      ).run(client.id, plan.id, plan.name, today, session.subscription || null,
        plan.unlimited, plan.credits_per_month, today);
      db.prepare(
        `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, stripe_session_id, promo_code_id, discount_cents)
         VALUES (?, ?, ?, 'stripe', ?, 'membership', 'paid', ?, ?, ?)`
      ).run(client.id, amount, currency, plan.name, session.id, promoId, discountCents);
      if (promoId) {
        const redeemed = redeemPromo(db, promoId);
        if (!redeemed) {
          audit(db, 'stripe-webhook', 'promo_limit_exceeded', `promo:${promoId} client:${client.id} session:${session.id}`);
        }
      }
      rewardReferralIfEligible(db, client.id);
      audit(db, 'stripe-webhook', 'membership_fulfilled', `client:${client.id} plan:${plan.id}`);
      return { fulfilled: true, kind: 'membership', clientId: client.id };
    }

    if (meta.kind === 'drop_in') {
      // Pay-online for a drop-in booking: mark the pending payment paid.
      const paymentId = Number(meta.payment_id);
      const payment = paymentId
        ? db.prepare("SELECT * FROM payments WHERE id = ? AND status = 'pending'").get(paymentId)
        : null;
      if (payment) {
        const effectivePromoId = promoId || payment.promo_code_id || null;
        db.prepare(
          `UPDATE payments
           SET status = 'paid', method = 'stripe', stripe_session_id = ?,
               amount_cents = COALESCE(?, amount_cents),
               promo_code_id = COALESCE(?, promo_code_id),
               discount_cents = CASE WHEN ? > 0 THEN ? ELSE discount_cents END
           WHERE id = ?`
        ).run(
          session.id,
          session.amount_total ?? null,
          promoId,
          discountCents,
          discountCents,
          payment.id,
        );
        if (payment.booking_id) {
          db.prepare("UPDATE bookings SET paid_with = 'drop_in_online' WHERE id = ?").run(payment.booking_id);
        }
        if (effectivePromoId) {
          const redeemed = redeemPromo(db, effectivePromoId);
          if (!redeemed) {
            audit(db, 'stripe-webhook', 'promo_limit_exceeded', `promo:${effectivePromoId} payment:${payment.id} session:${session.id}`);
          }
        }
        rewardReferralIfEligible(db, payment.client_id);
        audit(db, 'stripe-webhook', 'drop_in_paid', `payment:${payment.id}`);
        return { fulfilled: true, kind: 'drop_in', clientId: payment.client_id };
      }
      db.prepare(
        `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, stripe_session_id, promo_code_id, discount_cents)
         VALUES (?, ?, ?, 'stripe', ?, 'drop_in', 'paid', ?, ?, ?)`
      ).run(
        client.id,
        amount,
        currency,
        'Drop-in (paid after cancellation - refund/credit)',
        session.id,
        promoId,
        discountCents,
      );
      audit(
        db,
        'stripe-webhook',
        'drop_in_paid_after_cancel',
        `client:${client.id} payment:${meta.payment_id || 'missing'} session:${session.id}`,
      );
      return { fulfilled: true, kind: 'drop_in_orphaned', clientId: client.id, needsRefund: true };
    }

    if (meta.kind === 'fee') {
      const fee = db.prepare('SELECT * FROM fee_charges WHERE id = ?').get(Number(meta.fee_id));
      if (!fee) return { fulfilled: false, reason: 'fee_not_found' };
      const resolved = resolveFee(db, fee.id, {
        status: 'paid',
        method: 'stripe',
        stripeSessionId: session.id,
        who: 'stripe-webhook',
      });
      if (!resolved) return { fulfilled: false, reason: 'already_resolved' };
      return { fulfilled: true, kind: 'fee', clientId: fee.client_id };
    }

    return { fulfilled: false, reason: `unknown kind ${meta.kind}` };
  })();
}

/**
 * Record a membership renewal payment. The subscription's first invoice was
 * already recorded from its Checkout session, so only later cycles count.
 * Idempotent via payments.stripe_invoice_id.
 */
export function recordMembershipRenewal(db, invoice) {
  if (invoice.billing_reason === 'subscription_create') return { fulfilled: false, reason: 'first_invoice' };
  // Newer API versions moved this under parent.subscription_details, and a
  // webhook payload follows the endpoint's API version, so read both.
  const subscriptionId = (invoice.parent && invoice.parent.subscription_details
    && invoice.parent.subscription_details.subscription) || invoice.subscription;
  if (!subscriptionId) return { fulfilled: false, reason: 'not_a_subscription' };
  if (!invoice.amount_paid) return { fulfilled: false, reason: 'nothing_paid' };

  return db.transaction(() => {
    const membership = db.prepare('SELECT * FROM memberships WHERE stripe_subscription_id = ?').get(subscriptionId);
    if (!membership) return { fulfilled: false, reason: 'unknown_subscription' };
    const existing = db.prepare('SELECT id FROM payments WHERE stripe_invoice_id = ?').get(invoice.id);
    if (existing) return { fulfilled: false, reason: 'already_processed' };

    const currency = (invoice.currency || getSetting(db, 'currency', 'HKD')).toUpperCase();
    db.prepare(
      `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, stripe_invoice_id)
       VALUES (?, ?, ?, 'stripe', ?, 'membership', 'paid', ?)`
    ).run(membership.client_id, invoice.amount_paid, currency, membership.plan_name, invoice.id);
    audit(db, 'stripe-webhook', 'membership_renewed', `membership:${membership.id} invoice:${invoice.id}`);
    return { fulfilled: true, kind: 'membership_renewal', clientId: membership.client_id };
  })();
}

// Subscription status → membership status. A failed renewal pauses the
// membership, so it stops covering classes until the card goes through.
const MEMBERSHIP_STATUS = {
  active: 'active', trialing: 'active',
  past_due: 'paused', unpaid: 'paused', paused: 'paused',
  canceled: 'cancelled', incomplete_expired: 'cancelled',
};

/**
 * Follow a subscription's status onto its membership. Only an actual status
 * change counts: every renewal fires customer.subscription.updated too, and
 * those mustn't undo a pause staff set in the app. A cancelled membership
 * stays cancelled.
 */
function followSubscriptionStatus(db, sub, previous) {
  const status = MEMBERSHIP_STATUS[sub.status];
  if (!('status' in previous) || !status) return { fulfilled: false, reason: 'no_status_change' };
  const r = db.prepare(
    "UPDATE memberships SET status = ? WHERE stripe_subscription_id = ? AND status != 'cancelled'"
  ).run(status, sub.id);
  if (!r.changes) return { fulfilled: false, reason: 'unknown_subscription' };
  audit(db, 'stripe-webhook', 'subscription_status', `${sub.id} ${previous.status} → ${sub.status}`);
  return { fulfilled: true, kind: 'subscription_status', status };
}

/** Handle a parsed Stripe event. Returns a result object for logging. */
export function handleStripeEvent(db, event) {
  if (event.type === 'checkout.session.completed'
      || event.type === 'checkout.session.async_payment_succeeded') {
    return fulfillCheckoutSession(db, event.data.object);
  }
  if (event.type === 'invoice.paid') {
    return recordMembershipRenewal(db, event.data.object);
  }
  if (event.type === 'customer.subscription.deleted') {
    const sub = event.data.object;
    const r = db.prepare(
      "UPDATE memberships SET status = 'cancelled' WHERE stripe_subscription_id = ?"
    ).run(sub.id);
    audit(db, 'stripe-webhook', 'subscription_cancelled', sub.id);
    return { fulfilled: r.changes > 0, kind: 'subscription_cancelled' };
  }
  if (event.type === 'customer.subscription.updated') {
    return followSubscriptionStatus(db, event.data.object, event.data.previous_attributes || {});
  }
  return { fulfilled: false, reason: `ignored event ${event.type}` };
}
