import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { localDateStr, addDays } from '../src/lib/time.js';
import { testDb, makeClassType, makeInstance, makeClient, makePass, csrfToken } from './helpers.js';

function makeFlagshipApp({ now } = {}) {
  const db = testDb({
    studio_name: 'Atelier Calm',
    studio_tagline: 'Reformer Pilates & Mindful Movement',
    studio_address: '88 Wyndham St, Central',
    studio_website: 'https://ateliercalm.hk',
    brand_color: '#2b7a78',
  });
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const app = createApp({ db, env: {}, now });
  return { db, app };
}

test('public navigation marks active currentPath and includes 1:1 Sessions', async () => {
  const { app } = makeFlagshipApp();

  const home = await request(app).get('/');
  assert.equal(home.status, 200);
  assert.match(home.text, /<a href="\/" class="active">Schedule<\/a>/);
  assert.match(home.text, /<a href="\/appointments" class="">1:1 Sessions<\/a>/);
  assert.doesNotMatch(home.text, /\u2014/, 'zero em dashes in rendered HTML');

  const buy = await request(app).get('/buy');
  assert.equal(buy.status, 200);
  assert.match(buy.text, /<a href="\/buy" class="active">Passes<\/a>/);

  const workshops = await request(app).get('/workshops');
  assert.equal(workshops.status, 200);
  assert.match(workshops.text, /<a href="\/workshops" class="active">Workshops<\/a>/);

  const giftCards = await request(app).get('/gift-cards');
  assert.equal(giftCards.status, 200);
  assert.match(giftCards.text, /<a href="\/gift-cards" class="active">Gift cards<\/a>/);

  const magic = await request(app).get('/magic-link');
  assert.equal(magic.status, 200);
  assert.match(magic.text, /<a href="\/magic-link" class="active">My bookings<\/a>/);
});

test('GET / supports ?day=YYYY-MM-DD filtering while keeping 14-day date strip counts', async () => {
  const fixedNow = new Date('2026-06-01T01:00:00Z').getTime(); // 09:00 HKT on 2026-06-01
  const { db, app } = makeFlagshipApp({ now: () => fixedNow });
  const tz = 'Asia/Hong_Kong';
  const today = localDateStr(tz, fixedNow);
  const day1 = addDays(today, 1); // 2026-06-02
  const day3 = addDays(today, 3); // 2026-06-04

  const instId1 = db.prepare("INSERT INTO instructors (name, bio) VALUES ('Mei Lin', '')").run().lastInsertRowid;
  const typeReformer = makeClassType(db, { name: 'Morning Reformer', capacity: 8, duration: 50, credits: 1 });
  const typeMat = makeClassType(db, { name: 'Evening Mat', capacity: 10, duration: 60, credits: 2 });

  db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, ?, 50, 8, 'scheduled')"
  ).run(typeReformer, instId1, '2026-06-02T02:00:00Z'); // 10:00 HKT on day1

  db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, ?, 60, 10, 'scheduled')"
  ).run(typeMat, instId1, '2026-06-04T10:00:00Z'); // 18:00 HKT on day3

  const allRes = await request(app).get('/');
  assert.equal(allRes.status, 200);
  assert.match(allRes.text, /class="studio-hero"/);
  assert.match(allRes.text, /88 Wyndham St, Central/);
  assert.match(allRes.text, /class="date-strip"/);
  assert.match(allRes.text, /Morning Reformer/);
  assert.match(allRes.text, /Evening Mat/);
  assert.match(allRes.text, /class="avatar-initials"[^>]*>ML</);
  assert.match(allRes.text, /class="capacity-bar"/);
  assert.match(allRes.text, /2 credits/);

  const day1Res = await request(app).get(`/?day=${day1}`);
  assert.equal(day1Res.status, 200);
  assert.match(day1Res.text, /<a href="\/class\/\d+">Morning Reformer<\/a>/);
  assert.doesNotMatch(day1Res.text, /<a href="\/class\/\d+">Evening Mat<\/a>/);
  assert.match(day1Res.text, new RegExp(`href="\\/\\?day=${day1}" class="date-pill active`));
  assert.match(day1Res.text, new RegExp(`href="\\/\\?day=${day3}"`));
  assert.match(day1Res.text, /<input type="hidden" name="day" value="2026-06-02">/);

  const invalidDayRes = await request(app).get('/?day=not-a-date');
  assert.equal(invalidDayRes.status, 200);
  assert.match(invalidDayRes.text, /Morning Reformer/);
  assert.match(invalidDayRes.text, /Evening Mat/);
});

