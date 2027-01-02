import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { openDb, setSetting } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser } from '../src/services/auth.js';
import { ensureReferralCode, applyReferral, rewardReferralIfEligible } from '../src/services/growth.js';
import { createGiftCard } from '../src/services/giftcards.js';
import {
  buildSparklineSvg, buildBarChartSvg, buildHorizontalBarsSvg,
} from '../src/lib/charts.js';
import {
  tableExists, studioKpis, revenueTrendDaily,
  consolidatedRevenueBreakdown, classUtilizationReport, clientTimeline,
} from '../src/services/analytics.js';
import {
  testDb, makeClient, makeClassType, makeInstance, makePass, makeMembership, csrfToken,
} from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTestApp(nowMs) {
  const db = openDb(':memory:');
  setSetting(db, 'studio_name', 'Command Test Studio');
  setSetting(db, 'timezone', 'Asia/Hong_Kong');
  setSetting(db, 'currency', 'HKD');
  setSetting(db, 'setup_complete', '1');
  createUser(db, { email: 'owner@command.test', password: 'password123', role: 'owner' });
  const app = createApp({
    db,
    mailer: createMailer({ env: {} }),
    env: {},
    now: nowMs ? () => nowMs : Date.now,
  });
  return { db, app };
}

async function adminLogin(agent) {
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form')
    .send({ email: 'owner@command.test', password: 'password123', _csrf });
  assert.equal(res.status, 302);
  return _csrf;
}

