import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { openDb, getSetting, setSetting } from '../src/db/index.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { book, cancelBooking } from '../src/services/booking.js';
import { runReminders, startReminderScheduler } from '../src/services/reminders.js';
import {
  buildBookingIcs, escapeIcsText, foldIcsLine, bookingSequence,
} from '../src/lib/ics.js';
import { testDb, makeClient, makeClassType, makeInstance, makePass, csrfToken } from './helpers.js';

function unfoldIcs(raw) {
  return raw.replace(/\r\n[ \t]/g, '');
}

function smtpSink() {
  let resolveData;
  const received = new Promise((r) => { resolveData = r; });
  const server = net.createServer((socket) => {
    let inData = false;
    let body = '';
    socket.write('220 sink.test ESMTP\r\n');
    socket.on('data', (chunk) => {
      if (inData) {
        body += chunk.toString('utf8');
        if (body.includes('\r\n.\r\n')) {
          inData = false;
          socket.write('250 2.0.0 Ok: queued\r\n');
          resolveData(body.slice(0, body.indexOf('\r\n.\r\n')));
        }
        return;
      }
      for (const line of chunk.toString('utf8').split('\r\n').filter(Boolean)) {
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250-sink.test\r\n250 8BITMIME\r\n');
        else if (verb === 'DATA') { inData = true; socket.write('354 End data with <CR><LF>.<CR><LF>\r\n'); }
        else if (verb === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
        else socket.write('250 2.0.0 Ok\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return { server, received };
}

test('schema v6 migration adds email_reminders, reminder_log, and reminder settings', () => {
  const db = openDb(':memory:');
  const version = db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v;
  assert.ok(version >= 6);
  assert.ok(db.prepare('SELECT 1 FROM schema_migrations WHERE version = 6').get());
  assert.equal(getSetting(db, 'reminder_hours_before'), '24');
  assert.equal(getSetting(db, 'pass_expiry_notice_days'), '7');

  const cid = makeClient(db);
  const client = db.prepare('SELECT email_reminders FROM clients WHERE id = ?').get(cid);
  assert.equal(client.email_reminders, 1);

  db.prepare("INSERT INTO reminder_log (kind, target_id, milestone, sent_at) VALUES ('class_reminder', 1, 'pre_class', '2026-06-01T00:00:00Z')").run();
  assert.throws(() => {
    db.prepare("INSERT INTO reminder_log (kind, target_id, milestone, sent_at) VALUES ('class_reminder', 1, 'pre_class', '2026-06-01T01:00:00Z')").run();
  }, /UNIQUE/);
});

test('ics serializer: RFC 5545 escaping, CRLF endings, 75-octet UTF-8 folding, and deterministic SEQUENCE', () => {
  assert.equal(escapeIcsText('A, B; C\\D\nLine 2'), 'A\\, B\\; C\\\\D\\nLine 2');

  const longMultiByte = `SUMMARY:${'瑜珈🧘'.repeat(20)}`;
  const folded = foldIcsLine(longMultiByte);
  const lines = folded.split('\r\n');
  assert.ok(lines.length > 1);
  for (const line of lines) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, `line exceeded 75 octets: ${Buffer.byteLength(line, 'utf8')}`);
  }
  assert.equal(unfoldIcs(folded), longMultiByte);

  const req = buildBookingIcs({
    booking: { id: 12, status: 'booked', created_at: '2026-06-01T10:00:00Z' },
    instance: {
      id: 44,
      starts_at: '2026-06-03T01:00:00Z',
      duration_min: 75,
      class_name: 'Flow, Breath; Reset',
      instructor_name: 'Mei Lin',
      notes: 'Bring water\nMat provided',
      status: 'scheduled',
    },
    client: { id: 9, name: 'Alice, Jr', email: 'alice@test.hk' },
    studio: 'Lotus; Studio',
    baseUrl: 'https://book.lotus.hk/subpath',
    method: 'REQUEST',
    now: '2026-06-01T10:00:00Z',
  });

  assert.equal(req.method, 'REQUEST');
  assert.ok(req.content.endsWith('\r\n'));
  assert.ok(!/(?<!\r)\n/.test(req.content), 'all line endings must be CRLF');
  for (const line of req.content.split('\r\n')) {
    assert.ok(Buffer.byteLength(line, 'utf8') <= 75, 'every output line <= 75 octets');
  }

  const unfolded = unfoldIcs(req.content);
  assert.match(unfolded, /^METHOD:REQUEST$/m);
  assert.match(unfolded, /^UID:studio-os-booking-44-9@book\.lotus\.hk$/m);
  assert.match(unfolded, /^DTSTART:20260603T010000Z$/m);
  assert.match(unfolded, /^DTEND:20260603T021500Z$/m);
  assert.match(unfolded, /^STATUS:CONFIRMED$/m);
  assert.match(unfolded, /^SUMMARY:Flow\\, Breath\\; Reset$/m);
  assert.match(unfolded, /^LOCATION:Lotus\\; Studio$/m);

  const cancel = buildBookingIcs({
    booking: { id: 12, status: 'cancelled', created_at: '2026-06-01T10:00:00Z', cancelled_at: '2026-06-01T10:00:00Z' },
    instance: { id: 44, starts_at: '2026-06-03T01:00:00Z', duration_min: 75, class_name: 'Flow, Breath; Reset', status: 'scheduled' },
    client: { id: 9, name: 'Alice', email: 'alice@test.hk' },
    studio: 'Lotus; Studio',
    baseUrl: 'https://book.lotus.hk',
    method: 'CANCEL',
    now: '2026-06-01T10:00:00Z',
  });
  const unfoldedCancel = unfoldIcs(cancel.content);
  assert.match(unfoldedCancel, /^METHOD:CANCEL$/m);
  assert.match(unfoldedCancel, /^STATUS:CANCELLED$/m);
  const seqReq = Number(unfolded.match(/^SEQUENCE:(\d+)$/m)[1]);
  const seqCancel = Number(unfoldedCancel.match(/^SEQUENCE:(\d+)$/m)[1]);
  assert.ok(seqCancel > seqReq, 'cancellation SEQUENCE must exceed booking SEQUENCE even in same second');
  assert.equal(bookingSequence({ created_at: '2026-06-01T10:00:00Z' }), seqReq);
});

test('mailer: writes multipart/mixed MIME with text/calendar to outbox and sends icalEvent via SMTP', async (t) => {
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-ics-outbox-'));
  const offlineMailer = createMailer({ env: {}, outboxDir: outbox });
  const ics = buildBookingIcs({
    booking: { id: 1, created_at: '2026-06-01T00:00:00Z' },
    instance: { id: 2, starts_at: '2026-06-02T09:00:00Z', duration_min: 60, class_name: 'Morning Flow' },
    client: { id: 3, name: 'Bob', email: 'bob@test.hk' },
    studio: 'Test Studio',
    baseUrl: 'http://localhost:3000',
    method: 'REQUEST',
  });

  assert.equal(await offlineMailer.send({
    to: 'bob@test.hk',
    subject: 'Booked: Morning Flow',
    text: 'Manage your bookings: http://localhost:3000/me?token=abc',
    ics,
  }), true);

  const files = fs.readdirSync(outbox);
  assert.equal(files.length, 1);
  const eml = fs.readFileSync(path.join(outbox, files[0]), 'utf8');
  assert.match(eml, /Content-Type: multipart\/mixed; boundary="/);
  assert.match(eml, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(eml, /Manage your bookings: http:\/\/localhost:3000\/me\?token=abc/);
  assert.match(eml, /Content-Type: text\/calendar; method=REQUEST; charset=utf-8/);
  assert.match(unfoldIcs(eml), /UID:studio-os-booking-2-3@localhost/);

  const { server, received } = smtpSink();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const smtpMailer = createMailer({
    env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.address().port), SMTP_FROM: 'studio@test.hk' },
  });
  assert.equal(await smtpMailer.send({
    to: 'bob@test.hk',
    subject: 'Booked: Morning Flow',
    text: 'See you there!',
    ics,
  }), true);
  const rawSmtp = await received;
  assert.match(rawSmtp, /text\/calendar/i);
  assert.match(rawSmtp, /method=REQUEST/i);
  assert.match(rawSmtp, /BEGIN:VCALENDAR/);
});

test('booking attaches REQUEST .ics, waitlist join does not, promotion and cancellations attach REQUEST/CANCEL .ics', async () => {
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-flow-outbox-'));
  const db = testDb();
  const typeId = makeClassType(db, { name: 'Vinyasa', capacity: 1 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 48 });
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });

  const mailer = createMailer({ env: {}, outboxDir: outbox });
  const app = createApp({ db, mailer, env: {} });

  // 1. First client books -> confirmed spot -> METHOD:REQUEST .ics attached
  const a1 = request.agent(app);
  let _csrf = await csrfToken(a1, `/class/${instId}`);
  const r1 = await a1.post(`/class/${instId}/book`).type('form')
    .send({ name: 'First', email: 'first@test.hk', waiver_agree: '1', _csrf });
  assert.equal(r1.status, 200);
  assert.match(r1.text, /Add to calendar \(\.ics\)/);

  await new Promise((r) => setTimeout(r, 50));
  let mails = fs.readdirSync(outbox).sort().map((f) => fs.readFileSync(path.join(outbox, f), 'utf8'));
  assert.equal(mails.length, 1);
  assert.match(mails[0], /Content-Type: text\/calendar; method=REQUEST; charset=utf-8/);

  // 2. Second client joins waitlist -> NO .ics attached
  const a2 = request.agent(app);
  _csrf = await csrfToken(a2, `/class/${instId}`);
  const r2 = await a2.post(`/class/${instId}/book`).type('form')
    .send({ name: 'Second', email: 'second@test.hk', waiver_agree: '1', _csrf });
  assert.equal(r2.status, 200);
  assert.doesNotMatch(r2.text, /Add to calendar \(\.ics\)/);

  await new Promise((r) => setTimeout(r, 50));
  mails = fs.readdirSync(outbox).sort().map((f) => fs.readFileSync(path.join(outbox, f), 'utf8'));
  assert.equal(mails.length, 2);
  assert.doesNotMatch(mails[1], /text\/calendar/);

  // 3. First client cancels via /me -> METHOD:CANCEL .ics to first, METHOD:REQUEST .ics to promoted second
  const firstClient = db.prepare("SELECT * FROM clients WHERE email = 'first@test.hk'").get();
  const firstBooking = db.prepare('SELECT * FROM bookings WHERE client_id = ?').get(firstClient.id);
  const firstToken = makeMagicToken(db, firstClient.id);
  _csrf = await csrfToken(a1, `/me?token=${encodeURIComponent(firstToken)}`);
  const cancelRes = await a1.post(`/me/cancel/${firstBooking.id}`).type('form')
    .send({ token: firstToken, _csrf });
  assert.equal(cancelRes.status, 302);

  await new Promise((r) => setTimeout(r, 50));
  mails = fs.readdirSync(outbox).sort().map((f) => fs.readFileSync(path.join(outbox, f), 'utf8'));
  assert.equal(mails.length, 4);
  const cancelMail = mails.find((m) => /To: first@test\.hk/.test(m) && /method=CANCEL/.test(m));
  const promoMail = mails.find((m) => /To: second@test\.hk/.test(m) && /method=REQUEST/.test(m));
  assert.ok(cancelMail, 'first client receives METHOD:CANCEL .ics');
  assert.ok(promoMail, 'promoted client receives METHOD:REQUEST .ics');

  // 4. Admin roster cancel on promoted booking -> METHOD:CANCEL .ics
  const admin = request.agent(app);
  _csrf = await csrfToken(admin, '/admin/login');
  await admin.post('/admin/login').type('form').send({ email: 'owner@test.hk', password: 'password123', _csrf });
  const secondBooking = db.prepare("SELECT b.* FROM bookings b JOIN clients c ON c.id = b.client_id WHERE c.email = 'second@test.hk'").get();
  _csrf = await csrfToken(admin, `/admin/instances/${instId}`);
  await admin.post(`/admin/bookings/${secondBooking.id}/status`).type('form').send({ status: 'cancelled', _csrf });

  await new Promise((r) => setTimeout(r, 50));
  mails = fs.readdirSync(outbox).sort().map((f) => fs.readFileSync(path.join(outbox, f), 'utf8'));
  const rosterCancelMail = mails.find((m) => /To: second@test\.hk/.test(m) && /method=CANCEL/.test(m));
  assert.ok(rosterCancelMail, 'admin roster cancel sends METHOD:CANCEL .ics for wasBooked');

  // 5. Admin /instances/:id/cancel -> METHOD:CANCEL .ics for booked client, plain text only for waitlisted client
  const inst2 = makeInstance(db, typeId, { hoursFromNow: 72 });
  const c3 = makeClient(db, { name: 'Third', email: 'third@test.hk' });
  const c4 = makeClient(db, { name: 'Fourth', email: 'fourth@test.hk' });
  book(db, c3, inst2);
  book(db, c4, inst2); // waitlist
  _csrf = await csrfToken(admin, '/admin/schedule');
  await admin.post(`/admin/instances/${inst2}/cancel`).type('form').send({ _csrf });

  await new Promise((r) => setTimeout(r, 50));
  mails = fs.readdirSync(outbox).sort().map((f) => fs.readFileSync(path.join(outbox, f), 'utf8'));
  const thirdMail = mails.find((m) => /To: third@test\.hk/.test(m));
  const fourthMail = mails.find((m) => /To: fourth@test\.hk/.test(m));
  assert.match(thirdMail, /method=CANCEL/);
  assert.doesNotMatch(fourthMail, /text\/calendar/);
});

test('SMTP on: book_result does not leak magic or ics token links', async () => {
  const db = testDb();
  const instId = makeInstance(db, makeClassType(db));
  const sent = [];
  const mailer = { smtpConfigured: true, async send(m) { sent.push(m); return true; } };
  const app = createApp({ db, mailer, env: {} });

  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, `/class/${instId}`);
  const res = await agent.post(`/class/${instId}/book`).type('form')
    .send({ name: 'Private', email: 'private@test.hk', waiver_agree: '1', _csrf });
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.text, /token=/);
  assert.doesNotMatch(res.text, /\.ics\?token=/);
  assert.equal(sent.length, 1);
  const confirmPath = sent[0].text.match(/\/confirm\?token=[^\s]+/)[0];
  const confirmCsrf = await csrfToken(agent, confirmPath);
  const confirmToken = decodeURIComponent(confirmPath.split('token=')[1]);
  const done = await agent.post('/confirm').type('form')
    .send({ token: confirmToken, waiver_agree: '1', _csrf: confirmCsrf });
  assert.equal(done.status, 200);
  assert.doesNotMatch(done.text, /token=/);
  assert.doesNotMatch(done.text, /\.ics\?token=/);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].ics.method, 'REQUEST');
});

