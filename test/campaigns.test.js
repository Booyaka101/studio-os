import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { openDb, getSetting, setSetting } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createUser } from '../src/services/auth.js';
import { createMailer } from '../src/services/mailer.js';
import { createSmsService } from '../src/services/sms.js';
import { runReminders } from '../src/services/reminders.js';
import {
  resolveSegmentRecipients,
  createAndSendCampaign,
  runLifecycleAutomations,
} from '../src/services/campaigns.js';
import {
  testDb,
  makeClient,
  makeClassType,
  makeInstance,
  makePass,
  makeMembership,
  csrfToken,
} from './helpers.js';

function addAttendedBooking(db, clientId, typeId, startsAtIso) {
  const instId = db.prepare(
    "INSERT INTO class_instances (class_type_id, starts_at, duration_min, capacity, status) VALUES (?, ?, 60, 20, 'scheduled')"
  ).run(typeId, startsAtIso).lastInsertRowid;
  db.prepare(
    "INSERT INTO bookings (class_instance_id, client_id, status, paid_with) VALUES (?, ?, 'attended', 'comp')"
  ).run(instId, clientId);
  return instId;
}

test('migration 018 creates campaign tables, constraints, and default automation settings', () => {
  const db = openDb(':memory:');
  assert.ok(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 18').get());

  assert.equal(getSetting(db, 'auto_welcome_enabled'), '1');
  assert.equal(getSetting(db, 'auto_winback_enabled'), '1');
  assert.equal(getSetting(db, 'auto_winback_days'), '21');
  assert.equal(getSetting(db, 'auto_winback_promo'), '');
  assert.equal(getSetting(db, 'auto_milestone_enabled'), '1');

  assert.throws(
    () => db.prepare(
      "INSERT INTO campaigns (subject, body_markdown, channel, segment) VALUES ('Sub', 'Body', 'push', 'all')"
    ).run(),
    /CHECK/,
  );

  const cid = makeClient(db, { name: 'Tester', email: 't@test.hk' });
  const campId = db.prepare(
    "INSERT INTO campaigns (subject, body_markdown, channel, segment) VALUES ('S', 'B', 'email', 'all')"
  ).run().lastInsertRowid;
  db.prepare("INSERT INTO campaign_recipients (campaign_id, client_id, channel) VALUES (?, ?, 'email')").run(campId, cid);
  assert.throws(
    () => db.prepare("INSERT INTO campaign_recipients (campaign_id, client_id, channel) VALUES (?, ?, 'email')").run(campId, cid),
    /UNIQUE/,
  );

  assert.throws(
    () => db.prepare("INSERT INTO automation_runs (kind, client_id, trigger_key) VALUES ('bogus', ?, 'k')").run(cid),
    /CHECK/,
  );
  db.prepare("INSERT INTO automation_runs (kind, client_id, trigger_key) VALUES ('welcome', ?, 'first_visit')").run(cid);
  assert.throws(
    () => db.prepare("INSERT INTO automation_runs (kind, client_id, trigger_key) VALUES ('welcome', ?, 'first_visit')").run(cid),
    /UNIQUE/,
  );
});

test('resolveSegmentRecipients accurately resolves all 6 segments', () => {
  const nowIso = '2026-06-15T10:00:00Z';
  const nowMs = Date.parse(nowIso);
  const db = testDb({ timezone: 'Asia/Hong_Kong', auto_winback_days: '21' });
  const typeId = makeClassType(db, { name: 'Reformer', capacity: 10 });

  // 1. Active unlimited membership, signed waiver, tag VIP
  const cMember = makeClient(db, { name: 'Member', email: 'member@test.hk', waiver: true });
  makeMembership(db, cMember, { unlimited: true, status: 'active' });
  db.prepare("UPDATE clients SET tags = 'VIP, Morning' WHERE id = ?").run(cMember);

  // 2. Low-credit active pass (2 credits left), no waiver, tag Prenatal
  const cLow = makeClient(db, { name: 'Low Credit', email: 'low@test.hk', waiver: false });
  makePass(db, cLow, { name: '5 Pack', total: 5, remaining: 2, expiresOn: '2026-07-01' });
  db.prepare("UPDATE clients SET tags = 'Prenatal' WHERE id = ?").run(cLow);

  // 3. Expired pass only, tag PrenatalPlus (must NOT match 'tag'='prenatal'), at-risk regular
  const cRisk = makeClient(db, { name: 'At Risk', email: 'risk@test.hk', waiver: true });
  makePass(db, cRisk, { name: 'Old Pack', total: 5, remaining: 1, expiresOn: '2026-05-01' });
  db.prepare("UPDATE clients SET tags = 'PrenatalPlus' WHERE id = ?").run(cRisk);
  addAttendedBooking(db, cRisk, typeId, new Date(nowMs - 40 * 86400000).toISOString());
  addAttendedBooking(db, cRisk, typeId, new Date(nowMs - 25 * 86400000).toISOString());

  // 4. Recent regular (attended 5 days ago) -> NOT at risk
  const cRecent = makeClient(db, { name: 'Recent', email: 'recent@test.hk', waiver: true });
  addAttendedBooking(db, cRecent, typeId, new Date(nowMs - 10 * 86400000).toISOString());
  addAttendedBooking(db, cRecent, typeId, new Date(nowMs - 5 * 86400000).toISOString());

  assert.equal(resolveSegmentRecipients(db, 'all', '', { now: nowMs }).length, 4);
  assert.deepEqual(
    resolveSegmentRecipients(db, 'active_members', '', { now: nowMs }).map((c) => c.id),
    [cMember, cLow],
  );
  assert.deepEqual(
    resolveSegmentRecipients(db, 'at_risk', '', { now: nowMs }).map((c) => c.id),
    [cRisk],
  );
  assert.deepEqual(
    resolveSegmentRecipients(db, 'low_credits', '', { now: nowMs }).map((c) => c.id),
    [cLow],
  );
  assert.deepEqual(
    resolveSegmentRecipients(db, 'tag', 'prenatal', { now: nowMs }).map((c) => c.id),
    [cLow],
  );
  assert.deepEqual(
    resolveSegmentRecipients(db, 'no_waiver', '', { now: nowMs }).map((c) => c.id),
    [cLow],
  );
});

test('createAndSendCampaign respects opt-ins, renders branded personalized Markdown+SMS, and deduplicates', async () => {
  const db = testDb({ studio_name: 'Lotus Studio' });
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-camp-outbox-'));
  const sentEmails = [];
  const mailer = {
    smtpConfigured: false,
    async send(msg) { sentEmails.push(msg); return true; },
  };
  const sms = createSmsService({ db, env: {}, outboxDir: outbox });

  const cEmailOnly = makeClient(db, { name: 'Ada <script>alert(1)</script>', email: 'ada@test.hk' });
  const cSmsOnly = makeClient(db, { name: 'Ben Lee', email: 'ben@test.hk' });
  db.prepare("UPDATE clients SET email_reminders = 0, sms_reminders = 1, phone = '+852 9123 4567' WHERE id = ?").run(cSmsOnly);

  const cBoth = makeClient(db, { name: 'Chloe Ng', email: 'chloe@test.hk' });
  db.prepare("UPDATE clients SET email_reminders = 1, sms_reminders = 1, phone = '+85298887777' WHERE id = ?").run(cBoth);

  const cBadSms = makeClient(db, { name: 'Dan', email: 'dan@test.hk' });
  db.prepare("UPDATE clients SET email_reminders = 0, sms_reminders = 1, phone = '123' WHERE id = ?").run(cBadSms);

  const res = await createAndSendCampaign(db, {
    mailer,
    sms,
    baseUrl: 'https://lotus.test',
    subject: 'Hi {{first_name}} from {{studio_name}}',
    bodyMarkdown: 'Hello **{{first_name}}**, use code `{{promo_code}}` at {{studio_name}}!',
    smsText: '{{studio_name}}: Hi {{first_name}}, code {{promo_code}}!',
    channel: 'both',
    segment: 'all',
    promoCode: 'SPRING20',
    staffEmail: 'owner@test.hk',
  });

  assert.equal(res.recipientCount, 4);
  assert.equal(res.sentCount, 3); // Ada (email), Ben (sms), Chloe (both); Dan skipped (email off + invalid phone)
  assert.equal(res.campaign.status, 'sent');
  assert.equal(res.campaign.sent_count, 3);

  assert.equal(sentEmails.length, 2); // Ada + Chloe
  const adaMail = sentEmails.find((m) => m.to === 'ada@test.hk');
  assert.equal(adaMail.subject, 'Hi Ada from Lotus Studio');
  assert.match(adaMail.html, /Lotus Studio/);
  assert.match(adaMail.html, /<strong>Ada<\/strong>/);
  assert.match(adaMail.html, /SPRING20/);
  assert.match(adaMail.html, /https:\/\/lotus\.test\/me\?token=/);
  assert.equal(adaMail.html.toLowerCase().includes('<script'), false);

  const smsRows = db.prepare('SELECT * FROM sms_log ORDER BY id').all();
  assert.equal(smsRows.length, 2); // Ben + Chloe
  assert.equal(smsRows[0].body, 'Lotus Studio: Hi Ben, code SPRING20!');
  assert.equal(smsRows[1].body, 'Lotus Studio: Hi Chloe, code SPRING20!');

  const recRows = db.prepare('SELECT * FROM campaign_recipients WHERE campaign_id = ? ORDER BY client_id').all(res.campaignId);
  assert.deepEqual(
    recRows.map((r) => ({ client_id: r.client_id, channel: r.channel })),
    [
      { client_id: cEmailOnly, channel: 'email' },
      { client_id: cSmsOnly, channel: 'sms' },
      { client_id: cBoth, channel: 'both' },
    ],
  );

  // Re-sending the same campaignId must deduplicate via campaign_recipients
  const rerun = await createAndSendCampaign(db, {
    mailer,
    sms,
    baseUrl: 'https://lotus.test',
    subject: 'Hi {{first_name}} from {{studio_name}}',
    bodyMarkdown: 'Duplicate check',
    smsText: 'Duplicate check',
    channel: 'both',
    segment: 'all',
    campaignId: res.campaignId,
  });
  assert.equal(rerun.sentCount, 0);
  assert.equal(sentEmails.length, 2);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM sms_log').get().c, 2);
});

test('runLifecycleAutomations: welcome, winback 60-day cycle, and milestone idempotency + opt-in + retry', async () => {
  const db = testDb({
    studio_name: 'Flow Lab',
    auto_winback_days: '21',
    auto_winback_promo: 'BACK15',
  });
  const typeId = makeClassType(db, { name: 'Vinyasa', capacity: 30 });
  const nowIso = '2026-06-15T12:00:00Z';
  const nowMs = Date.parse(nowIso);

  // 1. First-timer attended 6h ago -> welcome
  const cWelcome = makeClient(db, { name: 'Wendy First', email: 'wendy@test.hk' });
  addAttendedBooking(db, cWelcome, typeId, new Date(nowMs - 6 * 3600000).toISOString());

  // 2. Attended 6h ago, BUT first class was 10 days ago -> NOT welcome
  const cReturning = makeClient(db, { name: 'Rita Return', email: 'rita@test.hk' });
  addAttendedBooking(db, cReturning, typeId, new Date(nowMs - 10 * 86400000).toISOString());
  addAttendedBooking(db, cReturning, typeId, new Date(nowMs - 6 * 3600000).toISOString());

  // 3. At-risk regular (2 attended classes, last 25 days ago) -> winback
  const cWinback = makeClient(db, { name: 'Will Comeback', email: 'will@test.hk' });
  addAttendedBooking(db, cWinback, typeId, new Date(nowMs - 40 * 86400000).toISOString());
  addAttendedBooking(db, cWinback, typeId, new Date(nowMs - 25 * 86400000).toISOString());

  // 4. Opted-out welcome client -> skipped and NOT logged
  const cOptOut = makeClient(db, { name: 'Oscar Out', email: 'oscar@test.hk' });
  db.prepare('UPDATE clients SET email_reminders = 0 WHERE id = ?').run(cOptOut);
  addAttendedBooking(db, cOptOut, typeId, new Date(nowMs - 4 * 3600000).toISOString());

  // 5. Milestone client hitting 10 attended classes (first class 80d ago, latest 2d ago)
  const cMile = makeClient(db, { name: 'Mila Ten', email: 'mila@test.hk' });
  for (let i = 0; i < 10; i++) {
    addAttendedBooking(db, cMile, typeId, new Date(nowMs - (80 - i * 7) * 86400000).toISOString());
  }

  // Failing mailer must NOT record automation_runs
  const failRes = await runLifecycleAutomations(db, {
    mailer: { async send() { return false; } },
    baseUrl: 'https://flow.test',
    now: nowMs,
  });
  assert.deepEqual(failRes, { welcome: 0, winback: 0, milestone: 0, total: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM automation_runs').get().c, 0);

  // Real run
  const sent = [];
  const mailer = { async send(m) { sent.push(m); return true; } };
  const first = await runLifecycleAutomations(db, { mailer, baseUrl: 'https://flow.test', now: nowMs });
  assert.deepEqual(first, { welcome: 1, winback: 1, milestone: 1, total: 3 });

  const wMsg = sent.find((m) => m.to === 'wendy@test.hk');
  assert.match(wMsg.subject, /Welcome to Flow Lab, Wendy/);

  const wbMsg = sent.find((m) => m.to === 'will@test.hk');
  assert.match(wbMsg.text, /BACK15/);

  const mMsg = sent.find((m) => m.to === 'mila@test.hk');
  assert.match(mMsg.subject, /10 classes/);

  // Immediate re-run sends nothing
  const second = await runLifecycleAutomations(db, { mailer, baseUrl: 'https://flow.test', now: nowMs + 3600000 });
  assert.deepEqual(second, { welcome: 0, winback: 0, milestone: 0, total: 0 });

  // Winback 20 days later in next calendar month (2026-07-05) is STILL inside 60-day cycle -> cWinback skipped
  await runLifecycleAutomations(db, { mailer, baseUrl: 'https://flow.test', now: nowMs + 20 * 86400000 });
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM automation_runs WHERE kind = 'winback' AND client_id = ?").get(cWinback).c,
    1,
  );

  // Winback 62 days later (2026-08-16) -> new 60-day cycle triggers again for cWinback
  addAttendedBooking(db, cWinback, typeId, new Date(nowMs + 30 * 86400000).toISOString());
  addAttendedBooking(db, cWinback, typeId, new Date(nowMs + 35 * 86400000).toISOString());
  await runLifecycleAutomations(db, { mailer, baseUrl: 'https://flow.test', now: nowMs + 62 * 86400000 });
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM automation_runs WHERE kind = 'winback' AND client_id = ?").get(cWinback).c,
    2,
  );

  // Bump milestone client to 25 classes -> triggers milestone-25 once
  for (let i = 0; i < 15; i++) {
    addAttendedBooking(db, cMile, typeId, new Date(nowMs + (i + 1) * 3600000).toISOString());
  }
  const mile25 = await runLifecycleAutomations(db, { mailer, baseUrl: 'https://flow.test', now: nowMs + 16 * 3600000 });
  assert.equal(mile25.milestone, 1);
  assert.ok(sent.some((m) => m.to === 'mila@test.hk' && /25 classes/.test(m.subject)));

  // Disabling toggles stops automations
  setSetting(db, 'auto_welcome_enabled', '0');
  setSetting(db, 'auto_winback_enabled', '0');
  setSetting(db, 'auto_milestone_enabled', '0');
  const cNewWelcome = makeClient(db, { name: 'New W', email: 'neww@test.hk' });
  addAttendedBooking(db, cNewWelcome, typeId, new Date(nowMs - 2 * 3600000).toISOString());
  const offRes = await runLifecycleAutomations(db, { mailer, baseUrl: 'https://flow.test', now: nowMs });
  assert.equal(offRes.total, 0);
});

test('runReminders executes lifecycle automations and reports automationsSent safely', async () => {
  const db = testDb({ studio_name: 'Remind Studio' });
  const typeId = makeClassType(db, { name: 'Stretch', capacity: 10 });
  const nowMs = Date.parse('2026-06-15T12:00:00Z');
  const c1 = makeClient(db, { name: 'Sam First', email: 'sam@test.hk' });
  addAttendedBooking(db, c1, typeId, new Date(nowMs - 3 * 3600000).toISOString());

  const sent = [];
  const mailer = { async send(m) { sent.push(m); return true; } };
  const res = await runReminders(db, { mailer, baseUrl: 'https://remind.test', now: nowMs });
  assert.equal(res.classReminders, 0);
  assert.equal(res.passReminders, 0);
  assert.equal(res.automationsSent, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /Welcome to Remind Studio/);
});

test('HTTP routes /admin/campaigns, /preview-count, /send, /automations, /run-automations + auth & CSRF', async (t) => {
  const db = testDb({ studio_name: 'HTTP Studio' });
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  createUser(db, { email: 'teach@test.hk', password: 'password123', role: 'instructor' });

  const c1 = makeClient(db, { name: 'Alice', email: 'alice@test.hk', waiver: true });
  const c2 = makeClient(db, { name: 'Bob', email: 'bob@test.hk', waiver: false });
  db.prepare("UPDATE clients SET tags = 'VIP' WHERE id = ?").run(c1);
  db.prepare("UPDATE clients SET sms_reminders = 1, phone = '+85291234567' WHERE id = ?").run(c2);

  const sent = [];
  const mailer = createMailer({ env: {} });
  const origSend = mailer.send.bind(mailer);
  mailer.send = async (msg) => { sent.push(msg); return origSend(msg); };
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-http-camp-'));
  const smsService = createSmsService({ db, env: {}, outboxDir: outbox });

  const app = createApp({ db, mailer, smsService, env: {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));

  // Unauthenticated redirects to login
  const unauth = await request(server).get('/admin/campaigns');
  assert.equal(unauth.status, 302);
  assert.equal(unauth.headers.location, '/admin/login');

  // Instructor receives 403
  const instr = request.agent(server);
  let _csrf = await csrfToken(instr, '/admin/login');
  await instr.post('/admin/login').type('form').send({ email: 'teach@test.hk', password: 'password123', _csrf });
  const instrRes = await instr.get('/admin/campaigns');
  assert.equal(instrRes.status, 403);

  // Owner logs in
  const admin = request.agent(server);
  _csrf = await csrfToken(admin, '/admin/login');
  await admin.post('/admin/login').type('form').send({ email: 'owner@test.hk', password: 'password123', _csrf });

  const page = await admin.get('/admin/campaigns');
  assert.equal(page.status, 200);
  assert.match(page.text, /Send broadcast campaign/);
  assert.match(page.text, /Automated lifecycle marketing/);

  // Preview count endpoint
  const pAll = await admin.get('/admin/campaigns/preview-count?segment=all&channel=email');
  assert.equal(pAll.status, 200);
  assert.deepEqual(pAll.body, { count: 2 });

  const pTag = await admin.get('/admin/campaigns/preview-count?segment=tag&segment_value=vip&channel=email');
  assert.deepEqual(pTag.body, { count: 1 });

  const pWaiver = await admin.get('/admin/campaigns/preview-count?segment=no_waiver&channel=sms');
  assert.deepEqual(pWaiver.body, { count: 1 });

  // Missing CSRF -> 403
  const noCsrf = await admin.post('/admin/campaigns/send').type('form').send({
    subject: 'No CSRF', body_markdown: 'Hi', channel: 'email', segment: 'all',
  });
  assert.equal(noCsrf.status, 403);

  // Send campaign via POST
  _csrf = await csrfToken(admin, '/admin/campaigns');
  const sendRes = await admin.post('/admin/campaigns/send').type('form').send({
    _csrf,
    segment: 'tag',
    segment_value: 'vip',
    channel: 'email',
    subject: 'VIP Update for {{first_name}}',
    body_markdown: 'Thanks for being VIP at {{studio_name}}!',
  });
  assert.equal(sendRes.status, 302);
  assert.equal(sendRes.headers.location, '/admin/campaigns');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'alice@test.hk');

  // Update automation settings
  _csrf = await csrfToken(admin, '/admin/campaigns');
  const autoRes = await admin.post('/admin/campaigns/automations').type('form').send({
    _csrf,
    auto_welcome_enabled: '1',
    auto_winback_days: '30',
    auto_winback_promo: 'return30',
    // auto_winback_enabled and auto_milestone_enabled unchecked -> '0'
  });
  assert.equal(autoRes.status, 302);
  assert.equal(getSetting(db, 'auto_welcome_enabled'), '1');
  assert.equal(getSetting(db, 'auto_winback_enabled'), '0');
  assert.equal(getSetting(db, 'auto_winback_days'), '30');
  assert.equal(getSetting(db, 'auto_winback_promo'), 'RETURN30');
  assert.equal(getSetting(db, 'auto_milestone_enabled'), '0');

  // Manual trigger
  const typeId = makeClassType(db, { name: 'Mat', capacity: 10 });
  addAttendedBooking(db, c2, typeId, new Date(Date.now() - 2 * 3600000).toISOString());
  _csrf = await csrfToken(admin, '/admin/campaigns');
  const runRes = await admin.post('/admin/campaigns/run-automations').type('form').send({ _csrf });
  assert.equal(runRes.status, 302);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].to, 'bob@test.hk');

  // Past campaigns & automation runs show in table
  const after = await admin.get('/admin/campaigns');
  assert.match(after.text, /VIP Update for \{\{first_name\}\}/);
  assert.match(after.text, /first_visit/);
});