function createWave3Tables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS appointment_types (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY,
      appointment_type_id INTEGER,
      instructor_id INTEGER,
      location_id INTEGER,
      client_id INTEGER NOT NULL,
      starts_at TEXT NOT NULL,
      ends_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'booked',
      payment_status TEXT NOT NULL DEFAULT 'pending',
      amount_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS retail_products (
      id INTEGER PRIMARY KEY,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL DEFAULT 0,
      stock_qty INTEGER NOT NULL DEFAULT 0,
      low_stock_threshold INTEGER NOT NULL DEFAULT 3,
      active INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS retail_sales (
      id INTEGER PRIMARY KEY,
      client_id INTEGER,
      total_cents INTEGER NOT NULL DEFAULT 0,
      method TEXT NOT NULL DEFAULT 'cash',
      status TEXT NOT NULL DEFAULT 'paid',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sub_requests (
      id INTEGER PRIMARY KEY,
      class_instance_id INTEGER NOT NULL,
      requested_by_instructor_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open'
    );
  `);
}

test('charts: SVG builders render curves/bars/tooltips, empty states, and escape XSS', () => {
  const emptySpark = buildSparklineSvg([
    { label: 'Jun 1', value: 0 },
    { label: 'Jun 2', value: 0 },
  ], { label: 'Empty <script>alert(1)</script>' });
  assert.match(emptySpark, /^<svg\b/);
  assert.equal(emptySpark.toLowerCase().includes('<script'), false);
  assert.match(emptySpark, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  const spark = buildSparklineSvg([
    { label: 'Jun 1 <img src=x>', value: 12000 },
    { label: 'Jun 2', value: 25000 },
    { label: 'Jun 3', value: 18000 },
  ], { label: '14d Trend', formatValue: (v) => `HK$${v / 100}` });
  assert.match(spark, /<path\b/);
  assert.match(spark, /<line\b/);
  assert.match(spark, /<circle\b/);
  assert.match(spark, /<title>Jun 1 &lt;img src=x&gt;: HK\$120<\/title>/);
  assert.doesNotMatch(spark, /<img\b/);

  const emptyBar = buildBarChartSvg([], { label: 'Monthly' });
  assert.match(emptyBar, /No monthly revenue recorded yet/);

  const bar = buildBarChartSvg([
    { label: '2026-05', value: 50000 },
    { label: '2026-06 "Q2"', value: 90000 },
  ], { formatValue: (v) => `$${v / 100}` });
  assert.match(bar, /<rect\b/);
  assert.match(bar, /<title>2026-06 &quot;Q2&quot;: \$900<\/title>/);

  const hBars = buildHorizontalBarsSvg([
    { className: 'Reformer <b onclick="x()">Pro</b>', pct: 85, booked: 17, capacity: 20 },
    { className: 'Mat Flow', pct: 55, booked: 11, capacity: 20 },
    { className: 'Early Stretch', pct: 20, booked: 2, capacity: 10 },
  ]);
  assert.match(hBars, /fill="var\(--forest, #15803d\)"/);
  assert.match(hBars, /fill="var\(--brand-color, #d94e2a\)"/);
  assert.match(hBars, /fill="var\(--ochre, #b45309\)"/);
  assert.match(hBars, /85%/);
  assert.doesNotMatch(hBars, /<b onclick/);
  assert.match(hBars, /&lt;b onclick=&quot;x\(\)&quot;&gt;Pro&lt;\/b&gt;/);

  const emptyH = buildHorizontalBarsSvg([]);
  assert.match(emptyH, /No scheduled classes in this window/);
});

test('analytics: tableExists and studioKpis work both without and with Wave 3 tables', () => {
  const db = testDb({ timezone: 'Asia/Hong_Kong' });
  const nowIso = '2026-06-15T06:00:00Z'; // 14:00 HKT on 2026-06-15

  assert.equal(tableExists(db, 'clients'), true);
  assert.equal(tableExists(db, 'appointments'), true);
  assert.equal(tableExists(db, 'retail_sales'), true);
  assert.equal(tableExists(db, 'sub_requests'), true);
  assert.equal(tableExists(db, 'nonexistent_table_xyz'), false);
  assert.equal(tableExists(db, ''), false);

  const c1 = makeClient(db, { name: 'Ana' });
  const c2 = makeClient(db, { name: 'Ben' });
  makeMembership(db, c1, { status: 'active' });
  makePass(db, c2, { total: 5, remaining: 3, expiresOn: '2026-07-01' });

  const typeId = makeClassType(db, { name: 'Reformer', capacity: 10 });
  // Today class at 2026-06-15 18:00 HKT = 10:00Z
  const todayClassId = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-15T10:00:00Z', 60, 10, 'scheduled')"
  ).run(typeId).lastInsertRowid;
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'booked', 'pack')").run(todayClassId, c1);
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'membership')").run(todayClassId, c2);

  // This week payment + previous week payment + pending payment + pending fee + paid fee
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, method, what, status, created_at) VALUES (?, 30000, 'cash', 'pack', 'paid', '2026-06-14T05:00:00Z')"
  ).run(c1);
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, method, what, status, created_at) VALUES (?, 20000, 'cash', 'pack', 'paid', '2026-06-05T05:00:00Z')"
  ).run(c2);
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, method, what, status, created_at) VALUES (?, 15000, 'cash', 'drop_in', 'pending', '2026-06-15T04:00:00Z')"
  ).run(c2);
  db.prepare(
    "INSERT INTO fee_charges (client_id, kind, amount_cents, status, created_at) VALUES (?, 'no_show', 5000, 'pending', '2026-06-15T04:00:00Z')"
  ).run(c1);
  db.prepare(
    "INSERT INTO fee_charges (client_id, kind, amount_cents, status, method, created_at, resolved_at) VALUES (?, 'late_cancel', 4000, 'paid', 'cash', '2026-06-13T01:00:00Z', '2026-06-13T02:00:00Z')"
  ).run(c2);

  // Paid workshop this week
  const wsId = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents) VALUES ('Arm Balance', '2026-06-20T04:00:00Z', '2026-06-20T06:00:00Z', 12, 25000)"
  ).run().lastInsertRowid;
  db.prepare(
    "INSERT INTO workshop_registrations (workshop_id, client_id, status, payment_status, amount_cents, created_at) VALUES (?, ?, 'registered', 'paid', 25000, '2026-06-13T04:00:00Z')"
  ).run(wsId, c1);

  const kpisBefore = studioKpis(db, { nowIso, tz: 'Asia/Hong_Kong' });
  assert.equal(kpisBefore.weekRevenueCents, 30000 + 25000 + 4000);
  assert.equal(kpisBefore.prevWeekRevenueCents, 20000);
  assert.equal(kpisBefore.weekDeltaPct, 195);
  assert.equal(kpisBefore.monthRevenueCents, 30000 + 25000 + 4000 + 20000);
  assert.equal(kpisBefore.todayBookedCount, 2);
  assert.equal(kpisBefore.todayCapacityTotal, 10);
  assert.equal(kpisBefore.todayOccupancyPct, 20);
  assert.equal(kpisBefore.activeMembersCount, 1);
  assert.equal(kpisBefore.activePassesCount, 1);
  assert.equal(kpisBefore.pendingActionsCount, 2); // 1 pending payment + 1 pending fee
  assert.equal(kpisBefore.lowStockCount, 0);

  // Now create Wave 3 tables and verify seamless integration
  createWave3Tables(db);
  const instId = db.prepare("INSERT INTO instructors (name) VALUES ('Kai')").run().lastInsertRowid;
  const apTypeId = db.prepare("INSERT INTO appointment_types (name) VALUES ('Private Reformer')").run().lastInsertRowid;
  db.prepare(
    "INSERT INTO appointments (appointment_type_id, instructor_id, client_id, starts_at, ends_at, status, payment_status, amount_cents, created_at) VALUES (?, ?, ?, '2026-06-16T03:00:00Z', '2026-06-16T04:00:00Z', 'booked', 'paid', 80000, '2026-06-14T08:00:00Z')"
  ).run(apTypeId, instId, c1);
  db.prepare(
    "INSERT INTO retail_products (sku, name, price_cents, stock_qty, low_stock_threshold, active) VALUES ('SOCK-1', 'Grip Socks', 12000, 2, 3, 1)"
  ).run();
  db.prepare(
    "INSERT INTO retail_sales (client_id, total_cents, method, status, created_at) VALUES (?, 12000, 'cash', 'paid', '2026-06-15T02:00:00Z')"
  ).run(c2);
  db.prepare(
    "INSERT INTO retail_sales (client_id, total_cents, method, status, created_at) VALUES (?, 12000, 'cash', 'refunded', '2026-06-15T03:00:00Z')"
  ).run(c2);
  db.prepare(
    "INSERT INTO sub_requests (class_instance_id, requested_by_instructor_id, status) VALUES (?, ?, 'open')"
  ).run(todayClassId, instId);

  const kpisAfter = studioKpis(db, { nowIso, tz: 'Asia/Hong_Kong' });
  assert.equal(kpisAfter.weekRevenueCents, 30000 + 25000 + 4000 + 80000 + 12000);
  assert.equal(kpisAfter.lowStockCount, 1);
  assert.equal(kpisAfter.pendingActionsCount, 4); // 1 payment + 1 fee + 1 sub + 1 low stock
});

test('analytics: revenueTrendDaily, consolidatedRevenueBreakdown, classUtilizationReport, and clientTimeline', () => {
  const db = testDb({ timezone: 'Asia/Hong_Kong' });
  createWave3Tables(db);
  const nowIso = '2026-06-15T06:00:00Z';

  const referrer = makeClient(db, { name: 'Referrer Kim', email: 'kim@t.test' });
  const c1 = makeClient(db, { name: 'Client Ray', email: 'ray@t.test' });
  const refCode = ensureReferralCode(db, referrer);
  applyReferral(db, refCode, c1);
  rewardReferralIfEligible(db, c1);

  const instId = db.prepare("INSERT INTO instructors (name) VALUES ('Sora')").run().lastInsertRowid;
  const typeYoga = makeClassType(db, { name: 'Vinyasa', capacity: 10 });
  const typeMat = makeClassType(db, { name: 'Mat Pilates', capacity: 4 });

  const ci1 = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-10T02:00:00Z', 60, 10, 'scheduled')"
  ).run(typeYoga).lastInsertRowid;
  const ci2 = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-18T02:00:00Z', 60, 4, 'scheduled')"
  ).run(typeMat).lastInsertRowid;
  const ciCancelled = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-19T02:00:00Z', 60, 10, 'cancelled')"
  ).run(typeMat).lastInsertRowid;

  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'pack')").run(ci1, c1);
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'booked', 'pack')").run(ci2, c1);
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'booked', 'pack')").run(ci2, referrer);
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'cancelled', 'pack')").run(ciCancelled, c1);

  // June payments, workshop, appointment, retail, gift card, paid fee
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, method, reference, what, status, created_at) VALUES (?, 50000, 'fps', '5 Pack', 'pack', 'paid', '2026-06-12T04:00:00Z')"
  ).run(c1);
  const wsId = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents) VALUES ('Breathwork', '2026-06-22T04:00:00Z', '2026-06-22T06:00:00Z', 10, 30000)"
  ).run().lastInsertRowid;
  db.prepare(
    "INSERT INTO workshop_registrations (workshop_id, client_id, status, payment_status, amount_cents, created_at) VALUES (?, ?, 'registered', 'paid', 30000, '2026-06-14T04:00:00Z')"
  ).run(wsId, c1);
  const apType = db.prepare("INSERT INTO appointment_types (name) VALUES ('1:1 Assessment')").run().lastInsertRowid;
  db.prepare(
    "INSERT INTO appointments (appointment_type_id, instructor_id, client_id, starts_at, ends_at, status, payment_status, amount_cents, created_at) VALUES (?, ?, ?, '2026-06-13T04:00:00Z', '2026-06-13T05:00:00Z', 'attended', 'paid', 40000, '2026-06-13T01:00:00Z')"
  ).run(apType, instId, c1);
  db.prepare(
    "INSERT INTO retail_sales (client_id, total_cents, method, status, created_at) VALUES (?, 15000, 'cash', 'paid', '2026-06-15T01:00:00Z')"
  ).run(c1);
  const gc = createGiftCard(db, { initialCents: 20000, purchaserEmail: 'ray@t.test', status: 'active' });
  db.prepare("UPDATE gift_cards SET created_at = '2026-06-11T04:00:00Z' WHERE id = ?").run(gc.id);
  db.prepare(
    "INSERT INTO fee_charges (client_id, kind, amount_cents, status, method, created_at, resolved_at) VALUES (?, 'late_cancel', 6000, 'paid', 'cash', '2026-06-11T02:00:00Z', '2026-06-11T03:00:00Z')"
  ).run(c1);

  // Trend: 14 buckets ending 2026-06-15
  const trend = revenueTrendDaily(db, { days: 14, nowIso, tz: 'Asia/Hong_Kong' });
  assert.equal(trend.length, 14);
  assert.equal(trend[0].day, '2026-06-02');
  assert.equal(trend[13].day, '2026-06-15');
  assert.equal(trend.find((d) => d.day === '2026-06-12').amountCents, 50000);
  assert.equal(trend.find((d) => d.day === '2026-06-13').amountCents, 40000);
  assert.equal(trend.find((d) => d.day === '2026-06-14').amountCents, 30000);
  assert.equal(trend.find((d) => d.day === '2026-06-15').amountCents, 15000);

  // Consolidated revenue
  const consolidated = consolidatedRevenueBreakdown(db, { months: 6, tz: 'Asia/Hong_Kong', nowIso });
  assert.equal(consolidated.length, 1);
  assert.deepEqual(consolidated[0], {
    month: '2026-06',
    classesCents: 50000,
    workshopsCents: 30000,
    appointmentsCents: 40000,
    retailCents: 15000,
    giftCardsCents: 20000,
    feesCents: 6000,
    totalCents: 161000,
  });

  // Utilization
  const util = classUtilizationReport(db, { days: 30, nowIso });
  assert.equal(util.length, 2);
  assert.equal(util[0].className, 'Mat Pilates');
  assert.equal(util[0].bookedCount, 2);
  assert.equal(util[0].capacityTotal, 4);
  assert.equal(util[0].pct, 50);
  assert.equal(util[1].className, 'Vinyasa');
  assert.equal(util[1].pct, 10);

  // Client 360 timeline
  const tl = clientTimeline(db, c1, { limit: 40 });
  assert.equal(tl.totalAttended, 1);
  assert.equal(tl.firstVisitAt, '2026-06-10T02:00:00Z');
  assert.equal(tl.lifetimeSpendCents, 50000 + 30000 + 40000 + 15000 + 6000);
  const kinds = new Set(tl.events.map((e) => e.kind));
  assert.ok(kinds.has('booking'));
  assert.ok(kinds.has('payment'));
  assert.ok(kinds.has('workshop'));
  assert.ok(kinds.has('appointment'));
  assert.ok(kinds.has('retail'));
  assert.ok(kinds.has('fee'));
  assert.ok(kinds.has('referral'));
  // Reverse-chronological order
  for (let i = 1; i < tl.events.length; i++) {
    assert.ok(Date.parse(tl.events[i - 1].at) >= Date.parse(tl.events[i].at));
  }
});

test('HTTP routes: /admin, /admin/reports, and /admin/clients/:id render command center UI and preserve contracts', async () => {
  const nowMs = Date.parse('2026-06-15T06:00:00Z');
  const { db, app } = makeTestApp(nowMs);
  const agent = request.agent(app);
  await adminLogin(agent);

  const clientId = makeClient(db, { name: 'Clara Executive', email: 'clara@command.test' });
  const typeId = makeClassType(db, { name: 'Power Reformer', capacity: 8 });
  const todayInst = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, '2026-06-15T10:00:00Z', 60, 8, 'scheduled')"
  ).run(typeId).lastInsertRowid;
  db.prepare("INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'drop_in_manual')").run(todayInst, clientId);
  db.prepare(
    "INSERT INTO payments (client_id, amount_cents, method, reference, what, status, created_at) VALUES (?, 45000, 'fps', 'Drop-in', 'drop_in', 'paid', '2026-06-15T04:00:00Z')"
  ).run(clientId);

  const dash = await agent.get('/admin');
  assert.equal(dash.status, 200);
  assert.match(dash.text, /kpi-grid/);
  assert.match(dash.text, /Weekly revenue/);
  assert.match(dash.text, /Today's occupancy/);
  assert.match(dash.text, /Active members &amp; passes/);
  assert.match(dash.text, /Open action items/);
  assert.match(dash.text, /14-day revenue trend/);
  assert.match(dash.text, /svg-sparkline/);
  assert.match(dash.text, /\/admin\/pos/);
  assert.match(dash.text, /\/admin\/campaigns/);
  assert.match(dash.text, /Power Reformer/);
  assert.match(dash.text, /capacity-bar/);
  assert.match(dash.text, /Retention watch/);

  const rep = await agent.get('/admin/reports');
  assert.equal(rep.status, 200);
  assert.match(rep.text, /Monthly revenue trend/);
  assert.match(rep.text, /svg-bar-chart/);
  assert.match(rep.text, /Class type fill rate/);
  assert.match(rep.text, /svg-horizontal-bars/);
  assert.match(rep.text, /Consolidated multi-stream revenue/);
  assert.match(rep.text, /Classes\/Packs\/Memberships/);
  assert.match(rep.text, /Retail POS/);
  assert.match(rep.text, /Revenue by month/);
  assert.match(rep.text, /Attendance by class type/);
  assert.match(rep.text, /Instructor teaching &amp; payouts/);

  const clientRes = await agent.get(`/admin/clients/${clientId}`);
  assert.equal(clientRes.status, 200);
  assert.match(clientRes.text, /Total attended/);
  assert.match(clientRes.text, /Lifetime spend/);
  assert.match(clientRes.text, /1 Class/);
  assert.match(clientRes.text, /id="client-magic-link"[^>]*readonly/);
  assert.match(clientRes.text, /Copy<\/button>/);
  assert.match(clientRes.text, /REF-[A-Z0-9]{6}/);
  assert.match(clientRes.text, /Activity timeline/);
  assert.match(clientRes.text, /timeline-list/);
  assert.match(clientRes.text, /Power Reformer/);
  assert.doesNotMatch(clientRes.text.replace(/<title>[\s\S]*?<\/title>/, ''), /\u2014/);
  assert.doesNotMatch(dash.text.replace(/<title>[\s\S]*?<\/title>/, ''), /\u2014/);
  assert.doesNotMatch(rep.text.replace(/<title>[\s\S]*?<\/title>/, ''), /\u2014/);
});

test('invariant: zero em dashes in command deliverable files', () => {
  const files = [
    'src/lib/charts.js',
    'src/services/analytics.js',
    'views/admin/dashboard.ejs',
    'views/admin/reports.ejs',
    'views/admin/client.ejs',
    'test/command-analytics.test.js',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(content.includes('\u2014'), false, `${rel} must not contain em dashes`);
  }
});