test('/me/calendar.ics, /me/booking/:id.ics, and /me/preferences auth, feed filtering, and opt-out', async () => {
  const db = testDb();
  const nowMs = Date.parse('2026-06-01T10:00:00Z');
  const app = createApp({ db, mailer: { smtpConfigured: false, async send() { return true; } }, env: {}, now: () => nowMs });

  const c1 = makeClient(db, { name: 'Client One', email: 'one@test.hk' });
  const c2 = makeClient(db, { name: 'Client Two', email: 'two@test.hk' });
  const typeId = makeClassType(db, { name: 'Pilates', capacity: 1 });

  const futureInst = makeInstance(db, typeId, { hoursFromNow: 24, now: nowMs });
  const futureWaitlistInst = makeInstance(db, typeId, { hoursFromNow: 36, now: nowMs });
  const cancelledInst = makeInstance(db, typeId, { hoursFromNow: 48, now: nowMs });
  const pastInst = makeInstance(db, typeId, { hoursFromNow: -5, now: nowMs });

  const bFuture = book(db, c1, futureInst, { now: new Date(nowMs).toISOString() }).booking;
  book(db, c2, futureWaitlistInst, { now: new Date(nowMs).toISOString() });
  const bWaitlist = book(db, c1, futureWaitlistInst, { now: new Date(nowMs).toISOString() }).booking;
  const bCancelled = book(db, c1, cancelledInst, { now: new Date(nowMs).toISOString() }).booking;
  cancelBooking(db, bCancelled.id, { now: new Date(nowMs + 1000).toISOString() });
  book(db, c1, pastInst, { now: new Date(nowMs - 10 * 3600000).toISOString(), allowPast: true });

  const token1 = makeMagicToken(db, c1, { now: nowMs });
  const token2 = makeMagicToken(db, c2, { now: nowMs });

  // Auth checks: 401 for missing/bad token
  assert.equal((await request(app).get('/me/calendar.ics')).status, 401);
  assert.equal((await request(app).get('/me/calendar.ics?token=invalid')).status, 401);
  assert.equal((await request(app).get(`/me/booking/${bFuture.id}.ics`)).status, 401);

  // Feed returns 200 text/calendar with ONLY c1's upcoming booked scheduled class
  const feed = await request(app).get(`/me/calendar.ics?token=${encodeURIComponent(token1)}`);
  assert.equal(feed.status, 200);
  assert.equal(feed.headers['cache-control'], 'private, no-store');
  assert.match(feed.headers['content-type'], /^text\/calendar; charset=utf-8/i);
  const unfoldedFeed = unfoldIcs(feed.text);
  assert.match(unfoldedFeed, /^METHOD:REQUEST$/m);
  assert.match(unfoldedFeed, new RegExp(`UID:studio-os-booking-${futureInst}-${c1}@`));
  assert.doesNotMatch(unfoldedFeed, new RegExp(`studio-os-booking-${futureWaitlistInst}-${c1}@`));
  assert.doesNotMatch(unfoldedFeed, new RegExp(`studio-os-booking-${cancelledInst}-${c1}@`));
  assert.doesNotMatch(unfoldedFeed, new RegExp(`studio-os-booking-${pastInst}-${c1}@`));
  assert.doesNotMatch(unfoldedFeed, new RegExp(`studio-os-booking-${futureWaitlistInst}-${c2}@`));

  // Single booking .ics
  const single = await request(app).get(`/me/booking/${bFuture.id}.ics?token=${encodeURIComponent(token1)}`);
  assert.equal(single.status, 200);
  assert.equal(single.headers['cache-control'], 'private, no-store');
  assert.match(single.headers['content-type'], /^text\/calendar; charset=utf-8/i);
  assert.match(unfoldIcs(single.text), new RegExp(`UID:studio-os-booking-${futureInst}-${c1}@`));

  // Invalid booking id returns 404
  assert.equal((await request(app).get(`/me/booking/not-a-number.ics?token=${encodeURIComponent(token1)}`)).status, 404);

  // Cancelled single booking returns METHOD:CANCEL, waitlisted or other client returns 404
  const cancelledSingle = await request(app).get(`/me/booking/${bCancelled.id}.ics?token=${encodeURIComponent(token1)}`);
  assert.equal(cancelledSingle.status, 200);
  assert.match(unfoldIcs(cancelledSingle.text), /^METHOD:CANCEL$/m);
  assert.equal((await request(app).get(`/me/booking/${bWaitlist.id}.ics?token=${encodeURIComponent(token1)}`)).status, 404);
  assert.equal((await request(app).get(`/me/booking/${bFuture.id}.ics?token=${encodeURIComponent(token2)}`)).status, 404);

  // /me page shows calendar links and CSRF-protected preferences toggle
  const agent = request.agent(app);
  const mePage = await agent.get(`/me?token=${encodeURIComponent(token1)}`);
  assert.equal(mePage.status, 200);
  assert.equal(mePage.headers['cache-control'], 'private, no-store');
  assert.match(mePage.text, new RegExp(`/me/booking/${bFuture.id}\\.ics\\?token=`));
  assert.match(mePage.text, /\/me\/calendar\.ics\?token=/);

  const badPref = await agent.post('/me/preferences').type('form').send({ token: token1 });
  assert.equal(badPref.status, 403);

  const _csrf = mePage.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const optOut = await agent.post('/me/preferences').type('form').send({ token: token1, _csrf });
  assert.equal(optOut.status, 302);
  assert.equal(db.prepare('SELECT email_reminders FROM clients WHERE id = ?').get(c1).email_reminders, 0);

  const optIn = await agent.post('/me/preferences').type('form').send({ token: token1, email_reminders: '1', _csrf });
  assert.equal(optIn.status, 302);
  assert.equal(db.prepare('SELECT email_reminders FROM clients WHERE id = ?').get(c1).email_reminders, 1);
});

