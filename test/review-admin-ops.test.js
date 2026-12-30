import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { openDb, setSetting } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { book } from '../src/services/booking.js';
import { createGiftCard } from '../src/services/giftcards.js';
import { createProduct, recordRetailSale, refundRetailSale } from '../src/services/pos.js';
import { requestSub, claimSub, OperationsError } from '../src/services/operations.js';
import { ensureReferralCode, applyReferral } from '../src/services/growth.js';
import {
  studioKpis,
  revenueTrendDaily,
  consolidatedRevenueBreakdown,
  clientTimeline,
} from '../src/services/analytics.js';
import { makeClassType, makeInstance, makeClient, makePass, csrfToken } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-review-admin-ops-'));
after(() => fs.rmSync(OUTBOX, { recursive: true, force: true }));

function makeEnv({ now } = {}) {
  const db = openDb(':memory:');
  setSetting(db, 'studio_name', 'Admin Ops Studio');
  setSetting(db, 'timezone', 'Asia/Hong_Kong');
  setSetting(db, 'currency', 'HKD');
  setSetting(db, 'setup_complete', '1');
  createUser(db, { email: 'owner@ops.test', password: 'password123', name: 'Owner', role: 'owner' });
  createUser(db, { email: 'staff@ops.test', password: 'password123', name: 'Staff', role: 'staff' });
  const mailer = createMailer({ env: {}, outboxDir: OUTBOX });
  const app = createApp({ db, mailer, env: {}, now: now || Date.now });
  return { db, app };
}

async function loginAs(agent, email, password = 'password123') {
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form').send({ email, password, _csrf });
  assert.equal(res.status, 302);
  return _csrf;
}

test('GET /admin/backup forbids staff (403) and allows owner (200)', async () => {
  const { app } = makeEnv();

  const staff = request.agent(app);
  await loginAs(staff, 'staff@ops.test');
  const staffRes = await staff.get('/admin/backup');
  assert.equal(staffRes.status, 403);
  assert.match(staffRes.text, /Only the studio owner can download database backups/);

  const owner = request.agent(app);
  await loginAs(owner, 'owner@ops.test');
  const ownerRes = await owner.get('/admin/backup');
  assert.equal(ownerRes.status, 200);
  assert.match(ownerRes.headers['content-disposition'], /studio-backup-.*\.db/);
});

test('CSV exports neutralize formula injection in /admin/reports.csv and /admin/pos/sales.csv', async () => {
  const nowMs = Date.parse('2026-06-15T08:00:00Z');
  const { db, app } = makeEnv({ now: () => nowMs });
  const agent = request.agent(app);
  await loginAs(agent, 'owner@ops.test');

  const evilClassId = makeClassType(db, { name: '=CMD("calc")' });
  const evilInstrId = db.prepare(
    "INSERT INTO instructors (name, pay_per_class_cents) VALUES ('+1+1', 10000)"
  ).run().lastInsertRowid;
  const ci = db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, '2026-06-10T04:00:00Z', 60, 10, 'scheduled')"
  ).run(evilClassId, evilInstrId).lastInsertRowid;
  const cId = makeClient(db, { name: '@SUM(A1:A2)', email: 'evil@ops.test' });
  db.prepare(
    "INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'comp')"
  ).run(ci, cId);

  const attCsv = await agent.get('/admin/reports.csv?report=attendance');
  assert.equal(attCsv.status, 200);
  assert.match(attCsv.text, /"'=CMD\(""calc""\)"/);

  const payCsv = await agent.get('/admin/reports.csv?report=payouts&month=2026-06');
  assert.equal(payCsv.status, 200);
  assert.match(payCsv.text, /"'\+1\+1"/);

  const prod = createProduct(db, { sku: 'MUG-1', name: '-evil()', priceCents: 5000, stockQty: 5 });
  recordRetailSale(db, {
    items: [{ productId: prod.id, qty: 1 }],
    clientId: cId,
    method: 'cash',
    notes: '\t=HYPERLINK("http://evil.test")',
  });
  const salesCsv = await agent.get('/admin/pos/sales.csv');
  assert.equal(salesCsv.status, 200);
  assert.match(salesCsv.text, /"'@SUM\(A1:A2\)"/);
  assert.match(salesCsv.text, /"'-evil\(\) x1"/);
  assert.match(salesCsv.text, /"'=HYPERLINK\(""http:\/\/evil\.test""\)"/);
});

