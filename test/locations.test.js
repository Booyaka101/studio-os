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
import {
  listLocations,
  getLocation,
  createLocation,
  updateLocation,
  toggleLocation,
  LocationError,
} from '../src/services/locations.js';
import { generateInstances, upcomingInstances } from '../src/services/schedule.js';
import { book } from '../src/services/booking.js';
import { runReminders } from '../src/services/reminders.js';
import { buildBookingIcs } from '../src/lib/ics.js';
import { testDb, makeClient, makeClassType, csrfToken } from './helpers.js';

const OUTBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-locations-outbox-'));

function unfoldIcs(raw) {
  return raw.replace(/\r\n[ \t]/g, '');
}

function makeApp() {
  const db = openDb(':memory:');
  setSetting(db, 'studio_name', 'Multi Studio');
  setSetting(db, 'setup_complete', '1');
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const mailer = createMailer({ env: {}, outboxDir: OUTBOX });
  const app = createApp({ db, mailer, env: {} });
  return { db, app, mailer };
}

async function adminLogin(agent) {
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form')
    .send({ email: 'owner@test.test', password: 'password123', _csrf });
  assert.equal(res.status, 302);
  return _csrf;
}

test('migration 010 creates locations table and adds location_id columns', () => {
  const db = testDb();
  const versions = db.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all();
  assert.ok(versions.includes(10), 'migration 10 registered');

  const cols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.deepEqual(cols('locations'), ['id', 'name', 'address', 'timezone', 'active', 'created_at']);
  assert.ok(cols('schedule_rules').includes('location_id'));
  assert.ok(cols('class_instances').includes('location_id'));
  assert.ok(cols('spot_layouts').includes('location_id'));
});

test('locations service CRUD and validation', () => {
  const db = testDb();

  assert.throws(
    () => createLocation(db, { name: '   ' }),
    (err) => err instanceof LocationError && err.code === 'invalid_name'
  );
  assert.throws(
    () => createLocation(db, { name: 'Central', timezone: 'Not/A_Zone' }),
    (err) => err instanceof LocationError && err.code === 'invalid_timezone'
  );

  const central = createLocation(db, {
    name: '  Central Studio  ',
    address: '123 Queen Road Central',
    timezone: 'Asia/Hong_Kong',
  });
  assert.equal(central.name, 'Central Studio');
  assert.equal(central.address, '123 Queen Road Central');
  assert.equal(central.timezone, 'Asia/Hong_Kong');
  assert.equal(central.active, 1);

  const kowloon = createLocation(db, { name: 'Kowloon Studio', address: '88 Nathan Road' });
  assert.equal(listLocations(db).length, 2);
  assert.equal(getLocation(db, central.id).name, 'Central Studio');
  assert.equal(getLocation(db, 99999), null);

  const updated = updateLocation(db, central.id, {
    name: 'Central Flagship',
    address: '456 Des Voeux Road',
    timezone: 'UTC',
  });
  assert.equal(updated.name, 'Central Flagship');
  assert.equal(updated.address, '456 Des Voeux Road');
  assert.equal(updated.timezone, 'UTC');

  const toggled = toggleLocation(db, kowloon.id);
  assert.equal(toggled.active, 0);
  assert.equal(listLocations(db, { activeOnly: true }).length, 1);
  assert.equal(listLocations(db).length, 2);

  toggleLocation(db, kowloon.id);
  assert.equal(listLocations(db, { activeOnly: true }).length, 2);
});

test('schedule_rules inherit location_id onto generated class_instances and upcomingInstances filters by locationId', () => {
  const db = testDb();
  const locA = createLocation(db, { name: 'Central', address: '1 Central St' });
  const locB = createLocation(db, { name: 'Soho', address: '2 Soho Ave' });
  const typeId = makeClassType(db, { name: 'Reformer', capacity: 8 });

  const now = new Date('2027-03-01T00:00:00Z'); // Monday
  db.prepare(
    'INSERT INTO schedule_rules (class_type_id, weekday, start_time, location_id) VALUES (?, ?, ?, ?)'
  ).run(typeId, 2, '09:00', locA.id);
  db.prepare(
    'INSERT INTO schedule_rules (class_type_id, weekday, start_time, location_id) VALUES (?, ?, ?, ?)'
  ).run(typeId, 4, '18:00', locB.id);

  const created = generateInstances(db, { now });
  assert.ok(created >= 2);

  const all = upcomingInstances(db, { days: 14, from: now });
  const atA = upcomingInstances(db, { days: 14, from: now, locationId: locA.id });
  const atB = upcomingInstances(db, { days: 14, from: now, locationId: locB.id });

  assert.ok(atA.length > 0 && atB.length > 0);
  assert.equal(atA.length + atB.length, all.length);
  assert.ok(atA.every((i) => i.location_id === locA.id && i.location_name === 'Central' && i.location_address === '1 Central St'));
  assert.ok(atB.every((i) => i.location_id === locB.id && i.location_name === 'Soho' && i.location_address === '2 Soho Ave'));
});

