// Digital gift cards: migration 012, code generation, balance lookup, Stripe/manual purchase,
// recipient email delivery, partial/full pack redemption on /buy, and admin issue/activate/void.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createStripeService } from '../src/services/stripe.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser } from '../src/services/auth.js';
import {
  generateGiftCode,
  createGiftCard,
  validateGiftCard,
  redeemGiftCard,
  activatePendingGiftCard,
} from '../src/services/giftcards.js';
import { testDb, csrfToken } from './helpers.js';

const VALID_SIG = 't=123,v1=goodsignature';

function mockStripeClient() {
  const created = [];
  return {
    created,
    checkout: {
      sessions: {
        create: async (params) => {
          created.push(params);
          return {
            id: `cs_gc_test_${created.length}`,
            url: `https://checkout.stripe.test/gc_${created.length}`,
            ...params,
          };
        },
      },
    },
    webhooks: {
      constructEvent(rawBody, signature, secret) {
        if (!secret) throw new Error('no webhook secret');
        if (signature !== VALID_SIG) throw new Error('bad sig');
        return JSON.parse(rawBody.toString('utf8'));
      },
    },
  };
}

function makeGiftApp({ stripeOn = true, now } = {}) {
  const db = testDb();
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-gc-outbox-'));
  const stripeClient = mockStripeClient();
  const env = stripeOn
    ? { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_mock' }
    : {};
  const stripeService = createStripeService({ env, client: stripeClient });
  const mailer = createMailer({ env: {}, outboxDir });
  const app = createApp({ db, mailer, stripeService, env: {}, now });
  return { db, app, stripeClient, outboxDir };
}

function postWebhook(app, session, type = 'checkout.session.completed') {
  return request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify({ type, data: { object: session } }));
}

test('migration 012 creates gift_cards and gift_card_redemptions tables cleanly', () => {
  const db = testDb();
  const ver = db.prepare('SELECT version FROM schema_migrations WHERE version = 12').get();
  assert.ok(ver, 'migration 12 recorded');

  const gcCols = db.prepare("PRAGMA table_info('gift_cards')").all().map((c) => c.name);
  for (const col of [
    'id', 'code', 'initial_cents', 'balance_cents', 'currency', 'purchaser_email',
    'recipient_name', 'recipient_email', 'message', 'status', 'stripe_session_id', 'expires_on', 'created_at',
  ]) {
    assert.ok(gcCols.includes(col), `gift_cards includes ${col}`);
  }

  const redCols = db.prepare("PRAGMA table_info('gift_card_redemptions')").all().map((c) => c.name);
  for (const col of ['id', 'gift_card_id', 'client_id', 'reference', 'amount_cents', 'created_at']) {
    assert.ok(redCols.includes(col), `gift_card_redemptions includes ${col}`);
  }
});

test('generateGiftCode uses GC-XXXX-XXXX-XXXX format with unambiguous alphabet', () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const code = generateGiftCode();
    assert.match(code, /^GC-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
    assert.ok(!/[01IO]/.test(code.slice(3)), 'no ambiguous 0/1/I/O characters');
    seen.add(code);
  }
  assert.equal(seen.size, 50);
});

test('validateGiftCard, redeemGiftCard, and activatePendingGiftCard enforce status, balance, and expiry', () => {
  const db = testDb();
  const active = createGiftCard(db, {
    initialCents: 50000,
    currency: 'HKD',
    purchaserEmail: 'buyer@test.hk',
    expiresOn: '2026-06-15',
  });
  const pending = createGiftCard(db, { initialCents: 20000, status: 'pending' });
  const voided = createGiftCard(db, { initialCents: 20000, status: 'void' });

  // Unknown, pending, void, and expired rejections
  assert.equal(validateGiftCard(db, 'GC-NOPE-0000-0000', 10000).valid, false);
  assert.match(validateGiftCard(db, pending.code, 10000).error, /payment/i);
  assert.match(validateGiftCard(db, voided.code, 10000).error, /void/i);
  assert.match(
    validateGiftCard(db, active.code, 10000, { tz: 'Asia/Hong_Kong', nowIso: '2026-06-16T00:00:00Z' }).error,
    /expired/i
  );

  // Valid on expiry day (case-insensitive)
  const okPartial = validateGiftCard(db, active.code.toLowerCase(), 80000, {
    tz: 'Asia/Hong_Kong',
    nowIso: '2026-06-15T10:00:00Z',
  });
  assert.equal(okPartial.valid, true);
  assert.equal(okPartial.appliedCents, 50000);
  assert.equal(okPartial.remainingDueCents, 30000);

  // Partial redemption leaves card active with reduced balance
  const r1 = redeemGiftCard(db, active.id, { amountCents: 20000, reference: 'pack:5-Pack' });
  assert.equal(r1.card.balance_cents, 30000);
  assert.equal(r1.card.status, 'active');

  // Cannot redeem more than remaining balance
  assert.throws(() => redeemGiftCard(db, active.id, { amountCents: 35000 }), /insufficient balance/i);

  // Redeeming remaining balance sets status to redeemed
  const r2 = redeemGiftCard(db, active.id, { amountCents: 30000, reference: 'pack:10-Pack' });
  assert.equal(r2.card.balance_cents, 0);
  assert.equal(r2.card.status, 'redeemed');
  assert.match(validateGiftCard(db, active.code, 10000).error, /no remaining balance/i);

  // Idempotent activation
  const act1 = activatePendingGiftCard(db, pending.id, 'cs_1');
  assert.equal(act1.activated, true);
  assert.equal(act1.card.status, 'active');
  const act2 = activatePendingGiftCard(db, pending.id, 'cs_1');
  assert.equal(act2.activated, false);
  assert.equal(act2.alreadyProcessed, true);
});