test('POST /admin/payments/:id/paid validates same-origin /admin referer and rewards referral', async () => {
  const { db, app } = makeEnv();
  const referrerId = makeClient(db, { name: 'Ref', email: 'ref@ops.test' });
  const referredId = makeClient(db, { name: 'New', email: 'new@ops.test' });
  const code = ensureReferralCode(db, referrerId);
  applyReferral(db, code, referredId);

  const p1 = db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 15000, 'HKD', 'cash', 'Drop-in', 'drop_in', 'pending')"
  ).run(referredId).lastInsertRowid;
  const p2 = db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 15000, 'HKD', 'cash', 'Drop-in 2', 'drop_in', 'pending')"
  ).run(referredId).lastInsertRowid;

  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@ops.test');

  // External Referer is rejected and defaults to /admin
  const evilRef = await agent.post(`/admin/payments/${p1}/paid`)
    .set('Referer', 'https://evil.example/admin/clients/1')
    .type('form')
    .send({ _csrf, method: 'fps' });
  assert.equal(evilRef.status, 302);
  assert.equal(evilRef.headers.location, '/admin');
  assert.equal(db.prepare('SELECT status, method FROM payments WHERE id = ?').get(p1).status, 'paid');
  assert.equal(db.prepare('SELECT status FROM referrals WHERE referred_client_id = ?').get(referredId).status, 'rewarded');

  // Protocol-relative Referer is rejected too
  const protoRef = await agent.post(`/admin/payments/${p2}/paid`)
    .set('Referer', '//evil.example/admin')
    .type('form')
    .send({ _csrf, method: 'cash' });
  assert.equal(protoRef.status, 302);
  assert.equal(protoRef.headers.location, '/admin');

  // Same-origin /admin Referer is preserved
  const p3 = db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 15000, 'HKD', 'cash', 'Drop-in 3', 'drop_in', 'pending')"
  ).run(referredId).lastInsertRowid;
  const okRef = await agent.post(`/admin/payments/${p3}/paid`)
    .set('Referer', `http://127.0.0.1/admin/clients/${referredId}`)
    .set('Host', '127.0.0.1')
    .type('form')
    .send({ _csrf, method: 'cash' });
  assert.equal(okRef.status, 302);
  assert.equal(okRef.headers.location, `/admin/clients/${referredId}`);
});

test('admin routes validate enums, numbers, and sanitize class_types.color without 500s', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@ops.test');
  const clientId = makeClient(db, { name: 'Val Client', email: 'val@ops.test' });

  // class_types.color sanitized on create and update
  const ctCreate = await agent.post('/admin/class-types').type('form').send({
    _csrf,
    name: 'Color Test',
    duration_min: '60',
    capacity: '10',
    drop_in_price: '150',
    credits_required: '1',
    color: 'red; background:url(javascript:alert(1))',
  });
  assert.equal(ctCreate.status, 302);
  const ct = db.prepare("SELECT * FROM class_types WHERE name = 'Color Test'").get();
  assert.equal(ct.color, '#4f7cac');

  const ctUpdate = await agent.post(`/admin/class-types/${ct.id}`).type('form').send({
    _csrf,
    name: 'Color Test',
    duration_min: '60',
    capacity: '10',
    drop_in_price: '150',
    credits_required: '1',
    color: '#ABCDEF',
  });
  assert.equal(ctUpdate.status, 302);
  assert.equal(db.prepare('SELECT color FROM class_types WHERE id = ?').get(ct.id).color, '#abcdef');

  // Invalid numeric/enum inputs on payments, packs, plans, rules
  const badWhat = await agent.post(`/admin/clients/${clientId}/payments`).type('form').send({
    _csrf, amount: '100', method: 'cash', what: 'invalid_what',
  });
  assert.equal(badWhat.status, 302);
  assert.match((await agent.get(`/admin/clients/${clientId}`)).text, /Invalid payment category/);

  const badMethod = await agent.post(`/admin/clients/${clientId}/payments`).type('form').send({
    _csrf, amount: '100', method: 'crypto', what: 'drop_in',
  });
  assert.equal(badMethod.status, 302);
  assert.match((await agent.get(`/admin/clients/${clientId}`)).text, /Invalid payment method/);

  const badAmount = await agent.post(`/admin/clients/${clientId}/payments`).type('form').send({
    _csrf, amount: '-50', method: 'cash', what: 'drop_in',
  });
  assert.equal(badAmount.status, 302);
  assert.match((await agent.get(`/admin/clients/${clientId}`)).text, /Amount must be zero or a positive number/);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM payments WHERE client_id = ?').get(clientId).c, 0);

  const badPack = await agent.post('/admin/products/pack').type('form').send({
    _csrf, name: 'Bad Pack', credits: '0', price: '-10',
  });
  assert.equal(badPack.status, 302);
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM pack_products WHERE name = 'Bad Pack'").get().c, 0);

  const badRule = await agent.post('/admin/rules').type('form').send({
    _csrf, class_type_id: String(ct.id), weekday: '99', start_time: '09:00',
  });
  assert.equal(badRule.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM schedule_rules').get().c, 0);
});

