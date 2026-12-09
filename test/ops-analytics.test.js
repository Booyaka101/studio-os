import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, setSetting } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { instructorPayoutReport, atRiskClients, lowCreditPasses } from '../src/services/analytics.js';
import { testDb, makeClient, makeClassType, makePass, csrfToken } from './helpers.js';

const OUTBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-ops-outbox-'));

function makeTestApp(nowMs) {
  const db = openDb(':memory:');
  setSetting(db, 'studio_name', 'Ops Test Studio');
  setSetting(db, 'timezone', 'Asia/Hong_Kong');
  setSetting(db, 'currency', 'HKD');
  setSetting(db, 'setup_complete', '1');
  createUser(db, { email: 'owner@ops.test', password: 'password123', role: 'owner' });
  const mailer = createMailer({ env: {}, outboxDir: OUTBOX });
  const app = createApp({
    db,
    mailer,
    env: {},
    now: nowMs ? () => nowMs : Date.now,
  });
  return { db, app };
}

async function adminLogin(agent) {
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form')
    .send({ email: 'owner@ops.test', password: 'password123', _csrf });
  assert.equal(res.status, 302);
  return _csrf;
}

test('migration 009 adds instructor pay columns with zero defaults', () => {
  const db = testDb();
  const applied = db.prepare('SELECT version FROM schema_migrations WHERE version = 9').get();
  assert.equal(applied.version, 9);

  const id = db.prepare("INSERT INTO instructors (name, bio) VALUES ('Kai', 'Flow')").run().lastInsertRowid;
  const row = db.prepare('SELECT pay_per_class_cents, pay_per_attendee_cents FROM instructors WHERE id = ?').get(id);
  assert.equal(row.pay_per_class_cents, 0);
  assert.equal(row.pay_per_attendee_cents, 0);
});

test('instructorPayoutReport calculates base + attendee bonus, ignores cancelled and future classes, and filters by local month', () => {
  const db = testDb({ timezone: 'Asia/Hong_Kong' });
  const typeId = makeClassType(db, { name: 'Reformer' });
  const c1 = makeClient(db, { name: 'C1' });
  const c2 = makeClient(db, { name: 'C2' });
  const c3 = makeClient(db, { name: 'C3' });
  const c4 = makeClient(db, { name: 'C4' });

  const instAlice = db.prepare(
    'INSERT INTO instructors (name, bio, pay_per_class_cents, pay_per_attendee_cents) VALUES (?, ?, ?, ?)'
  ).run('Alice "Ace", Lead', '', 50000, 2500).lastInsertRowid;
  const instBob = db.prepare(
    'INSERT INTO instructors (name, bio, pay_per_class_cents, pay_per_attendee_cents) VALUES (?, ?, ?, ?)'
  ).run('Bob', '', 40000, 0).lastInsertRowid;

  const insertInst = db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, ?, 60, 10, ?)"
  );
  const insertBooking = db.prepare(
    "INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, ?, 'comp')"
  );

  // June 2026 in HKT (+08:00): 2026-05-31T16:00:00Z is 2026-06-01 00:00 HKT
  const juneBoundary = insertInst.run(typeId, instAlice, '2026-05-31T16:00:00Z', 'scheduled').lastInsertRowid;
  insertBooking.run(juneBoundary, c1, 'attended');
  insertBooking.run(juneBoundary, c2, 'attended');
  insertBooking.run(juneBoundary, c3, 'booked');
  insertBooking.run(juneBoundary, c4, 'no_show');

  // Second June class for Alice
  const juneSecond = insertInst.run(typeId, instAlice, '2026-06-10T02:00:00Z', 'scheduled').lastInsertRowid;
  insertBooking.run(juneSecond, c1, 'attended');
  insertBooking.run(juneSecond, c2, 'cancelled');

  // Cancelled June class for Alice -> excluded
  const juneCancelled = insertInst.run(typeId, instAlice, '2026-06-12T02:00:00Z', 'cancelled').lastInsertRowid;
  insertBooking.run(juneCancelled, c1, 'attended');

  // Future June class for Alice (after nowIso) -> excluded
  const juneFuture = insertInst.run(typeId, instAlice, '2026-06-20T02:00:00Z', 'scheduled').lastInsertRowid;
  insertBooking.run(juneFuture, c1, 'booked');

  // May 2026 in HKT: 2026-05-31T15:59:00Z is 2026-05-31 23:59 HKT -> excluded from June, included in May
  const mayClass = insertInst.run(typeId, instBob, '2026-05-31T15:59:00Z', 'scheduled').lastInsertRowid;
  insertBooking.run(mayClass, c1, 'attended');

  const nowIso = '2026-06-15T08:00:00Z';
  const juneReport = instructorPayoutReport(db, { tz: 'Asia/Hong_Kong', nowIso });
  assert.equal(juneReport.month, '2026-06');
  assert.equal(juneReport.rows.length, 1);

  const aliceRow = juneReport.rows[0];
  assert.equal(aliceRow.instructor_id, instAlice);
  assert.equal(aliceRow.classes_taught, 2);
  assert.equal(aliceRow.attended_count, 3);
  assert.equal(aliceRow.booked_count, 1);
  assert.equal(aliceRow.no_show_count, 1);
  assert.equal(aliceRow.base_pay_cents, 100000);
  assert.equal(aliceRow.attendee_pay_cents, 7500);
  assert.equal(aliceRow.total_pay_cents, 107500);
  assert.deepEqual(juneReport.totals, {
    classes_taught: 2,
    attended_count: 3,
    booked_count: 1,
    no_show_count: 1,
    base_pay_cents: 100000,
    attendee_pay_cents: 7500,
    total_pay_cents: 107500,
  });

  const mayReport = instructorPayoutReport(db, { month: '2026-05', tz: 'Asia/Hong_Kong', nowIso });
  assert.equal(mayReport.month, '2026-05');
  assert.equal(mayReport.rows.length, 1);
  assert.equal(mayReport.rows[0].instructor_id, instBob);
  assert.equal(mayReport.rows[0].classes_taught, 1);
  assert.equal(mayReport.rows[0].total_pay_cents, 40000);
});

