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
import { generateInstances } from '../src/services/schedule.js';
import { book, cancelBooking, BookingError } from '../src/services/booking.js';
import { buildDefaultSpots, parseSpots, getInstanceSpotMap, firstAvailableSpot } from '../src/services/spots.js';
import { testDb, makeClient, makeClassType, makeInstance, csrfToken } from './helpers.js';

const OUTBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-spots-outbox-'));

function makeApp() {
  const db = openDb(':memory:');
  setSetting(db, 'studio_name', 'Spots Test Studio');
  setSetting(db, 'setup_complete', '1');
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const mailer = createMailer({ env: {}, outboxDir: OUTBOX });
  const app = createApp({ db, mailer, env: {} });
  return { db, app };
}

async function adminLogin(agent) {
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form')
    .send({ email: 'owner@test.test', password: 'password123', _csrf });
  assert.equal(res.status, 302);
  return _csrf;
}

function makeLayout(db, { name = 'Reformer Studio', rows = 2, cols = 2, prefix = 'Reformer', cells } = {}) {
  const spots = cells || buildDefaultSpots(rows, cols, prefix);
  return db.prepare(
    'INSERT INTO spot_layouts (name, rows, cols, spots_json) VALUES (?, ?, ?, ?)'
  ).run(name, rows, cols, JSON.stringify(spots)).lastInsertRowid;
}

test('migration 007 creates spot_layouts, columns, and unique spot index', () => {
  const db = testDb();
  const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all();
  assert.ok(versions.includes(7), 'migration 7 registered');

  const cols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.ok(cols('spot_layouts').includes('spots_json'));
  assert.ok(cols('class_types').includes('spot_layout_id'));
  assert.ok(cols('class_instances').includes('spot_layout_id'));
  assert.ok(cols('bookings').includes('spot_label'));

  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_booking_instance_spot'").get();
  assert.ok(idx, 'uq_booking_instance_spot exists');
});

test('spots service: buildDefaultSpots, parseSpots, getInstanceSpotMap, firstAvailableSpot', () => {
  const cells = buildDefaultSpots(2, 3, 'Bike');
  assert.equal(cells.length, 6);
  assert.deepEqual(cells[0], { row: 1, col: 1, label: 'Bike 1', active: true });
  assert.deepEqual(cells[5], { row: 2, col: 3, label: 'Bike 6', active: true });

  const custom = [
    { row: 1, col: 1, label: 'Front L', active: true },
    { row: 1, col: 2, label: 'Aisle', active: false },
    { row: 2, col: 1, label: 'Back L', active: true },
    { row: 2, col: 2, label: 'Back R', active: true },
  ];
  const parsed = parseSpots({ rows: 2, cols: 2, spots_json: JSON.stringify(custom) });
  assert.equal(parsed.length, 4);
  assert.equal(parsed[1].active, false);

  const db = testDb();
  const layoutId = makeLayout(db, { rows: 2, cols: 2, cells: custom });
  const typeWithSpots = makeClassType(db, { name: 'Spin', capacity: 3 });
  db.prepare('UPDATE class_types SET spot_layout_id = ? WHERE id = ?').run(layoutId, typeWithSpots);
  const instWithSpots = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status, spot_layout_id) VALUES (?, '2027-01-01T10:00:00Z', 60, 3, 'scheduled', ?)"
  ).run(typeWithSpots, layoutId).lastInsertRowid;

  assert.equal(firstAvailableSpot(db, instWithSpots), 'Front L');
  const map = getInstanceSpotMap(db, instWithSpots);
  assert.deepEqual(map.availableLabels, ['Front L', 'Back L', 'Back R']);

  const plainType = makeClassType(db, { name: 'Mat Yoga', capacity: 5 });
  const plainInst = makeInstance(db, plainType);
  assert.equal(getInstanceSpotMap(db, plainInst), null);
  assert.equal(firstAvailableSpot(db, plainInst), null);
});

