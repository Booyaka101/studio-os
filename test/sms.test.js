import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { openDb, getSetting, setSetting } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { book } from '../src/services/booking.js';
import { runReminders } from '../src/services/reminders.js';
import { normalizePhone, createSmsService, smsTemplates } from '../src/services/sms.js';
import { testDb, makeClient, makeClassType, makeInstance, csrfToken } from './helpers.js';

test('schema v13 migration adds sms_reminders, sms_log, and sms_reminder_hours_before default', () => {
  const db = openDb(':memory:');
  assert.ok(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 13').get());
  assert.equal(getSetting(db, 'sms_reminder_hours_before'), '2');

  const cid = makeClient(db);
  const client = db.prepare('SELECT sms_reminders FROM clients WHERE id = ?').get(cid);
  assert.equal(client.sms_reminders, 0);

  db.prepare(
    `INSERT INTO sms_log (client_id, to_phone, body, kind, status, provider_sid)
     VALUES (?, '+85291234567', 'hello', 'class_reminder', 'outbox', '')`
  ).run(cid);
  const row = db.prepare('SELECT * FROM sms_log WHERE client_id = ?').get(cid);
  assert.equal(row.status, 'outbox');
  assert.equal(row.to_phone, '+85291234567');
  assert.ok(row.created_at);
});

test('normalizePhone trims formatting, prefixes digits with +, and rejects invalid inputs', () => {
  assert.equal(normalizePhone('+852 9123-4567'), '+85291234567');
  assert.equal(normalizePhone(' (415) 555-2671 '), '+4155552671');
  assert.equal(normalizePhone('14155552671'), '+14155552671');
  assert.equal(normalizePhone('+1234567'), '+1234567');
  assert.equal(normalizePhone('123456789012345'), '+123456789012345');

  assert.equal(normalizePhone(''), '');
  assert.equal(normalizePhone(null), '');
  assert.equal(normalizePhone(undefined), '');
  assert.equal(normalizePhone('123456'), ''); // too short
  assert.equal(normalizePhone('+123456'), ''); // too short
  assert.equal(normalizePhone('+1234567890123456'), ''); // 16 digits > 15
  assert.equal(normalizePhone('+01234567'), ''); // leading zero
  assert.equal(normalizePhone('01234567'), ''); // leading zero
  assert.equal(normalizePhone('+852abc1234'), ''); // letters
});

test('createSmsService: Twilio fetchImpl mock (auth, URL, form body, failure handling)', async () => {
  const db = testDb();
  const cid = makeClient(db, { name: 'Bob', email: 'bob@test.hk' });

  const unconfigured = createSmsService({ db, env: { TWILIO_ACCOUNT_SID: 'AC123' } });
  assert.equal(unconfigured.twilioConfigured, false);

  const calls = [];
  const okFetch = async (url, opts) => {
    calls.push({ url, opts });
    return {
      ok: true,
      status: 201,
      async json() { return { sid: 'SM_TEST_123' }; },
    };
  };

  const env = {
    TWILIO_ACCOUNT_SID: 'AC999',
    TWILIO_AUTH_TOKEN: 'secret_tok',
    TWILIO_FROM_NUMBER: '+15005550006',
  };
  const sms = createSmsService({ db, env, fetchImpl: okFetch });
  assert.equal(sms.twilioConfigured, true);

  // Invalid phone returns false without calling fetch
  assert.equal(await sms.send({ to: 'bad-phone', body: 'hi', clientId: cid, kind: 'test' }), false);
  assert.equal(calls.length, 0);

  // Valid send calls Twilio API with Basic auth and form-urlencoded body
  const ok = await sms.send({
    to: '+852 9123 4567',
    body: 'Reminder text',
    clientId: cid,
    kind: 'class_reminder',
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.twilio.com/2010-04-01/Accounts/AC999/Messages.json');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(
    calls[0].opts.headers.Authorization,
    `Basic ${Buffer.from('AC999:secret_tok').toString('base64')}`,
  );
  const params = new URLSearchParams(calls[0].opts.body);
  assert.equal(params.get('To'), '+85291234567');
  assert.equal(params.get('From'), '+15005550006');
  assert.equal(params.get('Body'), 'Reminder text');

  // Non-OK response logs failed and returns false
  const failSms = createSmsService({
    db,
    env,
    fetchImpl: async () => ({ ok: false, status: 400, async json() { return { sid: '' }; } }),
  });
  assert.equal(await failSms.send({ to: '+85291234567', body: 'Fail HTTP', clientId: cid, kind: 'test' }), false);

  // Thrown network error logs failed and never throws
  const throwSms = createSmsService({
    db,
    env,
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.equal(await throwSms.send({ to: '+85291234567', body: 'Fail Net', clientId: cid, kind: 'test' }), false);

  const logs = db.prepare('SELECT status, provider_sid, body FROM sms_log ORDER BY id').all();
  assert.deepEqual(logs, [
    { status: 'sent', provider_sid: 'SM_TEST_123', body: 'Reminder text' },
    { status: 'failed', provider_sid: '', body: 'Fail HTTP' },
    { status: 'failed', provider_sid: '', body: 'Fail Net' },
  ]);
});

test('createSmsService: offline outbox .txt fallback and sms_log recording', async () => {
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-sms-outbox-'));
  const db = testDb();
  const cid = makeClient(db, { name: 'Outbox Client', email: 'outbox@test.hk' });
  const sms = createSmsService({ db, env: {}, outboxDir: outbox });
  assert.equal(sms.twilioConfigured, false);

  const body = smsTemplates.classReminder({
    studio: 'Lotus Studio',
    className: 'Morning Flow',
    when: 'Jun 1, 10:00 AM',
  });
  assert.ok(!body.includes('\u2014'));

  const ok = await sms.send({
    to: '85298765432',
    body,
    clientId: cid,
    kind: 'class_reminder',
  });
  assert.equal(ok, true);

  const files = fs.readdirSync(outbox);
  assert.equal(files.length, 1);
  assert.match(files[0], /^sms_.*_0001\.txt$/);
  const content = fs.readFileSync(path.join(outbox, files[0]), 'utf8');
  assert.match(content, /^To: \+85298765432$/m);
  assert.match(content, /^Kind: class_reminder$/m);
  assert.match(content, /Morning Flow/);

  const row = db.prepare('SELECT * FROM sms_log').get();
  assert.equal(row.status, 'outbox');
  assert.equal(row.to_phone, '+85298765432');
  assert.equal(row.kind, 'class_reminder');
});

test('runReminders: deduplicated SMS reminders, window filtering, retry on failure, and 0 disable', async () => {
  const db = testDb({ reminder_hours_before: '24', sms_reminder_hours_before: '2' });
  const nowIso = '2026-06-01T08:00:00Z';
  const nowMs = Date.parse(nowIso);

  const cSms = makeClient(db, { name: 'SMS On', email: 'sms@test.hk' });
  db.prepare("UPDATE clients SET phone = '+85291234567', sms_reminders = 1 WHERE id = ?").run(cSms);

  const cNoSms = makeClient(db, { name: 'SMS Off', email: 'nosms@test.hk' });
  db.prepare("UPDATE clients SET phone = '+85290000001', sms_reminders = 0 WHERE id = ?").run(cNoSms);

  const cBadPhone = makeClient(db, { name: 'Bad Phone', email: 'badp@test.hk' });
  db.prepare("UPDATE clients SET phone = 'not-a-phone', sms_reminders = 1 WHERE id = ?").run(cBadPhone);

  const typeId = makeClassType(db, { name: 'Reformer', capacity: 5 });
  const within2h = makeInstance(db, typeId, { hoursFromNow: 1.5, now: nowMs });
  const within5h = makeInstance(db, typeId, { hoursFromNow: 5, now: nowMs });

  const bDue = book(db, cSms, within2h, { now: nowIso }).booking;
  book(db, cNoSms, within2h, { now: nowIso });
  book(db, cBadPhone, within2h, { now: nowIso });
  book(db, cSms, within5h, { now: nowIso }); // inside 24h email window, outside 2h SMS window

  const mailer = { async send() { return true; } };

  // Failed SMS send does not log to reminder_log
  const failingSms = { async send() { return false; } };
  const failRes = await runReminders(db, { mailer, sms: failingSms, baseUrl: 'https://studio.test', now: nowMs });
  assert.equal(failRes.smsReminders, 0);
  assert.equal(
    db.prepare("SELECT COUNT(*) c FROM reminder_log WHERE kind = 'sms_class_reminder'").get().c,
    0,
  );

  // Real SMS send via outbox
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-rem-sms-'));
  const sms = createSmsService({ db, env: {}, outboxDir: outbox });
  const first = await runReminders(db, { mailer, sms, baseUrl: 'https://studio.test', now: nowMs });
  assert.equal(first.classReminders, 0); // already logged from failingSms tick above
  assert.equal(first.smsReminders, 1);

  const log = db.prepare("SELECT * FROM reminder_log WHERE kind = 'sms_class_reminder'").get();
  assert.equal(log.target_id, bDue.id);
  assert.equal(log.milestone, 'pre_class');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM sms_log').get().c, 1);

  // Second tick deduplicates
  const second = await runReminders(db, { mailer, sms, baseUrl: 'https://studio.test', now: nowMs + 60000 });
  assert.equal(second.smsReminders, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM sms_log').get().c, 1);

  // Setting sms_reminder_hours_before to '0' disables SMS reminders
  setSetting(db, 'sms_reminder_hours_before', '0');
  const instSoon2 = makeInstance(db, typeId, { hoursFromNow: 1, now: nowMs });
  book(db, cSms, instSoon2, { now: nowIso });
  const disabled = await runReminders(db, { mailer, sms, baseUrl: 'https://studio.test', now: nowMs });
  assert.equal(disabled.smsReminders, 0);
});

test('notifyPromoted and notifyCancelled send SMS alerts only when opted in and class cancelled', async () => {
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-notify-sms-'));
  const db = testDb();
  const typeId = makeClassType(db, { name: 'Yin Yoga', capacity: 1 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 48 });
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });

  const mailer = { smtpConfigured: false, async send() { return true; } };
  const smsService = createSmsService({ db, env: {}, outboxDir: outbox });
  const app = createApp({ db, mailer, smsService, env: {} });

  const c1 = makeClient(db, { name: 'First', email: 'c1@test.hk' });
  db.prepare("UPDATE clients SET phone = '+85291111111', sms_reminders = 1 WHERE id = ?").run(c1);
  const c2 = makeClient(db, { name: 'Second', email: 'c2@test.hk' });
  db.prepare("UPDATE clients SET phone = '+85292222222', sms_reminders = 1 WHERE id = ?").run(c2);

  const b1 = book(db, c1, instId).booking;
  book(db, c2, instId); // waitlisted

  // Client 1 cancels via /me -> Client 2 is promoted (SMS to c2, NO SMS to c1 for personal cancel)
  const a1 = request.agent(app);
  const t1 = makeMagicToken(db, c1);
  let _csrf = await csrfToken(a1, `/me?token=${encodeURIComponent(t1)}`);
  const cancelRes = await a1.post(`/me/cancel/${b1.id}`).type('form').send({ token: t1, _csrf });
  assert.equal(cancelRes.status, 302);

  let smsRows = db.prepare('SELECT * FROM sms_log ORDER BY id').all();
  assert.equal(smsRows.length, 1);
  assert.equal(smsRows[0].client_id, c2);
  assert.equal(smsRows[0].kind, 'waitlist_promotion');
  assert.match(smsRows[0].body, /Yin Yoga/);

  // Admin cancels entire class -> opted-in c2 receives class_cancelled SMS; opted-out c3 does not
  const c3 = makeClient(db, { name: 'Third', email: 'c3@test.hk' });
  db.prepare("UPDATE clients SET phone = '+85293333333', sms_reminders = 0 WHERE id = ?").run(c3);
  book(db, c3, instId); // waitlisted

  const admin = request.agent(app);
  _csrf = await csrfToken(admin, '/admin/login');
  await admin.post('/admin/login').type('form').send({ email: 'owner@test.hk', password: 'password123', _csrf });
  _csrf = await csrfToken(admin, '/admin/schedule');
  await admin.post(`/admin/instances/${instId}/cancel`).type('form').send({ _csrf });

  smsRows = db.prepare('SELECT * FROM sms_log ORDER BY id').all();
  assert.equal(smsRows.length, 2);
  assert.equal(smsRows[1].client_id, c2);
  assert.equal(smsRows[1].kind, 'class_cancelled');
});

test('/me preferences validates phone and saves sms_reminders; /admin/settings shows Twilio status & recent count', async () => {
  const db = testDb();
  const cid = makeClient(db, { name: 'Pref Client', email: 'pref@test.hk' });
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });

  const app = createApp({ db, env: {} });
  const agent = request.agent(app);
  const token = makeMagicToken(db, cid);

  let _csrf = await csrfToken(agent, `/me?token=${encodeURIComponent(token)}`);

  // Opt-in without phone is rejected
  const emptyPhone = await agent.post('/me/preferences').type('form').send({
    token, _csrf, email_reminders: '1', sms_reminders: '1', phone: '',
  });
  assert.equal(emptyPhone.status, 302);
  assert.equal(db.prepare('SELECT sms_reminders FROM clients WHERE id = ?').get(cid).sms_reminders, 0);

  // Invalid phone is rejected
  const badPhone = await agent.post('/me/preferences').type('form').send({
    token, _csrf, email_reminders: '1', sms_reminders: '1', phone: '123',
  });
  assert.equal(badPhone.status, 302);
  assert.equal(db.prepare('SELECT sms_reminders, phone FROM clients WHERE id = ?').get(cid).sms_reminders, 0);

  // Valid phone with formatting normalizes and saves
  const goodPhone = await agent.post('/me/preferences').type('form').send({
    token, _csrf, email_reminders: '1', sms_reminders: '1', phone: ' +852 9123-4567 ',
  });
  assert.equal(goodPhone.status, 302);
  const updated = db.prepare('SELECT phone, sms_reminders, email_reminders FROM clients WHERE id = ?').get(cid);
  assert.equal(updated.phone, '+85291234567');
  assert.equal(updated.sms_reminders, 1);
  assert.equal(updated.email_reminders, 1);

  // Seed an sms_log entry and check /admin/settings
  db.prepare(
    `INSERT INTO sms_log (client_id, to_phone, body, kind, status)
     VALUES (?, '+85291234567', 'test', 'class_reminder', 'outbox')`
  ).run(cid);

  const admin = request.agent(app);
  _csrf = await csrfToken(admin, '/admin/login');
  await admin.post('/admin/login').type('form').send({ email: 'owner@test.hk', password: 'password123', _csrf });

  const settingsPage = await admin.get('/admin/settings');
  assert.equal(settingsPage.status, 200);
  assert.match(settingsPage.text, /name="sms_reminder_hours_before"/);
  assert.match(settingsPage.text, /Twilio SMS:/);
  assert.match(settingsPage.text, /Recent SMS \(30d\): <strong>1<\/strong>/);

  _csrf = settingsPage.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const saveRes = await admin.post('/admin/settings').type('form').send({
    _csrf,
    studio_name: 'Test Studio',
    timezone: 'Asia/Hong_Kong',
    currency: 'HKD',
    cancellation_window_hours: '12',
    late_cancel_policy: 'forfeit',
    reminder_hours_before: '24',
    sms_reminder_hours_before: '0',
    pass_expiry_notice_days: '7',
    waiver_markdown: 'Waiver',
  });
  assert.equal(saveRes.status, 302);
  assert.equal(getSetting(db, 'sms_reminder_hours_before'), '0');
});
