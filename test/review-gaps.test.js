import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { openDb, setSetting, getSetting } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { createGiftCard } from '../src/services/giftcards.js';
import { book, cancelBooking, markAttendance } from '../src/services/booking.js';
import { createProduct, recordRetailSale } from '../src/services/pos.js';
import {
  createAppointmentType, addAvailability, getAvailableSlots, bookAppointment, cancelAppointment,
} from '../src/services/appointments.js';
import { requestSub } from '../src/services/operations.js';
import { makeClassType, makeInstance, makeClient, csrfToken } from './helpers.js';

const OUTBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-review-gaps-outbox-'));
after(() => fs.rmSync(OUTBOX, { recursive: true, force: true }));

function makeEnv({ stripeConfigured = false } = {}) {
  const db = openDb(':memory:');
  setSetting(db, 'studio_name', 'Review Gaps Studio');
  setSetting(db, 'timezone', 'Asia/Hong_Kong');
  setSetting(db, 'currency', 'HKD');
  setSetting(db, 'setup_complete', '1');
  createUser(db, { email: 'owner@gaps.test', password: 'password123', name: 'Owner', role: 'owner' });
  createUser(db, { email: 'teach@gaps.test', password: 'password123', name: 'Teacher', role: 'instructor' });

  const mailer = createMailer({ env: {}, outboxDir: OUTBOX });
  const app = createApp({
    db,
    mailer,
    env: stripeConfigured
      ? { STRIPE_SECRET_KEY: 'sk_test_dummy', STRIPE_WEBHOOK_SECRET: 'whsec_dummy' }
      : {},
  });
  return { db, app };
}

async function loginAs(agent, email, password = 'password123') {
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form').send({ email, password, _csrf });
  assert.equal(res.status, 302);
  return _csrf;
}

// ---------------------------------------------------------------------------
// CSV exports & RBAC guards
// ---------------------------------------------------------------------------

test('CSV endpoints enforce auth (302) and block instructors (403), and handle empty outputs', async () => {
  const { app } = makeEnv();

  // Unauthenticated -> 302 /admin/login
  for (const url of ['/admin/reports.csv', '/admin/reports.csv?report=attendance', '/admin/pos/sales.csv']) {
    const res = await request(app).get(url);
    assert.equal(res.status, 302, `${url} should redirect when unauthenticated`);
    assert.equal(res.headers.location, '/admin/login');
  }

  // Instructor -> 403 Forbidden
  const instrAgent = request.agent(app);
  await loginAs(instrAgent, 'teach@gaps.test');
  for (const url of ['/admin/reports.csv', '/admin/reports.csv?report=attendance', '/admin/pos/sales.csv']) {
    const res = await instrAgent.get(url);
    assert.equal(res.status, 403, `${url} should forbid instructor`);
  }

  // Empty CSV outputs as owner
  const adminAgent = request.agent(app);
  await loginAs(adminAgent, 'owner@gaps.test');

  const emptyRev = await adminAgent.get('/admin/reports.csv?report=revenue');
  assert.equal(emptyRev.status, 200);
  assert.match(emptyRev.headers['content-type'], /text\/csv/);
  assert.match(emptyRev.headers['content-disposition'], /revenue\.csv/);
  assert.equal(emptyRev.text, '');

  const emptyAtt = await adminAgent.get('/admin/reports.csv?report=attendance');
  assert.equal(emptyAtt.status, 200);
  assert.match(emptyAtt.headers['content-disposition'], /attendance\.csv/);
  assert.equal(emptyAtt.text, '');

  const emptyPay = await adminAgent.get('/admin/reports.csv?report=payouts&month=2026-01');
  assert.equal(emptyPay.status, 200);
  assert.match(emptyPay.headers['content-disposition'], /payouts-2026-01\.csv/);
  assert.equal(emptyPay.text, '');

  const emptySales = await adminAgent.get('/admin/pos/sales.csv');
  assert.equal(emptySales.status, 200);
  assert.match(emptySales.headers['content-disposition'], /retail-sales\.csv/);
  assert.equal(emptySales.text.split('\r\n').length, 1);
  assert.match(emptySales.text, /^sale_id,created_at,status,/);
});

