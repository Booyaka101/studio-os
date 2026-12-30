import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { setSetting } from '../src/db/index.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { createMailer } from '../src/services/mailer.js';
import { createStripeService } from '../src/services/stripe.js';
import { createLocation } from '../src/services/locations.js';
import { createAndSendCampaign } from '../src/services/campaigns.js';
import {
  addAvailability,
  AppointmentError,
  bookAppointment,
  cancelAppointment,
  createAppointmentType,
  getAppointment,
  getAvailableSlots,
  markAppointmentStatus,
} from '../src/services/appointments.js';
import { csrfToken, makeClassType, makeClient, testDb } from './helpers.js';

function makeApp({
  smtpConfigured = false,
  stripeThrows = false,
  now = null,
  settings = {},
} = {}) {
  const db = testDb(settings);
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });

  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-os-rev-appt-'));
  const sent = [];
  const mailer = smtpConfigured
    ? {
        smtpConfigured: true,
        async send(msg) {
          sent.push(msg);
          return true;
        },
      }
    : createMailer({ env: {}, outboxDir });

  const stripeClient = stripeThrows
    ? {
        checkout: {
          sessions: {
            create: async () => {
              throw new Error('Stripe unavailable');
            },
          },
        },
        webhooks: {
          constructEvent() {
            throw new Error('unused');
          },
        },
      }
    : null;

  const stripeService = createStripeService({
    env: stripeThrows
      ? { STRIPE_SECRET_KEY: 'sk_test_mock', STRIPE_WEBHOOK_SECRET: 'whsec_mock', STRIPE_PUBLISHABLE_KEY: 'pk_test_mock' }
      : {},
    client: stripeClient,
  });

  const app = createApp({
    db,
    mailer,
    stripeService,
    env: {},
    now: now || Date.now,
  });
  return { db, app, outboxDir, sent };
}

test('GET /appointments/booking/:id.ics enforces magic token ownership and returns METHOD:CANCEL when cancelled', async (t) => {
  const fixedNow = () => new Date('2026-06-07T00:00:00Z').getTime();
  const { db, app, outboxDir } = makeApp({ now: fixedNow });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = db.prepare("INSERT INTO instructors (name, active) VALUES ('Maya', 1)").run().lastInsertRowid;
  const type = createAppointmentType(db, { name: 'Private Session', durationMin: 60, priceCents: 50000 });
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '12:00' });

  const c1 = makeClient(db, { name: 'Owner Client', email: 'c1@test.hk' });
  const c2 = makeClient(db, { name: 'Other Client', email: 'c2@test.hk' });
  const appt = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c1,
    startsAt: '2026-06-08T01:00:00Z',
    notes: 'Private injury notes',
    nowIso: '2026-06-07T00:00:00Z',
  });

  const t1 = makeMagicToken(db, c1, { now: fixedNow() });
  const t2 = makeMagicToken(db, c2, { now: fixedNow() });

  // Missing, malformed, or wrong-client tokens are rejected.
  assert.equal((await request(app).get(`/appointments/booking/${appt.id}.ics`)).status, 403);
  assert.equal((await request(app).get(`/appointments/booking/${appt.id}.ics?token=bad.token.sig`)).status, 403);
  assert.equal((await request(app).get(`/appointments/booking/${appt.id}.ics?token=${encodeURIComponent(t2)}`)).status, 403);

  // Non-existent appointment with valid token returns 404.
  assert.equal((await request(app).get(`/appointments/booking/999999.ics?token=${encodeURIComponent(t1)}`)).status, 404);

  // Owner token returns 200 REQUEST calendar.
  const ok = await request(app).get(`/appointments/booking/${appt.id}.ics?token=${encodeURIComponent(t1)}`);
  assert.equal(ok.status, 200);
  assert.match(ok.headers['content-type'], /text\/calendar/);
  assert.match(ok.text, /METHOD:REQUEST/);
  assert.match(ok.text, /Private injury notes/);

  // Cancelled appointment returns METHOD:CANCEL and STATUS:CANCELLED.
  cancelAppointment(db, appt.id, { nowIso: '2026-06-07T01:00:00Z' });
  const cancelledRes = await request(app).get(`/appointments/booking/${appt.id}.ics?token=${encodeURIComponent(t1)}`);
  assert.equal(cancelledRes.status, 200);
  assert.match(cancelledRes.text, /METHOD:CANCEL/);
  assert.match(cancelledRes.text, /STATUS:CANCELLED/);
});