test('ICS output emits escaped/folded LOCATION when instance location is set, and in me.js + reminders', async () => {
  const longAddress = 'Level 12, Tower B, Harbour Centre, 123 Very Long Waterfront Promenade Boulevard, Kowloon';
  const ics = buildBookingIcs({
    booking: { id: 10, status: 'booked', created_at: '2026-06-01T10:00:00Z' },
    instance: {
      id: 22,
      starts_at: '2026-06-03T01:00:00Z',
      duration_min: 60,
      class_name: 'Pilates',
      location_name: 'Harbour, Branch; West',
      location_address: longAddress,
      status: 'scheduled',
    },
    client: { id: 5, name: 'Alice', email: 'alice@test.hk' },
    studio: 'Studio OS',
    baseUrl: 'http://localhost:3000',
    method: 'REQUEST',
    now: '2026-06-01T10:00:00Z',
  });

  for (const line of ics.content.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, 'ICS lines respect 75-octet folding');
  }
  const unfolded = unfoldIcs(ics.content);
  assert.match(unfolded, /^LOCATION:Harbour\\, Branch\\; West\\, Level 12\\, Tower B\\, Harbour Centre/m);

  // Full integration: booking + /me/calendar.ics + /me/booking/:id.ics + runReminders
  const { db, app } = makeApp();
  const loc = createLocation(db, { name: 'Kowloon Bay', address: '99 Hoi Bun Road' });
  const typeId = makeClassType(db, { name: 'Mat Pilates', capacity: 5 });
  const nowDate = new Date();
  const in5h = new Date(nowDate.getTime() + 5 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const instId = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status, location_id) VALUES (?, ?, 60, 5, 'scheduled', ?)"
  ).run(typeId, in5h, loc.id).lastInsertRowid;

  const clientId = makeClient(db, { name: 'Bob', email: 'bob@test.hk' });
  const { booking } = book(db, clientId, instId, { now: nowDate.toISOString() });
  const token = makeMagicToken(db, clientId, { now: nowDate.getTime() });

  const feedRes = await request(app).get(`/me/calendar.ics?token=${encodeURIComponent(token)}`);
  assert.equal(feedRes.status, 200);
  assert.match(unfoldIcs(feedRes.text), /^LOCATION:Kowloon Bay\\, 99 Hoi Bun Road$/m);

  const singleRes = await request(app).get(`/me/booking/${booking.id}.ics?token=${encodeURIComponent(token)}`);
  assert.equal(singleRes.status, 200);
  assert.match(unfoldIcs(singleRes.text), /^LOCATION:Kowloon Bay\\, 99 Hoi Bun Road$/m);

  const sent = [];
  const captureMailer = {
    smtpConfigured: false,
    send: async (msg) => { sent.push(msg); return true; },
  };
  const rem = await runReminders(db, { mailer: captureMailer, baseUrl: 'http://localhost:3000', now: nowDate });
  assert.equal(rem.classReminders, 1);
  assert.match(unfoldIcs(sent[0].ics.content), /^LOCATION:Kowloon Bay\\, 99 Hoi Bun Road$/m);
});

