import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createStripeService, fulfillCheckoutSession } from '../src/services/stripe.js';
import { createMailer, emails } from '../src/services/mailer.js';
import { createUser } from '../src/services/auth.js';
import { buildAppointmentIcs } from '../src/lib/ics.js';
import {
  addAvailability,
  AppointmentError,
  bookAppointment,
  cancelAppointment,
  createAppointmentType,
  deleteAvailability,
  fulfillAppointmentCheckout,
  getAppointment,
  getAppointmentType,
  getAvailableSlots,
  listAppointments,
  listAppointmentTypes,
  listAvailability,
  markAppointmentStatus,
  toggleAppointmentType,
} from '../src/services/appointments.js';
import { csrfToken, makeClassType, makeClient, testDb } from './helpers.js';

const VALID_SIG = 't=123,v1=goodsignature';

function mockStripeClient() {
  const created = [];
  return {
    created,
    checkout: {
      sessions: {
        create: async (params) => {
          created.push(params);
          return { id: `cs_appt_${created.length}`, url: 'https://checkout.stripe.test/appt-session', ...params };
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

function makeInstructor(db, name = 'Maya Lin', active = 1) {
  return db.prepare('INSERT INTO instructors (name, active) VALUES (?, ?)').run(name, active).lastInsertRowid;
}

function makeLocation(db, name = 'Central Studio') {
  return db.prepare('INSERT INTO locations (name, address, active) VALUES (?, ?, 1)').run(name, '100 Queen Rd').lastInsertRowid;
}

function makeApp({ withStripe = false, outboxDir = null, now = null, settings = {} } = {}) {
  const db = testDb(settings);
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const stripeClient = withStripe ? mockStripeClient() : null;
  const stripeService = createStripeService({
    env: withStripe
      ? { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_mock' }
      : {},
    client: stripeClient,
  });
  const dir = outboxDir || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-os-appt-mail-'));
  const mailer = createMailer({ env: {}, outboxDir: dir });
  const app = createApp({
    db,
    mailer,
    stripeService,
    env: {},
    now: now || Date.now,
  });
  return { db, app, stripeClient, outboxDir: dir };
}

test('migration 016 registers version 16 and enforces table CHECK constraints', () => {
  const db = testDb();
  const mig = db.prepare('SELECT version FROM schema_migrations WHERE version = 16').get();
  assert.equal(mig.version, 16);

  assert.throws(
    () => db.prepare("INSERT INTO appointment_types (name, duration_min) VALUES ('Too Short', 10)").run(),
    /CHECK constraint/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO appointment_types (name, price_cents) VALUES ('Negative', -1)").run(),
    /CHECK constraint/,
  );
  assert.throws(
    () => db.prepare("INSERT INTO appointment_types (name, buffer_min) VALUES ('NegBuf', -5)").run(),
    /CHECK constraint/,
  );

  const instId = makeInstructor(db);
  assert.throws(
    () => db.prepare("INSERT INTO instructor_availability (instructor_id, weekday, start_time, end_time) VALUES (?, 7, '09:00', '12:00')").run(instId),
    /CHECK constraint/,
  );

  const typeId = createAppointmentType(db, { name: 'Reformer 1:1', durationMin: 60, priceCents: 90000 }).id;
  const clientId = makeClient(db);
  assert.throws(
    () => db.prepare(
      "INSERT INTO appointments (appointment_type_id, instructor_id, client_id, starts_at, ends_at, status) VALUES (?, ?, ?, '2026-06-01T01:00:00Z', '2026-06-01T02:00:00Z', 'invalid')"
    ).run(typeId, instId, clientId),
    /CHECK constraint/,
  );
  assert.throws(
    () => db.prepare(
      "INSERT INTO appointments (appointment_type_id, instructor_id, client_id, starts_at, ends_at, payment_status) VALUES (?, ?, ?, '2026-06-01T01:00:00Z', '2026-06-01T02:00:00Z', 'refunded')"
    ).run(typeId, instId, clientId),
    /CHECK constraint/,
  );
});

test('appointment types and availability CRUD validates inputs and toggles cleanly', () => {
  const db = testDb();
  const t1 = createAppointmentType(db, {
    name: 'Private Reformer',
    description: 'Full 1:1 studio session',
    durationMin: 60,
    priceCents: 85000,
    bufferMin: 15,
    color: '#1b4332',
  });
  assert.equal(t1.name, 'Private Reformer');
  assert.equal(t1.active, 1);

  assert.throws(() => createAppointmentType(db, { name: '   ' }), /required/);
  assert.throws(() => createAppointmentType(db, { name: 'Quick', durationMin: 10 }), /15 minutes/);

  const toggled = toggleAppointmentType(db, t1.id);
  assert.equal(toggled.active, 0);
  assert.equal(listAppointmentTypes(db, { includeInactive: false }).length, 0);
  assert.equal(listAppointmentTypes(db, { includeInactive: true }).length, 1);
  toggleAppointmentType(db, t1.id);

  const instId = makeInstructor(db, 'Sora Chen');
  const locId = makeLocation(db, 'Soho');
  const av = addAvailability(db, {
    instructorId: instId,
    locationId: locId,
    weekday: 1, // Monday
    startTime: '09:00',
    endTime: '12:00',
  });
  assert.equal(av.instructor_name, 'Sora Chen');
  assert.equal(av.location_name, 'Soho');

  assert.throws(
    () => addAvailability(db, { instructorId: instId, weekday: 1, startTime: '12:00', endTime: '09:00' }),
    /after start time/,
  );

  assert.equal(listAvailability(db, { instructorId: instId }).length, 1);
  assert.equal(deleteAvailability(db, av.id), true);
  assert.equal(deleteAvailability(db, av.id), false);
  assert.equal(listAvailability(db).length, 0);
});

test('getAvailableSlots converts studio timezone to UTC, excludes past slots, and excludes class/appointment buffer overlaps', () => {
  // Studio is Asia/Hong_Kong (UTC+8).
  // 2026-06-08 is a Monday (weekday = 1).
  const db = testDb({ timezone: 'Asia/Hong_Kong' });
  const instId = makeInstructor(db, 'Kenji Sato');
  const otherInstId = makeInstructor(db, 'Mina Park');
  const loc1 = makeLocation(db, 'Central');
  const loc2 = makeLocation(db, 'Kowloon');

  const type = createAppointmentType(db, {
    name: 'Private Assessment',
    durationMin: 60,
    priceCents: 60000,
    bufferMin: 15,
  });

  // Kenji is available Mondays 09:00 - 13:00 HK time (01:00 - 05:00 UTC) at Central.
  addAvailability(db, {
    instructorId: instId,
    locationId: loc1,
    weekday: 1,
    startTime: '09:00',
    endTime: '13:00',
  });
  // Mina is available Tuesdays 10:00 - 12:00 HK time at Kowloon.
  addAvailability(db, {
    instructorId: otherInstId,
    locationId: loc2,
    weekday: 2,
    startTime: '10:00',
    endTime: '12:00',
  });

  // Current time: Monday 2026-06-08 09:15 HK time = 2026-06-08T01:15:00Z.
  // So 09:00 HK (01:00Z) on 2026-06-08 is in the past and excluded!
  const nowIso = '2026-06-08T01:15:00Z';

  // Schedule a group class for Kenji on Monday 2026-06-08 10:30 - 11:30 HK (02:30Z - 03:30Z).
  // With 15-min buffer on appointment type, blocked range is [10:15, 11:45] HK ([02:15Z, 03:45Z]).
  const classTypeId = makeClassType(db, { duration: 60 });
  db.prepare(
    `INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status)
     VALUES (?, ?, '2026-06-08T02:30:00Z', 60, 10, 'scheduled')`
  ).run(classTypeId, instId);

  // Also add a CANCELLED class on Monday 2026-06-15 10:30 HK -> should NOT block slots!
  db.prepare(
    `INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status)
     VALUES (?, ?, '2026-06-15T02:30:00Z', 60, 10, 'cancelled')`
  ).run(classTypeId, instId);

  const slotsMonKenji = getAvailableSlots(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    days: 8,
    nowIso,
  });

  // For 2026-06-08:
  // 09:00-10:00 -> past
  // 09:30-10:30 -> overlaps [10:15, 11:45]
  // 10:00-11:00 -> overlaps
  // 10:30-11:30 -> overlaps
  // 11:00-12:00 -> overlaps
  // 11:30-12:30 -> overlaps [10:15, 11:45]
  // 12:00-13:00 -> 12:00 >= 11:45, FREE! (04:00Z)
  const june8 = slotsMonKenji.filter((s) => s.localDate === '2026-06-08');
  assert.deepEqual(june8.map((s) => s.localTime), ['12:00']);
  assert.equal(june8[0].startsAt, '2026-06-08T04:00:00Z');
  assert.equal(june8[0].endsAt, '2026-06-08T05:00:00Z');

  // For 2026-06-15 (7 days later, cancelled class does not block):
  // All 60-min slots at 30-min steps inside 09:00-13:00 are free:
  // 09:00, 09:30, 10:00, 10:30, 11:00, 11:30, 12:00
  const june15 = slotsMonKenji.filter((s) => s.localDate === '2026-06-15');
  assert.deepEqual(
    june15.map((s) => s.localTime),
    ['09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00'],
  );

  // Book an appointment on 2026-06-15 at 10:00 HK (02:00Z - 03:00Z).
  // With 15-min buffer, blocked range is [09:45, 11:15] HK.
  const c1 = makeClient(db);
  bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c1,
    startsAt: '2026-06-15T02:00:00Z',
    nowIso,
  });

  const june15After = getAvailableSlots(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    days: 8,
    nowIso,
  }).filter((s) => s.localDate === '2026-06-15');

  // 09:00-10:00 ends at 10:00 > 09:45 (blocked by pre-buffer!)
  // 09:30, 10:00, 10:30, 11:00 all overlap [09:45, 11:15]
  // 11:30-12:30 (11:30 >= 11:15) and 12:00-13:00 remain free!
  assert.deepEqual(june15After.map((s) => s.localTime), ['11:30', '12:00']);

  // Location filter restricts slots properly.
  const kowloonSlots = getAvailableSlots(db, {
    appointmentTypeId: type.id,
    locationId: loc2,
    days: 7,
    nowIso,
  });
  assert.ok(kowloonSlots.length > 0);
  assert.ok(kowloonSlots.every((s) => s.instructorId === otherInstId && s.locationId === loc2));
});

test('bookAppointment prevents double-booking, class collisions, and outside-availability bookings, and supports cancel + rebook', () => {
  const db = testDb({ timezone: 'Asia/Hong_Kong' });
  const instId = makeInstructor(db, 'Alex');
  const c1 = makeClient(db, { email: 'a@t.test' });
  const c2 = makeClient(db, { email: 'b@t.test' });
  const type = createAppointmentType(db, { name: '1:1 Mobility', durationMin: 60, priceCents: 0, bufferMin: 15 });

  // Monday 09:00 - 13:00 HK
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '13:00' });

  const nowIso = '2026-06-01T00:00:00Z';
  const slot1 = '2026-06-08T02:00:00Z'; // 10:00 - 11:00 HK

  const booked = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c1,
    startsAt: slot1,
    notes: 'Left shoulder focus',
    nowIso,
  });
  assert.equal(booked.status, 'booked');
  assert.equal(booked.payment_status, 'comp');
  assert.equal(booked.amount_cents, 0);
  assert.equal(booked.notes, 'Left shoulder focus');

  // Exact same slot fails atomically.
  assert.throws(
    () => bookAppointment(db, { appointmentTypeId: type.id, instructorId: instId, clientId: c2, startsAt: slot1, nowIso }),
    (err) => err instanceof AppointmentError && err.code === 'slot_taken',
  );

  // Overlapping within buffer (11:00 HK = 03:00Z, within 15-min buffer of 11:00) also fails!
  assert.throws(
    () => bookAppointment(db, { appointmentTypeId: type.id, instructorId: instId, clientId: c2, startsAt: '2026-06-08T03:00:00Z', nowIso }),
    (err) => err instanceof AppointmentError && err.code === 'slot_taken',
  );

  // Outside availability (14:00 HK = 06:00Z) fails.
  assert.throws(
    () => bookAppointment(db, { appointmentTypeId: type.id, instructorId: instId, clientId: c2, startsAt: '2026-06-08T06:00:00Z', nowIso }),
    (err) => err instanceof AppointmentError && err.code === 'outside_availability',
  );

  // Cancel c1's booking -> c2 can now book the exact slot!
  const cancelled = cancelAppointment(db, booked.id, { nowIso: '2026-06-02T00:00:00Z' });
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(cancelled.cancelled_at);

  const rebooked = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c2,
    startsAt: slot1,
    nowIso,
  });
  assert.equal(rebooked.status, 'booked');

  const marked = markAppointmentStatus(db, rebooked.id, { status: 'attended' });
  assert.equal(marked.status, 'attended');
  assert.equal(listAppointments(db, { clientId: c2 }).length, 1);
});