test('runReminders: pre-class + pass-expiry reminders, deduplication, failure retry, opt-out, and "0" disable', async () => {
  const db = testDb({ timezone: 'Asia/Hong_Kong', reminder_hours_before: '24', pass_expiry_notice_days: '7' });
  const nowIso = '2026-06-01T08:00:00Z'; // 16:00 HKT on 2026-06-01
  const nowMs = Date.parse(nowIso);

  const cIn = makeClient(db, { name: 'Subscribed', email: 'in@test.hk' });
  const cOut = makeClient(db, { name: 'Opted Out', email: 'out@test.hk' });
  db.prepare('UPDATE clients SET email_reminders = 0 WHERE id = ?').run(cOut);

  const typeId = makeClassType(db, { name: 'Barre', capacity: 1 });
  const dueInst = makeInstance(db, typeId, { hoursFromNow: 12, now: nowMs });
  const farInst = makeInstance(db, typeId, { hoursFromNow: 48, now: nowMs });
  const cancelledInst = makeInstance(db, typeId, { hoursFromNow: 6, now: nowMs });

  const bDue = book(db, cIn, dueInst, { now: nowIso }).booking;
  book(db, cOut, dueInst, { now: nowIso }); // waitlisted on dueInst anyway
  book(db, cIn, farInst, { now: nowIso }); // outside 24h window
  const bCancel = book(db, cIn, cancelledInst, { now: nowIso }).booking;
  cancelBooking(db, bCancel.id, { now: nowIso });

  const dueInst2 = makeInstance(db, typeId, { hoursFromNow: 10, now: nowMs });
  book(db, cOut, dueInst2, { now: nowIso }); // confirmed, but opted out

  // Passes: studio-local today in HKT is 2026-06-01; horizon is 2026-06-08
  makePass(db, cIn, { name: 'Expiring Pack', remaining: 3, expiresOn: '2026-06-05' });
  makePass(db, cIn, { name: 'Empty Pack', remaining: 0, expiresOn: '2026-06-03' });
  makePass(db, cIn, { name: 'Later Pack', remaining: 5, expiresOn: '2026-06-15' });
  makePass(db, cIn, { name: 'No Expiry Pack', remaining: 5, expiresOn: null });
  makePass(db, cIn, { name: 'Already Expired', remaining: 2, expiresOn: '2026-05-31' });
  makePass(db, cOut, { name: 'Opt Out Pack', remaining: 2, expiresOn: '2026-06-04' });

  // Throwing mailer must NOT write reminder_log either
  const throwingMailer = { async send() { throw new Error('boom'); } };
  const throwRes = await runReminders(db, { mailer: throwingMailer, baseUrl: 'https://studio.test', now: nowMs });
  assert.deepEqual(throwRes, { classReminders: 0, passReminders: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM reminder_log').get().c, 0);

  // Failed send must NOT write reminder_log so next tick retries
  const failingMailer = { async send() { return false; } };
  const failRes = await runReminders(db, { mailer: failingMailer, baseUrl: 'https://studio.test', now: nowMs });
  assert.deepEqual(failRes, { classReminders: 0, passReminders: 0 });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM reminder_log').get().c, 0);

  // Real send
  const sent = [];
  const mailer = { async send(msg) { sent.push(msg); return true; } };
  const firstRes = await runReminders(db, { mailer, baseUrl: 'https://studio.test', now: nowMs });
  assert.deepEqual(firstRes, { classReminders: 1, passReminders: 1 });
  assert.equal(sent.length, 2);

  const classMsg = sent.find((m) => /Reminder: Barre/.test(m.subject));
  assert.ok(classMsg);
  assert.equal(classMsg.to, 'in@test.hk');
  assert.equal(classMsg.ics.method, 'REQUEST');
  assert.match(classMsg.text, /\/me\?token=/);

  const passMsg = sent.find((m) => /Expiring soon: Expiring Pack/.test(m.subject));
  assert.ok(passMsg);
  assert.equal(passMsg.to, 'in@test.hk');
  assert.equal(passMsg.ics, undefined);

  const logRows = db.prepare('SELECT kind, target_id, milestone FROM reminder_log ORDER BY kind').all();
  assert.deepEqual(logRows, [
    { kind: 'class_reminder', target_id: bDue.id, milestone: 'pre_class' },
    { kind: 'pass_expiry', target_id: 1, milestone: '2026-06-05' },
  ]);

  // Repeated tick sends nothing
  const secondRes = await runReminders(db, { mailer, baseUrl: 'https://studio.test', now: nowMs + 3600000 });
  assert.deepEqual(secondRes, { classReminders: 0, passReminders: 0 });
  assert.equal(sent.length, 2);

  // Transactional magic link still sends for opted-out client
  const app = createApp({ db, mailer: { smtpConfigured: true, async send(m) { sent.push(m); return true; } }, env: {} });
  const a = request.agent(app);
  const _csrf = await csrfToken(a, '/magic-link');
  await a.post('/magic-link').type('form').send({ email: 'out@test.hk', _csrf });
  assert.ok(sent.some((m) => m.to === 'out@test.hk' && /booking management link/.test(m.subject)));

  // Setting either to '0' disables that reminder class
  setSetting(db, 'reminder_hours_before', '0');
  setSetting(db, 'pass_expiry_notice_days', '0');
  const cNew = makeClient(db, { name: 'New Client', email: 'new@test.hk' });
  const instSoon = makeInstance(db, typeId, { hoursFromNow: 4, now: nowMs });
  book(db, cNew, instSoon, { now: nowIso });
  makePass(db, cNew, { name: 'Soon Pack', remaining: 2, expiresOn: '2026-06-02' });

  const disabledRes = await runReminders(db, { mailer, baseUrl: 'https://studio.test', now: nowMs });
  assert.deepEqual(disabledRes, { classReminders: 0, passReminders: 0 });
});

test('runReminders respects studio-local timezone across DST spring-forward and startReminderScheduler stops cleanly', async () => {
  // America/New_York springs forward on 2026-03-08 at 02:00 EST -> 03:00 EDT (23-hour local day)
  // At 2026-03-08T04:00:00Z it is 2026-03-07 23:00 EST in New York (still March 7 local!).
  const db = testDb({ timezone: 'America/New_York', reminder_hours_before: '24', pass_expiry_notice_days: '1' });
  const nowIso = '2026-03-08T04:00:00Z';
  const nowMs = Date.parse(nowIso);
  const clientId = makeClient(db, { name: 'NY Client', email: 'ny@test.hk' });
  const typeId = makeClassType(db, { name: 'Spring Flow', capacity: 5 });

  // Class 23.5h later (across DST jump) is still within 24 elapsed hours
  const instId = makeInstance(db, typeId, { hoursFromNow: 23.5, now: nowMs });
  book(db, clientId, instId, { now: nowIso });

  // Studio-local today is 2026-03-07; horizon (+1 day) is 2026-03-08 (2026-03-09 is outside).
  makePass(db, clientId, { name: 'Due Tomorrow NY', remaining: 2, expiresOn: '2026-03-08' });
  makePass(db, clientId, { name: 'Too Far NY', remaining: 2, expiresOn: '2026-03-09' });

  const sent = [];
  const mailer = { async send(m) { sent.push(m); return true; } };
  const stop = startReminderScheduler(db, { mailer, baseUrl: 'https://studio.test', intervalMs: 60000, now: nowMs });
  await new Promise((r) => setTimeout(r, 30));
  stop();

  assert.equal(sent.length, 2);
  assert.ok(sent.some((m) => /Reminder: Spring Flow/.test(m.subject)));
  assert.ok(sent.some((m) => /Expiring soon: Due Tomorrow NY/.test(m.subject)));
  assert.ok(!sent.some((m) => /Too Far NY/.test(m.subject)));
});

test('admin settings persists reminder_hours_before and pass_expiry_notice_days including "0"', async () => {
  const db = testDb();
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  const app = createApp({ db, env: {} });
  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.hk', password: 'password123', _csrf });

  const settingsPage = await agent.get('/admin/settings');
  assert.match(settingsPage.text, /name="reminder_hours_before"/);
  assert.match(settingsPage.text, /name="pass_expiry_notice_days"/);

  _csrf = settingsPage.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const res = await agent.post('/admin/settings').type('form').send({
    _csrf,
    studio_name: 'Test Studio',
    timezone: 'Asia/Hong_Kong',
    currency: 'HKD',
    cancellation_window_hours: '12',
    late_cancel_policy: 'forfeit',
    reminder_hours_before: '0',
    pass_expiry_notice_days: '14',
    waiver_markdown: 'Waiver',
  });
  assert.equal(res.status, 302);
  assert.equal(getSetting(db, 'reminder_hours_before'), '0');
  assert.equal(getSetting(db, 'pass_expiry_notice_days'), '14');
});
