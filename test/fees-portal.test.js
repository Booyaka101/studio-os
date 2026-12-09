// Automated late-cancel & no-show fees plus Stripe Billing Portal tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { getSetting, setSetting } from '../src/db/index.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { book, cancelBooking, markAttendance } from '../src/services/booking.js';
import { assessFee, pendingFees, resolveFee } from '../src/services/fees.js';
import { createMailer } from '../src/services/mailer.js';
import { createStripeService, fulfillCheckoutSession } from '../src/services/stripe.js';
import { testDb, makeClient, makeClassType, makeInstance, makePass, csrfToken } from './helpers.js';

const VALID_SIG = 't=123,v1=goodsignature';

function mockStripeClient() {
  const checkoutCreated = [];
  const portalCreated = [];
  return {
    checkoutCreated,
    portalCreated,
    checkout: {
      sessions: {
        create: async (params) => {
          checkoutCreated.push(params);
          return { id: `cs_fee_${checkoutCreated.length}`, url: `https://checkout.stripe.test/fee/${checkoutCreated.length}`, ...params };
        },
      },
    },
    billingPortal: {
      sessions: {
        create: async (params) => {
          portalCreated.push(params);
          return { id: `bps_${portalCreated.length}`, url: `https://billing.stripe.test/session/${portalCreated.length}`, ...params };
        },
      },
    },
    webhooks: {
      constructEvent(rawBody, signature, secret) {
        if (!secret || signature !== VALID_SIG) throw new Error('Invalid signature');
        return JSON.parse(rawBody.toString('utf8'));
      },
    },
  };
}