test('schedule.js copies ct.spot_layout_id onto generated class_instances', () => {
  const db = testDb();
  const layoutId = makeLayout(db, { rows: 2, cols: 2, prefix: 'Mat' });
  const typeId = makeClassType(db, { name: 'Pilates Mat', capacity: 4 });
  db.prepare('UPDATE class_types SET spot_layout_id = ? WHERE id = ?').run(layoutId, typeId);
  db.prepare(
    "INSERT INTO schedule_rules (class_type_id, weekday, start_time) VALUES (?, 1, '09:00')"
  ).run(typeId);

  const created = generateInstances(db);
  assert.ok(created > 0);
  const rows = db.prepare('SELECT spot_layout_id FROM class_instances WHERE class_type_id = ?').all(typeId);
  assert.ok(rows.every((r) => r.spot_layout_id === layoutId));
});

test('booking engine: explicit spot, auto-assign, invalid_spot, spot_taken, cancel & waitlist promotion', () => {
  const db = testDb();
  const layout = [
    { row: 1, col: 1, label: 'Reformer 1', active: true },
    { row: 1, col: 2, label: 'Aisle', active: false },
    { row: 1, col: 3, label: 'Reformer 2', active: true },
  ];
  const layoutId = makeLayout(db, { rows: 1, cols: 3, cells: layout });
  const typeId = makeClassType(db, { name: 'Reformer', capacity: 2 });
  const instId = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status, spot_layout_id) VALUES (?, '2027-06-01T10:00:00Z', 60, 2, 'scheduled', ?)"
  ).run(typeId, layoutId).lastInsertRowid;

  const c1 = makeClient(db, { email: 'c1@test.hk' });
  const c2 = makeClient(db, { email: 'c2@test.hk' });
  const c3 = makeClient(db, { email: 'c3@test.hk' });
  const c4 = makeClient(db, { email: 'c4@test.hk' });

  // Invalid spot & inactive aisle rejected
  assert.throws(
    () => book(db, c1, instId, { spotLabel: 'Nonexistent' }),
    (err) => err instanceof BookingError && err.code === 'invalid_spot'
  );
  assert.throws(
    () => book(db, c1, instId, { spotLabel: 'Aisle' }),
    (err) => err instanceof BookingError && err.code === 'invalid_spot'
  );

  // Explicit spot booking
  const b1 = book(db, c1, instId, { spotLabel: 'Reformer 2' });
  assert.equal(b1.waitlisted, false);
  assert.equal(b1.booking.spot_label, 'Reformer 2');

  // Taken spot rejected
  assert.throws(
    () => book(db, c2, instId, { spotLabel: 'Reformer 2' }),
    (err) => err instanceof BookingError && err.code === 'spot_taken'
  );

  // Omitted spot auto-assigns first available (Reformer 1)
  const b2 = book(db, c2, instId);
  assert.equal(b2.waitlisted, false);
  assert.equal(b2.booking.spot_label, 'Reformer 1');

  // Class now full -> waitlist has null spot_label
  const b3 = book(db, c3, instId, { now: '2027-05-01T09:00:00Z' });
  assert.equal(b3.waitlisted, true);
  assert.equal(b3.booking.spot_label, null);

  // Cancel b1 -> frees Reformer 2 and promotes b3 onto Reformer 2
  const cancelled = cancelBooking(db, b1.booking.id, { now: '2027-05-01T10:00:00Z' });
  assert.ok(cancelled.promoted);
  assert.equal(cancelled.promoted.id, b3.booking.id);
  assert.equal(cancelled.promoted.spot_label, 'Reformer 2');

  // Cancel b2 without waitlist -> frees Reformer 1 for new booking
  cancelBooking(db, b2.booking.id, { now: '2027-05-01T10:05:00Z' });
  const b4 = book(db, c4, instId, { spotLabel: 'Reformer 1' });
  assert.equal(b4.booking.spot_label, 'Reformer 1');

  // Non-spot class remains unchanged
  const plainType = makeClassType(db, { name: 'Open Yoga', capacity: 5 });
  const plainInst = makeInstance(db, plainType);
  const plainBook = book(db, c1, plainInst);
  assert.equal(plainBook.booking.spot_label, null);
});