test('admin locations CRUD, rules/schedule/spots location assignment, and public/embed filter UI', async () => {
  const { db, app } = makeApp();
  const agent = request.agent(app);

  // Unauthenticated access redirects to login
  const unauth = await request(app).get('/admin/locations');
  assert.equal(unauth.status, 302);
  assert.equal(unauth.headers.location, '/admin/login');

  const _csrf = await adminLogin(agent);

  // Admin nav includes Locations
  const adminHome = await agent.get('/admin');
  assert.match(adminHome.text, /href="\/admin\/locations"/);

  // Create two locations via HTTP
  let res = await agent.post('/admin/locations').type('form').send({
    _csrf, name: 'Central Studio', address: '10 Wyndham St', timezone: 'Asia/Hong_Kong',
  });
  assert.equal(res.status, 302);
  res = await agent.post('/admin/locations').type('form').send({
    _csrf, name: 'Causeway Studio', address: '20 Hysan Ave', timezone: '',
  });
  assert.equal(res.status, 302);

  const locs = listLocations(db);
  assert.equal(locs.length, 2);
  const central = locs.find((l) => l.name === 'Central Studio');
  const causeway = locs.find((l) => l.name === 'Causeway Studio');

  // Edit location
  res = await agent.post(`/admin/locations/${causeway.id}`).type('form').send({
    _csrf, name: 'Causeway Bay', address: '22 Hysan Ave', timezone: 'Asia/Hong_Kong',
  });
  assert.equal(res.status, 302);
  assert.equal(getLocation(db, causeway.id).name, 'Causeway Bay');

  // Toggle Causeway off -> only 1 active location -> public/embed hide filter select
  res = await agent.post(`/admin/locations/${causeway.id}`).type('form').send({
    _csrf, action: 'toggle',
  });
  assert.equal(res.status, 302);
  assert.equal(getLocation(db, causeway.id).active, 0);

  let pub = await request(app).get('/');
  assert.equal(pub.status, 200);
  assert.doesNotMatch(pub.text, /<select name="location"/, 'single active location hides filter');

  let emb = await request(app).get('/embed/schedule');
  assert.equal(emb.status, 200);
  assert.doesNotMatch(emb.text, /<select name="location"/, 'single active location hides embed filter');

  // Reactivate Causeway -> 2 active locations -> public/embed show filter select
  await agent.post(`/admin/locations/${causeway.id}`).type('form').send({
    _csrf, action: 'toggle',
  });
  pub = await request(app).get('/');
  assert.match(pub.text, /<select name="location"/, 'multi-location shows filter');
  emb = await request(app).get('/embed/schedule');
  assert.match(emb.text, /<select name="location"/, 'multi-location shows embed filter');

  // Create class type + spot layout with location_id + weekly rule with location_id + one-off class with location_id
  const typeId = makeClassType(db, { name: 'Vinyasa', capacity: 6 });

  const spotRes = await agent.post('/admin/spots').type('form').send({
    _csrf, name: 'Central Room', location_id: String(central.id), prefix: 'Mat', rows: '2', cols: '3',
  });
  assert.equal(spotRes.status, 302);
  const spotLayout = db.prepare('SELECT * FROM spot_layouts WHERE name = ?').get('Central Room');
  assert.equal(spotLayout.location_id, central.id);

  // Rule assigned to Central
  const tomorrowDow = (new Date(Date.now() + 86400000)).getDay();
  const ruleRes = await agent.post('/admin/rules').type('form').send({
    _csrf,
    class_type_id: String(typeId),
    weekday: String(tomorrowDow),
    start_time: '10:00',
    location_id: String(central.id),
  });
  assert.equal(ruleRes.status, 302);
  const centralInst = db.prepare('SELECT * FROM class_instances WHERE location_id = ?').get(central.id);
  assert.ok(centralInst, 'rule materialized instance with central location_id');

  // One-off class assigned to Causeway
  const otherTypeId = makeClassType(db, { name: 'Yin Yoga', capacity: 8 });
  const tomorrowDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const oneOffRes = await agent.post('/admin/schedule').type('form').send({
    _csrf,
    class_type_id: String(otherTypeId),
    date: tomorrowDate,
    time: '19:00',
    location_id: String(causeway.id),
  });
  assert.equal(oneOffRes.status, 302);
  const causewayInst = db.prepare('SELECT * FROM class_instances WHERE location_id = ?').get(causeway.id);
  assert.ok(causewayInst, 'one-off instance saved with causeway location_id');

  // Filter public & embed schedule by location
  const pubCentral = await request(app).get(`/?location=${central.id}`);
  assert.equal(pubCentral.status, 200);
  assert.match(pubCentral.text, /\/class\/\d+">Vinyasa</);
  assert.doesNotMatch(pubCentral.text, /\/class\/\d+">Yin Yoga</);
  assert.match(pubCentral.text, /<span class="badge badge-muted">Central Studio<\/span>/);

  const embCauseway = await request(app).get(`/embed/schedule?location=${causeway.id}`);
  assert.equal(embCauseway.status, 200);
  assert.match(embCauseway.text, /\/class\/\d+" target="_top">Yin Yoga</);
  assert.doesNotMatch(embCauseway.text, /\/class\/\d+" target="_top">Vinyasa</);
  assert.match(embCauseway.text, /<span class="badge badge-muted">Causeway Bay<\/span>/);

  // Class detail page shows location badge and address
  const detail = await request(app).get(`/class/${causewayInst.id}`);
  assert.equal(detail.status, 200);
  assert.match(detail.text, /Causeway Bay/);
  assert.match(detail.text, /22 Hysan Ave/);

  // Update rule location and spot layout location via HTTP
  const ruleRow = db.prepare('SELECT * FROM schedule_rules WHERE location_id = ?').get(central.id);
  const editRuleRes = await agent.post(`/admin/rules/${ruleRow.id}`).type('form').send({
    _csrf,
    class_type_id: String(typeId),
    weekday: String(tomorrowDow),
    start_time: '10:00',
    location_id: String(causeway.id),
  });
  assert.equal(editRuleRes.status, 302);
  assert.equal(db.prepare('SELECT location_id FROM schedule_rules WHERE id = ?').get(ruleRow.id).location_id, causeway.id);

  const editSpotRes = await agent.post(`/admin/spots/${spotLayout.id}`).type('form').send({
    _csrf,
    name: 'Central Room',
    location_id: String(causeway.id),
    prefix: 'Mat',
    rows: '2',
    cols: '3',
  });
  assert.equal(editSpotRes.status, 302);
  assert.equal(db.prepare('SELECT location_id FROM spot_layouts WHERE id = ?').get(spotLayout.id).location_id, causeway.id);
});