test('POST /appointments/:typeId/book hides on-screen .ics link when SMTP is enabled and sanitizes waiver XSS', async (t) => {
  const fixedNow = () => new Date('2026-06-07T00:00:00Z').getTime();
  const { db, app, outboxDir, sent } = makeApp({
    smtpConfigured: true,
    now: fixedNow,
    settings: {
      waiver_markdown: 'Read carefully.\n\n<script>alert(1)</script>\n\n<img src="x" onerror="alert(2)">\n\n[Click](javascript:alert(3))',
    },
  });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = db.prepare("INSERT INTO instructors (name, active) VALUES ('Sora', 1)").run().lastInsertRowid;
  const type = createAppointmentType(db, { name: 'Mat 1:1', durationMin: 60, priceCents: 0 });
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '12:00' });

  // GET booking page sanitizes waiver HTML.
  const page = await request(app).get(`/appointments/${type.id}`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(page.text, /<img\b[^>]*onerror=/i);
  assert.doesNotMatch(page.text, /href="javascript:/i);
  assert.match(page.text, /href="#"/);

  // POST 400 error re-render (missing slot) also sanitizes waiver HTML.
  const agent = request.agent(app);
  const csrf = await csrfToken(agent, `/appointments/${type.id}`);
  const errPage = await agent.post(`/appointments/${type.id}/book`).type('form').send({
    name: 'Test Client',
    email: 'test@example.com',
    _csrf: csrf,
  });
  assert.equal(errPage.status, 400);
  assert.doesNotMatch(errPage.text, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(errPage.text, /<img\b[^>]*onerror=/i);
  assert.doesNotMatch(errPage.text, /href="javascript:/i);
  assert.match(errPage.text, /href="#"/);

  // Successful booking with SMTP configured requires inbox confirmation and omits .ics/magicUrl links.
  const ok = await agent.post(`/appointments/${type.id}/book`).type('form').send({
    name: 'Test Client',
    email: 'test@example.com',
    slot: `${instId}|2026-06-08T01:00:00Z|`,
    waiver_agree: '1',
    _csrf: csrf,
  });
  assert.equal(ok.status, 200);
  assert.doesNotMatch(ok.text, /\.ics/);
  assert.doesNotMatch(ok.text, /My account/);
  assert.equal(sent.length, 1);
  const confirmPath = sent[0].text.match(/\/confirm\?token=[^\s]+/)[0];
  const preview = await agent.get(confirmPath);
  assert.equal(preview.status, 200);
  assert.doesNotMatch(preview.text, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(preview.text, /<img\b[^>]*onerror=/i);
  assert.doesNotMatch(preview.text, /href="javascript:/i);
  const confirmCsrf = preview.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const confirmToken = decodeURIComponent(confirmPath.split('token=')[1]);
  const confirmed = await agent.post('/confirm').type('form').send({
    token: confirmToken,
    waiver_agree: '1',
    _csrf: confirmCsrf,
  });
  assert.equal(confirmed.status, 200);
  assert.doesNotMatch(confirmed.text, /\.ics/);
  assert.doesNotMatch(confirmed.text, /My account/);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].ics);
});

test('POST /appointments/:typeId/book cancels pending appointment if Stripe Checkout creation throws', async (t) => {
  const fixedNow = () => new Date('2026-06-07T00:00:00Z').getTime();
  const { db, app, outboxDir } = makeApp({ stripeThrows: true, now: fixedNow });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = db.prepare("INSERT INTO instructors (name, active) VALUES ('Kenji', 1)").run().lastInsertRowid;
  const type = createAppointmentType(db, { name: 'Paid 1:1', durationMin: 60, priceCents: 80000 });
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '12:00' });

  const agent = request.agent(app);
  const csrf = await csrfToken(agent, `/appointments/${type.id}`);
  const slot = `${instId}|2026-06-08T01:00:00Z|`;

  const res = await agent.post(`/appointments/${type.id}/book`).type('form').send({
    name: 'Stripe Fail Client',
    email: 'fail@test.hk',
    slot,
    pay_mode: 'online',
    waiver_agree: '1',
    _csrf: csrf,
  });
  assert.equal(res.status, 500);

  const appt = db.prepare('SELECT * FROM appointments').get();
  assert.ok(appt);
  assert.equal(appt.status, 'cancelled');
  assert.ok(appt.cancelled_at);

  // Slot remains bookable after Stripe failure rollback.
  const c2 = makeClient(db, { name: 'Second Client', email: 'second@test.hk' });
  const rebooked = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c2,
    startsAt: '2026-06-08T01:00:00Z',
    nowIso: '2026-06-07T00:00:00Z',
  });
  assert.equal(rebooked.status, 'booked');
});