test('GET /admin/reports.csv?report=attendance exports attendance counts by class type', async () => {
  const { db, app } = makeEnv();
  const typeId = makeClassType(db, { name: 'Vinyasa Flow', capacity: 10 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 24 });
  const c1 = makeClient(db, { name: 'C1' });
  const c2 = makeClient(db, { name: 'C2' });
  const c3 = makeClient(db, { name: 'C3' });
  const c4 = makeClient(db, { name: 'C4' });

  const b1 = book(db, c1, instId);
  const b2 = book(db, c2, instId);
  book(db, c3, instId);
  const b4 = book(db, c4, instId);

  markAttendance(db, b1.booking.id, 'attended');
  markAttendance(db, b2.booking.id, 'no_show');
  db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(b4.booking.id);

  const agent = request.agent(app);
  await loginAs(agent, 'owner@gaps.test');

  const res = await agent.get('/admin/reports.csv?report=attendance');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-disposition'], /attendance\.csv/);
  const lines = res.text.split('\r\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'class_type,attended,no_shows,booked,total');
  assert.equal(lines[1], '"Vinyasa Flow","1","1","1","3"');
});

// ---------------------------------------------------------------------------
// admin_spots error branches
// ---------------------------------------------------------------------------

test('admin_spots handles validation errors, unknown location, 404, and blank/duplicate spot labels', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  // Blank name
  let res = await agent.post('/admin/spots').type('form').send({ _csrf, name: '   ', rows: 2, cols: 3 });
  assert.equal(res.status, 302);
  let page = await agent.get('/admin/spots');
  assert.match(page.text, /Layout name is required/);

  // Bad rows/cols
  res = await agent.post('/admin/spots').type('form').send({ _csrf, name: 'Grid', rows: 0, cols: 3 });
  assert.equal(res.status, 302);
  page = await agent.get('/admin/spots');
  assert.match(page.text, /Rows and columns must be whole numbers between 1 and 20/);

  // Unknown location_id
  res = await agent.post('/admin/spots').type('form').send({ _csrf, name: 'Grid', rows: 2, cols: 2, location_id: '9999' });
  assert.equal(res.status, 302);
  page = await agent.get('/admin/spots');
  assert.match(page.text, /Selected location not found/);

  // Unknown :id -> 404
  res = await agent.post('/admin/spots/999999').type('form').send({ _csrf, name: 'Missing', rows: 2, cols: 2 });
  assert.equal(res.status, 404);
  assert.match(res.text, /Spot layout not found/);

  // Create valid layout then test update error branches
  await agent.post('/admin/spots').type('form').send({ _csrf, name: 'Reformer', rows: 1, cols: 2, prefix: 'R' });
  const layout = db.prepare("SELECT * FROM spot_layouts WHERE name = 'Reformer'").get();
  assert.ok(layout);

  // Blank active spot label
  res = await agent.post(`/admin/spots/${layout.id}`).type('form').send({
    _csrf,
    name: 'Reformer',
    rows: 1,
    cols: 2,
    label_1_1: '   ',
    active_1_1: '1',
    label_1_2: 'R2',
    active_1_2: '1',
  });
  assert.equal(res.status, 302);
  page = await agent.get('/admin/spots');
  assert.match(page.text, /Every active spot must have a label/);

  // Duplicate active spot label
  res = await agent.post(`/admin/spots/${layout.id}`).type('form').send({
    _csrf,
    name: 'Reformer',
    rows: 1,
    cols: 2,
    label_1_1: 'R1',
    active_1_1: '1',
    label_1_2: 'R1',
    active_1_2: '1',
  });
  assert.equal(res.status, 302);
  page = await agent.get('/admin/spots');
  assert.match(page.text, /Duplicate active spot label/);
});

// ---------------------------------------------------------------------------
// admin_promos error branches & blocked delete when in use
// ---------------------------------------------------------------------------

