// Public booking endpoints must not spend credits, record waivers, or reserve
// seats for an unverified email when SMTP is configured.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { setSetting } from '../src/db/index.js';
import { makeMagicToken } from '../src/services/auth.js';
import { makeConfirmToken } from '../src/services/confirm.js';
import { addAvailability, createAppointmentType } from '../src/services/appointments.js';
import { testDb, makeClient, makeClassType, makeInstance, makePass, csrfToken } from './helpers.js';

function smtpApp(db, { now } = {}) {
  const sent = [];
  const mailer = { smtpConfigured: true, async send(msg) { sent.push(msg); return true; } };
  return { app: createApp({ db, mailer, env: {}, ...(now ? { now } : {}) }), sent };
}

function extractConfirm(mail) {
  const m = mail.text.match(/(\/confirm\?token=([^\s]+))/);
  assert.ok(m, 'confirmation URL present in email');
  return { confirmPath: m[1], confirmToken: decodeURIComponent(m[2]) };
}

test('SMTP on: unverified booking inside cancellation window deducts no pack credit, records no waiver, creates no fee', async () => {
  const nowMs = Date.parse('2026-06-07T00:00:00Z');
  const db = testDb();
  setSetting(db, 'cancellation_window_hours', '12');
  setSetting(db, 'late_cancel_fee_cents', '5000');
  const memberId = makeClient(db, { email: 'member@example.com', name: 'Member', waiver: false });
  const passId = makePass(db, memberId, { remaining: 5 });
  const inst = makeInstance(db, makeClassType(db, { capacity: 1 }), { hoursFromNow: 2, now: nowMs });
  const { app, sent } = smtpApp(db, { now: () => nowMs });

  const attacker = request.agent(app);
  const csrf = await csrfToken(attacker, `/class/${inst}`);
  const res = await attacker.post(`/class/${inst}/book`).type('form')
    .send({ email: 'member@example.com', waiver_agree: '1', _csrf: csrf });

  assert.equal(res.status, 200);
  assert.match(res.text, /Check your email/);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(passId).credits_remaining, 5);
  assert.equal(db.prepare('SELECT waiver_signed_at FROM clients WHERE id = ?').get(memberId).waiver_signed_at, null);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM bookings').get().c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM fee_charges').get().c, 0);
  assert.equal(sent.length, 1);

  // GET /confirm must not mutate anything (Safe Links / prefetch safety).
  const { confirmPath, confirmToken } = extractConfirm(sent[0]);
  const owner = request.agent(app);
  const preview = await owner.get(confirmPath);
  assert.equal(preview.status, 200);
  assert.match(preview.text, /Confirm booking/);
  assert.match(preview.text, /waiver_agree/);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(passId).credits_remaining, 5);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM bookings').get().c, 0);

  // Confirming without accepting the waiver fails closed because the attacker's checkbox was ignored.
  const confirmCsrf = preview.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const noWaiver = await owner.post('/confirm').type('form')
    .send({ token: confirmToken, _csrf: confirmCsrf });
  assert.equal(noWaiver.status, 409);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(passId).credits_remaining, 5);
  assert.equal(db.prepare('SELECT waiver_signed_at FROM clients WHERE id = ?').get(memberId).waiver_signed_at, null);

  // Accepting on POST /confirm books once, deducts credit, signs waiver, and verifies the browser session.
  const ok = await owner.post('/confirm').type('form')
    .send({ token: confirmToken, waiver_agree: '1', _csrf: confirmCsrf });
  assert.equal(ok.status, 200);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(passId).credits_remaining, 4);
  assert.ok(db.prepare('SELECT waiver_signed_at FROM clients WHERE id = ?').get(memberId).waiver_signed_at);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM bookings').get().c, 1);
  assert.equal(sent.length, 2);

  // Replaying the same confirmation token conflicts cleanly without a second deduction.
  const replay = await owner.post('/confirm').type('form')
    .send({ token: confirmToken, waiver_agree: '1', _csrf: confirmCsrf });
  assert.equal(replay.status, 409);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(passId).credits_remaining, 4);

  // Follow-up booking by the verified owner works immediately in one step.
  const inst2 = makeInstance(db, makeClassType(db, { name: 'Second' }), { hoursFromNow: 24, now: nowMs });
  const csrf2 = await csrfToken(owner, `/class/${inst2}`);
  const follow = await owner.post(`/class/${inst2}/book`).type('form')
    .send({ email: 'member@example.com', _csrf: csrf2 });
  assert.equal(follow.status, 200);
  assert.match(follow.text, /You're booked/);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(passId).credits_remaining, 3);

  // Verified session for member@example.com cannot bypass confirmation for another client's email.
  const otherId = makeClient(db, { email: 'other@example.com', waiver: true });
  const otherPass = makePass(db, otherId, { remaining: 5 });
  const cross = await owner.post(`/class/${inst2}/book`).type('form')
    .send({ email: 'other@example.com', _csrf: csrf2 });
  assert.equal(cross.status, 200);
  assert.match(cross.text, /Check your email/);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(otherPass).credits_remaining, 5);
});

