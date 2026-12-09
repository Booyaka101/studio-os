// Intro offers, promo/discount codes, and online drop-in Stripe Checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createStripeService } from '../src/services/stripe.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser } from '../src/services/auth.js';
import { isEligibleForIntro, validatePromo, redeemPromo } from '../src/services/commerce.js';
import { testDb, makeClient, makeClassType, makeInstance, makePass, makeMembership, csrfToken } from './helpers.js';

const VALID_SIG = 't=123,v1=goodsignature';

function mockStripeClient() {
  const created = [];
  return {
    created,
    checkout: {
      sessions: {
        create: async (params) => {
          created.push(params);
          return { id: `cs_test_${created.length}`, url: `https://checkout.stripe.test/s_${created.length}`, ...params };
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

function makeCommerceApp({ stripeOn = true } = {}) {
  const db = testDb();
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  const stripeClient = mockStripeClient();
  const env = stripeOn
    ? { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_mock' }
    : {};
  const stripeService = createStripeService({ env, client: stripeClient });
  const mailer = createMailer({ env: {} });
  const app = createApp({ db, mailer, stripeService, env: {} });
  return { db, app, stripeClient };
}

function postWebhook(app, session) {
  return request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify({ type: 'checkout.session.completed', data: { object: session } }));
}

test('migration 008 applies schema changes cleanly', () => {
  const db = testDb();
  const ver = db.prepare('SELECT version FROM schema_migrations WHERE version = 8').get();
  assert.ok(ver, 'migration 8 recorded');
  const packCols = db.prepare("PRAGMA table_info('pack_products')").all().map((c) => c.name);
  assert.ok(packCols.includes('intro_only'));
  const planCols = db.prepare("PRAGMA table_info('membership_plans')").all().map((c) => c.name);
  assert.ok(planCols.includes('intro_only'));
  const payCols = db.prepare("PRAGMA table_info('payments')").all().map((c) => c.name);
  assert.ok(payCols.includes('promo_code_id'));
  assert.ok(payCols.includes('discount_cents'));
  const promoTbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='promo_codes'").get();
  assert.ok(promoTbl);
});

test('isEligibleForIntro enforces new-client rule across passes, memberships, and paid payments', () => {
  const db = testDb();
  assert.equal(isEligibleForIntro(db, 'brandnew@test.hk'), true);
  assert.equal(isEligibleForIntro(db, ''), false);

  const pendingOnly = makeClient(db, { email: 'pending@test.hk' });
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, what, status) VALUES (?, 15000, 'HKD', 'other', 'drop_in', 'pending')"
  ).run(pendingOnly);
  assert.equal(isEligibleForIntro(db, 'PENDING@test.hk'), true, 'pending payment does not disqualify');

  const withPass = makeClient(db, { email: 'pass@test.hk' });
  makePass(db, withPass);
  assert.equal(isEligibleForIntro(db, 'Pass@test.hk'), false);

  const withMember = makeClient(db, { email: 'member@test.hk' });
  makeMembership(db, withMember);
  assert.equal(isEligibleForIntro(db, 'member@test.hk'), false);

  const withPaid = makeClient(db, { email: 'paid@test.hk' });
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, what, status) VALUES (?, 15000, 'HKD', 'cash', 'drop_in', 'paid')"
  ).run(withPaid);
  assert.equal(isEligibleForIntro(db, 'paid@test.hk'), false);
});

test('validatePromo and redeemPromo cover expiry, max uses, scope, percent, and fixed clamp', () => {
  const db = testDb();
  const ins = db.prepare(
    `INSERT INTO promo_codes (code, discount_type, discount_value, applies_to, max_uses, uses_count, expires_on, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const pctId = ins.run('SAVE20', 'percent', 20, 'pack', 2, 0, '2026-06-15', 1).lastInsertRowid;
  ins.run('FIXED500', 'fixed', 50000, 'all', null, 0, null, 1);
  ins.run('INACTIVE', 'percent', 10, 'all', null, 0, null, 0);
  ins.run('MAXED', 'percent', 10, 'all', 1, 1, null, 1);

  assert.equal(validatePromo(db, 'NOPE', 'pack', 10000).valid, false);
  assert.equal(validatePromo(db, 'inactive', 'pack', 10000).valid, false);
  assert.equal(validatePromo(db, 'maxed', 'pack', 10000).valid, false);

  // Expiry check: 2026-06-15 in Asia/Hong_Kong is still valid, 2026-06-16 is expired
  const onDay = validatePromo(db, 'save20', 'pack', 15000, { tz: 'Asia/Hong_Kong', nowIso: '2026-06-15T10:00:00Z' });
  assert.equal(onDay.valid, true);
  assert.equal(onDay.discountCents, 3000);
  assert.equal(onDay.finalCents, 12000);

  const afterDay = validatePromo(db, 'SAVE20', 'pack', 15000, { tz: 'Asia/Hong_Kong', nowIso: '2026-06-16T00:00:00Z' });
  assert.equal(afterDay.valid, false);
  assert.match(afterDay.error, /expired/i);

  // Scope check
  const wrongScope = validatePromo(db, 'SAVE20', 'drop_in', 15000, { tz: 'Asia/Hong_Kong', nowIso: '2026-06-10T00:00:00Z' });
  assert.equal(wrongScope.valid, false);

  // Fixed > price clamp
  const clamped = validatePromo(db, 'fixed500', 'drop_in', 18000, { tz: 'Asia/Hong_Kong', nowIso: '2026-06-10T00:00:00Z' });
  assert.equal(clamped.valid, true);
  assert.equal(clamped.discountCents, 18000);
  assert.equal(clamped.finalCents, 0);

  // Atomic redeemPromo respects max_uses=2
  assert.equal(redeemPromo(db, pctId), true);
  assert.equal(redeemPromo(db, pctId), true);
  assert.equal(redeemPromo(db, pctId), false);
  assert.equal(db.prepare('SELECT uses_count FROM promo_codes WHERE id = ?').get(pctId).uses_count, 2);
});

test('admin promo CRUD and intro_only product flags work over HTTP', async () => {
  const { db, app } = makeCommerceApp({ stripeOn: false });
  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.hk', password: 'password123', _csrf });

  _csrf = await csrfToken(agent, '/admin/promos');
  const create = await agent.post('/admin/promos').type('form').send({
    _csrf, code: 'welcome15', discount_type: 'fixed', discount_value: '25.50',
    applies_to: 'pack', max_uses: '10', expires_on: '2027-12-31',
  });
  assert.equal(create.status, 302);
  const promo = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get('WELCOME15');
  assert.equal(promo.discount_type, 'fixed');
  assert.equal(promo.discount_value, 2550);
  assert.equal(promo.applies_to, 'pack');
  assert.equal(promo.max_uses, 10);

  await agent.post(`/admin/promos/${promo.id}`).type('form').send({ _csrf, action: 'toggle' });
  assert.equal(db.prepare('SELECT active FROM promo_codes WHERE id = ?').get(promo.id).active, 0);

  _csrf = await csrfToken(agent, '/admin/products');
  await agent.post('/admin/products/pack').type('form').send({
    _csrf, name: 'Intro 3-Pack', credits: '3', price: '300', intro_only: '1',
  });
  await agent.post('/admin/products/plan').type('form').send({
    _csrf, name: 'Intro Unlimited', price: '600', unlimited: '1', intro_only: '1',
  });
  assert.equal(db.prepare("SELECT intro_only FROM pack_products WHERE name='Intro 3-Pack'").get().intro_only, 1);
  assert.equal(db.prepare("SELECT intro_only FROM membership_plans WHERE name='Intro Unlimited'").get().intro_only, 1);
});

test('intro-offer enforcement and promo discount on /buy (Stripe on and off)', async () => {
  const returning = makeClient(testDb(), { email: 'old@test.hk' });
  void returning;

  // Offline / no-Stripe mode first
  {
    const { db, app } = makeCommerceApp({ stripeOn: false });
    const cId = makeClient(db, { email: 'returning@test.hk' });
    makePass(db, cId);
    const packId = db.prepare(
      "INSERT INTO pack_products (name, credits, price_cents, intro_only) VALUES ('Intro Pack', 3, 30000, 1)"
    ).run().lastInsertRowid;
    const planId = db.prepare(
      "INSERT INTO membership_plans (name, price_cents, unlimited, intro_only) VALUES ('Intro Month', 50000, 1, 1)"
    ).run().lastInsertRowid;
    db.prepare(
      "INSERT INTO promo_codes (code, discount_type, discount_value, applies_to) VALUES ('HALF', 'percent', 50, 'pack')"
    ).run();

    const agent = request.agent(app);
    const buyPage = await agent.get('/buy');
    assert.match(buyPage.text, /Intro offer/);
    assert.match(buyPage.text, /name="promo_code"/);
    const _csrf = buyPage.text.match(/name="_csrf" value="([^"]+)"/)[1];

    // Returning client blocked from intro pack & intro plan
    const rejPack = await agent.post(`/buy/pack/${packId}`).type('form')
      .send({ _csrf, email: 'returning@test.hk' });
    assert.equal(rejPack.status, 400);
    assert.match(rejPack.text, /new clients/i);

    const rejPlan = await agent.post(`/buy/membership/${planId}`).type('form')
      .send({ _csrf, email: 'returning@test.hk' });
    assert.equal(rejPlan.status, 400);
    assert.match(rejPlan.text, /new clients/i);

    // New client with promo sees discounted total on buy_manual
    const okManual = await agent.post(`/buy/pack/${packId}`).type('form')
      .send({ _csrf, email: 'fresh@test.hk', promo_code: 'HALF' });
    assert.equal(okManual.status, 200);
    assert.match(okManual.text, /150/);
    assert.match(okManual.text, /HALF/);
  }

  // Stripe ON: discounted Checkout + webhook fulfillment + replay idempotency
  {
    const { db, app, stripeClient } = makeCommerceApp({ stripeOn: true });
    const packId = db.prepare(
      "INSERT INTO pack_products (name, credits, price_cents, stripe_price_id, intro_only) VALUES ('Starter Pack', 5, 100000, 'price_full', 1)"
    ).run().lastInsertRowid;
    const promoId = db.prepare(
      "INSERT INTO promo_codes (code, discount_type, discount_value, applies_to, max_uses) VALUES ('NEW20', 'percent', 20, 'pack', 5)"
    ).run().lastInsertRowid;

    const agent = request.agent(app);
    const _csrf = await csrfToken(agent, '/buy');
    const badPromo = await agent.post(`/buy/pack/${packId}`).type('form')
      .send({ _csrf, email: 'new@test.hk', promo_code: 'INVALID' });
    assert.equal(badPromo.status, 400);

    const res = await agent.post(`/buy/pack/${packId}`).type('form')
      .send({ _csrf, email: 'new@test.hk', promo_code: 'new20' });
    assert.equal(res.status, 303);
    assert.equal(stripeClient.created.length, 1);
    const sessionParams = stripeClient.created[0];
    assert.equal(sessionParams.line_items[0].price_data.unit_amount, 80000);
    assert.match(sessionParams.line_items[0].price_data.product_data.name, /NEW20/);
    assert.equal(sessionParams.metadata.promo_code_id, String(promoId));
    assert.equal(sessionParams.metadata.discount_cents, '20000');

    const whSession = {
      id: 'cs_promo_pack_1',
      amount_total: 80000,
      currency: 'hkd',
      metadata: sessionParams.metadata,
    };
    const wh1 = await postWebhook(app, whSession);
    assert.equal(wh1.status, 200);
    assert.equal(wh1.body.fulfilled, true);

    const wh2 = await postWebhook(app, whSession);
    assert.equal(wh2.status, 200);
    assert.equal(wh2.body.reason, 'already_processed');

    assert.equal(db.prepare('SELECT uses_count FROM promo_codes WHERE id = ?').get(promoId).uses_count, 1);
    const payment = db.prepare('SELECT * FROM payments WHERE stripe_session_id = ?').get('cs_promo_pack_1');
    assert.equal(payment.promo_code_id, promoId);
    assert.equal(payment.discount_cents, 20000);
    assert.equal(payment.amount_cents, 80000);
  }
});

test('online drop-in Checkout redirect, promo discount, credit bypass, and webhook fulfillment', async () => {
  const { db, app, stripeClient } = makeCommerceApp({ stripeOn: true });
  const typeId = makeClassType(db, { name: 'Reformer', price: 20000, capacity: 5 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 48 });
  const promoId = db.prepare(
    "INSERT INTO promo_codes (code, discount_type, discount_value, applies_to) VALUES ('DROP50', 'fixed', 5000, 'drop_in')"
  ).run().lastInsertRowid;

  // Page renders online payment choice & promo input
  const agent = request.agent(app);
  const page = await agent.get(`/class/${instId}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Pay online now \(Stripe\)/);
  assert.match(page.text, /Pay at studio/);
  assert.match(page.text, /name="promo_code"/);
  const _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];

  // Client with existing pack credit does NOT redirect even if pay_mode=online
  const packClient = makeClient(db, { email: 'haspack@test.hk', waiver: true });
  makePass(db, packClient, { total: 5, remaining: 5 });
  const creditRes = await agent.post(`/class/${instId}/book`).type('form')
    .send({ _csrf, email: 'haspack@test.hk', pay_mode: 'online' });
  assert.equal(creditRes.status, 200);
  assert.match(creditRes.text, /1 credit deducted from your class pack/);
  assert.equal(stripeClient.created.length, 0);

  // Invalid promo rolls back cleanly with 400
  const badRes = await agent.post(`/class/${instId}/book`).type('form')
    .send({ _csrf, name: 'Dropper', email: 'dropper@test.hk', waiver_agree: '1', pay_mode: 'online', promo_code: 'BAD' });
  assert.equal(badRes.status, 400);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM bookings WHERE class_instance_id = ? AND status = 'booked'").get(instId).c, 1);

  // Drop-in client choosing Pay online + valid promo -> 303 to Stripe Checkout
  const dropRes = await agent.post(`/class/${instId}/book`).type('form')
    .send({ _csrf, name: 'Dropper', email: 'dropper@test.hk', waiver_agree: '1', pay_mode: 'online', promo_code: 'DROP50' });
  assert.equal(dropRes.status, 303);
  assert.equal(stripeClient.created.length, 1);

  const params = stripeClient.created[0];
  assert.equal(params.mode, 'payment');
  assert.equal(params.line_items[0].price_data.unit_amount, 15000);
  assert.equal(params.metadata.kind, 'drop_in');
  assert.equal(params.metadata.promo_code_id, String(promoId));
  assert.equal(params.metadata.discount_cents, '5000');

  const pendingPay = db.prepare('SELECT * FROM payments WHERE id = ?').get(Number(params.metadata.payment_id));
  assert.equal(pendingPay.status, 'pending');
  assert.equal(pendingPay.amount_cents, 15000);
  assert.equal(pendingPay.promo_code_id, promoId);
  assert.equal(pendingPay.discount_cents, 5000);

  // Webhook completes payment, sets paid_with='drop_in_online', increments promo uses_count once
  const wh1 = await postWebhook(app, {
    id: 'cs_dropin_online_1',
    amount_total: 15000,
    currency: 'hkd',
    metadata: params.metadata,
  });
  assert.equal(wh1.status, 200);
  assert.equal(wh1.body.fulfilled, true);

  const wh2 = await postWebhook(app, {
    id: 'cs_dropin_online_1',
    amount_total: 15000,
    currency: 'hkd',
    metadata: params.metadata,
  });
  assert.equal(wh2.body.reason, 'already_processed');

  const paidPay = db.prepare('SELECT * FROM payments WHERE id = ?').get(pendingPay.id);
  assert.equal(paidPay.status, 'paid');
  assert.equal(paidPay.method, 'stripe');
  assert.equal(paidPay.stripe_session_id, 'cs_dropin_online_1');
  const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(paidPay.booking_id);
  assert.equal(booking.paid_with, 'drop_in_online');
  assert.equal(db.prepare('SELECT uses_count FROM promo_codes WHERE id = ?').get(promoId).uses_count, 1);
});