test('markAppointmentStatus un-cancelling blocks overlapping collisions and succeeds when free', async (t) => {
  const fixedNow = () => new Date('2026-06-07T00:00:00Z').getTime();
  const { db, app, outboxDir } = makeApp({ now: fixedNow });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const instId = db.prepare("INSERT INTO instructors (name, active) VALUES ('Elena', 1)").run().lastInsertRowid;
  const type = createAppointmentType(db, { name: 'Reformer 1:1', durationMin: 60, priceCents: 50000, bufferMin: 15 });
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '13:00' });

  const c1 = makeClient(db, { name: 'C1', email: 'c1@test.hk' });
  const c2 = makeClient(db, { name: 'C2', email: 'c2@test.hk' });

  const a1 = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c1,
    startsAt: '2026-06-08T01:00:00Z',
    nowIso: '2026-06-07T00:00:00Z',
  });
  cancelAppointment(db, a1.id, { nowIso: '2026-06-07T01:00:00Z' });

  // Book overlapping appointment a2 in the freed slot.
  const a2 = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c2,
    startsAt: '2026-06-08T01:00:00Z',
    nowIso: '2026-06-07T02:00:00Z',
  });

  // Un-cancelling a1 to booked or attended throws AppointmentError('conflict').
  assert.throws(
    () => markAppointmentStatus(db, a1.id, { status: 'booked' }),
    (err) => err instanceof AppointmentError && err.code === 'conflict',
  );
  assert.throws(
    () => markAppointmentStatus(db, a1.id, { status: 'attended' }),
    (err) => err instanceof AppointmentError && err.code === 'conflict',
  );
  assert.equal(getAppointment(db, a1.id).status, 'cancelled');

  // Admin route catches conflict cleanly and flashes error without changing status.
  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.test', password: 'password123', _csrf });
  _csrf = await csrfToken(agent, '/admin/appointments');
  const adminRes = await agent.post(`/admin/appointments/${a1.id}/status`).type('form').send({
    status: 'booked',
    _csrf,
  });
  assert.equal(adminRes.status, 302);
  assert.equal(getAppointment(db, a1.id).status, 'cancelled');

  // Cancel a2 -> un-cancelling a1 now succeeds.
  cancelAppointment(db, a2.id, { nowIso: '2026-06-07T03:00:00Z' });
  const restored = markAppointmentStatus(db, a1.id, { status: 'booked' });
  assert.equal(restored.status, 'booked');
  assert.equal(restored.cancelled_at, null);
});

test('loadInstructorBusyIntervals includes instructor_class_assignments, getAvailableSlots matches NULL location, and <30m steps work', () => {
  const db = testDb({ timezone: 'Asia/Hong_Kong' });
  const instId = db.prepare("INSERT INTO instructors (name, active) VALUES ('Mei Ling', 1)").run().lastInsertRowid;
  const userId = createUser(db, { email: 'mei@test.hk', password: 'password123', name: 'Mei Ling', role: 'instructor' });

  const loc1 = createLocation(db, { name: 'Central' }).id;
  const loc2 = createLocation(db, { name: 'Kowloon' }).id;

  // Availability with location_id = NULL ("any location") on Monday 09:00 - 11:00 HK.
  addAvailability(db, { instructorId: instId, locationId: null, weekday: 1, startTime: '09:00', endTime: '11:00' });
  // Bound to loc2 on Tuesday 09:00 - 10:00 HK.
  addAvailability(db, { instructorId: instId, locationId: loc2, weekday: 2, startTime: '09:00', endTime: '10:00' });

  // Group class on Monday 09:30 - 10:30 HK (01:30Z - 02:30Z) assigned ONLY via instructor_class_assignments (class_instances.instructor_id = NULL).
  const ctId = makeClassType(db, { name: 'Mat', duration: 60 });
  const classId = db.prepare(
    `INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status)
     VALUES (?, NULL, '2026-06-08T01:30:00Z', 60, 10, 'scheduled')`
  ).run(ctId).lastInsertRowid;
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(userId, classId);

  const shortType = createAppointmentType(db, { name: 'Quick Check-in', durationMin: 15, bufferMin: 0 });
  const nowIso = '2026-06-07T00:00:00Z';

  // Filtering by loc1 includes the NULL-location Monday slots and excludes the loc2-only Tuesday slots.
  const loc1Slots = getAvailableSlots(db, {
    appointmentTypeId: shortType.id,
    locationId: loc1,
    days: 4,
    nowIso,
  });
  assert.ok(loc1Slots.every((s) => s.localDate === '2026-06-08'));
  // 15-min steps inside 09:00 - 11:00 excluding [09:30, 10:30) class:
  // 09:00, 09:15, 10:30, 10:45
  assert.deepEqual(
    loc1Slots.map((s) => s.localTime),
    ['09:00', '09:15', '10:30', '10:45'],
  );

  // Booking at 09:30 HK (01:30Z) fails with slot_taken because of instructor_class_assignments.
  const c1 = makeClient(db);
  assert.throws(
    () => bookAppointment(db, {
      appointmentTypeId: shortType.id,
      instructorId: instId,
      locationId: loc1,
      clientId: c1,
      startsAt: '2026-06-08T01:30:00Z',
      nowIso,
    }),
    (err) => err instanceof AppointmentError && err.code === 'slot_taken',
  );
});