test('walk-in comp booking does NOT reward referral; paid/pack walk-in does', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@ops.test');

  const referrer = makeClient(db, { name: 'Referrer', email: 'ref2@ops.test' });
  const compFriend = makeClient(db, { name: 'Comp Friend', email: 'compfriend@ops.test' });
  const packFriend = makeClient(db, { name: 'Pack Friend', email: 'packfriend@ops.test' });
  const code = ensureReferralCode(db, referrer);
  applyReferral(db, code, compFriend);
  applyReferral(db, code, packFriend);
  makePass(db, packFriend, { total: 5, remaining: 5 });

  const ct = makeClassType(db, { name: 'Walkin Yoga', capacity: 10 });
  const ci = makeInstance(db, ct, { hoursFromNow: 24 });

  // Comp walk-in -> referral remains pending
  const compRes = await agent.post(`/admin/instances/${ci}/walkin`).type('form').send({
    _csrf, email: 'compfriend@ops.test', paid_with: 'comp',
  });
  assert.equal(compRes.status, 302);
  assert.equal(db.prepare('SELECT status FROM referrals WHERE referred_client_id = ?').get(compFriend).status, 'pending');

  // Auto/pack walk-in -> referral rewarded
  const packRes = await agent.post(`/admin/instances/${ci}/walkin`).type('form').send({
    _csrf, email: 'packfriend@ops.test', paid_with: 'auto',
  });
  assert.equal(packRes.status, 302);
  assert.equal(db.prepare('SELECT status FROM referrals WHERE referred_client_id = ?').get(packFriend).status, 'rewarded');
});

test('dropUnbookedFutureInstances avoids FK failure when instances have cancelled bookings or sub_requests', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@ops.test');

  const ct = makeClassType(db, { name: 'Rule Class', capacity: 5 });
  const instrId = db.prepare("INSERT INTO instructors (name) VALUES ('Sub Coach')").run().lastInsertRowid;
  await agent.post('/admin/rules').type('form').send({
    _csrf, class_type_id: String(ct), instructor_id: String(instrId), weekday: '3', start_time: '18:00',
  });
  const rule = db.prepare('SELECT * FROM schedule_rules').get();
  const instances = db.prepare('SELECT * FROM class_instances WHERE rule_id = ? AND starts_at > ? ORDER BY starts_at')
    .all(rule.id, new Date().toISOString());
  assert.ok(instances.length >= 2);

  const c1 = makeClient(db, { email: 'cancelled@ops.test' });
  db.prepare(
    "INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'cancelled', 'comp')"
  ).run(instances[0].id, c1);
  requestSub(db, { classInstanceId: instances[1].id, instructorId: instrId, note: 'Need cover' });

  const editRes = await agent.post(`/admin/rules/${rule.id}`).type('form').send({
    _csrf, class_type_id: String(ct), instructor_id: String(instrId), weekday: '3', start_time: '19:30',
  });
  assert.equal(editRes.status, 302);
  assert.equal(db.prepare('SELECT status FROM class_instances WHERE id = ?').get(instances[0].id).status, 'cancelled');
  assert.equal(db.prepare('SELECT status FROM class_instances WHERE id = ?').get(instances[1].id).status, 'cancelled');
});