test('public /gift-cards balance lookup, offline manual purchase, and rate limits work', async () => {
  const WINDOW = 15 * 60 * 1000;
  let t = 10 * WINDOW;
  const { db, app, outboxDir } = makeGiftApp({ stripeOn: false, now: () => t });
  const active = createGiftCard(db, {
    initialCents: 50000,
    purchaserEmail: 'secretbuyer@test.hk',
    recipientEmail: 'secretrecip@test.hk',
  });

  const agent = request.agent(app);
  const page = await agent.get('/gift-cards');
  assert.equal(page.status, 200);
  assert.match(page.text, /Digital gift cards/);
  assert.match(page.text, /Check balance/);
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];

  // Balance lookup succeeds without exposing emails
  const lookup = await agent.post('/gift-cards/balance').type('form')
    .send({ _csrf, code: active.code.toLowerCase() });
  assert.equal(lookup.status, 200);
  assert.match(lookup.text, new RegExp(active.code));
  assert.match(lookup.text, /500/);
  assert.ok(!lookup.text.includes('secretbuyer@test.hk'), 'must not leak purchaser email');
  assert.ok(!lookup.text.includes('secretrecip@test.hk'), 'must not leak recipient email');

  // Unknown code shows clean error
  const unknown = await agent.post('/gift-cards/balance').type('form')
    .send({ _csrf, code: 'GC-AAAA-BBBB-CCCC' });
  assert.equal(unknown.status, 200);
  assert.match(unknown.text, /Gift card not found/);

  // Offline buy creates pending card and shows studio pay instructions without emailing yet
  const manualBuy = await agent.post('/gift-cards/buy').type('form').send({
    _csrf,
    amount: 'custom',
    custom_amount: '750',
    purchaser_email: 'payer@test.hk',
    recipient_name: 'Sam',
    recipient_email: 'sam@test.hk',
    message: 'Happy birthday!',
  });
  assert.equal(manualBuy.status, 200);
  assert.match(manualBuy.text, /Almost there: pay at the studio/);
  assert.match(manualBuy.text, /750/);
  const created = db.prepare('SELECT * FROM gift_cards WHERE purchaser_email = ?').get('payer@test.hk');
  assert.equal(created.status, 'pending');
  assert.equal(created.initial_cents, 75000);
  assert.equal(fs.readdirSync(outboxDir).length, 0, 'no recipient email sent before payment');

  // Rate limit on POST /gift-cards/balance (30 per 15 min)
  for (let i = 0; i < 28; i++) {
    const r = await agent.post('/gift-cards/balance').type('form').send({ _csrf, code: active.code });
    assert.equal(r.status, 200);
  }
  const throttled = await agent.post('/gift-cards/balance').type('form').send({ _csrf, code: active.code });
  assert.equal(throttled.status, 429);
});

