import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { book } from '../src/services/booking.js';
import { fulfillCheckoutSession } from '../src/services/stripe.js';
import { getSetting, setSetting } from '../src/db/index.js';
import {
  normalizeTags, parseTags, ensureReferralCode, applyReferral,
  rewardReferralIfEligible, exportClientData,
} from '../src/services/growth.js';
import {
  testDb, makeClient, makeClassType, makeInstance, makePass, csrfToken,
} from './helpers.js';

function makeApp(settings = {}) {
  const db = testDb(settings);
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const app = createApp({ db, mailer: createMailer({ env: {} }), env: {} });
  return { db, app };
}

async function loginAs(agent, email, password) {
  const _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email, password, _csrf });
}

test('migration 015: columns, referrals table, and default referral setting exist', () => {
  const db = testDb();
  const mig = db.prepare('SELECT version FROM schema_migrations WHERE version = 15').get();
  assert.ok(mig, 'migration 15 applied');
  assert.equal(getSetting(db, 'referral_reward_credits'), '1');

  const c1 = makeClient(db, { name: 'A', email: 'a@t.test' });
  const c2 = makeClient(db, { name: 'B', email: 'b@t.test' });
  assert.equal(db.prepare('SELECT tags FROM clients WHERE id = ?').get(c1).tags, '');

  assert.throws(
    () => db.prepare(
      "INSERT INTO referrals (referrer_client_id, referred_client_id, status) VALUES (?, ?, 'bogus')"
    ).run(c1, c2),
    /CHECK/
  );
});

test('tag normalization trims, deduplicates, caps length at 30, and caps count at 10', () => {
  const raw = '  Prenatal , vip, VIP,  , '
    + 'a-very-long-tag-exceeding-thirty-characters, '
    + 't3, t4, t5, t6, t7, t8, t9, t10, t11, t12 ';
  const norm = normalizeTags(raw);
  const parsed = parseTags(norm);
  assert.equal(parsed.length, 10);
  assert.equal(parsed[0], 'Prenatal');
  assert.equal(parsed[1], 'vip');
  assert.equal(parsed[2], 'a-very-long-tag-exceeding-thir');
  assert.ok(parsed.every((t) => t.length <= 30));
  assert.equal(normalizeTags(''), '');
  assert.deepEqual(parseTags(null), []);
});

test('admin client tags save, exact tag filter, and admin + instructor roster display', async () => {
  const { db, app } = makeApp();
  const instUserId = createUser(db, { email: 'teach@test.test', password: 'teachpass1', role: 'instructor' });
  const c1 = makeClient(db, { name: 'Maya Lin', email: 'maya@t.test' });
  const c2 = makeClient(db, { name: 'Leo Park', email: 'leo@t.test' });
  const typeId = makeClassType(db, { name: 'Reformer', capacity: 8 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 12 });
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(instUserId, instId);

  book(db, c1, instId);
  book(db, c2, instId);

  const admin = request.agent(app);
  await loginAs(admin, 'owner@test.test', 'password123');

  const _csrf = await csrfToken(admin, `/admin/clients/${c1}`);
  const upd = await admin.post(`/admin/clients/${c1}`).type('form').send({
    name: 'Maya Lin',
    phone: '91234567',
    tags: 'Prenatal, VIP, prenatal',
    notes: 'Knee care',
    _csrf,
  });
  assert.equal(upd.status, 302);
  assert.equal(db.prepare('SELECT tags FROM clients WHERE id = ?').get(c1).tags, 'Prenatal, VIP');

  const csrf2 = await csrfToken(admin, `/admin/clients/${c2}`);
  await admin.post(`/admin/clients/${c2}`).type('form').send({
    name: 'Leo Park',
    phone: '',
    tags: 'PrenatalPlus',
    notes: '',
    _csrf: csrf2,
  });

  // Exact tag filter: ?tag=Prenatal should match Maya only, not Leo (PrenatalPlus)
  const filtered = await admin.get('/admin/clients?tag=Prenatal');
  assert.equal(filtered.status, 200);
  assert.match(filtered.text, /Maya Lin/);
  assert.doesNotMatch(filtered.text, /Leo Park/);

  // Admin roster displays tag pills
  const adminRoster = await admin.get(`/admin/instances/${instId}`);
  assert.equal(adminRoster.status, 200);
  assert.match(adminRoster.text, /Maya Lin/);
  assert.match(adminRoster.text, /Prenatal/);
  assert.match(adminRoster.text, /VIP/);

  // Instructor roster displays tag pills without exposing emails
  const instr = request.agent(app);
  await loginAs(instr, 'teach@test.test', 'teachpass1');
  const instrRoster = await instr.get(`/instructor/classes/${instId}/roster`);
  assert.equal(instrRoster.status, 200);
  assert.match(instrRoster.text, /Maya Lin/);
  assert.match(instrRoster.text, /Prenatal/);
  assert.doesNotMatch(instrRoster.text, /maya@t\.test/);
});