test('SMTP on: active membership credits are untouched and member vs unknown email return the same page', async () => {
  const nowMs = Date.parse('2026-06-07T00:00:00Z');
  const db = testDb();
  const memberId = makeClient(db, { email: 'mem@example.com', waiver: true });
  const planId = db.prepare(
    "INSERT INTO membership_plans (name, price_cents, credits_per_month, unlimited) VALUES ('4/mo', 80000, 4, 0)"
  ).run().lastInsertRowid;
  const memId = db.prepare(
    "INSERT INTO memberships (client_id, plan_id, plan_name, status, started_on, cycle_started_on, credits_per_month, credits_used_this_cycle, unlimited) VALUES (?, ?, '4/mo', 'active', '2026-06-01', '2026-06-01', 4, 0, 0)"
  ).run(memberId, planId).lastInsertRowid;
  const inst = makeInstance(db, makeClassType(db), { hoursFromNow: 6, now: nowMs });
  const { app } = smtpApp(db, { now: () => nowMs });

  const agent = request.agent(app);
  const csrf = await csrfToken(agent, `/class/${inst}`);
  const rMember = await agent.post(`/class/${inst}/book`).type('form').send({ email: 'mem@example.com', _csrf: csrf });
  const rNew = await agent.post(`/class/${inst}/book`).type('form').send({ email: 'new@example.com', _csrf: csrf });

  assert.equal(rMember.status, 200);
  assert.equal(rNew.status, 200);
  assert.equal(rMember.text, rNew.text, 'no existing-email oracle on public booking');
  assert.equal(db.prepare('SELECT credits_used_this_cycle FROM memberships WHERE id = ?').get(memId).credits_used_this_cycle, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM clients').get().c, 1, 'unknown email not created before confirmation');
});

test('SMTP on: magic-link verified session allows immediate booking', async () => {
  const nowMs = Date.parse('2026-06-07T00:00:00Z');
  const db = testDb();
  const memberId = makeClient(db, { email: 'magic@example.com', waiver: true });
  const passId = makePass(db, memberId, { remaining: 3 });
  const inst = makeInstance(db, makeClassType(db), { hoursFromNow: 24, now: nowMs });
  const { app } = smtpApp(db, { now: () => nowMs });

  const agent = request.agent(app);
  const token = makeMagicToken(db, memberId, { now: nowMs });
  const me = await agent.get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(me.status, 200);
  const csrf = await csrfToken(agent, `/class/${inst}`);
  const res = await agent.post(`/class/${inst}/book`).type('form')
    .send({ email: 'magic@example.com', _csrf: csrf });
  assert.equal(res.status, 200);
  assert.match(res.text, /You're booked/);
  assert.equal(db.prepare('SELECT credits_remaining FROM passes WHERE id = ?').get(passId).credits_remaining, 2);
});

test('SMTP on: workshops and appointments require inbox confirmation before reserving or signing waivers', async () => {
  const nowMs = Date.parse('2026-06-07T00:00:00Z');
  const db = testDb();
  const clientId = makeClient(db, { email: 'w@example.com', waiver: false });
  const wsId = db.prepare(
    "INSERT INTO workshops (title, starts_at, ends_at, capacity, price_cents, active) VALUES ('Inversions', '2026-06-10T10:00:00Z', '2026-06-10T12:00:00Z', 10, 0, 1)"
  ).run().lastInsertRowid;
  const ws = { id: wsId };
  const instId = db.prepare("INSERT INTO instructors (name, active) VALUES ('Sora', 1)").run().lastInsertRowid;
  const type = createAppointmentType(db, { name: 'Private 1:1', durationMin: 60, priceCents: 0 });
  addAvailability(db, { instructorId: instId, weekday: 1, startTime: '09:00', endTime: '12:00' });
  const { app, sent } = smtpApp(db, { now: () => nowMs });

  const agent = request.agent(app);
  const wsCsrf = await csrfToken(agent, `/workshops/${ws.id}`);
  const wsRes = await agent.post(`/workshops/${ws.id}/register`).type('form')
    .send({ email: 'w@example.com', waiver_agree: '1', _csrf: wsCsrf });
  assert.equal(wsRes.status, 200);
  assert.match(wsRes.text, /Check your email/);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM workshop_registrations').get().c, 0);
  assert.equal(db.prepare('SELECT waiver_signed_at FROM clients WHERE id = ?').get(clientId).waiver_signed_at, null);

  const apptCsrf = await csrfToken(agent, `/appointments/${type.id}`);
  const apptRes = await agent.post(`/appointments/${type.id}/book`).type('form')
    .send({ email: 'w@example.com', slot: `${instId}|2026-06-08T01:00:00Z|`, waiver_agree: '1', _csrf: apptCsrf });
  assert.equal(apptRes.status, 200);
  assert.match(apptRes.text, /Check your email/);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM appointments').get().c, 0);
  assert.equal(db.prepare('SELECT waiver_signed_at FROM clients WHERE id = ?').get(clientId).waiver_signed_at, null);

  // Confirm workshop registration via email link.
  const wsConfirm = extractConfirm(sent[0]);
  const owner = request.agent(app);
  const confirmCsrf = await csrfToken(owner, wsConfirm.confirmPath);
  const wsDone = await owner.post('/confirm').type('form')
    .send({ token: wsConfirm.confirmToken, waiver_agree: '1', _csrf: confirmCsrf });
  assert.equal(wsDone.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM workshop_registrations').get().c, 1);
  assert.ok(db.prepare('SELECT waiver_signed_at FROM clients WHERE id = ?').get(clientId).waiver_signed_at);
});

test('confirm tokens reject tampering, expiry, and magic-link tokens', async () => {
  const nowMs = Date.parse('2026-06-07T00:00:00Z');
  const db = testDb();
  const memberId = makeClient(db, { email: 'tok@example.com' });
  const inst = makeInstance(db, makeClassType(db), { hoursFromNow: 24, now: nowMs });
  const { app } = smtpApp(db, { now: () => nowMs });

  const valid = makeConfirmToken(db, { kind: 'class', instanceId: inst, email: 'tok@example.com' }, { now: nowMs });
  const expired = makeConfirmToken(db, { kind: 'class', instanceId: inst, email: 'tok@example.com' }, { now: nowMs - 31 * 60 * 1000 });
  const magic = makeMagicToken(db, memberId, { now: nowMs });

  assert.equal((await request(app).get(`/confirm?token=${encodeURIComponent(valid + 'x')}`)).status, 400);
  assert.equal((await request(app).get(`/confirm?token=${encodeURIComponent(expired)}`)).status, 400);
  assert.equal((await request(app).get(`/confirm?token=${encodeURIComponent(magic)}`)).status, 400);
});