test('admin_promos validates inputs, catches duplicates, and blocks delete when promo is used on payments', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  // Invalid code
  await agent.post('/admin/promos').type('form').send({ _csrf, code: 'X', discount_type: 'percent', discount_value: '10' });
  assert.match((await agent.get('/admin/promos')).text, /Code must be 2-40 characters/);

  // Invalid percent
  await agent.post('/admin/promos').type('form').send({ _csrf, code: 'BADPCT', discount_type: 'percent', discount_value: '150' });
  assert.match((await agent.get('/admin/promos')).text, /Percent discount must be a whole number from 1 to 100/);

  // Invalid fixed discount
  await agent.post('/admin/promos').type('form').send({ _csrf, code: 'BADFIX', discount_type: 'fixed', discount_value: '0' });
  assert.match((await agent.get('/admin/promos')).text, /Fixed discount amount must be greater than 0/);

  // Create valid promo + duplicate error
  await agent.post('/admin/promos').type('form').send({ _csrf, code: 'SAVE10', discount_type: 'percent', discount_value: '10' });
  await agent.post('/admin/promos').type('form').send({ _csrf, code: 'SAVE10', discount_type: 'percent', discount_value: '20' });
  assert.match((await agent.get('/admin/promos')).text, /already exists/);

  // Missing promo id
  await agent.post('/admin/promos/999999').type('form').send({ _csrf, action: 'toggle' });
  assert.match((await agent.get('/admin/promos')).text, /Promo code not found/);

  // Used promo cannot be deleted
  const promo = db.prepare("SELECT * FROM promo_codes WHERE code = 'SAVE10'").get();
  const clientId = makeClient(db);
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status, promo_code_id, discount_cents) VALUES (?, 9000, 'HKD', 'cash', 'Pack', 'pack', 'paid', ?, 1000)"
  ).run(clientId, promo.id);

  await agent.post(`/admin/promos/${promo.id}`).type('form').send({ _csrf, action: 'delete' });
  assert.match((await agent.get('/admin/promos')).text, /cannot be deleted; deactivate it instead/);
  assert.ok(db.prepare('SELECT id FROM promo_codes WHERE id = ?').get(promo.id));

  // Unused promo can be deleted
  await agent.post('/admin/promos').type('form').send({ _csrf, code: 'TEMP20', discount_type: 'percent', discount_value: '20' });
  const tempPromo = db.prepare("SELECT * FROM promo_codes WHERE code = 'TEMP20'").get();
  await agent.post(`/admin/promos/${tempPromo.id}`).type('form').send({ _csrf, action: 'delete' });
  assert.equal(db.prepare('SELECT id FROM promo_codes WHERE id = ?').get(tempPromo.id), undefined);
});

// ---------------------------------------------------------------------------
// admin_locations error branches
// ---------------------------------------------------------------------------

test('admin_locations rejects invalid timezone and flashes not-found for missing ids', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  // Invalid timezone on create
  await agent.post('/admin/locations').type('form').send({ _csrf, name: 'Bad Loc', timezone: 'Mars/Olympus' });
  assert.match((await agent.get('/admin/locations')).text, /timezone/i);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM locations').get().c, 0);

  // Missing id on update & toggle
  await agent.post('/admin/locations/999999').type('form').send({ _csrf, name: 'Ghost', timezone: 'Asia/Hong_Kong' });
  assert.match((await agent.get('/admin/locations')).text, /Location not found/);

  await agent.post('/admin/locations/999999').type('form').send({ _csrf, action: 'toggle' });
  assert.match((await agent.get('/admin/locations')).text, /Location not found/);

  // Create valid, then invalid timezone on update
  await agent.post('/admin/locations').type('form').send({ _csrf, name: 'Central', timezone: 'Asia/Hong_Kong' });
  const loc = db.prepare("SELECT * FROM locations WHERE name = 'Central'").get();
  await agent.post(`/admin/locations/${loc.id}`).type('form').send({ _csrf, name: 'Central', timezone: 'Not/A_Zone' });
  assert.match((await agent.get('/admin/locations')).text, /timezone/i);
  assert.equal(db.prepare('SELECT timezone FROM locations WHERE id = ?').get(loc.id).timezone, 'Asia/Hong_Kong');
});

// ---------------------------------------------------------------------------
// admin_giftcards error branches
// ---------------------------------------------------------------------------