test('buildAppointmentIcs and appointment email templates have valid format and zero em dashes', () => {
  const appt = {
    id: 42,
    client_id: 7,
    type_name: 'Reformer 1:1',
    type_description: 'Private reformer session',
    instructor_name: 'Maya Lin',
    location_name: 'Central',
    location_address: '100 Queen Rd',
    starts_at: '2026-06-08T02:00:00Z',
    ends_at: '2026-06-08T03:00:00Z',
    notes: 'Bring grip socks',
    status: 'booked',
    created_at: '2026-06-01T00:00:00Z',
  };
  const client = { id: 7, name: 'Alice', email: 'alice@test.hk' };
  const reqIcs = buildAppointmentIcs({ appointment: appt, client, studio: 'Flow Studio', baseUrl: 'https://flow.test', method: 'REQUEST' });
  assert.match(reqIcs.content, /BEGIN:VCALENDAR/);
  assert.match(reqIcs.content, /METHOD:REQUEST/);
  assert.match(reqIcs.content, /SUMMARY:Reformer 1:1/);
  assert.match(reqIcs.content, /UID:studio-os-appointment-42-7@flow\.test/);

  const cancelIcs = buildAppointmentIcs({ appointment: appt, client, studio: 'Flow Studio', baseUrl: 'https://flow.test', method: 'CANCEL' });
  assert.match(cancelIcs.content, /METHOD:CANCEL/);
  assert.match(cancelIcs.content, /STATUS:CANCELLED/);

  const confTpl = emails.appointmentConfirmation({
    studio: 'Flow Studio',
    clientName: 'Alice',
    typeName: 'Reformer 1:1',
    instructorName: 'Maya Lin',
    when: 'Mon 8 Jun, 10:00 - 11:00',
    locationName: 'Central',
    paymentNote: 'Pay at studio',
    magicUrl: 'https://flow.test/me?token=abc',
  });
  const cancelTpl = emails.appointmentCancelled({
    studio: 'Flow Studio',
    clientName: 'Alice',
    typeName: 'Reformer 1:1',
    instructorName: 'Maya Lin',
    when: 'Mon 8 Jun, 10:00 - 11:00',
  });
  assert.doesNotMatch(confTpl.subject + confTpl.text, /\u2014/);
  assert.doesNotMatch(cancelTpl.subject + cancelTpl.text, /\u2014/);
});

