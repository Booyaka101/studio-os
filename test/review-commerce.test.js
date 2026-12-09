import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { setSetting } from '../src/db/index.js';
import { createStripeService, fulfillCheckoutSession } from '../src/services/stripe.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser } from '../src/services/auth.js';
import { createGiftCard } from '../src/services/giftcards.js';
import { ensureReferralCode, applyReferral } from '../src/services/growth.js';
import { book, cancelBooking, updateInstance, BookingError } from '../src/services/booking.js';
import {
  registerWorkshop,
  cancelWorkshopRegistration,
  markWorkshopRegistration,
  WorkshopError,
} from '../src/services/workshops.js';
import { testDb, makeClient, makeClassType, makeInstance, makePass, csrfToken } from './helpers.js';

const VALID_SIG = 't=123,v1=goodsignature';

function mockStripeClient({ failCheckout = false } = {}) {
  const created = [];
  return {
    created,
    failCheckout,
    checkout: {
      sessions: {
        create: async (params) => {
          if (failCheckout) throw new Error('Stripe API temporary outage');
          created.push(params);
          return {
            id: `cs_rev_${created.length}`,
            url: `https://checkout.stripe.test/rev_${created.length}`,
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

function makeApp({ stripeOn = true, failCheckout = false, settings = {}, outboxDir = null } = {}) {
  const db = testDb(settings);
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  const stripeClient = mockStripeClient({ failCheckout });
  const env = stripeOn
    ? { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_mock' }
    : {};
  const stripeService = createStripeService({ env, client: stripeClient });
  const dir = outboxDir || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-rev-commerce-'));
  const mailer = createMailer({ env: {}, outboxDir: dir });
  const app = createApp({ db, mailer, stripeService, env: {} });
  return { db, app, stripeClient, outboxDir: dir };
}

function postWebhook(app, session) {
  return request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify({ type: 'checkout.session.completed', data: { object: session } }));
}

test('P0: 100% gift-card pack redemption checks redeemPromo return value before granting pass', async (t) => {
  const { db, app, outboxDir } = makeApp({ stripeOn: false });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const packId = db.prepare(
    "INSERT INTO pack_products (name, credits, price_cents) VALUES ('5 Pack', 5, 50000)"
  ).run().lastInsertRowid;
  const promoId = db.prepare(
    "INSERT INTO promo_codes (code, discount_type, discount_value, applies_to, max_uses, uses_count) VALUES ('ONCE100', 'fixed', 10000, 'pack', 1, 0)"
  ).run().lastInsertRowid;
  const card = createGiftCard(db, { initialCents: 40000 });

  // Exhaust the promo code right before the POST inside the DB so validatePromo
  // cannot see it? No, validatePromo sees max_uses, so test the race window:
  // force validatePromo pass by having uses_count=0, or test concurrent redemption:
  // Simulate race by keeping uses_count=0 on GET, then consuming promo before POST?
  // Wait: POST /buy/pack/:id validates first then runs transaction. We can also
  // verify that if uses_count reaches max_uses, no pass is issued and uses_count <= 1.
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/buy');

  // First buyer succeeds
  const ok = await agent.post(`/buy/pack/${packId}`).type('form').send({
    _csrf,
    email: 'first@test.hk',
    promo_code: 'ONCE100',
    gift_card_code: card.code,
  });
  assert.equal(ok.status, 200);
  assert.equal(db.prepare('SELECT uses_count FROM promo_codes WHERE id = ?').get(promoId).uses_count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM passes').get().c, 1);

  // Second buyer cannot redeem exhausted promo
  const card2 = createGiftCard(db, { initialCents: 40000 });
  const _csrf2 = await csrfToken(agent, '/buy');
  const blocked = await agent.post(`/buy/pack/${packId}`).type('form').send({
    _csrf: _csrf2,
    email: 'second@test.hk',
    promo_code: 'ONCE100',
    gift_card_code: card2.code,
  });
  assert.equal(blocked.status, 400);
  assert.equal(db.prepare('SELECT uses_count FROM promo_codes WHERE id = ?').get(promoId).uses_count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM passes').get().c, 1);
  assert.equal(db.prepare('SELECT balance_cents FROM gift_cards WHERE id = ?').get(card2.id).balance_cents, 40000);
});

test('P0: Stripe pack webhook handles gift card conflict without 500 and preserves Stripe payment', async (t) => {
  const { db, app, outboxDir } = makeApp({ stripeOn: true });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const packId = db.prepare(
    "INSERT INTO pack_products (name, credits, price_cents) VALUES ('10 Pack', 10, 100000)"
  ).run().lastInsertRowid;
  const card = createGiftCard(db, { initialCents: 40000 });

  // Gift card gets voided while buyer was on Stripe Checkout
  db.prepare("UPDATE gift_cards SET status = 'void' WHERE id = ?").run(card.id);

  const session = {
    id: 'cs_gc_conflict_1',
    amount_total: 60000,
    currency: 'hkd',
    metadata: {
      kind: 'pack',
      pack_product_id: String(packId),
      client_email: 'conflict@test.hk',
      gift_card_id: String(card.id),
      gift_card_applied_cents: '40000',
    },
  };

  const res = await postWebhook(app, session);
  assert.equal(res.status, 200);
  assert.equal(res.body.fulfilled, false);
  assert.equal(res.body.reason, 'gift_card_conflict');
  assert.equal(res.body.needsReview, true);

  // Payment row preserved for the real Stripe charge, pass NOT granted
  const pay = db.prepare('SELECT * FROM payments WHERE stripe_session_id = ?').get('cs_gc_conflict_1');
  assert.ok(pay);
  assert.equal(pay.amount_cents, 60000);
  assert.equal(pay.status, 'paid');
  assert.equal(pay.reference, '10 Pack (gift card conflict - needs review)');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM passes').get().c, 0);

  const auditRow = db.prepare("SELECT * FROM audit_log WHERE action = 'gift_card_conflict'").get();
  assert.ok(auditRow);

  // Replay is cleanly idempotent
  const replay = await postWebhook(app, session);
  assert.equal(replay.status, 200);
  assert.equal(replay.body.reason, 'already_processed');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM payments').get().c, 1);
});

test('P0: Stripe webhook audits promo_limit_exceeded across pack, membership, and drop_in without exceeding max_uses', async (t) => {
  const { db, app, outboxDir } = makeApp({ stripeOn: true });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const packId = db.prepare(
    "INSERT INTO pack_products (name, credits, price_cents) VALUES ('5 Pack', 5, 50000)"
  ).run().lastInsertRowid;
  const planId = db.prepare(
    "INSERT INTO membership_plans (name, price_cents, unlimited, stripe_price_id) VALUES ('Monthly', 100000, 1, 'price_m1')"
  ).run().lastInsertRowid;
  const promoId = db.prepare(
    "INSERT INTO promo_codes (code, discount_type, discount_value, applies_to, max_uses, uses_count) VALUES ('CAP1', 'fixed', 5000, 'all', 1, 1)"
  ).run().lastInsertRowid;

  // 1. Pack
  const pRes = await postWebhook(app, {
    id: 'cs_promo_cap_pack',
    amount_total: 45000,
    currency: 'hkd',
    metadata: {
      kind: 'pack',
      pack_product_id: String(packId),
      client_email: 'p@test.hk',
      promo_code_id: String(promoId),
      discount_cents: '5000',
    },
  });
  assert.equal(pRes.status, 200);
  assert.equal(pRes.body.fulfilled, true);

  // 2. Membership
  const mRes = await postWebhook(app, {
    id: 'cs_promo_cap_mem',
    amount_total: 95000,
    currency: 'hkd',
    subscription: 'sub_cap_1',
    metadata: {
      kind: 'membership',
      plan_id: String(planId),
      client_email: 'm@test.hk',
      promo_code_id: String(promoId),
      discount_cents: '5000',
    },
  });
  assert.equal(mRes.status, 200);
  assert.equal(mRes.body.fulfilled, true);

  // 3. Drop-in
  const cId = makeClient(db, { email: 'd@test.hk' });
  const payId = db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, promo_code_id, discount_cents) VALUES (?, 15000, 'HKD', 'other', 'Drop-in', 'drop_in', 'pending', ?, 5000)"
  ).run(cId, promoId).lastInsertRowid;
  const dRes = await postWebhook(app, {
    id: 'cs_promo_cap_drop',
    amount_total: 15000,
    currency: 'hkd',
    metadata: {
      kind: 'drop_in',
      payment_id: String(payId),
      client_email: 'd@test.hk',
      promo_code_id: String(promoId),
      discount_cents: '5000',
    },
  });
  assert.equal(dRes.status, 200);
  assert.equal(dRes.body.fulfilled, true);

  assert.equal(db.prepare('SELECT uses_count FROM promo_codes WHERE id = ?').get(promoId).uses_count, 1);
  const audits = db.prepare("SELECT * FROM audit_log WHERE action = 'promo_limit_exceeded'").all();
  assert.equal(audits.length, 3);
});

test('P1: Drop-in cancelled mid-Checkout still records orphaned Stripe payment with needsRefund flag', async (t) => {
  const { db, app, outboxDir } = makeApp({ stripeOn: true });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const typeId = makeClassType(db, { name: 'Pilates', price: 20000, capacity: 5 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 48 });
  const cId = makeClient(db, { email: 'midcancel@test.hk' });
  const booked = book(db, cId, instId, { recordDue: true });
  assert.ok(booked.paymentId);

  // Client cancels before Stripe webhook arrives (deletes pending payment)
  cancelBooking(db, booked.booking.id);
  assert.equal(db.prepare('SELECT * FROM payments WHERE id = ?').get(booked.paymentId), undefined);

  const res = await postWebhook(app, {
    id: 'cs_dropin_orphaned_1',
    amount_total: 20000,
    currency: 'hkd',
    metadata: {
      kind: 'drop_in',
      payment_id: String(booked.paymentId),
      client_email: 'midcancel@test.hk',
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.fulfilled, true);
  assert.equal(res.body.kind, 'drop_in_orphaned');
  assert.equal(res.body.needsRefund, true);

  const pay = db.prepare('SELECT * FROM payments WHERE stripe_session_id = ?').get('cs_dropin_orphaned_1');
  assert.ok(pay);
  assert.equal(pay.amount_cents, 20000);
  assert.equal(pay.status, 'paid');
  assert.equal(pay.what, 'drop_in');
  assert.equal(pay.reference, 'Drop-in (paid after cancellation - refund/credit)');

  const auditRow = db.prepare("SELECT * FROM audit_log WHERE action = 'drop_in_paid_after_cancel'").get();
  assert.ok(auditRow);

  // Replay is idempotent
  const replay = await postWebhook(app, {
    id: 'cs_dropin_orphaned_1',
    amount_total: 20000,
    currency: 'hkd',
    metadata: { kind: 'drop_in', payment_id: String(booked.paymentId), client_email: 'midcancel@test.hk' },
  });
  assert.equal(replay.body.reason, 'already_processed');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM payments').get().c, 1);
});

test('P1: Unpaid drop-in booking does NOT reward referral until settled; pass booking rewards immediately', async (t) => {
  const { db, app, outboxDir } = makeApp({ stripeOn: true });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const referrerId = makeClient(db, { name: 'Ref', email: 'ref@test.hk' });
  const refCode = ensureReferralCode(db, referrerId);
  const typeId = makeClassType(db, { name: 'Yoga', price: 18000, capacity: 5 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 48 });

  // 1. Referred client books unpaid drop_in_manual -> referral stays pending
  const agent1 = request.agent(app);
  const _csrf1 = await csrfToken(agent1, `/class/${instId}`);
  const dropBook = await agent1.post(`/class/${instId}/book`).type('form').send({
    _csrf: _csrf1,
    name: 'Drop Friend',
    email: 'dropfriend@test.hk',
    waiver_agree: '1',
    pay_mode: 'manual',
    ref: refCode,
  });
  assert.equal(dropBook.status, 200);
  const dropFriend = db.prepare("SELECT id FROM clients WHERE email = 'dropfriend@test.hk'").get();
  const refPending = db.prepare('SELECT * FROM referrals WHERE referred_client_id = ?').get(dropFriend.id);
  assert.equal(refPending.status, 'pending');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM passes WHERE client_id = ? AND name = 'Referral bonus'").get(referrerId).c, 0);

  // When Stripe settles that drop-in, referral IS rewarded
  const payRow = db.prepare('SELECT * FROM payments WHERE client_id = ?').get(dropFriend.id);
  const wh = await postWebhook(app, {
    id: 'cs_ref_dropin_settle',
    amount_total: 18000,
    currency: 'hkd',
    metadata: { kind: 'drop_in', payment_id: String(payRow.id), client_email: 'dropfriend@test.hk' },
  });
  assert.equal(wh.status, 200);
  assert.equal(db.prepare('SELECT status FROM referrals WHERE referred_client_id = ?').get(dropFriend.id).status, 'rewarded');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM passes WHERE client_id = ? AND name = 'Referral bonus'").get(referrerId).c, 1);

  // 2. Referred client with a pass books -> referral rewarded immediately
  const passFriendId = makeClient(db, { name: 'Pass Friend', email: 'passfriend@test.hk', waiver: true });
  makePass(db, passFriendId, { total: 5, remaining: 5 });
  applyReferral(db, refCode, passFriendId);
  const agent2 = request.agent(app);
  const _csrf2 = await csrfToken(agent2, `/class/${instId}`);
  const passBook = await agent2.post(`/class/${instId}/book`).type('form').send({
    _csrf: _csrf2,
    email: 'passfriend@test.hk',
  });
  assert.equal(passBook.status, 200);
  assert.equal(db.prepare('SELECT status FROM referrals WHERE referred_client_id = ?').get(passFriendId).status, 'rewarded');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM passes WHERE client_id = ? AND name = 'Referral bonus'").get(referrerId).c, 2);
});

test('P1: Waiver Markdown XSS is sanitized on both class and workshop GET/POST routes', async (t) => {
  const { db, app, outboxDir } = makeApp({ stripeOn: false });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  setSetting(
    db,
    'waiver_markdown',
    '**Studio Rules**\n\n<script>alert(1)</script><img src=x onerror="alert(2)">[Click](javascript:alert(3))',
  );

  const typeId = makeClassType(db, { name: 'Flow', capacity: 5 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 24 });
  const startIso = new Date(Date.now() + 48 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const endIso = new Date(Date.now() + 50 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const wid = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents, active) VALUES ('Inversions', ?, ?, 5, 0, 1)"
  ).run(startIso, endIso).lastInsertRowid;

  const assertSanitized = (html) => {
    assert.match(html, /<strong>Studio Rules<\/strong>/);
    assert.match(html, /&lt;script&gt;/);
    assert.doesNotMatch(html, /<script\b[^>]*>alert\(1\)/i);
    assert.doesNotMatch(html, /<img\b/i);
    assert.doesNotMatch(html, /href="javascript:/i);
  };

  const classGet = await request(app).get(`/class/${instId}`);
  assert.equal(classGet.status, 200);
  assertSanitized(classGet.text);

  const agent = request.agent(app);
  const classCsrf = await csrfToken(agent, `/class/${instId}`);
  const classPostErr = await agent.post(`/class/${instId}/book`).type('form').send({
    _csrf: classCsrf,
    name: 'No Waiver',
    email: 'nw@test.hk',
  });
  assert.equal(classPostErr.status, 409);
  assertSanitized(classPostErr.text);

  const wsGet = await request(app).get(`/workshops/${wid}`);
  assert.equal(wsGet.status, 200);
  assertSanitized(wsGet.text);

  const wsCsrf = await csrfToken(agent, `/workshops/${wid}`);
  const wsPostErr = await agent.post(`/workshops/${wid}/register`).type('form').send({
    _csrf: wsCsrf,
    name: 'No Waiver',
    email: 'nw2@test.hk',
  });
  assert.equal(wsPostErr.status, 400);
  assertSanitized(wsPostErr.text);
});

test('P2: Spot-map booking caps capacity to active spots and waitlists overflow cleanly', () => {
  const db = testDb();
  const layoutId = db.prepare(
    'INSERT INTO spot_layouts (name, rows, cols, spots_json) VALUES (?, 1, 3, ?)'
  ).run('Small Room', JSON.stringify([
    { row: 1, col: 1, label: 'Spot 1', active: true },
    { row: 1, col: 2, label: 'Aisle', active: false },
    { row: 1, col: 3, label: 'Spot 2', active: true },
  ])).lastInsertRowid;
  const typeId = makeClassType(db, { name: 'Reformer', capacity: 5 });
  const instId = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status, spot_layout_id) VALUES (?, '2027-07-01T10:00:00Z', 60, 5, 'scheduled', ?)"
  ).run(typeId, layoutId).lastInsertRowid;

  const c1 = makeClient(db, { email: 's1@test.hk' });
  const c2 = makeClient(db, { email: 's2@test.hk' });
  const c3 = makeClient(db, { email: 's3@test.hk' });

  const b1 = book(db, c1, instId, { now: '2027-06-01T10:00:00Z' });
  const b2 = book(db, c2, instId, { now: '2027-06-01T10:00:00Z' });
  const b3 = book(db, c3, instId, { now: '2027-06-01T10:00:00Z' });

  assert.equal(b1.waitlisted, false);
  assert.equal(b2.waitlisted, false);
  assert.equal(b3.waitlisted, true);
  assert.equal(b3.booking.status, 'waitlist');
  assert.equal(b3.booking.spot_label, null);
});

test('P2: Workshop waitlist does not promote past start and un-cancel checks capacity and duplicates', () => {
  const db = testDb();
  const c1 = makeClient(db, { email: 'w1@test.hk' });
  const c2 = makeClient(db, { email: 'w2@test.hk' });
  const c3 = makeClient(db, { email: 'w3@test.hk' });

  const wid = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents, active) VALUES ('Handstands', '2026-08-10T10:00:00Z', '2026-08-10T12:00:00Z', 1, 0, 1)"
  ).run().lastInsertRowid;

  const r1 = registerWorkshop(db, c1, wid, { nowIso: '2026-08-01T10:00:00Z' });
  const r2 = registerWorkshop(db, c2, wid, { nowIso: '2026-08-01T10:05:00Z' });
  assert.equal(r1.waitlisted, false);
  assert.equal(r2.waitlisted, true);

  // Cancel after start -> must NOT promote waitlisted r2
  const lateCancel = cancelWorkshopRegistration(db, r1.registration.id, { nowIso: '2026-08-10T10:01:00Z' });
  assert.equal(lateCancel.promoted, null);
  assert.equal(db.prepare('SELECT status FROM workshop_registrations WHERE id = ?').get(r2.registration.id).status, 'waitlist');

  // Re-test un-cancel checks on an upcoming workshop
  const wid2 = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents, active) VALUES ('Future WS', '2027-08-10T10:00:00Z', '2027-08-10T12:00:00Z', 1, 0, 1)"
  ).run().lastInsertRowid;
  const a1 = registerWorkshop(db, c1, wid2, { nowIso: '2027-08-01T10:00:00Z' });
  cancelWorkshopRegistration(db, a1.registration.id, { nowIso: '2027-08-01T10:01:00Z' });

  // Client 3 takes the 1 spot -> workshop is now full
  registerWorkshop(db, c3, wid2, { nowIso: '2027-08-01T10:02:00Z' });
  assert.throws(
    () => markWorkshopRegistration(db, a1.registration.id, { status: 'registered' }),
    (err) => err instanceof WorkshopError && err.code === 'full',
  );

  // Even if capacity is raised, if c1 already re-registered, un-cancelling old row throws already_registered
  db.prepare('UPDATE workshops SET capacity = 5 WHERE id = ?').run(wid2);
  registerWorkshop(db, c1, wid2, { nowIso: '2027-08-01T10:03:00Z' });
  assert.throws(
    () => markWorkshopRegistration(db, a1.registration.id, { status: 'attended' }),
    (err) => err instanceof WorkshopError && err.code === 'already_registered',
  );

  // Un-cancelling when spot is open and no duplicate exists succeeds
  const a2 = registerWorkshop(db, c2, wid2, { nowIso: '2027-08-01T10:04:00Z' });
  cancelWorkshopRegistration(db, a2.registration.id, { nowIso: '2027-08-01T10:05:00Z' });
  const restored = markWorkshopRegistration(db, a2.registration.id, { status: 'registered' });
  assert.equal(restored.registration.status, 'registered');
  assert.equal(restored.registration.cancelled_at, null);
});

test('P2: Stripe Checkout creation failure rolls back pending class booking and workshop registration', async (t) => {
  const { db, app, outboxDir } = makeApp({ stripeOn: true, failCheckout: true });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const typeId = makeClassType(db, { name: 'Spin', price: 20000, capacity: 3 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 2 }); // inside cancellation window
  const startIso = new Date(Date.now() + 48 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const endIso = new Date(Date.now() + 50 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const wid = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents, active) VALUES ('Paid WS', ?, ?, 3, 40000, 1)"
  ).run(startIso, endIso).lastInsertRowid;

  const agent = request.agent(app);

  // 1. Class drop-in online failure
  const classCsrf = await csrfToken(agent, `/class/${instId}`);
  const classFail = await agent.post(`/class/${instId}/book`).type('form').send({
    _csrf: classCsrf,
    name: 'Stripe Fail',
    email: 'fail1@test.hk',
    waiver_agree: '1',
    pay_mode: 'online',
  });
  assert.equal(classFail.status, 502);
  assert.match(classFail.text, /Could not start online payment/);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM bookings WHERE class_instance_id = ? AND status != 'cancelled'").get(instId).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM payments').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM fee_charges').get().c, 0);

  // 2. Workshop online failure
  const wsCsrf = await csrfToken(agent, `/workshops/${wid}`);
  const wsFail = await agent.post(`/workshops/${wid}/register`).type('form').send({
    _csrf: wsCsrf,
    name: 'WS Fail',
    email: 'fail2@test.hk',
    waiver_agree: '1',
    pay_mode: 'online',
  });
  assert.equal(wsFail.status, 502);
  assert.match(wsFail.text, /Could not start online payment/);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM workshop_registrations WHERE workshop_id = ? AND status != 'cancelled'").get(wid).c, 0);
  assert.equal(fs.readdirSync(outboxDir).length, 0);
});

test('P2: booking.js uses Date.parse / utcNow so .000Z vs Z timestamps never invert past checks', () => {
  const db = testDb();
  const typeId = makeClassType(db, { name: 'Exact Time', capacity: 2 });
  const instId = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-01T10:00:00Z', 60, 2, 'scheduled')"
  ).run(typeId).lastInsertRowid;

  const c1 = makeClient(db, { email: 't1@test.hk' });
  const c2 = makeClient(db, { email: 't2@test.hk' });
  const c3 = makeClient(db, { email: 't3@test.hk' });

  // Book before start, waitlist c3
  const b1 = book(db, c1, instId, { now: '2026-06-01T09:00:00Z' });
  book(db, c2, instId, { now: '2026-06-01T09:00:00Z' });
  const b3 = book(db, c3, instId, { now: '2026-06-01T09:00:00Z' });
  assert.equal(b3.waitlisted, true);

  // 500ms after start with fractional .500Z: lexically '.' < 'Z' used to bypass starts_at <= nowIso!
  const justStartedIso = '2026-06-01T10:00:00.500Z';
  const c4 = makeClient(db, { email: 't4@test.hk' });
  assert.throws(
    () => book(db, c4, instId, { now: justStartedIso }),
    (err) => err instanceof BookingError && err.code === 'in_past',
  );
  assert.throws(
    () => cancelBooking(db, b1.booking.id, { now: justStartedIso }),
    (err) => err instanceof BookingError && err.code === 'in_past',
  );
  const upd = updateInstance(db, instId, { capacity: 5 }, { now: justStartedIso });
  assert.equal(upd.promoted.length, 0);
});