test('POST /admin/instances/:id/edit syncs instructor_class_assignments on instructor change', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@ops.test');

  const i1 = db.prepare("INSERT INTO instructors (name) VALUES ('Coach One')").run().lastInsertRowid;
  const i2 = db.prepare("INSERT INTO instructors (name) VALUES ('Coach Two')").run().lastInsertRowid;
  const u1 = createUser(db, { email: 'c1@ops.test', password: 'password123', name: 'Coach One', role: 'instructor' });
  const u2 = createUser(db, { email: 'c2@ops.test', password: 'password123', name: 'Coach Two', role: 'instructor' });

  const ct = makeClassType(db, { name: 'Sync Class', capacity: 8 });
  const ci = makeInstance(db, ct, { hoursFromNow: 24 });
  db.prepare('UPDATE class_instances SET instructor_id = ? WHERE id = ?').run(i1, ci);
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(u1, ci);

  const res = await agent.post(`/admin/instances/${ci}/edit`).type('form').send({
    _csrf, capacity: '8', instructor_id: String(i2), notes: '',
  });
  assert.equal(res.status, 302);
  assert.equal(
    db.prepare('SELECT 1 FROM instructor_class_assignments WHERE instructor_id = ? AND class_id = ?').get(u1, ci),
    undefined
  );
  assert.ok(
    db.prepare('SELECT 1 FROM instructor_class_assignments WHERE instructor_id = ? AND class_id = ?').get(u2, ci)
  );
});

test('admin_spots migrates spot_label on rename and blocks deactivating booked spots', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@ops.test');

  await agent.post('/admin/spots').type('form').send({
    _csrf, name: 'Studio Grid', rows: '1', cols: '2', prefix: 'Mat',
  });
  const layout = db.prepare("SELECT * FROM spot_layouts WHERE name = 'Studio Grid'").get();
  const ct = makeClassType(db, { name: 'Grid Mat', capacity: 2 });
  db.prepare('UPDATE class_types SET spot_layout_id = ? WHERE id = ?').run(layout.id, ct);
  const ci = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status, spot_layout_id) VALUES (?, '2099-06-15T10:00:00Z', 60, 2, 'scheduled', ?)"
  ).run(ct, layout.id).lastInsertRowid;

  const c1 = makeClient(db, { email: 'spot1@ops.test' });
  const c2 = makeClient(db, { email: 'spot2@ops.test' });
  const b1 = book(db, c1, ci, { spotLabel: 'Mat 1', now: '2026-01-01T00:00:00Z' }).booking;
  const b2 = book(db, c2, ci, { spotLabel: 'Mat 2', now: '2026-01-01T00:00:00Z' }).booking;

  // Rename (swap) spot labels -> bookings migrate atomically
  await agent.post(`/admin/spots/${layout.id}`).type('form').send({
    _csrf,
    name: 'Studio Grid',
    rows: '1',
    cols: '2',
    label_1_1: 'Mat 2',
    active_1_1: '1',
    label_1_2: 'Mat 1',
    active_1_2: '1',
  });
  assert.equal(db.prepare('SELECT spot_label FROM bookings WHERE id = ?').get(b1.id).spot_label, 'Mat 2');
  assert.equal(db.prepare('SELECT spot_label FROM bookings WHERE id = ?').get(b2.id).spot_label, 'Mat 1');

  // Deactivating a spot that has an upcoming active booking is blocked
  await agent.post(`/admin/spots/${layout.id}`).type('form').send({
    _csrf,
    name: 'Studio Grid',
    rows: '1',
    cols: '2',
    label_1_1: 'Mat 2',
    label_1_2: 'Mat 1',
    active_1_2: '1',
  });
  const spotsPage = await agent.get('/admin/spots');
  assert.match(spotsPage.text, /Cannot remove or deactivate spot/);
});