test('admin_giftcards validates issuance fields and handles missing/already-void/redeemed cards', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  await agent.post('/admin/gift-cards').type('form').send({ _csrf, amount: '0.50' });
  assert.match((await agent.get('/admin/gift-cards')).text, /Amount must be at least 1\.00/);

  await agent.post('/admin/gift-cards').type('form').send({ _csrf, amount: '100', purchaser_email: 'not-an-email' });
  assert.match((await agent.get('/admin/gift-cards')).text, /Purchaser email is invalid/);

  await agent.post('/admin/gift-cards').type('form').send({ _csrf, amount: '100', recipient_email: 'bad-email' });
  assert.match((await agent.get('/admin/gift-cards')).text, /Recipient email is invalid/);

  await agent.post('/admin/gift-cards').type('form').send({ _csrf, amount: '100', expires_on: '01-01-2027' });
  assert.match((await agent.get('/admin/gift-cards')).text, /Expiry date must be YYYY-MM-DD/);

  // Missing id
  await agent.post('/admin/gift-cards/999999/activate').type('form').send({ _csrf });
  assert.match((await agent.get('/admin/gift-cards')).text, /Gift card not found/);

  await agent.post('/admin/gift-cards/999999/void').type('form').send({ _csrf });
  assert.match((await agent.get('/admin/gift-cards')).text, /Gift card not found/);

  // Already void & already redeemed
  const voidCard = createGiftCard(db, { initialCents: 5000, status: 'void' });
  await agent.post(`/admin/gift-cards/${voidCard.id}/void`).type('form').send({ _csrf });
  assert.match((await agent.get('/admin/gift-cards')).text, /is already void/);

  const redeemedCard = createGiftCard(db, { initialCents: 5000, status: 'redeemed' });
  await agent.post(`/admin/gift-cards/${redeemedCard.id}/void`).type('form').send({ _csrf });
  assert.match((await agent.get('/admin/gift-cards')).text, /is already fully redeemed/);
});

// ---------------------------------------------------------------------------
// admin_kiosk, admin_subs, admin_campaigns error branches
// ---------------------------------------------------------------------------

test('admin_kiosk, admin_subs, and admin_campaigns return 404 or validation flashes on error paths', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  // admin_kiosk: unknown class 404, mismatched booking 404
  const k404 = await agent.get('/admin/kiosk/999999');
  assert.equal(k404.status, 404);
  assert.match(k404.text, /Class not found/);

  const tId = makeClassType(db);
  const i1 = makeInstance(db, tId, { hoursFromNow: 2 });
  const i2 = makeInstance(db, tId, { hoursFromNow: 4 });
  const clientId = makeClient(db);
  const b1 = book(db, clientId, i1);
  const mismatch = await agent.post(`/admin/kiosk/${i2}/checkin/${b1.booking.id}`).type('form').send({ _csrf });
  assert.equal(mismatch.status, 404);
  assert.match(mismatch.text, /Booking not found in this class/);

  // admin_subs: missing instructor_id, missing sub id on assign/cancel
  await agent.post('/admin/subs/1/assign').type('form').send({ _csrf, instructor_id: '' });
  assert.match((await agent.get('/admin/subs')).text, /Please select an instructor to assign/);

  await agent.post('/admin/subs/999999/assign').type('form').send({ _csrf, instructor_id: '1' });
  assert.match((await agent.get('/admin/subs')).text, /not found/i);

  await agent.post('/admin/subs/999999/cancel').type('form').send({ _csrf });
  assert.match((await agent.get('/admin/subs')).text, /not found/i);

  // admin_campaigns: empty send + invalid auto_winback_days
  await agent.post('/admin/campaigns/send').type('form').send({
    _csrf, subject: '', body_markdown: '', channel: 'email', segment: 'all',
  });
  assert.match((await agent.get('/admin/campaigns')).text, /subject|body|required/i);

  await agent.post('/admin/campaigns/automations').type('form').send({
    _csrf, auto_winback_days: '0',
  });
  assert.match((await agent.get('/admin/campaigns')).text, /Win-back inactivity days must be between 1 and 365/);
  assert.equal(getSetting(db, 'auto_winback_days'), '21');
});

// ---------------------------------------------------------------------------
// me: Billing Portal and fees when Stripe is unconfigured / edge cases
// ---------------------------------------------------------------------------