test('atRiskClients finds regulars inactive > 21 days with zero upcoming bookings', () => {
  const db = testDb();
  const typeId = makeClassType(db, { name: 'Mat' });
  const nowMs = Date.parse('2026-06-15T12:00:00Z');
  const nowIso = new Date(nowMs).toISOString();
  const daysAgo = (d) => new Date(nowMs - d * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const daysAhead = (d) => new Date(nowMs + d * 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z');

  const insertInst = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, ?, 60, 10, 'scheduled')"
  );
  const insertBooking = db.prepare(
    "INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, ?, 'comp')"
  );

  const i45 = insertInst.run(typeId, daysAgo(45)).lastInsertRowid;
  const i30 = insertInst.run(typeId, daysAgo(30)).lastInsertRowid;
  const i10 = insertInst.run(typeId, daysAgo(10)).lastInsertRowid;
  const i120 = insertInst.run(typeId, daysAgo(120)).lastInsertRowid;
  const i110 = insertInst.run(typeId, daysAgo(110)).lastInsertRowid;
  const iFuture = insertInst.run(typeId, daysAhead(3)).lastInsertRowid;

  // At-risk: 2 attended in last 90d, most recent 30d ago, no upcoming
  const riskClient = makeClient(db, { name: 'Lapsed Regular' });
  insertBooking.run(i45, riskClient, 'attended');
  insertBooking.run(i30, riskClient, 'attended');

  // Active recently: attended 10d ago -> NOT at risk
  const recentClient = makeClient(db, { name: 'Active Client' });
  insertBooking.run(i45, recentClient, 'attended');
  insertBooking.run(i10, recentClient, 'attended');

  // Has upcoming waitlist booking -> NOT at risk
  const upcomingClient = makeClient(db, { name: 'Returning Client' });
  insertBooking.run(i45, upcomingClient, 'attended');
  insertBooking.run(i30, upcomingClient, 'attended');
  insertBooking.run(iFuture, upcomingClient, 'waitlist');

  // Only 1 attended class -> NOT at risk
  const oneTimer = makeClient(db, { name: 'One Timer' });
  insertBooking.run(i30, oneTimer, 'attended');

  // 2 attended classes but both older than 90d lookback -> NOT at risk
  const ancientClient = makeClient(db, { name: 'Old Client' });
  insertBooking.run(i120, ancientClient, 'attended');
  insertBooking.run(i110, ancientClient, 'attended');

  const res = atRiskClients(db, { tz: 'Asia/Hong_Kong', nowIso, inactiveDays: 21, lookbackDays: 90, limit: 20 });
  assert.equal(res.length, 1);
  assert.equal(res[0].id, riskClient);
  assert.equal(res[0].attended_count, 2);
  assert.equal(res[0].last_attended_at, daysAgo(30));
});