test('public appointment routes: list, slot filter, waiver, booking, ICS download, double-book 409, and CSRF', async (t) => {
  const fixedNow = () => new Date('2026-06-07T00:00:00Z').getTime(); // Sunday 08:00 HK
  const { db, app, outboxDir } = makeApp({ withStripe: false, now: fixedNow });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = makeInstructor(db, 'Maya Lin');
  const type = createAppointmentType(db, {
    name: 'Private Reformer Assessment',
    description: '1:1 movement screen and reformer programming.',
    durationMin: 60,
    priceCents: 75000,
    bufferMin: 15,
  });
  // Available Mondays 09:00 - 12:00 HK (next Monday is 2026-06-08)
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '12:00' });

  const listRes = await request(app).get('/appointments');
  assert.equal(listRes.status, 200);
  assert.match(listRes.text, /Private Reformer Assessment/);
  const listMain = listRes.text.split('<main class="container">')[1] || '';
  assert.doesNotMatch(listMain, /\u2014/);

  const bookPage = await request(app).get(`/appointments/${type.id}?instructor=${instId}&day=2026-06-08`);
  assert.equal(bookPage.status, 200);
  assert.match(bookPage.text, /09:00/);
  assert.match(bookPage.text, /Maya Lin/);
  assert.doesNotMatch(bookPage.text, /Pay online now \(Stripe\)/);

  const slotValue = `${instId}|2026-06-08T01:00:00Z|`;

  // Missing CSRF -> 403
  const noCsrf = await request(app).post(`/appointments/${type.id}/book`).type('form').send({
    name: 'First Client',
    email: 'client1@test.hk',
    slot: slotValue,
    waiver_agree: '1',
  });
  assert.equal(noCsrf.status, 403);

  const agent = request.agent(app);
  const csrf = await csrfToken(agent, `/appointments/${type.id}`);

  // Missing waiver -> 400
  const noWaiver = await agent.post(`/appointments/${type.id}/book`).type('form').send({
    name: 'First Client',
    email: 'client1@test.hk',
    slot: slotValue,
    _csrf: csrf,
  });
  assert.equal(noWaiver.status, 400);
  assert.match(noWaiver.text, /waiver/i);

  // Successful booking
  const ok = await agent.post(`/appointments/${type.id}/book`).type('form').send({
    name: 'First Client',
    email: 'client1@test.hk',
    slot: slotValue,
    notes: 'Knee rehab',
    waiver_agree: '1',
    _csrf: csrf,
  });
  assert.equal(ok.status, 200);
  assert.match(ok.text, /Your private session is booked!/);
  assert.match(ok.text, /Add to calendar \(\.ics\)/);

  const appt = db.prepare('SELECT * FROM appointments').get();
  assert.ok(appt);
  assert.equal(appt.status, 'booked');
  assert.equal(appt.payment_status, 'pending');
  assert.equal(appt.amount_cents, 75000);

  // Outbox email + ICS attachment
  const emlFiles = fs.readdirSync(outboxDir);
  assert.equal(emlFiles.length, 1);
  const eml = fs.readFileSync(path.join(outboxDir, emlFiles[0]), 'utf8');
  assert.match(eml, /Private session booked: Private Reformer Assessment/);
  assert.match(eml, /text\/calendar; method=REQUEST/);

  // Direct .ics endpoint requires magic token
  const icsNoToken = await request(app).get(`/appointments/booking/${appt.id}.ics`);
  assert.equal(icsNoToken.status, 403);

  const icsLinkMatch = ok.text.match(/href="(\/appointments\/booking\/\d+\.ics\?token=[^"]+)"/);
  assert.ok(icsLinkMatch, 'expected tokenized .ics link when SMTP is off');
  const icsRes = await request(app).get(icsLinkMatch[1]);
  assert.equal(icsRes.status, 200);
  assert.match(icsRes.headers['content-type'], /text\/calendar/);
  assert.match(icsRes.text, /SUMMARY:Private Reformer Assessment/);

  // Second client trying to book the same slot -> 409 conflict
  const agent2 = request.agent(app);
  const csrf2 = await csrfToken(agent2, `/appointments/${type.id}`);
  const dup = await agent2.post(`/appointments/${type.id}/book`).type('form').send({
    name: 'Second Client',
    email: 'client2@test.hk',
    slot: slotValue,
    waiver_agree: '1',
    _csrf: csrf2,
  });
  assert.equal(dup.status, 409);
  assert.match(dup.text, /no longer available/i);
});