test('DST spring-forward checks utcToZoned(tz, endIso) in both getAvailableSlots and bookAppointment', () => {
  // America/New_York springs forward on Sunday 2026-03-08: 02:00 jumps to 03:00 (EST UTC-5 -> EDT UTC-4).
  const db = testDb({ timezone: 'America/New_York' });
  const instId = db.prepare("INSERT INTO instructors (name, active) VALUES ('Sam', 1)").run().lastInsertRowid;
  const type = createAppointmentType(db, { name: 'DST 60m', durationMin: 60, bufferMin: 0 });

  // Sunday availability 01:00 - 03:00 NY time.
  addAvailability(db, { instructorId: instId, weekday: 0, startTime: '01:00', endTime: '03:00' });

  const nowIso = '2026-03-07T12:00:00Z';
  const slots = getAvailableSlots(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    days: 2,
    nowIso,
  }).filter((s) => s.localDate === '2026-03-08');

  // 01:00 EST (06:00Z) ends at 03:00 EDT (07:00Z) -> fits 01:00-03:00.
  // 01:30 EST (06:30Z) ends at 03:30 EDT (07:30Z) -> exceeds 03:00 end_time, must be excluded!
  // 02:00 local does not exist -> must be excluded!
  assert.deepEqual(slots.map((s) => s.localTime), ['01:00']);
  assert.equal(slots[0].startsAt, '2026-03-08T06:00:00Z');
  assert.equal(slots[0].endsAt, '2026-03-08T07:00:00Z');

  const c1 = makeClient(db);
  assert.throws(
    () => bookAppointment(db, {
      appointmentTypeId: type.id,
      instructorId: instId,
      clientId: c1,
      startsAt: '2026-03-08T06:30:00Z', // 01:30 EST -> ends 03:30 EDT > 03:00
      nowIso,
    }),
    (err) => err instanceof AppointmentError && err.code === 'outside_availability',
  );

  const booked = bookAppointment(db, {
    appointmentTypeId: type.id,
    instructorId: instId,
    clientId: c1,
    startsAt: '2026-03-08T06:00:00Z',
    nowIso,
  });
  assert.equal(booked.status, 'booked');
});