test('GDPR JSON export structure and auth protection', async () => {
  const { db, app } = makeApp();
  createUser(db, { email: 'teach@test.test', password: 'teachpass1', role: 'instructor' });
  const c1 = makeClient(db, { name: 'Claire Ho', email: 'claire@t.test' });
  const c2 = makeClient(db, { name: 'Other Client', email: 'other@t.test' });
  const refCode = ensureReferralCode(db, c1);
  applyReferral(db, refCode, c2);

  makePass(db, c1, { name: '5 Pack', total: 5, remaining: 5 });
  const typeId = makeClassType(db, { name: 'Mat Pilates', capacity: 5 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 24 });
  book(db, c1, instId);
  book(db, c2, instId);
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 50000, 'HKD', 'cash', '5 Pack', 'pack', 'paid')"
  ).run(c1);

  // Anonymous -> redirect to login
  const anon = await request(app).get(`/admin/clients/${c1}/export.json`);
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.location, '/admin/login');

  // Instructor -> 403
  const instr = request.agent(app);
  await loginAs(instr, 'teach@test.test', 'teachpass1');
  const forbidden = await instr.get(`/admin/clients/${c1}/export.json`);
  assert.equal(forbidden.status, 403);

  // Admin -> full JSON attachment without secrets or other clients' data
  const admin = request.agent(app);
  await loginAs(admin, 'owner@test.test', 'password123');
  const res = await admin.get(`/admin/clients/${c1}/export.json`);
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-disposition'], `attachment; filename="client-${c1}.json"`);

  const payload = res.body;
  assert.ok(payload.exported_at);
  assert.equal(payload.client.email, 'claire@t.test');
  assert.equal(payload.passes.length, 1);
  assert.equal(payload.bookings.length, 1);
  assert.equal(payload.payments.length, 1);
  assert.equal(payload.referrals.length, 1);
  assert.equal(payload.referrals[0].role, 'referrer');

  const serialized = JSON.stringify(payload);
  assert.doesNotMatch(serialized, /other@t\.test/);
  assert.doesNotMatch(serialized, /Other Client/);
  assert.equal(serialized.includes(getSetting(db, 'app_secret')), false);
  assert.equal(exportClientData(db, 99999), null);
});