test('lowCreditPasses returns only non-expired passes with 1..maxCredits remaining', () => {
  const db = testDb({ timezone: 'Asia/Hong_Kong' });
  const nowIso = '2026-06-15T04:00:00Z'; // 2026-06-15 12:00 HKT

  const c1 = makeClient(db, { name: 'One Left' });
  const c2 = makeClient(db, { name: 'Expired One' });
  const c3 = makeClient(db, { name: 'Full Pack' });
  const c4 = makeClient(db, { name: 'Zero Pack' });

  const pValid = makePass(db, c1, { name: '10 Pack', total: 10, remaining: 1, expiresOn: '2026-06-15' });
  const pNoExpiry = makePass(db, c1, { name: '5 Pack', total: 5, remaining: 1, expiresOn: null });
  makePass(db, c2, { name: 'Old Pack', total: 10, remaining: 1, expiresOn: '2026-06-14' });
  makePass(db, c3, { name: 'Fresh Pack', total: 10, remaining: 5, expiresOn: '2026-08-01' });
  makePass(db, c4, { name: 'Empty Pack', total: 10, remaining: 0, expiresOn: '2026-08-01' });

  const rows = lowCreditPasses(db, { tz: 'Asia/Hong_Kong', nowIso, maxCredits: 1 });
  assert.deepEqual(rows.map((r) => r.id).sort((a, b) => a - b), [pValid, pNoExpiry].sort((a, b) => a - b));
});

