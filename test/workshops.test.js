import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createStripeService, fulfillCheckoutSession } from '../src/services/stripe.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser } from '../src/services/auth.js';
import {
  listWorkshops,
  getWorkshop,
  registerWorkshop,
  cancelWorkshopRegistration,
  markWorkshopRegistration,
  fulfillWorkshopCheckout,
  WorkshopError,
} from '../src/services/workshops.js';
import { testDb, makeClient, csrfToken } from './helpers.js';

const VALID_SIG = 't=123,v1=goodsignature';

function mockStripeClient() {
  const created = [];
  return {
    created,
    checkout: {
      sessions: {
        create: async (params) => {
          created.push(params);
          return { id: `cs_ws_${created.length}`, url: 'https://checkout.stripe.test/ws-session', ...params };
        },
      },
    },
    webhooks: {
      constructEvent(rawBody, signature, secret) {
        if (!secret) throw new Error('no webhook secret');
        if (signature !== VALID_SIG) throw new Error('Invalid signature');
        return JSON.parse(rawBody.toString('utf8'));
      },
    },
  };
}

function makeWorkshop(db, overrides = {}) {
  const futureStart = new Date(Date.now() + 72 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const futureEnd = new Date(Date.now() + 78 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const w = {
    title: 'Weekend Inversion Intensive',
    description: 'Deep dive into handstands and forearm stands.',
    instructor_id: null,
    starts_at: futureStart,
    ends_at: futureEnd,
    sessions_notes: 'Day 1: Wrist prep and alignment\nDay 2: Press handstands',
    capacity: 2,
    price_cents: 45000,
    stripe_price_id: null,
    active: 1,
    ...overrides,
  };
  return db.prepare(
    `INSERT INTO workshops (title, description, instructor_id, starts_at, ends_at, sessions_notes, capacity, price_cents, stripe_price_id, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    w.title, w.description, w.instructor_id, w.starts_at, w.ends_at,
    w.sessions_notes, w.capacity, w.price_cents, w.stripe_price_id, w.active,
  ).lastInsertRowid;
}

function makeApp({ withStripe = false, outboxDir = null } = {}) {
  const db = testDb();
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const stripeClient = withStripe ? mockStripeClient() : null;
  const stripeService = createStripeService({
    env: withStripe
      ? { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_mock' }
      : {},
    client: stripeClient,
  });
  const dir = outboxDir || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-os-ws-mail-'));
  const mailer = createMailer({ env: {}, outboxDir: dir });
  const app = createApp({ db, mailer, stripeService, env: {} });
  return { db, app, stripeClient, outboxDir: dir };
}

test('migration 011 registers version 11 and creates workshop tables with constraints', () => {
  const db = testDb();
  const mig = db.prepare('SELECT version FROM schema_migrations WHERE version = 11').get();
  assert.equal(mig.version, 11);

  assert.throws(
    () => db.prepare("INSERT INTO workshops (title, starts_at, ends_at, capacity) VALUES ('Bad', '2027-01-01T10:00:00Z', '2027-01-01T12:00:00Z', 0)").run(),
    /CHECK constraint/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO workshops (title, starts_at, ends_at, price_cents) VALUES ('Bad', '2027-01-01T10:00:00Z', '2027-01-01T12:00:00Z', -10)").run(),
    /CHECK constraint/,
  );
});

test('listWorkshops filters upcoming/active and aggregates counts and instructor', () => {
  const db = testDb();
  const instId = db.prepare("INSERT INTO instructors (name) VALUES ('Maya Lin')").run().lastInsertRowid;
  const nowIso = '2026-06-01T10:00:00Z';

  const upcomingId = makeWorkshop(db, {
    title: 'Upcoming Active',
    instructor_id: instId,
    starts_at: '2026-06-10T10:00:00Z',
    ends_at: '2026-06-10T16:00:00Z',
    capacity: 1,
    active: 1,
  });
  makeWorkshop(db, {
    title: 'Past Active',
    starts_at: '2026-05-01T10:00:00Z',
    ends_at: '2026-05-01T16:00:00Z',
    active: 1,
  });
  makeWorkshop(db, {
    title: 'Upcoming Inactive',
    starts_at: '2026-06-15T10:00:00Z',
    ends_at: '2026-06-15T16:00:00Z',
    active: 0,
  });

  const c1 = makeClient(db, { email: 'a@t.test' });
  const c2 = makeClient(db, { email: 'b@t.test' });
  registerWorkshop(db, c1, upcomingId, { nowIso });
  registerWorkshop(db, c2, upcomingId, { nowIso });

  const pub = listWorkshops(db, { upcomingOnly: true, includeInactive: false, nowIso });
  assert.equal(pub.length, 1);
  assert.equal(pub[0].title, 'Upcoming Active');
  assert.equal(pub[0].instructor_name, 'Maya Lin');
  assert.equal(pub[0].registered_count, 1);
  assert.equal(pub[0].waitlist_count, 1);

  const all = listWorkshops(db, { upcomingOnly: false, includeInactive: true, nowIso });
  assert.equal(all.length, 3);
});

test('registerWorkshop enforces active/past/duplicate, free comp default, and FIFO waitlist promotion', () => {
  const db = testDb();
  const nowIso = '2026-06-01T10:00:00Z';
  const c1 = makeClient(db, { email: 'c1@t.test' });
  const c2 = makeClient(db, { email: 'c2@t.test' });
  const c3 = makeClient(db, { email: 'c3@t.test' });

  const freeId = makeWorkshop(db, {
    title: 'Community Meditation',
    starts_at: '2026-06-05T10:00:00Z',
    ends_at: '2026-06-05T12:00:00Z',
    capacity: 1,
    price_cents: 0,
  });

  const r1 = registerWorkshop(db, c1, freeId, { nowIso });
  assert.equal(r1.waitlisted, false);
  assert.equal(r1.registration.status, 'registered');
  assert.equal(r1.registration.payment_status, 'comp');
  assert.equal(r1.registration.amount_cents, 0);

  assert.throws(
    () => registerWorkshop(db, c1, freeId, { nowIso }),
    (err) => err instanceof WorkshopError && err.code === 'already_registered',
  );

  const r2 = registerWorkshop(db, c2, freeId, { nowIso: '2026-06-01T10:01:00Z' });
  const r3 = registerWorkshop(db, c3, freeId, { nowIso: '2026-06-01T10:02:00Z' });
  assert.equal(r2.waitlisted, true);
  assert.equal(r3.waitlisted, true);

  // Cancel c1 -> c2 promoted FIFO, c3 stays waitlisted.
  const cancelled = cancelWorkshopRegistration(db, r1.registration.id, { nowIso: '2026-06-01T11:00:00Z' });
  assert.equal(cancelled.registration.status, 'cancelled');
  assert.ok(cancelled.registration.cancelled_at);
  assert.equal(cancelled.promoted.id, r2.registration.id);
  assert.equal(cancelled.promoted.status, 'registered');

  const r3Row = db.prepare('SELECT status FROM workshop_registrations WHERE id = ?').get(r3.registration.id);
  assert.equal(r3Row.status, 'waitlist');

  // Re-registering after cancel works cleanly (partial unique index ignores cancelled).
  const r1Again = registerWorkshop(db, c1, freeId, { nowIso: '2026-06-01T12:00:00Z' });
  assert.equal(r1Again.waitlisted, true);

  // Inactive and past workshops are rejected.
  const inactiveId = makeWorkshop(db, {
    starts_at: '2026-06-05T10:00:00Z',
    ends_at: '2026-06-05T12:00:00Z',
    active: 0,
  });
  assert.throws(
    () => registerWorkshop(db, c1, inactiveId, { nowIso }),
    (err) => err instanceof WorkshopError && err.code === 'inactive',
  );

  const pastId = makeWorkshop(db, {
    starts_at: '2026-05-05T10:00:00Z',
    ends_at: '2026-05-05T12:00:00Z',
    active: 1,
  });
  assert.throws(
    () => registerWorkshop(db, c1, pastId, { nowIso }),
    (err) => err instanceof WorkshopError && err.code === 'in_past',
  );
});

test('markWorkshopRegistration updates status and payment_status and triggers FIFO promotion on cancel', () => {
  const db = testDb();
  const nowIso = '2026-06-01T10:00:00Z';
  const c1 = makeClient(db, { email: 'm1@t.test' });
  const c2 = makeClient(db, { email: 'm2@t.test' });
  const wid = makeWorkshop(db, {
    starts_at: '2026-06-10T10:00:00Z',
    ends_at: '2026-06-10T14:00:00Z',
    capacity: 1,
    price_cents: 25000,
  });

  const reg1 = registerWorkshop(db, c1, wid, { nowIso });
  const reg2 = registerWorkshop(db, c2, wid, { nowIso });
  assert.equal(reg1.registration.payment_status, 'pending');

  const marked = markWorkshopRegistration(db, reg1.registration.id, { status: 'attended', paymentStatus: 'paid' });
  assert.equal(marked.registration.status, 'attended');
  assert.equal(marked.registration.payment_status, 'paid');

  const cancelled = markWorkshopRegistration(db, reg1.registration.id, { status: 'cancelled' });
  assert.equal(cancelled.registration.status, 'cancelled');
  assert.equal(cancelled.promoted.id, reg2.registration.id);
});

test('public routes: list, detail, ICS download, waiver enforcement, confirmation email, and waitlist', async (t) => {
  const { db, app, outboxDir } = makeApp({ withStripe: false });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = db.prepare("INSERT INTO instructors (name) VALUES ('Sora Chen')").run().lastInsertRowid;
  const wid = makeWorkshop(db, {
    title: 'Arm Balance Series',
    description: 'Two-day progressive clinic.',
    sessions_notes: 'Sat: Crow & Crane\nSun: Firefly & Eight-Angle',
    instructor_id: instId,
    capacity: 1,
    price_cents: 38000,
  });

  const listRes = await request(app).get('/workshops');
  assert.equal(listRes.status, 200);
  assert.match(listRes.text, /Arm Balance Series/);
  assert.match(listRes.text, /Sora Chen/);
  assert.match(listRes.text, /1 spot left/);

  const detailRes = await request(app).get(`/workshops/${wid}`);
  assert.equal(detailRes.status, 200);
  assert.match(detailRes.text, /Two-day progressive clinic/);
  assert.match(detailRes.text, /Sat: Crow &amp; Crane/);
  assert.match(detailRes.text, /Add to calendar \(\.ics\)/);
  // Stripe is off so online payment radio is hidden.
  assert.doesNotMatch(detailRes.text, /Pay online now \(Stripe\)/);

  const icsRes = await request(app).get(`/workshops/${wid}.ics`);
  assert.equal(icsRes.status, 200);
  assert.match(icsRes.headers['content-type'], /text\/calendar/);
  assert.match(icsRes.text, /BEGIN:VCALENDAR/);
  assert.match(icsRes.text, /SUMMARY:Arm Balance Series/);

  // New client without waiver -> 400
  const agent = request.agent(app);
  const csrf = await csrfToken(agent, `/workshops/${wid}`);
  const noWaiver = await agent.post(`/workshops/${wid}/register`).type('form').send({
    name: 'First Timer',
    email: 'first@test.hk',
    _csrf: csrf,
  });
  assert.equal(noWaiver.status, 400);
  assert.match(noWaiver.text, /waiver/i);

  // Agree to waiver -> registered + email + ICS attachment in outbox
  const ok = await agent.post(`/workshops/${wid}/register`).type('form').send({
    name: 'First Timer',
    email: 'first@test.hk',
    waiver_agree: '1',
    _csrf: csrf,
  });
  assert.equal(ok.status, 200);
  assert.match(ok.text, /You're registered!/);
  assert.match(ok.text, /Add to calendar \(\.ics\)/);

  const client = db.prepare('SELECT * FROM clients WHERE email = ?').get('first@test.hk');
  assert.ok(client.waiver_signed_at);
  const reg = db.prepare('SELECT * FROM workshop_registrations WHERE workshop_id = ? AND client_id = ?').get(wid, client.id);
  assert.equal(reg.status, 'registered');
  assert.equal(reg.payment_status, 'pending');

  const emlFiles = fs.readdirSync(outboxDir);
  assert.equal(emlFiles.length, 1);
  const eml = fs.readFileSync(path.join(outboxDir, emlFiles[0]), 'utf8');
  assert.match(eml, /Workshop registered: Arm Balance Series/);
  assert.match(eml, /text\/calendar; method=REQUEST/);

  // Second client hits full workshop -> waitlist
  const agent2 = request.agent(app);
  const csrf2 = await csrfToken(agent2, `/workshops/${wid}`);
  const wl = await agent2.post(`/workshops/${wid}/register`).type('form').send({
    name: 'Second Timer',
    email: 'second@test.hk',
    waiver_agree: '1',
    _csrf: csrf2,
  });
  assert.equal(wl.status, 200);
  assert.match(wl.text, /workshop waitlist/i);
  assert.match(wl.text, /#1 in line/);
});

test('Stripe workshop checkout redirects 303 and webhook fulfills idempotently without touching payments table', async (t) => {
  const { db, app, stripeClient, outboxDir } = makeApp({ withStripe: true });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const wid = makeWorkshop(db, {
    title: 'Breathwork Immersion',
    capacity: 4,
    price_cents: 60000,
  });

  const agent = request.agent(app);
  const detail = await agent.get(`/workshops/${wid}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Pay online now \(Stripe\)/);
  assert.match(detail.text, /Reserve - pay at studio/);
  const csrf = detail.text.match(/name="_csrf" value="([^"]+)"/)[1];

  const regRes = await agent.post(`/workshops/${wid}/register`).type('form').send({
    name: 'Stripe Guest',
    email: 'stripe.guest@test.hk',
    pay_mode: 'online',
    waiver_agree: '1',
    _csrf: csrf,
  });
  assert.equal(regRes.status, 303);
  assert.equal(regRes.headers.location, 'https://checkout.stripe.test/ws-session');

  assert.equal(stripeClient.created.length, 1);
  const sessionParams = stripeClient.created[0];
  assert.equal(sessionParams.mode, 'payment');
  assert.equal(sessionParams.metadata.kind, 'workshop');
  assert.equal(sessionParams.metadata.workshop_id, String(wid));
  assert.equal(sessionParams.metadata.client_email, 'stripe.guest@test.hk');

  const regId = Number(sessionParams.metadata.registration_id);
  const regBefore = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(regId);
  assert.equal(regBefore.payment_status, 'pending');

  const event = {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_ws_live_1',
        amount_total: 60000,
        currency: 'hkd',
        payment_status: 'paid',
        metadata: sessionParams.metadata,
      },
    },
  };

  const wh1 = await request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify(event));
  assert.equal(wh1.status, 200);
  assert.equal(wh1.body.fulfilled, true);
  assert.equal(wh1.body.kind, 'workshop');
  assert.equal(wh1.body.registrationId, regId);

  const regAfter = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(regId);
  assert.equal(regAfter.payment_status, 'paid');
  assert.equal(regAfter.stripe_session_id, 'cs_ws_live_1');
  // Must NOT touch payments table (payments.what CHECK excludes workshops).
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM payments').get().c, 0);

  // Replay is a safe no-op.
  const wh2 = await request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify(event));
  assert.equal(wh2.status, 200);
  assert.equal(wh2.body.fulfilled, false);
  assert.equal(wh2.body.reason, 'already_processed');

  // Direct fulfillCheckoutSession unpaid guard check.
  const unpaid = fulfillCheckoutSession(db, {
    id: 'cs_ws_unpaid',
    payment_status: 'unpaid',
    metadata: sessionParams.metadata,
  });
  assert.equal(unpaid.fulfilled, false);
  assert.equal(unpaid.reason, 'awaiting_payment');

  // Direct fulfillWorkshopCheckout unknown registration check.
  const missing = fulfillWorkshopCheckout(db, {
    id: 'cs_ws_missing',
    payment_status: 'paid',
    metadata: { kind: 'workshop', registration_id: '999999' },
  });
  assert.equal(missing.fulfilled, false);
  assert.equal(missing.reason, 'registration_not_found');
});