test('grouped 1-row admin nav includes Studio, People, Commerce, System dropdowns and active states', async () => {
  const { app } = makeFlagshipApp();
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/admin/login');
  const login = await agent.post('/admin/login').type('form').send({
    email: 'owner@test.test',
    password: 'password123',
    _csrf,
  });
  assert.equal(login.status, 302);

  const dash = await agent.get('/admin');
  assert.equal(dash.status, 200);
  assert.match(dash.text, /class="container admin-nav"/);
  assert.match(dash.text, /href="\/admin" class="active">Dashboard<\/a>/);
  assert.match(dash.text, /href="\/admin\/kiosk"/);
  assert.match(dash.text, /href="\/admin\/pos"/);
  assert.match(dash.text, /<details class="nav-dropdown">/);
  assert.match(dash.text, /href="\/admin\/appointments"/);
  assert.match(dash.text, /href="\/admin\/subs"/);
  assert.match(dash.text, /href="\/admin\/campaigns"/);
  assert.match(
    dash.text,
    /<form method="post" action="\/admin\/logout" class="inline-form"><input type="hidden" name="_csrf" value="[^"]+">/
  );

  const clients = await agent.get('/admin/clients');
  assert.equal(clients.status, 200);
  assert.match(clients.text, /<summary class="active">People<\/summary>/);
  assert.match(clients.text, /href="\/admin\/clients" class="active">Clients<\/a>/);
});

test('/buy renders flagship pricing cards with per-class math and strict CSRF checkout forms', async () => {
  const { db, app } = makeFlagshipApp();
  db.prepare(
    'INSERT INTO pack_products (name, credits, price_cents, validity_days, intro_only, active) VALUES (?, ?, ?, ?, ?, 1)'
  ).run('Intro 3-Pack', 3, 45000, 30, 1);
  db.prepare(
    'INSERT INTO pack_products (name, credits, price_cents, validity_days, intro_only, active) VALUES (?, ?, ?, ?, ?, 1)'
  ).run('10-Class Pack', 10, 140000, 90, 0);
  db.prepare(
    'INSERT INTO membership_plans (name, price_cents, unlimited, credits_per_month, active) VALUES (?, ?, 1, NULL, 1)'
  ).run('Unlimited Monthly', 240000);

  const res = await request(app).get('/buy');
  assert.equal(res.status, 200);
  assert.match(res.text, /class="pricing-grid"/);
  assert.match(res.text, /class="pricing-card is-featured"/);
  assert.match(res.text, /Intro offer/);
  assert.match(res.text, /Best value/);
  assert.match(res.text, /HK\$150 \/ class/);
  assert.match(res.text, /HK\$140 \/ class/);
  assert.match(res.text, /<details class="checkout-drawer"/);
  assert.match(
    res.text,
    /<form method="post" action="\/buy\/pack\/\d+"><input type="hidden" name="_csrf" value="[^"]+">/
  );
  assert.match(res.text, /name="promo_code"/);
  assert.match(res.text, /name="gift_card_code"/);
  assert.match(
    res.text,
    /<form method="post" action="\/buy\/membership\/\d+"><input type="hidden" name="_csrf" value="[^"]+">/
  );
});

test('/class/:id renders spot-picker legend and /me renders summary KPI cards', async () => {
  const { db, app } = makeFlagshipApp();
  const spotsJson = JSON.stringify([
    { row: 1, col: 1, label: 'R1', active: true },
    { row: 1, col: 2, label: 'R2', active: true },
  ]);
  const layoutId = db.prepare(
    "INSERT INTO spot_layouts (name, rows, cols, spots_json) VALUES ('Reformer Room', 1, 2, ?)"
  ).run(spotsJson).lastInsertRowid;

  const typeId = makeClassType(db, { name: 'Reformer Studio', capacity: 2 });
  db.prepare('UPDATE class_types SET spot_layout_id = ? WHERE id = ?').run(layoutId, typeId);
  const instId = makeInstance(db, typeId, { hoursFromNow: 24 });
  db.prepare('UPDATE class_instances SET spot_layout_id = ? WHERE id = ?').run(layoutId, instId);

  const classRes = await request(app).get(`/class/${instId}`);
  assert.equal(classRes.status, 200);
  assert.match(classRes.text, /class="spot-legend"/);
  assert.match(classRes.text, /Open/);
  assert.match(classRes.text, /Selected/);
  assert.match(classRes.text, /Taken/);
  assert.doesNotMatch(classRes.text, /\u2014/);

  const clientId = makeClient(db, { name: 'Clara', email: 'clara@test.hk', waiver: true });
  makePass(db, clientId, { name: '5 Pack', total: 5, remaining: 4 });
  const token = makeMagicToken(db, clientId);

  const meRes = await request(app).get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(meRes.status, 200);
  assert.match(meRes.text, /class="kpi-grid"/);
  assert.match(meRes.text, /Upcoming bookings/);
  assert.match(meRes.text, /Active pass credits/);
  assert.match(meRes.text, /Referrals rewarded/);
  assert.doesNotMatch(meRes.text, /\u2014/);
});