test('admin instructors pay CRUD, payout report + CSV, and dashboard retention watch over HTTP', async () => {
  const nowMs = Date.parse('2026-06-15T08:00:00Z');
  const { db, app } = makeTestApp(nowMs);
  const agent = request.agent(app);
  const _csrf = await adminLogin(agent);

  // Create instructor with pay rates
  const createRes = await agent.post('/admin/instructors').type('form').send({
    name: 'Jane "Coach", Jr.',
    bio: 'Pilates',
    pay_per_class: '350.50',
    pay_per_attendee: '25',
    _csrf,
  });
  assert.equal(createRes.status, 302);
  const jane = db.prepare('SELECT * FROM instructors WHERE name = ?').get('Jane "Coach", Jr.');
  assert.equal(jane.pay_per_class_cents, 35050);
  assert.equal(jane.pay_per_attendee_cents, 2500);

  // Update instructor pay rates
  const editRes = await agent.post(`/admin/instructors/${jane.id}`).type('form').send({
    name: 'Jane "Coach", Jr.',
    bio: 'Senior Pilates',
    pay_per_class: '400',
    pay_per_attendee: '30',
    _csrf,
  });
  assert.equal(editRes.status, 302);
  const updated = db.prepare('SELECT * FROM instructors WHERE id = ?').get(jane.id);
  assert.equal(updated.pay_per_class_cents, 40000);
  assert.equal(updated.pay_per_attendee_cents, 3000);

  // Negative pay rate rejected with flash
  const badRes = await agent.post(`/admin/instructors/${jane.id}`).type('form').send({
    name: 'Jane "Coach", Jr.',
    bio: 'Senior Pilates',
    pay_per_class: '-10',
    pay_per_attendee: '30',
    _csrf,
  });
  assert.equal(badRes.status, 302);
  assert.equal(db.prepare('SELECT pay_per_class_cents FROM instructors WHERE id = ?').get(jane.id).pay_per_class_cents, 40000);

  // Create past class + attendance in June 2026 and retention watch fixtures
  const typeId = makeClassType(db, { name: 'Reformer' });
  const lapsedId = makeClient(db, { name: 'Mia Lapsed', email: 'mia@ops.test' });
  const lowPackClientId = makeClient(db, { name: 'Sam Lowpack', email: 'sam@ops.test' });
  makePass(db, lowPackClientId, { name: 'Starter 5', total: 5, remaining: 1, expiresOn: '2026-07-01' });

  const past1 = db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, '2026-05-01T02:00:00Z', 60, 10, 'scheduled')"
  ).run(typeId, jane.id).lastInsertRowid;
  const past2 = db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, '2026-05-10T02:00:00Z', 60, 10, 'scheduled')"
  ).run(typeId, jane.id).lastInsertRowid;
  const juneClass = db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, '2026-06-05T02:00:00Z', 60, 10, 'scheduled')"
  ).run(typeId, jane.id).lastInsertRowid;

  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'comp')").run(past1, lapsedId);
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'comp')").run(past2, lapsedId);
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'comp')").run(juneClass, lowPackClientId);

  // Dashboard retention watch
  const dash = await agent.get('/admin');
  assert.equal(dash.status, 200);
  assert.match(dash.text, /Retention watch/);
  assert.match(dash.text, /Mia Lapsed/);
  assert.match(dash.text, /\/admin\/clients\/\d+/);
  assert.match(dash.text, /Sam Lowpack/);
  assert.match(dash.text, /Starter 5, 1 credit left/);

  // Reports HTML + CSV export
  const rep = await agent.get('/admin/reports?month=2026-06');
  assert.equal(rep.status, 200);
  assert.match(rep.text, /Instructor teaching &amp; payouts/);
  assert.match(rep.text, /Jane &#34;Coach&#34;, Jr\./);
  assert.match(rep.text, /430/);

  const csv = await agent.get('/admin/reports.csv?report=payouts&month=2026-06');
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.headers['content-disposition'], /payouts-2026-06\.csv/);
  assert.match(csv.text, /"Jane ""Coach"", Jr\."/);
  assert.match(csv.text, /"43000"/);
});

test('/me renders payment history, waiver status badge, and low-credit top-up CTA', async () => {
  const nowMs = Date.parse('2026-06-15T08:00:00Z');
  const { db, app } = makeTestApp(nowMs);

  const signedClientId = makeClient(db, { name: 'Signed Client', email: 'signed@ops.test', waiver: true });
  makePass(db, signedClientId, { name: '10 Pack', total: 10, remaining: 1, expiresOn: '2026-07-01' });
  db.prepare(
    `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, created_at)
     VALUES (?, 150000, 'HKD', 'fps', '10-class pack', 'pack', 'paid', '2026-06-10T04:00:00Z')`
  ).run(signedClientId);

  const signedToken = makeMagicToken(db, signedClientId, { now: nowMs });
  const signedRes = await request(app).get(`/me?token=${encodeURIComponent(signedToken)}`);
  assert.equal(signedRes.status, 200);
  assert.match(signedRes.text, /Waiver status:/);
  assert.match(signedRes.text, /Signed /);
  assert.match(signedRes.text, /Payment history/);
  assert.match(signedRes.text, /10-class pack/);
  assert.match(signedRes.text, /1,500/);
  assert.match(signedRes.text, /FPS/);
  assert.match(signedRes.text, /Top up \/ buy another pack/);
  assert.match(signedRes.text, /href="\/buy"/);

  const unsignedClientId = makeClient(db, { name: 'Unsigned Client', email: 'unsigned@ops.test', waiver: false });
  makePass(db, unsignedClientId, { name: 'Full Pack', total: 10, remaining: 5, expiresOn: '2026-07-01' });
  const unsignedToken = makeMagicToken(db, unsignedClientId, { now: nowMs });
  const unsignedRes = await request(app).get(`/me?token=${encodeURIComponent(unsignedToken)}`);
  assert.equal(unsignedRes.status, 200);
  assert.match(unsignedRes.text, /Not signed/);
  assert.match(unsignedRes.text, /No payments yet\./);
  assert.doesNotMatch(unsignedRes.text, /Top up \/ buy another pack/);
});
