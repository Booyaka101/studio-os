import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createLocation } from '../src/services/locations.js';
import { createMailer } from '../src/services/mailer.js';
import { formatInTz } from '../src/lib/time.js';
import { testDb, makeClassType, csrfToken } from './helpers.js';

function makeTzApp({ now, smtp = false } = {}) {
  const db = testDb({ timezone: 'Asia/Hong_Kong', studio_name: 'Multi TZ Studio' });
  const outboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-tz-outbox-'));
  const env = smtp
    ? { SMTP_HOST: 'smtp.example.test', SMTP_PORT: '587', SMTP_FROM: 'noreply@example.test' }
    : {};
  const sent = [];
  const baseMailer = createMailer({ env, outboxDir });
  const mailer = {
    smtpConfigured: baseMailer.smtpConfigured,
    send(msg) {
      sent.push(msg);
      if (!smtp) return baseMailer.send(msg);
    },
  };
  const app = createApp({ db, mailer, env, now });
  return { db, app, sent, outboxDir };
}

function insertClass(db, { typeId, locationId = null, startsAt, capacity = 5 }) {
  return db.prepare(
    `INSERT INTO class_instances (class_type_id, location_id, starts_at, duration_min, capacity, status)
     VALUES (?, ?, ?, 60, ?, 'scheduled')`
  ).run(typeId, locationId, startsAt, capacity).lastInsertRowid;
}

test('multi-location classes render effective_timezone across schedule, detail, embed, book_result, and emails', async (t) => {
  const now = () => Date.parse('2026-06-01T00:00:00Z');
  const { db, app, outboxDir, sent } = makeTzApp({ now, smtp: false });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const london = createLocation(db, { name: 'Shoreditch', timezone: 'Europe/London' });
  const nyc = createLocation(db, { name: 'SoHo NYC', timezone: 'America/New_York' });
  const yoga = makeClassType(db, { name: 'Morning Flow', capacity: 1, price: 20000 });
  const nullLocClass = makeClassType(db, { name: 'Central Mat', capacity: 5, price: 15000 });

  // 2026-06-02T08:00:00Z is 09:00 BST in Europe/London (and 16:00 HKT in Asia/Hong_Kong)
  const londonInst = insertClass(db, { typeId: yoga, locationId: london.id, startsAt: '2026-06-02T08:00:00Z', capacity: 1 });
  // 2026-06-02T13:00:00Z is 09:00 EDT in America/New_York (and 21:00 HKT)
  const nycInst = insertClass(db, { typeId: yoga, locationId: nyc.id, startsAt: '2026-06-02T13:00:00Z', capacity: 2 });
  // 2026-06-02T01:00:00Z is 09:00 HKT with location_id = NULL (byte-compatible with studio tz)
  const hkInst = insertClass(db, { typeId: nullLocClass, locationId: null, startsAt: '2026-06-02T01:00:00Z', capacity: 5 });

  const agent = request.agent(app);

  // Public schedule /
  const sched = await agent.get('/');
  assert.equal(sched.status, 200);
  assert.match(sched.text, /Europe\/London/);
  assert.match(sched.text, /America\/New_York/);
  assert.doesNotMatch(sched.text, /Asia\/Hong_Kong/);
  assert.match(sched.text, /09:00/);
  assert.doesNotMatch(sched.text, /16:00/);

  // Embed schedule /embed/schedule
  const embed = await agent.get('/embed/schedule');
  assert.equal(embed.status, 200);
  assert.match(embed.text, /Europe\/London/);
  assert.match(embed.text, /America\/New_York/);
  assert.match(embed.text, /<strong>09:00<\/strong>/);

  // Class detail for London shows 09:00 + Europe/London badge
  const londonDetail = await agent.get(`/class/${londonInst}`);
  assert.equal(londonDetail.status, 200);
  assert.ok(londonDetail.text.includes(formatInTz('Europe/London', '2026-06-02T08:00:00Z')));
  assert.match(londonDetail.text, /<span class="badge badge-muted">Europe\/London<\/span>/);

  // Class detail for location_id = NULL shows studio tz without badge
  const hkDetail = await agent.get(`/class/${hkInst}`);
  assert.equal(hkDetail.status, 200);
  assert.ok(hkDetail.text.includes(formatInTz('Asia/Hong_Kong', '2026-06-02T01:00:00Z')));
  assert.doesNotMatch(hkDetail.text, /<span class="badge badge-muted">Asia\/Hong_Kong<\/span>/);

  // Book London class -> book_result.ejs and email use Europe/London time + label
  const _csrf = await csrfToken(agent, `/class/${londonInst}`);
  const bookLondon = await agent.post(`/class/${londonInst}/book`).type('form').send({
    _csrf, name: 'Clare', email: 'clare@test.uk', waiver_agree: '1',
  });
  assert.equal(bookLondon.status, 200);
  const londonWhen = formatInTz('Europe/London', '2026-06-02T08:00:00Z');
  assert.ok(bookLondon.text.includes(londonWhen));
  assert.match(bookLondon.text, /Europe\/London/);
  assert.ok(sent[0].text.includes(`${londonWhen} (Europe/London)`));

  // Waitlist on London class -> book_result.ejs and email also use Europe/London
  const waitLondon = await agent.post(`/class/${londonInst}/book`).type('form').send({
    _csrf, name: 'Dan', email: 'dan@test.uk', waiver_agree: '1',
  });
  assert.equal(waitLondon.status, 200);
  assert.match(waitLondon.text, /waitlist/i);
  assert.ok(waitLondon.text.includes(londonWhen));
  assert.match(waitLondon.text, /Europe\/London/);
  assert.ok(sent[1].text.includes(`${londonWhen} (Europe/London)`));

  // Book location_id = NULL class -> byte-compatible studio tz without extra tz suffix
  const bookHk = await agent.post(`/class/${hkInst}/book`).type('form').send({
    _csrf, name: 'Eve', email: 'eve@test.hk', waiver_agree: '1',
  });
  assert.equal(bookHk.status, 200);
  const hkWhen = formatInTz('Asia/Hong_Kong', '2026-06-02T01:00:00Z');
  assert.ok(bookHk.text.includes(hkWhen));
  assert.doesNotMatch(bookHk.text, /Asia\/Hong_Kong/);
  assert.ok(sent[2].text.includes(hkWhen));
  assert.ok(!sent[2].text.includes('(Asia/Hong_Kong)'));

  // Sanity check NYC class detail renders EDT 09:00
  const nycDetail = await agent.get(`/class/${nycInst}`);
  assert.ok(nycDetail.text.includes(formatInTz('America/New_York', '2026-06-02T13:00:00Z')));
  assert.match(nycDetail.text, /America\/New_York/);
});