test('admin workshops CRUD, toggle, and roster check-in / mark-paid / cancel with FIFO promotion', async (t) => {
  const { db, app, outboxDir } = makeApp();
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  // Unauthenticated admin access redirects to login.
  const unauth = await request(app).get('/admin/workshops');
  assert.equal(unauth.status, 302);
  assert.match(unauth.headers.location, /\/admin\/login/);

  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.test', password: 'password123', _csrf });

  _csrf = await csrfToken(agent, '/admin/workshops');
  const createRes = await agent.post('/admin/workshops').type('form').send({
    title: 'Anatomy Weekend',
    start_date: '2027-03-06',
    start_time: '09:00',
    end_date: '2027-03-07',
    end_time: '17:00',
    capacity: '1',
    price: '500.00',
    description: 'Functional anatomy for teachers.',
    sessions_notes: 'Day 1: Spine\nDay 2: Shoulders',
    _csrf,
  });
  assert.equal(createRes.status, 302);

  const w = db.prepare('SELECT * FROM workshops WHERE title = ?').get('Anatomy Weekend');
  assert.ok(w);
  assert.equal(w.capacity, 1);
  assert.equal(w.price_cents, 50000);
  assert.equal(w.active, 1);

  // Update workshop
  _csrf = await csrfToken(agent, '/admin/workshops');
  const updRes = await agent.post(`/admin/workshops/${w.id}`).type('form').send({
    title: 'Anatomy Weekend v2',
    start_date: '2027-03-06',
    start_time: '09:30',
    end_date: '2027-03-07',
    end_time: '17:30',
    capacity: '1',
    price: '550.00',
    description: 'Updated description',
    sessions_notes: 'Day 1: Spine\nDay 2: Hips',
    _csrf,
  });
  assert.equal(updRes.status, 302);
  assert.equal(getWorkshop(db, w.id).price_cents, 55000);

  // Register two clients so second is waitlisted.
  const c1 = makeClient(db, { name: 'Roster One', email: 'r1@test.hk' });
  const c2 = makeClient(db, { name: 'Roster Two', email: 'r2@test.hk' });
  const r1 = registerWorkshop(db, c1, w.id, { nowIso: '2026-06-01T10:00:00Z' }).registration;
  const r2 = registerWorkshop(db, c2, w.id, { nowIso: '2026-06-01T10:01:00Z' }).registration;

  const rosterRes = await agent.get(`/admin/workshops/${w.id}`);
  assert.equal(rosterRes.status, 200);
  assert.match(rosterRes.text, /Roster One/);
  assert.match(rosterRes.text, /Roster Two/);

  // Check in r1 and mark paid
  _csrf = rosterRes.text.match(/name="_csrf" value="([^"]+)"/)[1];
  await agent.post(`/admin/workshops/${w.id}/registrations/${r1.id}`).type('form').send({
    status: 'attended',
    _csrf,
  });
  await agent.post(`/admin/workshops/${w.id}/registrations/${r1.id}`).type('form').send({
    payment_status: 'paid',
    _csrf,
  });
  const r1Updated = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(r1.id);
  assert.equal(r1Updated.status, 'attended');
  assert.equal(r1Updated.payment_status, 'paid');

  // Cancel r1 -> r2 promoted + promotion email sent
  await agent.post(`/admin/workshops/${w.id}/registrations/${r1.id}`).type('form').send({
    status: 'cancelled',
    _csrf,
  });
  const r2Updated = db.prepare('SELECT * FROM workshop_registrations WHERE id = ?').get(r2.id);
  assert.equal(r2Updated.status, 'registered');

  const emlContents = fs.readdirSync(outboxDir).map((f) => fs.readFileSync(path.join(outboxDir, f), 'utf8'));
  assert.ok(emlContents.some((e) => /Workshop spot opened: Anatomy Weekend v2/.test(e)));
  assert.ok(emlContents.some((e) => /Workshop registration cancelled: Anatomy Weekend v2/.test(e)));

  // Toggle inactive
  await agent.post(`/admin/workshops/${w.id}`).type('form').send({ action: 'toggle', _csrf });
  assert.equal(getWorkshop(db, w.id).active, 0);
});