test('front-desk kiosk: lists today classes, shows spots + tags, toggles check-in', async () => {
  const fixedNow = Date.parse('2026-12-09T04:00:00Z'); // 12:00 in Asia/Hong_Kong
  const db = testDb();
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  createUser(db, { email: 'teach@test.test', password: 'teachpass1', role: 'instructor' });
  const app = createApp({ db, mailer: createMailer({ env: {} }), env: {}, now: () => fixedNow });

  const layoutId = db.prepare(
    'INSERT INTO spot_layouts (name, rows, cols, spots_json) VALUES (?, 1, 2, ?)'
  ).run('Reformer', JSON.stringify([
    { row: 1, col: 1, label: 'Reformer 1', active: true },
    { row: 1, col: 2, label: 'Reformer 2', active: true },
  ])).lastInsertRowid;

  const typeId = db.prepare(
    'INSERT INTO class_types (name, duration_min, capacity, spot_layout_id) VALUES (?, 50, 4, ?)'
  ).run('Kiosk Reformer', layoutId).lastInsertRowid;

  const todayInstId = makeInstance(db, typeId, { hoursFromNow: 2, now: fixedNow });
  db.prepare('UPDATE class_instances SET spot_layout_id = ? WHERE id = ?').run(layoutId, todayInstId);
  const futureInstId = makeInstance(db, typeId, { hoursFromNow: 48, now: fixedNow });

  const c1 = makeClient(db, { name: 'Samira Chen', email: 'samira@t.test' });
  db.prepare('UPDATE clients SET tags = ? WHERE id = ?').run('Injury, VIP', c1);
  const { booking } = book(db, c1, todayInstId, {
    spotLabel: 'Reformer 1',
    now: new Date(fixedNow).toISOString(),
  });

  // Auth guards
  const anon = await request(app).get('/admin/kiosk');
  assert.equal(anon.status, 302);
  const instr = request.agent(app);
  await loginAs(instr, 'teach@test.test', 'teachpass1');
  const instrRes = await instr.get('/admin/kiosk');
  assert.equal(instrRes.status, 403);

  // Admin kiosk picker
  const admin = request.agent(app);
  await loginAs(admin, 'owner@test.test', 'password123');
  const picker = await admin.get('/admin/kiosk');
  assert.equal(picker.status, 200);
  assert.match(picker.text, /Kiosk Reformer/);
  assert.match(picker.text, new RegExp(`/admin/kiosk/${todayInstId}`));
  assert.doesNotMatch(picker.text, new RegExp(`/admin/kiosk/${futureInstId}`));
  assert.doesNotMatch(picker.text, /class="container admin-nav"/, 'distraction-free mode hides admin nav');

  // Kiosk roster screen
  const rosterRes = await admin.get(`/admin/kiosk/${todayInstId}`);
  assert.equal(rosterRes.status, 200);
  assert.match(rosterRes.text, /Samira Chen/);
  assert.match(rosterRes.text, /Reformer 1/);
  assert.match(rosterRes.text, /Injury/);
  assert.match(rosterRes.text, /VIP/);
  assert.match(rosterRes.text, /Tap to Check In/);

  // Toggle booked -> attended
  const _csrf = await csrfToken(admin, `/admin/kiosk/${todayInstId}`);
  const checkIn = await admin.post(`/admin/kiosk/${todayInstId}/checkin/${booking.id}`).type('form').send({ _csrf });
  assert.equal(checkIn.status, 302);
  assert.equal(db.prepare('SELECT status FROM bookings WHERE id = ?').get(booking.id).status, 'attended');

  const afterIn = await admin.get(`/admin/kiosk/${todayInstId}`);
  assert.match(afterIn.text, /Checked In/);

  // Toggle attended -> booked
  const _csrf2 = await csrfToken(admin, `/admin/kiosk/${todayInstId}`);
  await admin.post(`/admin/kiosk/${todayInstId}/checkin/${booking.id}`).type('form').send({ _csrf: _csrf2 });
  assert.equal(db.prepare('SELECT status FROM bookings WHERE id = ?').get(booking.id).status, 'booked');
});