test('POS rejects invalid client_id and refundRetailSale restores gift card balance & active status', async () => {
  const { db, app } = makeEnv();
  const agent = request.agent(app);
  const _csrf = await loginAs(agent, 'owner@ops.test');

  const prod = createProduct(db, { sku: 'BOT-1', name: 'Bottle', priceCents: 10000, stockQty: 5 });
  const gc = createGiftCard(db, { initialCents: 10000 });

  // Invalid client_id must flash error and NOT create a walk-in sale
  await agent.post('/admin/pos/checkout').type('form').send({
    _csrf,
    cart_json: JSON.stringify([{ productId: prod.id, qty: 1 }]),
    client_id: 'not-a-number',
    method: 'cash',
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM retail_sales').get().c, 0);
  const posPage = await agent.get('/admin/pos');
  assert.match(posPage.text, /Selected client is invalid/);

  // Gift card full redemption sets status = 'redeemed', balance = 0; refund restores it
  const sale = recordRetailSale(db, {
    items: [{ productId: prod.id, qty: 1 }],
    method: 'gift_card',
    giftCardCode: gc.code,
    staffEmail: 'owner@ops.test',
  });
  assert.equal(db.prepare('SELECT balance_cents, status FROM gift_cards WHERE id = ?').get(gc.id).status, 'redeemed');

  refundRetailSale(db, sale.id, 'owner@ops.test');
  const gcAfter = db.prepare('SELECT balance_cents, status FROM gift_cards WHERE id = ?').get(gc.id);
  assert.equal(gcAfter.balance_cents, 10000);
  assert.equal(gcAfter.status, 'active');
  assert.ok(db.prepare("SELECT * FROM audit_log WHERE action = 'gift_card_refund'").get());
});

test('claimSub rejects past classes, inactive instructors, and self-claims, and syncs assignment atomically', async () => {
  const { db, app } = makeEnv();
  const i1 = db.prepare("INSERT INTO instructors (name, active) VALUES ('Alice', 1)").run().lastInsertRowid;
  const iInactive = db.prepare("INSERT INTO instructors (name, active) VALUES ('Inactive', 0)").run().lastInsertRowid;
  const i2 = db.prepare("INSERT INTO instructors (name, active) VALUES ('Bob', 1)").run().lastInsertRowid;
  const uAlice = createUser(db, { email: 'alice@ops.test', password: 'password123', name: 'Alice', role: 'instructor' });
  const uBob = createUser(db, { email: 'bob@ops.test', password: 'password123', name: 'Bob', role: 'instructor' });

  const ct = makeClassType(db, { name: 'Sub Yoga', capacity: 8 });
  const ciFuture = makeInstance(db, ct, { hoursFromNow: 24 });
  const ciSoon = makeInstance(db, ct, { hoursFromNow: 1 });
  db.prepare('UPDATE class_instances SET instructor_id = ? WHERE id = ?').run(i1, ciFuture);
  db.prepare('UPDATE class_instances SET instructor_id = ? WHERE id = ?').run(i1, ciSoon);
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(uAlice, ciFuture);

  const srFuture = requestSub(db, { classInstanceId: ciFuture, instructorId: i1 });
  const srSoon = requestSub(db, { classInstanceId: ciSoon, instructorId: i1 });

  // Self-claim rejected
  assert.throws(
    () => claimSub(db, { subRequestId: srFuture.id, claimedByInstructorId: i1 }),
    (err) => err instanceof OperationsError && err.code === 'self_claim'
  );

  // Inactive instructor rejected
  assert.throws(
    () => claimSub(db, { subRequestId: srFuture.id, claimedByInstructorId: iInactive }),
    (err) => err instanceof OperationsError && err.code === 'inactive_instructor'
  );

  // Past class rejected
  assert.throws(
    () => claimSub(db, {
      subRequestId: srSoon.id,
      claimedByInstructorId: i2,
      now: new Date(Date.now() + 2 * 3600000),
    }),
    (err) => err instanceof OperationsError && err.code === 'past_class'
  );

  // HTTP claim atomically transfers instructor_class_assignments
  const bobAgent = request.agent(app);
  const bobCsrf = await loginAs(bobAgent, 'bob@ops.test');
  const claimRes = await bobAgent.post(`/instructor/subs/${srFuture.id}/claim`).type('form').send({ _csrf: bobCsrf });
  assert.equal(claimRes.status, 302);
  assert.ok(db.prepare('SELECT 1 FROM instructor_class_assignments WHERE instructor_id = ? AND class_id = ?').get(uBob, ciFuture));
  assert.equal(db.prepare('SELECT 1 FROM instructor_class_assignments WHERE instructor_id = ? AND class_id = ?').get(uAlice, ciFuture), undefined);
  assert.equal((await bobAgent.get(`/instructor/classes/${ciFuture}/roster`)).status, 200);
});

test('analytics avoids gift card double-counting and retains paid-but-cancelled ledger items', () => {
  const { db } = makeEnv();
  const nowIso = '2026-06-15T08:00:00Z';
  const cId = makeClient(db, { name: 'Ledger Client', email: 'ledger@ops.test' });
  const prod = createProduct(db, { sku: 'TEE-1', name: 'Studio Tee', priceCents: 20000, stockQty: 5 });

  // Gift card purchased for 15000 (initial_cents)
  const gc = createGiftCard(db, { initialCents: 15000, status: 'active' });
  db.prepare("UPDATE gift_cards SET created_at = '2026-06-10T04:00:00Z' WHERE id = ?").run(gc.id);

  // Retail sale of 20000 paid 15000 via gift card + 5000 cash -> net retail revenue is 5000
  const sale = recordRetailSale(db, {
    items: [{ productId: prod.id, qty: 1 }],
    clientId: cId,
    method: 'cash',
    giftCardCode: gc.code,
  });
  db.prepare("UPDATE retail_sales SET created_at = '2026-06-11T04:00:00Z' WHERE id = ?").run(sale.id);

  // Paid-but-cancelled workshop and appointment must remain in paid revenue & client timeline
  const wsId = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents) VALUES ('Cancelled WS', '2026-06-20T04:00:00Z', '2026-06-20T06:00:00Z', 10, 30000)"
  ).run().lastInsertRowid;
  db.prepare(
    "INSERT INTO workshop_registrations (workshop_id, client_id, status, payment_status, amount_cents, created_at) VALUES (?, ?, 'cancelled', 'paid', 30000, '2026-06-12T04:00:00Z')"
  ).run(wsId, cId);

  const instrId = db.prepare("INSERT INTO instructors (name) VALUES ('Coach')").run().lastInsertRowid;
  const apType = db.prepare("INSERT INTO appointment_types (name) VALUES ('1:1')").run().lastInsertRowid;
  db.prepare(
    "INSERT INTO appointments (appointment_type_id, instructor_id, client_id, starts_at, ends_at, status, payment_status, amount_cents, created_at) VALUES (?, ?, ?, '2026-06-13T04:00:00Z', '2026-06-13T05:00:00Z', 'cancelled', 'paid', 40000, '2026-06-13T01:00:00Z')"
  ).run(apType, instrId, cId);

  const breakdown = consolidatedRevenueBreakdown(db, { months: 6, tz: 'Asia/Hong_Kong', nowIso });
  assert.equal(breakdown.length, 1);
  assert.equal(breakdown[0].giftCardsCents, 15000);
  assert.equal(breakdown[0].retailCents, 5000);
  assert.equal(breakdown[0].workshopsCents, 30000);
  assert.equal(breakdown[0].appointmentsCents, 40000);
  assert.equal(breakdown[0].totalCents, 15000 + 5000 + 30000 + 40000);

  const kpis = studioKpis(db, { nowIso, tz: 'Asia/Hong_Kong' });
  assert.equal(kpis.weekRevenueCents, 20000 + 30000 + 40000);

  const trend = revenueTrendDaily(db, { days: 14, nowIso, tz: 'Asia/Hong_Kong' });
  assert.equal(trend.find((d) => d.day === '2026-06-12').amountCents, 30000);
  assert.equal(trend.find((d) => d.day === '2026-06-13').amountCents, 40000);

  const tl = clientTimeline(db, cId);
  assert.equal(tl.lifetimeSpendCents, 20000 + 30000 + 40000);
});