test('admin spots CRUD, class-type assignment, one-off schedule, and HTTP booking round-trip', async () => {
  const { db, app } = makeApp();
  const admin = request.agent(app);
  const _csrf = await adminLogin(admin);

  // 1. Admin /admin/spots create layout
  const spotsPage = await admin.get('/admin/spots');
  assert.equal(spotsPage.status, 200);
  assert.match(spotsPage.text, /Spot layouts/);

  const createRes = await admin.post('/admin/spots').type('form').send({
    _csrf,
    name: 'Cycle Studio',
    prefix: 'Bike',
    rows: '1',
    cols: '3',
  });
  assert.equal(createRes.status, 302);
  const layout = db.prepare("SELECT * FROM spot_layouts WHERE name = 'Cycle Studio'").get();
  assert.ok(layout);
  assert.equal(parseSpots(layout).length, 3);

  // 2. Edit layout: custom labels & aisle toggle (cell 1,2 becomes aisle)
  const editRes = await admin.post(`/admin/spots/${layout.id}`).type('form').send({
    _csrf,
    name: 'Cycle Room A',
    rows: '1',
    cols: '3',
    prefix: 'Bike',
    label_1_1: 'Bike 1A',
    active_1_1: '1',
    label_1_2: 'Walkway',
    label_1_3: 'Bike 2B <script>alert(1)</script>',
    active_1_3: '1',
  });
  assert.equal(editRes.status, 302);
  const updated = db.prepare('SELECT * FROM spot_layouts WHERE id = ?').get(layout.id);
  assert.equal(updated.name, 'Cycle Room A');
  const updatedCells = parseSpots(updated);
  assert.equal(updatedCells[0].label, 'Bike 1A');
  assert.equal(updatedCells[1].active, false);
  assert.equal(updatedCells[2].active, true);

  // 3. Create class type with spot_layout_id
  const ctRes = await admin.post('/admin/class-types').type('form').send({
    _csrf,
    name: 'Spin 45',
    duration_min: '45',
    capacity: '2',
    drop_in_price: '180',
    credits_required: '1',
    color: '#4f7cac',
    spot_layout_id: String(layout.id),
  });
  assert.equal(ctRes.status, 302);
  const spinType = db.prepare("SELECT * FROM class_types WHERE name = 'Spin 45'").get();
  assert.equal(spinType.spot_layout_id, layout.id);

  // 4. Create one-off instance inheriting ct.spot_layout_id
  const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const oneOffRes = await admin.post('/admin/schedule').type('form').send({
    _csrf,
    class_type_id: String(spinType.id),
    date: tomorrow,
    time: '18:00',
  });
  assert.equal(oneOffRes.status, 302);
  const inst = db.prepare('SELECT * FROM class_instances WHERE class_type_id = ?').get(spinType.id);
  assert.equal(inst.spot_layout_id, layout.id);

  // Also test one-off instance overriding layout to 'none'
  const noneRes = await admin.post('/admin/schedule').type('form').send({
    _csrf,
    class_type_id: String(spinType.id),
    date: tomorrow,
    time: '19:30',
    spot_layout_id: 'none',
  });
  assert.equal(noneRes.status, 302);
  const plainInst = db.prepare('SELECT * FROM class_instances WHERE class_type_id = ? AND id != ?').get(spinType.id, inst.id);
  assert.equal(plainInst.spot_layout_id, null);

  // 5. Public GET /class/:id renders accessible spot picker and escapes HTML
  const pub = request.agent(app);
  const pubCsrf = await csrfToken(pub, `/class/${inst.id}`);
  const classPage = await pub.get(`/class/${inst.id}`);
  assert.equal(classPage.status, 200);
  assert.match(classPage.text, /Choose your spot/);
  assert.match(classPage.text, /aria-label="Bike 1A \(available\)"/);
  assert.doesNotMatch(classPage.text, /<script>alert\(1\)<\/script>/);
  assert.match(classPage.text, /Bike 2B &lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // Plain class has no spot picker
  const plainPage = await pub.get(`/class/${plainInst.id}`);
  assert.equal(plainPage.status, 200);
  assert.doesNotMatch(plainPage.text, /Choose your spot/);

  // 6. Book Bike 1A via HTTP -> shows spot badge on confirmation
  const bookRes = await pub.post(`/class/${inst.id}/book`).type('form').send({
    _csrf: pubCsrf,
    name: 'Rider One',
    email: 'rider1@test.hk',
    waiver_agree: '1',
    spot_label: 'Bike 1A',
  });
  assert.equal(bookRes.status, 200);
  assert.match(bookRes.text, /You're booked!/);
  assert.match(bookRes.text, /class="spot-badge">Bike 1A<\/mark>/);

  // 7. Second rider trying to book already-taken Bike 1A gets 409
  const pub2 = request.agent(app);
  const pub2Csrf = await csrfToken(pub2, `/class/${inst.id}`);
  const takenRes = await pub2.post(`/class/${inst.id}/book`).type('form').send({
    _csrf: pub2Csrf,
    name: 'Rider Two',
    email: 'rider2@test.hk',
    waiver_agree: '1',
    spot_label: 'Bike 1A',
  });
  assert.equal(takenRes.status, 409);
  assert.match(takenRes.text, /That spot was just taken/);
  assert.match(takenRes.text, /aria-label="Bike 1A \(taken\)"/);

  // 8. /me shows spot badge
  const rider1 = db.prepare("SELECT * FROM clients WHERE email = 'rider1@test.hk'").get();
  const token = makeMagicToken(db, rider1.id);
  const meRes = await request(app).get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(meRes.status, 200);
  assert.match(meRes.text, /class="spot-badge">Bike 1A<\/mark>/);

  // 9. Admin roster shows spot badge
  const rosterRes = await admin.get(`/admin/instances/${inst.id}`);
  assert.equal(rosterRes.status, 200);
  assert.match(rosterRes.text, /<th>Spot<\/th>/);
  assert.match(rosterRes.text, /class="spot-badge">Bike 1A<\/mark>/);

  // 10. Instructor roster shows spot badge
  const instUserId = createUser(db, { email: 'coach@test.test', password: 'password123', role: 'instructor' });
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(instUserId, inst.id);
  const coach = request.agent(app);
  const coachCsrf = await csrfToken(coach, '/admin/login');
  await coach.post('/admin/login').type('form').send({ email: 'coach@test.test', password: 'password123', _csrf: coachCsrf });
  const coachRoster = await coach.get(`/instructor/classes/${inst.id}/roster`);
  assert.equal(coachRoster.status, 200);
  assert.match(coachRoster.text, /<th>Spot<\/th>/);
  assert.match(coachRoster.text, /class="spot-badge">Bike 1A<\/mark>/);

  // 11. Admin walk-in selects an available spot (or auto-assigns)
  const walkinRes = await admin.post(`/admin/instances/${inst.id}/walkin`).type('form').send({
    _csrf,
    name: 'Walkin Rider',
    email: 'walkin@test.hk',
    paid_with: 'comp',
  });
  assert.equal(walkinRes.status, 302);
  const walkinBooking = db.prepare(
    "SELECT b.spot_label FROM bookings b JOIN clients c ON c.id = b.client_id WHERE c.email = 'walkin@test.hk'"
  ).get();
  assert.equal(walkinBooking.spot_label, 'Bike 2B <script>alert(1)</script>');

  // 12. Duplicate active label validation in admin spots
  const dupLabelRes = await admin.post(`/admin/spots/${layout.id}`).type('form').send({
    _csrf,
    name: 'Cycle Room A',
    rows: '1',
    cols: '3',
    label_1_1: 'Same',
    active_1_1: '1',
    label_1_2: 'Walkway',
    label_1_3: 'Same',
    active_1_3: '1',
  });
  assert.equal(dupLabelRes.status, 302);
  assert.equal(parseSpots(db.prepare('SELECT * FROM spot_layouts WHERE id = ?').get(layout.id))[0].label, 'Bike 1A');

  // 13. Toggle layout active status
  const toggleRes = await admin.post(`/admin/spots/${layout.id}`).type('form').send({
    _csrf,
    action: 'toggle',
  });
  assert.equal(toggleRes.status, 302);
  assert.equal(db.prepare('SELECT active FROM spot_layouts WHERE id = ?').get(layout.id).active, 0);
});