function makeTestApp({ withStripe = true, settings = {} } = {}) {
  const db = testDb(settings);
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const mockClient = withStripe ? mockStripeClient() : null;
  const stripeService = withStripe
    ? createStripeService({
        env: { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_mock' },
        client: mockClient,
      })
    : createStripeService({ env: {} });
  const mailer = createMailer({ env: {} });
  const app = createApp({ db, mailer, stripeService, env: {} });
  return { db, app, mockClient };
}

test('migration 014 adds stripe_customer_id, fee_charges table, and default fee settings', () => {
  const db = testDb();
  const mig = db.prepare('SELECT version FROM schema_migrations WHERE version = 14').get();
  assert.ok(mig, 'migration 14 recorded');
  const cols = db.prepare('PRAGMA table_info(clients)').all().map((c) => c.name);
  assert.ok(cols.includes('stripe_customer_id'));
  const feeCols = db.prepare('PRAGMA table_info(fee_charges)').all().map((c) => c.name);
  assert.ok(feeCols.includes('kind'));
  assert.ok(feeCols.includes('amount_cents'));
  assert.ok(feeCols.includes('stripe_session_id'));
  assert.equal(getSetting(db, 'late_cancel_fee_cents'), '0');
  assert.equal(getSetting(db, 'no_show_fee_cents'), '0');
});

test('late-cancel fee: created only for late confirmed cancel when setting > 0, and is idempotent', () => {
  const db = testDb({ cancellation_window_hours: '12', late_cancel_fee_cents: '5000' });
  const typeId = makeClassType(db, { capacity: 1 });
  const earlyInst = makeInstance(db, typeId, { hoursFromNow: 48 });
  const lateInst = makeInstance(db, typeId, { hoursFromNow: 4 });
  const lateRefundInst = makeInstance(db, typeId, { hoursFromNow: 4 });

  const c1 = makeClient(db, { email: 'early@t.test' });
  const c2 = makeClient(db, { email: 'late@t.test' });
  const c3 = makeClient(db, { email: 'wait@t.test' });
  const c4 = makeClient(db, { email: 'force@t.test' });
  makePass(db, c1);
  makePass(db, c2);
  makePass(db, c3);
  makePass(db, c4);

  const bEarly = book(db, c1, earlyInst).booking;
  const earlyRes = cancelBooking(db, bEarly.id);
  assert.equal(earlyRes.late, false);
  assert.equal(earlyRes.feeId, null);

  const bLate = book(db, c2, lateInst).booking;
  const bWait = book(db, c3, lateInst).booking;
  assert.equal(bWait.status, 'waitlist');

  // Waitlist cancel never incurs a fee
  const waitRes = cancelBooking(db, bWait.id);
  assert.equal(waitRes.feeId, null);

  // Confirmed late cancel incurs a fee
  const lateRes = cancelBooking(db, bLate.id);
  assert.equal(lateRes.late, true);
  assert.ok(lateRes.feeId, 'feeId returned on late cancel');

  const fee = db.prepare('SELECT * FROM fee_charges WHERE id = ?').get(lateRes.feeId);
  assert.equal(fee.client_id, c2);
  assert.equal(fee.booking_id, bLate.id);
  assert.equal(fee.kind, 'late_cancel');
  assert.equal(fee.amount_cents, 5000);
  assert.equal(fee.status, 'pending');

  // Idempotent on repeat assessment for same booking + kind
  const dup = assessFee(db, { clientId: c2, bookingId: bLate.id, kind: 'late_cancel' });
  assert.equal(dup, null);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM fee_charges WHERE booking_id = ?').get(bLate.id).c, 1);

  // Staff forceRefund waives late-cancel fee assessment
  const bForce = book(db, c4, lateRefundInst).booking;
  const forceRes = cancelBooking(db, bForce.id, { forceRefund: true });
  assert.equal(forceRes.feeId, null);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM fee_charges WHERE booking_id = ?').get(bForce.id).c, 0);
});

test('no-show fee: created on no_show and auto-waived when undone back to attended or booked', () => {
  const db = testDb({ no_show_fee_cents: '8000' });
  const typeId = makeClassType(db, { capacity: 5 });
  const inst = makeInstance(db, typeId, { hoursFromNow: 1 });
  const c1 = makeClient(db, { email: 'noshow1@t.test' });
  const c2 = makeClient(db, { email: 'noshow2@t.test' });
  makePass(db, c1);
  makePass(db, c2);

  const b1 = book(db, c1, inst).booking;
  const b2 = book(db, c2, inst).booking;

  markAttendance(db, b1.id, 'no_show');
  const fees1 = pendingFees(db, { clientId: c1 });
  assert.equal(fees1.length, 1);
  assert.equal(fees1[0].kind, 'no_show');
  assert.equal(fees1[0].amount_cents, 8000);

  // Undoing no_show to attended auto-waives the pending fee
  markAttendance(db, b1.id, 'attended');
  assert.equal(pendingFees(db, { clientId: c1 }).length, 0);
  const row1 = db.prepare('SELECT * FROM fee_charges WHERE booking_id = ?').get(b1.id);
  assert.equal(row1.status, 'waived');
  assert.ok(row1.resolved_at);

  // If fee was already paid, undoing no_show to booked leaves it paid
  markAttendance(db, b2.id, 'no_show');
  const row2Before = db.prepare('SELECT * FROM fee_charges WHERE booking_id = ?').get(b2.id);
  resolveFee(db, row2Before.id, { status: 'paid', method: 'cash', who: 'staff' });
  markAttendance(db, b2.id, 'booked');
  const row2After = db.prepare('SELECT * FROM fee_charges WHERE id = ?').get(row2Before.id);
  assert.equal(row2After.status, 'paid');
});

test('Stripe webhook captures stripe_customer_id and fulfills fee checkout idempotently', async () => {
  const { db, app, mockClient } = makeTestApp({
    withStripe: true,
    settings: { no_show_fee_cents: '10000' },
  });
  const productId = db.prepare(
    "INSERT INTO pack_products (name, credits, price_cents) VALUES ('5 Pack', 5, 50000)"
  ).run().lastInsertRowid;

  // 1. Pack checkout saves customer ID (string form)
  const packRes = await request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_pack_cust',
          customer: 'cus_test_123',
          amount_total: 50000,
          currency: 'hkd',
          metadata: { kind: 'pack', pack_product_id: String(productId), client_email: 'portal@t.test' },
        },
      },
    }));
  assert.equal(packRes.status, 200);
  let client = db.prepare('SELECT * FROM clients WHERE email = ?').get('portal@t.test');
  assert.equal(client.stripe_customer_id, 'cus_test_123');

  // Also handles expanded customer object { id }
  fulfillCheckoutSession(db, {
    id: 'cs_pack_cust_obj',
    customer: { id: 'cus_obj_456' },
    amount_total: 50000,
    currency: 'hkd',
    metadata: { kind: 'pack', pack_product_id: String(productId), client_email: 'obj@t.test' },
  });
  const objClient = db.prepare('SELECT * FROM clients WHERE email = ?').get('obj@t.test');
  assert.equal(objClient.stripe_customer_id, 'cus_obj_456');

  // 2. Assess a no-show fee, pay online from /me, and fulfill via webhook
  const typeId = makeClassType(db);
  const instId = makeInstance(db, typeId, { hoursFromNow: 2 });
  const booking = book(db, client.id, instId).booking;
  markAttendance(db, booking.id, 'no_show');

  const fee = pendingFees(db, { clientId: client.id })[0];
  assert.ok(fee);

  const token = makeMagicToken(db, client.id);
  const agent = request.agent(app);
  const mePage = await agent.get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(mePage.status, 200);
  assert.match(mePage.text, /Manage billing &amp; card/);
  assert.match(mePage.text, /Pending fees/);
  assert.match(mePage.text, /Pay fee online/);

  const csrf = mePage.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const payRes = await agent.post(`/me/fees/${fee.id}/pay`).type('form').send({ _csrf: csrf, token });
  assert.equal(payRes.status, 303);
  assert.match(payRes.headers.location, /^https:\/\/checkout\.stripe\.test\/fee\//);
  assert.equal(mockClient.checkoutCreated[0].metadata.kind, 'fee');
  assert.equal(mockClient.checkoutCreated[0].metadata.fee_id, String(fee.id));

  // Another client cannot pay this fee
  const otherId = makeClient(db, { email: 'other@t.test' });
  const otherToken = makeMagicToken(db, otherId);
  const otherAgent = request.agent(app);
  const otherCsrf = await csrfToken(otherAgent, `/me?token=${encodeURIComponent(otherToken)}`);
  const forbiddenPay = await otherAgent.post(`/me/fees/${fee.id}/pay`).type('form')
    .send({ _csrf: otherCsrf, token: otherToken });
  assert.equal(forbiddenPay.status, 404);

  // Fulfill fee webhook
  const feeWebhookPayload = {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_fee_paid_1',
        amount_total: 10000,
        currency: 'hkd',
        metadata: { kind: 'fee', fee_id: String(fee.id), client_email: 'portal@t.test' },
      },
    },
  };
  const wh1 = await request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify(feeWebhookPayload));
  assert.equal(wh1.status, 200);
  assert.equal(wh1.body.fulfilled, true);
  assert.equal(wh1.body.kind, 'fee');

  const updatedFee = db.prepare('SELECT * FROM fee_charges WHERE id = ?').get(fee.id);
  assert.equal(updatedFee.status, 'paid');
  assert.equal(updatedFee.method, 'stripe');
  assert.equal(updatedFee.stripe_session_id, 'cs_fee_paid_1');
  assert.ok(updatedFee.resolved_at);

  // Replay webhook is idempotent
  const wh2 = await request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify(feeWebhookPayload));
  assert.equal(wh2.status, 200);
  assert.equal(wh2.body.fulfilled, false);
  assert.equal(wh2.body.reason, 'already_processed');

  // 3. Billing Portal redirect
  const portalRes = await agent.post('/me/billing-portal').type('form').send({ _csrf: csrf, token });
  assert.equal(portalRes.status, 303);
  assert.match(portalRes.headers.location, /^https:\/\/billing\.stripe\.test\/session\//);
  assert.equal(mockClient.portalCreated.length, 1);
  assert.equal(mockClient.portalCreated[0].customer, 'cus_test_123');
  assert.match(mockClient.portalCreated[0].return_url, /\/me\?token=/);
});