test('Stripe appointment checkout redirects 303 and webhook fulfills idempotently without touching payments table', async (t) => {
  const fixedNow = () => new Date('2026-06-07T00:00:00Z').getTime();
  const { db, app, stripeClient, outboxDir } = makeApp({ withStripe: true, now: fixedNow });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = makeInstructor(db, 'Sora');
  const type = createAppointmentType(db, {
    name: '1:1 Pilates Duo',
    durationMin: 60,
    priceCents: 95000,
    bufferMin: 15,
  });
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '12:00' });

  const agent = request.agent(app);
  const page = await agent.get(`/appointments/${type.id}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Pay online now \(Stripe\)/);
  const csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];

  const bookRes = await agent.post(`/appointments/${type.id}/book`).type('form').send({
    name: 'Stripe Client',
    email: 'stripe.appt@test.hk',
    slot: `${instId}|2026-06-08T01:00:00Z|`,
    pay_mode: 'online',
    waiver_agree: '1',
    _csrf: csrf,
  });
  assert.equal(bookRes.status, 303);
  assert.equal(bookRes.headers.location, 'https://checkout.stripe.test/appt-session');

  assert.equal(stripeClient.created.length, 1);
  const params = stripeClient.created[0];
  assert.equal(params.metadata.kind, 'appointment');
  const apptId = Number(params.metadata.appointment_id);
  assert.equal(getAppointment(db, apptId).payment_status, 'pending');

  const event = {
    type: 'checkout.session.completed',
    data: {
      object: {
        id: 'cs_appt_live_1',
        amount_total: 95000,
        currency: 'hkd',
        payment_status: 'paid',
        metadata: params.metadata,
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
  assert.equal(wh1.body.kind, 'appointment');
  assert.equal(wh1.body.appointmentId, apptId);

  const after = getAppointment(db, apptId);
  assert.equal(after.status, 'booked');
  assert.equal(after.payment_status, 'paid');
  assert.equal(after.stripe_session_id, 'cs_appt_live_1');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM payments').get().c, 0);

  // Replay is a safe no-op
  const wh2 = await request(app)
    .post('/webhooks/stripe')
    .set('stripe-signature', VALID_SIG)
    .set('content-type', 'application/json')
    .send(JSON.stringify(event));
  assert.equal(wh2.status, 200);
  assert.equal(wh2.body.fulfilled, false);
  assert.equal(wh2.body.reason, 'already_processed');

  // Direct guards
  const unpaid = fulfillCheckoutSession(db, {
    id: 'cs_appt_unpaid',
    payment_status: 'unpaid',
    metadata: params.metadata,
  });
  assert.equal(unpaid.fulfilled, false);
  assert.equal(unpaid.reason, 'awaiting_payment');

  const missing = fulfillAppointmentCheckout(db, {
    id: 'cs_appt_missing',
    payment_status: 'paid',
    metadata: { kind: 'appointment', appointment_id: '999999' },
  });
  assert.equal(missing.fulfilled, false);
  assert.equal(missing.reason, 'appointment_not_found');
});

test('admin appointments CRUD, availability add/delete, and status updates (attended, no_show, mark_paid, cancelled)', async (t) => {
  const fixedNow = () => new Date('2026-06-07T00:00:00Z').getTime();
  const { db, app, outboxDir } = makeApp({ now: fixedNow });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = makeInstructor(db, 'Elena');
  const c1 = makeClient(db, { name: 'Client One', email: 'c1@test.hk' });

  const unauth = await request(app).get('/admin/appointments');
  assert.equal(unauth.status, 302);
  assert.match(unauth.headers.location, /\/admin\/login/);

  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.test', password: 'password123', _csrf });

  _csrf = await csrfToken(agent, '/admin/appointments');
  const createTypeRes = await agent.post('/admin/appointments/types').type('form').send({
    name: 'Private Mat Session',
    description: '1:1 tailored mat work',
    duration_min: '60',
    buffer_min: '15',
    price: '400.00',
    color: '#2d6a4f',
    _csrf,
  });
  assert.equal(createTypeRes.status, 302);
  const type = db.prepare('SELECT * FROM appointment_types WHERE name = ?').get('Private Mat Session');
  assert.ok(type);
  assert.equal(type.price_cents, 40000);

  // Add availability
  const addAvRes = await agent.post('/admin/appointments/availability').type('form').send({
    instructor_id: String(instId),
    weekday: '1',
    start_time: '09:00',
    end_time: '12:00',
    _csrf,
  });
  assert.equal(addAvRes.status, 302);
  const av = db.prepare('SELECT * FROM instructor_availability WHERE instructor_id = ?').get(instId);
  assert.ok(av);

  // Book an appointment and exercise status updates
  const appt = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c1,
    startsAt: '2026-06-08T01:00:00Z',
    nowIso: '2026-06-07T00:00:00Z',
  });

  await agent.post(`/admin/appointments/${appt.id}/status`).type('form').send({ status: 'attended', _csrf });
  assert.equal(getAppointment(db, appt.id).status, 'attended');

  await agent.post(`/admin/appointments/${appt.id}/status`).type('form').send({ action: 'mark_paid', _csrf });
  assert.equal(getAppointment(db, appt.id).payment_status, 'paid');

  await agent.post(`/admin/appointments/${appt.id}/status`).type('form').send({ status: 'no_show', _csrf });
  assert.equal(getAppointment(db, appt.id).status, 'no_show');

  await agent.post(`/admin/appointments/${appt.id}/status`).type('form').send({ status: 'cancelled', _csrf });
  assert.equal(getAppointment(db, appt.id).status, 'cancelled');

  // Cancellation email with CANCEL ICS sent
  const emls = fs.readdirSync(outboxDir).map((f) => fs.readFileSync(path.join(outboxDir, f), 'utf8'));
  assert.ok(emls.some((e) => /Private session cancelled: Private Mat Session/.test(e)));
  assert.ok(emls.some((e) => /text\/calendar; method=CANCEL/.test(e)));

  // Toggle type & delete availability
  await agent.post(`/admin/appointments/types/${type.id}/toggle`).type('form').send({ _csrf });
  assert.equal(getAppointmentType(db, type.id).active, 0);

  await agent.post(`/admin/appointments/availability/${av.id}/delete`).type('form').send({ _csrf });
  assert.equal(listAvailability(db).length, 0);
});