test('campaigns sanitize Markdown XSS, escape personalized tokens post-Markdown, and preserve $&/$$ sequences', async () => {
  const db = testDb({ studio_name: 'Studio $& One' });
  setSetting(db, 'studio_name', 'Studio $& One');

  const sent = [];
  const mailer = {
    smtpConfigured: false,
    async send(msg) {
      sent.push(msg);
      return true;
    },
  };

  // Client 1: first token contains HTML tags.
  makeClient(db, { name: 'Alice<script>alert(1)</script> Lee', email: 'alice@test.hk' });
  // Client 2: first token contains Markdown link with javascript: URI.
  makeClient(db, { name: '[x](javascript:alert(2)) Smith', email: 'bob@test.hk' });

  await createAndSendCampaign(db, {
    mailer,
    baseUrl: 'https://studio.test',
    subject: 'Hi {{first_name}} at {{studio_name}}',
    bodyMarkdown: [
      'Hello **{{first_name}}** at {{studio_name}}!',
      '',
      'Copy price $& and $$50 off with code `{{promo_code}}`.',
      '',
      '<script>alert(9)</script>',
      '',
      '<img src="x" onerror="alert(9)">',
      '',
      '[Bad link](javascript:alert(9))',
    ].join('\n'),
    channel: 'email',
    segment: 'all',
    promoCode: 'SAVE$&$$',
    staffEmail: 'owner@test.hk',
  });

  assert.equal(sent.length, 2);

  const m1 = sent.find((m) => m.to === 'alice@test.hk');
  assert.ok(m1);
  assert.doesNotMatch(m1.html, /<script/i);
  assert.doesNotMatch(m1.html, /<img\b/i);
  assert.doesNotMatch(m1.html, /href="javascript:/i);
  assert.match(m1.html, /<a href="#">Bad link<\/a>/);
  assert.match(m1.html, /&lt;script&gt;alert\(9\)&lt;\/script&gt;/);
  assert.match(m1.html, /Alice&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(m1.html, /Copy price \$&amp; and \$\$50 off/);
  assert.match(m1.html, /SAVE\$&amp;\$\$/);
  assert.match(m1.html, /Studio \$&amp; One/);

  const m2 = sent.find((m) => m.to === 'bob@test.hk');
  assert.ok(m2);
  // Markdown link in client's name must NOT become an <a href=...> tag.
  assert.doesNotMatch(m2.html, />x<\/a>/i);
  assert.match(m2.html, /\[x\]\(javascript:alert\(2\)\)/);
});

test('admin_workshops validates optional location_id on create and update', async (t) => {
  const { db, app, outboxDir } = makeApp();
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const loc = createLocation(db, { name: 'Central Loft' });
  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.test', password: 'password123', _csrf });

  _csrf = await csrfToken(agent, '/admin/workshops');

  // Creating with non-existent location_id flashes error and does not insert.
  const badCreate = await agent.post('/admin/workshops').type('form').send({
    title: 'Orphan Workshop',
    location_id: '999999',
    start_date: '2027-04-01',
    start_time: '10:00',
    end_date: '2027-04-01',
    end_time: '12:00',
    capacity: '10',
    price: '100',
    _csrf,
  });
  assert.equal(badCreate.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM workshops').get().c, 0);
  const afterBadCreate = await agent.get('/admin/workshops');
  assert.match(afterBadCreate.text, /location was not found/i);

  // Creating with non-numeric / zero location_id is also rejected.
  _csrf = await csrfToken(agent, '/admin/workshops');
  await agent.post('/admin/workshops').type('form').send({
    title: 'Zero Loc Workshop',
    location_id: '0',
    start_date: '2027-04-01',
    start_time: '10:00',
    end_date: '2027-04-01',
    end_time: '12:00',
    capacity: '10',
    price: '100',
    _csrf,
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM workshops').get().c, 0);

  // Creating with valid location_id persists location_id.
  _csrf = await csrfToken(agent, '/admin/workshops');
  await agent.post('/admin/workshops').type('form').send({
    title: 'Located Workshop',
    location_id: String(loc.id),
    start_date: '2027-04-01',
    start_time: '10:00',
    end_date: '2027-04-01',
    end_time: '12:00',
    capacity: '10',
    price: '100',
    _csrf,
  });
  const created = db.prepare('SELECT * FROM workshops WHERE title = ?').get('Located Workshop');
  assert.ok(created);
  assert.equal(created.location_id, loc.id);

  // Updating with invalid location_id flashes error and leaves existing row unchanged.
  _csrf = await csrfToken(agent, '/admin/workshops');
  await agent.post(`/admin/workshops/${created.id}`).type('form').send({
    title: 'Should Not Update',
    location_id: '888888',
    start_date: '2027-04-01',
    start_time: '10:00',
    end_date: '2027-04-01',
    end_time: '12:00',
    capacity: '10',
    price: '100',
    _csrf,
  });
  const unchanged = db.prepare('SELECT * FROM workshops WHERE id = ?').get(created.id);
  assert.equal(unchanged.title, 'Located Workshop');
  assert.equal(unchanged.location_id, loc.id);
  const afterBadUpdate = await agent.get('/admin/workshops');
  assert.match(afterBadUpdate.text, /location was not found/i);

  // Updating without location_id field preserves existing location_id.
  _csrf = await csrfToken(agent, '/admin/workshops');
  await agent.post(`/admin/workshops/${created.id}`).type('form').send({
    title: 'Updated Title Only',
    start_date: '2027-04-01',
    start_time: '10:00',
    end_date: '2027-04-01',
    end_time: '12:00',
    capacity: '10',
    price: '100',
    _csrf,
  });
  const preserved = db.prepare('SELECT * FROM workshops WHERE id = ?').get(created.id);
  assert.equal(preserved.title, 'Updated Title Only');
  assert.equal(preserved.location_id, loc.id);
});