test('me Billing Portal and fee payment handle unconfigured Stripe, resolved fees, and missing fees', async () => {
  const { db, app } = makeEnv({ stripeConfigured: false });
  const clientId = makeClient(db, { email: 'feeclient@gaps.test' });
  db.prepare("UPDATE clients SET stripe_customer_id = 'cus_test_123' WHERE id = ?").run(clientId);
  const pendingFeeId = db.prepare(
    "INSERT INTO fee_charges (client_id, kind, amount_cents, currency, status) VALUES (?, 'late_cancel', 5000, 'HKD', 'pending')"
  ).run(clientId).lastInsertRowid;
  const paidFeeId = db.prepare(
    "INSERT INTO fee_charges (client_id, kind, amount_cents, currency, status) VALUES (?, 'no_show', 8000, 'HKD', 'paid')"
  ).run(clientId).lastInsertRowid;

  const token = makeMagicToken(db, clientId);
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, `/me?token=${encodeURIComponent(token)}`);

  // Billing portal when Stripe is unconfigured -> flash & redirect back
  let res = await agent.post(`/me/billing-portal?token=${encodeURIComponent(token)}`).type('form').send({ _csrf });
  assert.equal(res.status, 302);
  let mePage = await agent.get(`/me?token=${encodeURIComponent(token)}`);
  assert.match(mePage.text, /Billing portal is not available for this account/);

  // Pending fee when Stripe is unconfigured -> flash & redirect back
  res = await agent.post(`/me/fees/${pendingFeeId}/pay?token=${encodeURIComponent(token)}`).type('form').send({ _csrf });
  assert.equal(res.status, 302);
  mePage = await agent.get(`/me?token=${encodeURIComponent(token)}`);
  assert.match(mePage.text, /Online payment is not available right now/);

  // Already resolved fee -> flash & redirect back
  res = await agent.post(`/me/fees/${paidFeeId}/pay?token=${encodeURIComponent(token)}`).type('form').send({ _csrf });
  assert.equal(res.status, 302);
  mePage = await agent.get(`/me?token=${encodeURIComponent(token)}`);
  assert.match(mePage.text, /already been resolved/);

  // Missing / other client's fee -> 404
  res = await agent.post(`/me/fees/999999/pay?token=${encodeURIComponent(token)}`).type('form').send({ _csrf });
  assert.equal(res.status, 404);
  assert.match(res.text, /Fee not found/);
});

// ---------------------------------------------------------------------------
// Rule edit: restore unbooked soft-cancelled instances & preserve pre-cancelled
// ---------------------------------------------------------------------------