test('referrals: code generation, self-referral blocked, /me display, and single reward on first booking', async () => {
  const { db, app } = makeApp();
  const referrerId = makeClient(db, { name: 'Referrer Pat', email: 'pat@t.test' });
  const code = ensureReferralCode(db, referrerId);
  assert.match(code, /^REF-[A-Z0-9]{6}$/);
  assert.equal(ensureReferralCode(db, referrerId), code, 'idempotent code');

  // Self-referral blocked
  const selfRes = applyReferral(db, code, referrerId);
  assert.equal(selfRes.applied, false);
  assert.equal(selfRes.reason, 'self_referral');
  assert.equal(applyReferral(db, 'REF-NOPE00', referrerId).reason, 'invalid_code');

  // /me renders referral link + count
  const token = makeMagicToken(db, referrerId);
  const meBefore = await request(app).get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(meBefore.status, 200);
  assert.match(meBefore.text, new RegExp(`ref=${code}`));
  assert.match(meBefore.text, /Referrals rewarded: <strong>0<\/strong>/);

  // Friend visits with ?ref=CODE and books a class
  const typeId = makeClassType(db, { name: 'Flow Yoga', capacity: 5 });
  const inst1 = makeInstance(db, typeId, { hoursFromNow: 24 });
  const inst2 = makeInstance(db, typeId, { hoursFromNow: 48 });

  const friend = request.agent(app);
  const sched = await friend.get(`/?ref=${code}`);
  assert.equal(sched.status, 200);

  const _csrf = await csrfToken(friend, `/class/${inst1}`);
  const book1 = await friend.post(`/class/${inst1}/book`).type('form').send({
    name: 'Friend Jo',
    email: 'jo@t.test',
    waiver_agree: '1',
    _csrf,
  });
  assert.equal(book1.status, 200);

  const jo = db.prepare('SELECT * FROM clients WHERE email = ?').get('jo@t.test');
  assert.equal(jo.referred_by_client_id, referrerId);
  const pendingRef = db.prepare('SELECT * FROM referrals WHERE referred_client_id = ?').get(jo.id);
  assert.equal(pendingRef.status, 'pending', 'unpaid drop-in does not reward referral before payment settles');
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM passes WHERE client_id = ? AND name = 'Referral bonus'").get(referrerId).c,
    0
  );

  // Admin marks Jo's drop-in payment paid -> referral is rewarded (+1 credit)
  const joPay = db.prepare("SELECT * FROM payments WHERE client_id = ? AND status = 'pending'").get(jo.id);
  assert.ok(joPay);
  const admin = request.agent(app);
  await loginAs(admin, 'owner@test.test', 'password123');
  const payCsrf = await csrfToken(admin, `/admin/clients/${jo.id}`);
  await admin.post(`/admin/payments/${joPay.id}/paid`).type('form').send({ method: 'cash', _csrf: payCsrf });

  const refRow = db.prepare('SELECT * FROM referrals WHERE referred_client_id = ?').get(jo.id);
  assert.equal(refRow.status, 'rewarded');
  assert.ok(refRow.rewarded_at);

  const bonusPasses = db.prepare("SELECT * FROM passes WHERE client_id = ? AND name = 'Referral bonus'").all(referrerId);
  assert.equal(bonusPasses.length, 1);
  assert.equal(bonusPasses[0].credits_total, 1);
  assert.equal(bonusPasses[0].credits_remaining, 1);

  // Second booking does not grant a duplicate reward
  const _csrf2 = await csrfToken(friend, `/class/${inst2}`);
  await friend.post(`/class/${inst2}/book`).type('form').send({
    name: 'Friend Jo',
    email: 'jo@t.test',
    _csrf: _csrf2,
  });
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM passes WHERE client_id = ? AND name = 'Referral bonus'").get(referrerId).c,
    1
  );

  // /me shows updated referral count
  const meAfter = await request(app).get(`/me?token=${encodeURIComponent(token)}`);
  assert.match(meAfter.text, /Referrals rewarded: <strong>1<\/strong>/);
});

test('referrals: Stripe pack fulfillment rewards once, and setting 0 disables rewards', async () => {
  const { db, app } = makeApp();
  const referrerId = makeClient(db, { name: 'Ref Owner', email: 'refowner@t.test' });
  const code = ensureReferralCode(db, referrerId);
  const productId = db.prepare(
    "INSERT INTO pack_products (name, credits, price_cents) VALUES ('5 Pack', 5, 50000)"
  ).run().lastInsertRowid;

  // Admin updates referral_reward_credits to 2
  const admin = request.agent(app);
  await loginAs(admin, 'owner@test.test', 'password123');
  const _csrf = await csrfToken(admin, '/admin/settings');
  await admin.post('/admin/settings').type('form').send({ referral_reward_credits: '2', _csrf });
  assert.equal(getSetting(db, 'referral_reward_credits'), '2');

  const session = {
    id: 'cs_ref_pack_1',
    amount_total: 50000,
    currency: 'hkd',
    metadata: {
      kind: 'pack',
      pack_product_id: String(productId),
      client_email: 'buyer_ref@t.test',
      ref_code: code,
    },
  };
  const fulfilled = fulfillCheckoutSession(db, session);
  assert.equal(fulfilled.fulfilled, true);
  // Replay is a no-op
  assert.equal(fulfillCheckoutSession(db, session).reason, 'already_processed');

  const bonusPasses = db.prepare("SELECT * FROM passes WHERE client_id = ? AND name = 'Referral bonus'").all(referrerId);
  assert.equal(bonusPasses.length, 1);
  assert.equal(bonusPasses[0].credits_total, 2);

  // Disabling referral rewards (0) prevents awarding pending referrals
  setSetting(db, 'referral_reward_credits', '0');
  const lateFriend = makeClient(db, { name: 'Late', email: 'late@t.test' });
  applyReferral(db, code, lateFriend);
  const disabledResult = rewardReferralIfEligible(db, lateFriend);
  assert.equal(disabledResult.rewarded, false);
  assert.equal(disabledResult.reason, 'disabled');
  assert.equal(
    db.prepare("SELECT status FROM referrals WHERE referred_client_id = ?").get(lateFriend).status,
    'pending'
  );
});