test('Stripe gift card purchase activates via webhook, is idempotent, and emails recipient once', async () => {
  const { db, app, stripeClient, outboxDir } = makeGiftApp({ stripeOn: true });
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/gift-cards');

  const buyRes = await agent.post('/gift-cards/buy').type('form').send({
    _csrf,
    amount: '1000',
    purchaser_email: 'giver@test.hk',
    recipient_name: 'Taylor',
    recipient_email: 'taylor@test.hk',
    message: 'Enjoy pilates!',
  });
  assert.equal(buyRes.status, 303);
  assert.equal(stripeClient.created.length, 1);

  const sessionParams = stripeClient.created[0];
  assert.equal(sessionParams.mode, 'payment');
  assert.equal(sessionParams.line_items[0].price_data.unit_amount, 100000);
  assert.equal(sessionParams.metadata.kind, 'gift_card');
  const cardId = Number(sessionParams.metadata.gift_card_id);
  const pendingCard = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(cardId);
  assert.equal(pendingCard.status, 'pending');
  assert.equal(fs.readdirSync(outboxDir).length, 0);

  const whSession = {
    id: 'cs_gc_paid_1',
    amount_total: 100000,
    currency: 'hkd',
    customer_email: 'giver@test.hk',
    metadata: sessionParams.metadata,
  };
  const wh1 = await postWebhook(app, whSession);
  assert.equal(wh1.status, 200);
  assert.equal(wh1.body.fulfilled, true);
  assert.equal(wh1.body.kind, 'gift_card');

  const activated = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(cardId);
  assert.equal(activated.status, 'active');
  assert.equal(activated.balance_cents, 100000);
  assert.equal(activated.stripe_session_id, 'cs_gc_paid_1');

  const emlFiles = fs.readdirSync(outboxDir);
  assert.equal(emlFiles.length, 1);
  const emlBody = fs.readFileSync(path.join(outboxDir, emlFiles[0]), 'utf8');
  assert.match(emlBody, /taylor@test\.hk/);
  assert.match(emlBody, new RegExp(activated.code));
  assert.match(emlBody, /Enjoy pilates!/);

  // Replayed webhook is a no-op and does not send another email
  const wh2 = await postWebhook(app, whSession);
  assert.equal(wh2.status, 200);
  assert.equal(wh2.body.fulfilled, false);
  assert.equal(wh2.body.reason, 'already_processed');
  assert.equal(fs.readdirSync(outboxDir).length, 1);
});

test('/buy pack redemption: 100% gift card coverage issues pass immediately without Stripe', async () => {
  const { db, app, stripeClient } = makeGiftApp({ stripeOn: true });
  const packId = db.prepare(
    "INSERT INTO pack_products (name, credits, price_cents, validity_days) VALUES ('5 Class Pack', 5, 50000, 90)"
  ).run().lastInsertRowid;
  db.prepare(
    "INSERT INTO promo_codes (code, discount_type, discount_value, applies_to) VALUES ('TENOFF', 'percent', 10, 'pack')"
  ).run();
  const card = createGiftCard(db, { initialCents: 60000, purchaserEmail: 'giver@test.hk' });

  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/buy');

  // Promo brings 50000 -> 45000; gift card covers all 45000 -> remaining 15000 on card
  const res = await agent.post(`/buy/pack/${packId}`).type('form').send({
    _csrf,
    email: 'lucky@test.hk',
    promo_code: 'TENOFF',
    gift_card_code: card.code,
  });
  assert.equal(res.status, 200);
  assert.match(res.text, /Your pass is ready/);
  assert.equal(stripeClient.created.length, 0, 'no Stripe redirect needed when 100% covered');

  const client = db.prepare('SELECT * FROM clients WHERE email = ?').get('lucky@test.hk');
  assert.ok(client);
  const pass = db.prepare('SELECT * FROM passes WHERE client_id = ?').get(client.id);
  assert.equal(pass.credits_total, 5);
  assert.equal(pass.credits_remaining, 5);

  const updatedCard = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(card.id);
  assert.equal(updatedCard.balance_cents, 15000);
  assert.equal(updatedCard.status, 'active');

  const redemption = db.prepare('SELECT * FROM gift_card_redemptions WHERE gift_card_id = ?').get(card.id);
  assert.equal(redemption.amount_cents, 45000);
  assert.equal(redemption.client_id, client.id);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM payments').get().c, 0);
});