test('POST /admin/rules/:id restores matching soft-cancelled instances (cancelled booking / sub_request), syncs portal assignments, and keeps pre-cancelled rows cancelled', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  const instr1 = db.prepare("INSERT INTO instructors (name, bio, active) VALUES ('Teacher', '', 1)").run().lastInsertRowid;
  const instr2 = db.prepare("INSERT INTO instructors (name, bio, active) VALUES ('Coach Two', '', 1)").run().lastInsertRowid;
  const user1 = db.prepare("SELECT id FROM users WHERE email = 'teach@gaps.test'").get();
  const user2Id = createUser(db, { email: 'coach2@gaps.test', password: 'password123', name: 'Coach Two', role: 'instructor' });

  const layoutId = db.prepare(
    "INSERT INTO spot_layouts (name, rows, cols, spots_json, active) VALUES ('Mat Grid', 1, 2, '[]', 1)"
  ).run().lastInsertRowid;
  const locId = db.prepare(
    "INSERT INTO locations (name, address, timezone, active) VALUES ('Soho', '123 Staunton St', 'Asia/Hong_Kong', 1)"
  ).run().lastInsertRowid;

  const type1 = makeClassType(db, { name: 'Vinyasa', capacity: 8, duration: 60 });
  const type2 = db.prepare(
    'INSERT INTO class_types (name, duration_min, capacity, drop_in_price_cents, credits_required, spot_layout_id) VALUES (?, ?, ?, ?, ?, ?)'
  ).run('Reformer Flow', 45, 12, 20000, 1, layoutId).lastInsertRowid;

  // Create weekly rule on Monday 09:00
  let res = await agent.post('/admin/rules').type('form').send({
    _csrf,
    class_type_id: String(type1),
    instructor_id: String(instr1),
    weekday: '1',
    start_time: '09:00',
  });
  assert.equal(res.status, 302);
  const rule = db.prepare('SELECT * FROM schedule_rules ORDER BY id DESC LIMIT 1').get();
  assert.ok(rule);

  const futureInstances = db.prepare(
    'SELECT * FROM class_instances WHERE rule_id = ? AND starts_at > ? ORDER BY starts_at'
  ).all(rule.id, new Date().toISOString());
  assert.ok(futureInstances.length >= 4, 'expected at least 4 future instances');

  const instPlain = futureInstances[0];
  const instCancelledBooking = futureInstances[1];
  const instSubReq = futureInstances[2];
  const instPreCancelled = futureInstances[3];

  // Instance 0: has a cancelled booking + portal assignment for Teacher
  const clientId = makeClient(db, { name: 'Cancel Client', email: 'cancel@gaps.test' });
  const bk = book(db, clientId, instCancelledBooking.id);
  cancelBooking(db, bk.booking.id, { forceRefund: true });
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(user1.id, instCancelledBooking.id);

  // Instance 1: has a sub_request
  requestSub(db, { classInstanceId: instSubReq.id, instructorId: instr1, note: 'Need cover' });

  // Instance 2: deliberately pre-cancelled one-off prior to rule edit
  db.prepare("UPDATE class_instances SET status = 'cancelled' WHERE id = ?").run(instPreCancelled.id);

  // Edit rule keeping weekday=1 and start_time=09:00, changing class_type, instructor, location, capacity_override
  res = await agent.post(`/admin/rules/${rule.id}`).type('form').send({
    _csrf,
    class_type_id: String(type2),
    instructor_id: String(instr2),
    weekday: '1',
    start_time: '09:00',
    capacity_override: '15',
    location_id: String(locId),
  });
  assert.equal(res.status, 302);

  // Instance 0 (prior cancelled booking): restored to 'scheduled' with updated attributes & synced portal assignment
  const after0 = db.prepare('SELECT * FROM class_instances WHERE id = ?').get(instCancelledBooking.id);
  assert.equal(after0.status, 'scheduled');
  assert.equal(after0.class_type_id, type2);
  assert.equal(after0.instructor_id, instr2);
  assert.equal(after0.location_id, locId);
  assert.equal(after0.spot_layout_id, layoutId);
  assert.equal(after0.duration_min, 45);
  assert.equal(after0.capacity, 15);
  const assign0 = db.prepare('SELECT instructor_id FROM instructor_class_assignments WHERE class_id = ?').pluck().all(instCancelledBooking.id);
  assert.deepEqual(assign0, [user2Id]);

  // Instance 1 (sub_request): restored to 'scheduled' with updated attributes
  const after1 = db.prepare('SELECT * FROM class_instances WHERE id = ?').get(instSubReq.id);
  assert.equal(after1.status, 'scheduled');
  assert.equal(after1.class_type_id, type2);
  assert.equal(after1.instructor_id, instr2);
  assert.equal(after1.location_id, locId);
  assert.equal(after1.capacity, 15);

  // Instance 2 (pre-cancelled): stays 'cancelled'
  const after2 = db.prepare('SELECT * FROM class_instances WHERE id = ?').get(instPreCancelled.id);
  assert.equal(after2.status, 'cancelled');

  // Instance 3 (plain unbooked): was deleted and regenerated with updated attributes
  assert.equal(db.prepare('SELECT * FROM class_instances WHERE id = ?').get(instPlain.id), undefined);
  const regen3 = db.prepare('SELECT * FROM class_instances WHERE rule_id = ? AND starts_at = ?').get(rule.id, instPlain.starts_at);
  assert.ok(regen3);
  assert.equal(regen3.status, 'scheduled');
  assert.equal(regen3.class_type_id, type2);
  assert.equal(regen3.instructor_id, instr2);

  // Move start_time to 10:00 -> old 09:00 instance with cancelled booking no longer matches pattern, stays 'cancelled'
  res = await agent.post(`/admin/rules/${rule.id}`).type('form').send({
    _csrf,
    class_type_id: String(type2),
    instructor_id: String(instr2),
    weekday: '1',
    start_time: '10:00',
    capacity_override: '15',
    location_id: String(locId),
  });
  assert.equal(res.status, 302);
  const movedAfter0 = db.prepare('SELECT status FROM class_instances WHERE id = ?').get(instCancelledBooking.id);
  assert.equal(movedAfter0.status, 'cancelled');
});

// ---------------------------------------------------------------------------
// admin_pos & admin_appointments HTTP error / flash branches
// ---------------------------------------------------------------------------