test('/me sets Referrer-Policy: no-referrer and uses Date.parse for upcoming bookings', async () => {
  const fixedNowMs = Date.parse('2026-06-15T10:00:00.500Z');
  const { db, app } = makeEnv({ now: () => fixedNowMs });
  const cId = makeClient(db, { name: 'Me Client', email: 'me@ops.test' });
  const ct = makeClassType(db, { name: 'Exact Boundary Class' });

  // Stored as second-precision Z: 10:00:00Z is already 500ms in the past compared to fixedNowMs (.500Z)
  const pastInst = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-15T10:00:00Z', 60, 10, 'scheduled')"
  ).run(ct).lastInsertRowid;
  const futureInst = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-15T10:05:00Z', 60, 10, 'scheduled')"
  ).run(ct).lastInsertRowid;
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'booked', 'comp')").run(pastInst, cId);
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'booked', 'comp')").run(futureInst, cId);

  const token = makeMagicToken(db, cId, { now: fixedNowMs });
  const res = await request(app).get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['referrer-policy'], 'no-referrer');
  assert.match(res.text, /18:05/);
  assert.doesNotMatch(res.text, /18:00/);

  const unauth = await request(app).get('/me');
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers['referrer-policy'], 'no-referrer');

  const ics = await request(app).get(`/me/calendar.ics?token=${encodeURIComponent(token)}`);
  assert.equal(ics.status, 200);
  assert.equal(ics.headers['referrer-policy'], 'no-referrer');
});

test('invariant: zero em dashes in owned admin-ops files', () => {
  const files = [
    'src/routes/admin.js',
    'src/routes/admin_spots.js',
    'src/routes/admin_pos.js',
    'src/services/pos.js',
    'src/routes/instructor.js',
    'src/services/operations.js',
    'src/services/analytics.js',
    'src/routes/me.js',
    'test/review-admin-ops.test.js',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(content.includes('\u2014'), false, `${rel} must not contain em dashes`);
  }
});