test('/buy pack redemption: partial gift card + Stripe Checkout and manual fallback', async () => {
  // Stripe ON: partial gift card charges remainder on Stripe and atomically redeems on webhook
  {
    const { db, app, stripeClient } = makeGiftApp({ stripeOn: true });
    const packId = db.prepare(
      "INSERT INTO pack_products (name, credits, price_cents, stripe_price_id) VALUES ('10 Pack', 10, 100000, 'price_full')"
    ).run().lastInsertRowid;
    const card = createGiftCard(db, { initialCents: 35000 });
    const voidCard = createGiftCard(db, { initialCents: 20000, status: 'void' });

    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/buy');

    const rej = await agent.post(`/buy/pack/${packId}`).type('form').send({
      _csrf, email: 'buyer@test.hk', gift_card_code: voidCard.code,
    });
    assert.equal(rej.status, 400);
    assert.match(rej.text, /void/i);

    const res = await agent.post(`/buy/pack/${packId}`).type('form').send({
      _csrf, email: 'buyer@test.hk', gift_card_code: card.code,
    });
    assert.equal(res.status, 303);
    assert.equal(stripeClient.created.length, 1);
    const params = stripeClient.created[0];
    assert.equal(params.line_items[0].price_data.unit_amount, 65000);
    assert.equal(params.metadata.gift_card_id, String(card.id));
    assert.equal(params.metadata.gift_card_applied_cents, '35000');

    // Card is NOT deducted before webhook fires
    assert.equal(db.prepare('SELECT balance_cents FROM gift_cards WHERE id = ?').get(card.id).balance_cents, 35000);

    const whSession = {
      id: 'cs_partial_pack_1',
      amount_total: 65000,
      currency: 'hkd',
      metadata: params.metadata,
    };
    const wh1 = await postWebhook(app, whSession);
    assert.equal(wh1.status, 200);
    assert.equal(wh1.body.fulfilled, true);

    const afterCard = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(card.id);
    assert.equal(afterCard.balance_cents, 0);
    assert.equal(afterCard.status, 'redeemed');

    const payment = db.prepare('SELECT * FROM payments WHERE stripe_session_id = ?').get('cs_partial_pack_1');
    assert.equal(payment.amount_cents, 65000);
    assert.equal(payment.what, 'pack');

    // Replay does not double-redeem or error
    const wh2 = await postWebhook(app, whSession);
    assert.equal(wh2.body.reason, 'already_processed');
  }

  // Stripe OFF: partial gift card renders buy_manual with gift card applied amount
  {
    const { db, app } = makeGiftApp({ stripeOn: false });
    const packId = db.prepare(
      "INSERT INTO pack_products (name, credits, price_cents) VALUES ('10 Pack', 10, 100000)"
    ).run().lastInsertRowid;
    const card = createGiftCard(db, { initialCents: 30000 });

    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/buy');
    const res = await agent.post(`/buy/pack/${packId}`).type('form').send({
      _csrf, email: 'studio@test.hk', gift_card_code: card.code,
    });
    assert.equal(res.status, 200);
    assert.match(res.text, new RegExp(card.code));
    assert.match(res.text, /700/);
    assert.match(res.text, /300/);
  }
});

test('admin /admin/gift-cards supports manual issue (with email), activate pending, void, and redemption history', async () => {
  const { db, app, outboxDir } = makeGiftApp({ stripeOn: false });
  const pending = createGiftCard(db, {
    initialCents: 40000,
    recipientName: 'Pat',
    recipientEmail: 'pat@test.hk',
    status: 'pending',
  });

  // Unauthenticated access redirects to login
  const anon = await request(app).get('/admin/gift-cards');
  assert.equal(anon.status, 302);

  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({
    email: 'owner@test.hk', password: 'password123', _csrf,
  });

  // Issue manual active gift card with recipient email
  _csrf = await csrfToken(agent, '/admin/gift-cards');
  const issued = await agent.post('/admin/gift-cards').type('form').send({
    _csrf,
    amount: '500',
    purchaser_email: 'desk@test.hk',
    recipient_name: 'Jordan',
    recipient_email: 'jordan@test.hk',
    message: 'Welcome!',
    expires_on: '2027-12-31',
  });
  assert.equal(issued.status, 302);

  const jordanCard = db.prepare('SELECT * FROM gift_cards WHERE recipient_email = ?').get('jordan@test.hk');
  assert.equal(jordanCard.status, 'active');
  assert.equal(jordanCard.initial_cents, 50000);
  assert.equal(jordanCard.expires_on, '2027-12-31');

  // Redeem part of jordanCard so admin page shows redemption history
  redeemGiftCard(db, jordanCard.id, { amountCents: 15000, reference: 'pack:Starter Pack' });

  // Activate pending card -> turns active and sends email
  const actRes = await agent.post(`/admin/gift-cards/${pending.id}/activate`).type('form').send({ _csrf });
  assert.equal(actRes.status, 302);
  assert.equal(db.prepare('SELECT status FROM gift_cards WHERE id = ?').get(pending.id).status, 'active');

  // Two emails delivered (jordan + pat)
  assert.equal(fs.readdirSync(outboxDir).length, 2);

  // Void pending/active card
  const voidRes = await agent.post(`/admin/gift-cards/${pending.id}/void`).type('form').send({ _csrf });
  assert.equal(voidRes.status, 302);
  assert.equal(db.prepare('SELECT status FROM gift_cards WHERE id = ?').get(pending.id).status, 'void');

  const page = await agent.get('/admin/gift-cards');
  assert.equal(page.status, 200);
  assert.match(page.text, new RegExp(jordanCard.code));
  assert.match(page.text, /pack:Starter Pack/);
  assert.match(page.text, /350/);
});