test('admin_pos returns 404 for unknown receipt and flashes on invalid price, missing stock input, and repeat refund', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  // GET /admin/pos/sales/999 -> 404
  const r404 = await agent.get('/admin/pos/sales/999');
  assert.equal(r404.status, 404);
  assert.match(r404.text, /Receipt not found/);

  // Invalid negative price
  let res = await agent.post('/admin/pos/products').type('form').send({
    _csrf, sku: 'MAT-1', name: 'Yoga Mat', price: '-5',
  });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/pos')).text, /Price must be 0 or greater/);

  // Missing price
  res = await agent.post('/admin/pos/products').type('form').send({
    _csrf, sku: 'MAT-2', name: 'Yoga Block', price: '',
  });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/pos')).text, /Price is required/);

  // Create product & test stock input branches
  const prod = createProduct(db, {
    sku: 'STR-1', name: 'Yoga Strap', category: 'props', priceCents: 12000, stockQty: 5,
  }, 'owner@gaps.test');

  // Missing both delta and stock_qty
  res = await agent.post(`/admin/pos/products/${prod.id}/stock`).type('form').send({ _csrf });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/pos')).text, /Enter a stock quantity or adjustment/);

  // Valid absolute stock_qty update
  res = await agent.post(`/admin/pos/products/${prod.id}/stock`).type('form').send({ _csrf, stock_qty: '9' });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/pos')).text, /Stock updated for Yoga Strap: 9 in stock/);

  // Refund twice -> second refund flashes already refunded
  const sale = recordRetailSale(db, {
    items: [{ productId: prod.id, qty: 1 }],
    method: 'cash',
    staffEmail: 'owner@gaps.test',
  });
  await agent.post(`/admin/pos/sales/${sale.id}/refund`).type('form').send({ _csrf });
  assert.match((await agent.get('/admin/pos')).text, /refunded and items restocked/);
  await agent.post(`/admin/pos/sales/${sale.id}/refund`).type('form').send({ _csrf, return_to: 'receipt' });
  assert.match((await agent.get(`/admin/pos/sales/${sale.id}`)).text, /was already refunded/);
});

test('admin_appointments flashes on invalid price/price_cents, unknown IDs, and already-cancelled status', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@gaps.test');

  // Invalid price
  let res = await agent.post('/admin/appointments/types').type('form').send({
    _csrf, name: 'Private 1:1', price: '-10', duration_min: '60', buffer_min: '15',
  });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/appointments')).text, /Price must be 0 or greater/);

  // Invalid price_cents
  res = await agent.post('/admin/appointments/types').type('form').send({
    _csrf, name: 'Private 1:1', price_cents: '-50', duration_min: '60', buffer_min: '15',
  });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/appointments')).text, /Price must be 0 or greater/);

  // Unknown type toggle
  res = await agent.post('/admin/appointments/types/999999/toggle').type('form').send({ _csrf });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/appointments')).text, /Session type not found/);

  // Unknown availability delete
  res = await agent.post('/admin/appointments/availability/999999/delete').type('form').send({ _csrf });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/appointments')).text, /Availability window not found/);

  // Unknown appointment status update
  res = await agent.post('/admin/appointments/999999/status').type('form').send({ _csrf, status: 'cancelled' });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/appointments')).text, /Appointment not found/);

  // Already-cancelled appointment
  const instrId = db.prepare("INSERT INTO instructors (name, bio, active) VALUES ('Coach', '', 1)").run().lastInsertRowid;
  const apptType = createAppointmentType(db, { name: '1:1 Rehab', durationMin: 60, priceCents: 50000, bufferMin: 15 });
  for (let wd = 0; wd < 7; wd++) {
    addAvailability(db, { instructorId: instrId, weekday: wd, startTime: '09:00', endTime: '17:00' });
  }
  const slots = getAvailableSlots(db, { appointmentTypeId: apptType.id, instructorId: instrId, days: 3 });
  assert.ok(slots.length > 0);
  const clientId = makeClient(db, { email: 'appt@gaps.test' });
  const appt = bookAppointment(db, {
    appointmentTypeId: apptType.id,
    instructorId: instrId,
    clientId,
    startsAt: slots[0].startsAt,
  });
  cancelAppointment(db, appt.id);

  res = await agent.post(`/admin/appointments/${appt.id}/status`).type('form').send({ _csrf, status: 'cancelled' });
  assert.equal(res.status, 302);
  assert.match((await agent.get('/admin/appointments')).text, /Appointment is already cancelled/);
});