test('offline parity: /me hides billing portal and shows pay-at-studio note when Stripe is off', async () => {
  const { db, app } = makeTestApp({
    withStripe: false,
    settings: { late_cancel_fee_cents: '4500', cancellation_window_hours: '12' },
  });
  const cId = makeClient(db, { email: 'offline@t.test' });
  db.prepare("UPDATE clients SET stripe_customer_id = 'cus_old' WHERE id = ?").run(cId);
  makePass(db, cId);
  const typeId = makeClassType(db);
  const instId = makeInstance(db, typeId, { hoursFromNow: 2 });
  const booking = book(db, cId, instId).booking;
  cancelBooking(db, booking.id);

  const token = makeMagicToken(db, cId);
  const agent = request.agent(app);
  const meRes = await agent.get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(meRes.status, 200);
  assert.ok(!meRes.text.includes('Manage billing &amp; card'), 'portal hidden when Stripe off');
  assert.match(meRes.text, /Pending fees/);
  assert.match(meRes.text, /Pay at studio/);
  assert.ok(!meRes.text.includes('Pay fee online'));
});

test('admin: settings fee inputs, dashboard & client pending fees, mark paid and waive', async () => {
  const { db, app } = makeTestApp({ withStripe: false });
  const agent = request.agent(app);

  // Unauthenticated fee resolution is blocked
  const unauthRes = await request(app).post('/admin/fees/1/resolve').type('form').send({ status: 'waived' });
  assert.equal(unauthRes.status, 403);

  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.test', password: 'password123', _csrf });

  // Update fee settings via Admin -> Settings
  _csrf = await csrfToken(agent, '/admin/settings');
  const settingsPage = await agent.get('/admin/settings');
  assert.match(settingsPage.text, /name="late_cancel_fee"/);
  assert.match(settingsPage.text, /name="no_show_fee"/);

  const saveRes = await agent.post('/admin/settings').type('form').send({
    _csrf,
    late_cancel_fee: '75.50',
    no_show_fee: '120',
  });
  assert.equal(saveRes.status, 302);
  assert.equal(getSetting(db, 'late_cancel_fee_cents'), '7550');
  assert.equal(getSetting(db, 'no_show_fee_cents'), '12000');

  // Create two pending fees for a client
  const cId = makeClient(db, { name: 'Fee Client', email: 'feeclient@t.test' });
  makePass(db, cId, { total: 5 });
  const typeId = makeClassType(db);
  const inst1 = makeInstance(db, typeId, { hoursFromNow: 2 });
  const inst2 = makeInstance(db, typeId, { hoursFromNow: 3 });
  const b1 = book(db, cId, inst1).booking;
  const b2 = book(db, cId, inst2).booking;
  const cancelRes = cancelBooking(db, b1.id);
  markAttendance(db, b2.id, 'no_show');
  const fee1Id = cancelRes.feeId;
  const fee2Id = db.prepare("SELECT id FROM fee_charges WHERE booking_id = ? AND kind = 'no_show'").get(b2.id).id;

  // Dashboard and Client Profile list both pending fees
  const dashRes = await agent.get('/admin');
  assert.equal(dashRes.status, 200);
  assert.match(dashRes.text, /Pending fees/);
  assert.match(dashRes.text, /Fee Client/);

  const clientRes = await agent.get(`/admin/clients/${cId}`);
  assert.equal(clientRes.status, 200);
  assert.match(clientRes.text, /Pending fees/);
  assert.match(clientRes.text, /Mark paid/);
  assert.match(clientRes.text, /Waive/);

  // Mark fee1 paid with FPS
  _csrf = await csrfToken(agent, `/admin/clients/${cId}`);
  const paidRes = await agent.post(`/admin/fees/${fee1Id}/resolve`).type('form')
    .set('Referer', `/admin/clients/${cId}`)
    .send({ _csrf, status: 'paid', method: 'fps' });
  assert.equal(paidRes.status, 302);
  const f1 = db.prepare('SELECT * FROM fee_charges WHERE id = ?').get(fee1Id);
  assert.equal(f1.status, 'paid');
  assert.equal(f1.method, 'fps');
  assert.ok(f1.resolved_at);

  // Waive fee2 from dashboard
  const waiveRes = await agent.post(`/admin/fees/${fee2Id}/resolve`).type('form')
    .set('Referer', '/admin')
    .send({ _csrf, status: 'waived' });
  assert.equal(waiveRes.status, 302);
  assert.equal(waiveRes.headers.location, '/admin');
  const f2 = db.prepare('SELECT * FROM fee_charges WHERE id = ?').get(fee2Id);
  assert.equal(f2.status, 'waived');
  assert.equal(f2.method, '');
  assert.ok(f2.resolved_at);

  // Payments table remains clean (no fee rows violated payments.what constraint)
  assert.equal(db.prepare('SELECT COUNT(*) c FROM payments').get().c, 0);
});