test('location filter computes 14-day strip today and countsByDay in selected location timezone', async (t) => {
  // At 2026-06-01T22:00:00Z: HK is 2026-06-02 06:00, London (BST +1) is 2026-06-01 23:00
  const now = () => Date.parse('2026-06-01T22:00:00Z');
  const { db, app, outboxDir } = makeTzApp({ now, smtp: false });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const london = createLocation(db, { name: 'London Studio', timezone: 'Europe/London' });
  const typeId = makeClassType(db, { name: 'Late London', capacity: 8 });
  // 2026-06-01T22:30:00Z is 2026-06-01 23:30 BST in London, but 2026-06-02 06:30 in HK
  insertClass(db, { typeId, locationId: london.id, startsAt: '2026-06-01T22:30:00Z' });

  const filtered = await request(app).get(`/?location=${london.id}`);
  assert.equal(filtered.status, 200);
  // First strip pill ("Today") must correspond to 2026-06-01 (day 1) with count 1
  assert.match(filtered.text, /day=2026-06-01[^"]*"[^>]*aria-label="[^"]*1 \(1 classes\)"/);

  // Filtering by day=2026-06-01 returns the class; day=2026-06-02 does not
  const day1 = await request(app).get(`/?location=${london.id}&day=2026-06-01`);
  assert.match(day1.text, /Late London/);
  assert.match(day1.text, /23:30/);
  const day2 = await request(app).get(`/?location=${london.id}&day=2026-06-02`);
  assert.match(day2.text, /No upcoming classes match this view/);
});

test('SMTP inbox confirmation email and GET /confirm preview use location effective_timezone', async (t) => {
  const now = () => Date.parse('2026-06-01T00:00:00Z');
  const { db, app, outboxDir, sent } = makeTzApp({ now, smtp: true });
  t.after(() => fs.rmSync(outboxDir, { recursive: true, force: true }));

  const london = createLocation(db, { name: 'Camden', timezone: 'Europe/London' });
  const typeId = makeClassType(db, { name: 'Evening Stretch', capacity: 5 });
  const instId = insertClass(db, { typeId, locationId: london.id, startsAt: '2026-06-02T17:00:00Z' });
  const expectedWhen = `${formatInTz('Europe/London', '2026-06-02T17:00:00Z')} (Europe/London)`;

  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, `/class/${instId}`);
  const submit = await agent.post(`/class/${instId}/book`).type('form').send({
    _csrf, name: 'Fay', email: 'fay@test.uk', waiver_agree: '1',
  });
  assert.equal(submit.status, 200);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(expectedWhen), `expected ${expectedWhen} in confirmation email`);

  const linkMatch = sent[0].text.match(/\/confirm\?token=([^\s]+)/);
  assert.ok(linkMatch, 'confirmation URL present');
  const preview = await agent.get(`/confirm?token=${linkMatch[1]}`);
  assert.equal(preview.status, 200);
  assert.ok(preview.text.includes(expectedWhen), `expected ${expectedWhen} in /confirm preview`);
});
