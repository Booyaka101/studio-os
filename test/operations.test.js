import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { setSetting } from '../src/db/index.js';
import { createApp } from '../src/app.js';
import { createMailer } from '../src/services/mailer.js';
import { createUser, makeMagicToken } from '../src/services/auth.js';
import { book } from '../src/services/booking.js';
import { createLocation } from '../src/services/locations.js';
import {
  requestSub,
  listSubRequests,
  claimSub,
  cancelSubRequest,
  getClientIntake,
  upsertClientIntake,
  getIntakeAlertsForClients,
  OperationsError,
} from '../src/services/operations.js';
import { testDb, makeClassType, makeInstance, makeClient, csrfToken } from './helpers.js';

function makeInstructorProfile(db, name = 'Coach One') {
  return db.prepare("INSERT INTO instructors (name, bio, active) VALUES (?, '', 1)").run(name).lastInsertRowid;
}

function assignInstanceInstructor(db, instanceId, instructorId) {
  db.prepare('UPDATE class_instances SET instructor_id = ? WHERE id = ?').run(instructorId, instanceId);
}

function makeEnvApp() {
  const db = testDb();
  setSetting(db, 'studio_name', 'Operations Test Studio');
  createUser(db, { email: 'owner@test.test', password: 'password123', name: 'Owner', role: 'owner' });
  const app = createApp({ db, mailer: createMailer({ env: {} }), env: {} });
  return { db, app };
}

async function login(agent, email, password) {
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form').send({ email, password, _csrf });
  assert.equal(res.status, 302);
  return { res, _csrf };
}

test('migration 019 creates sub_requests and client_intake tables and partial unique index', () => {
  const db = testDb();
  const ver = db.prepare('SELECT version FROM schema_migrations WHERE version = 19').get();
  assert.ok(ver);

  const i1 = makeInstructorProfile(db, 'Alice');
  const ct = makeClassType(db, { name: 'Reformer' });
  const ci = makeInstance(db, ct, { hoursFromNow: 24 });
  assignInstanceInstructor(db, ci, i1);

  db.prepare(
    "INSERT INTO sub_requests (class_instance_id, requested_by_instructor_id, note) VALUES (?, ?, 'Need cover')"
  ).run(ci, i1);

  assert.throws(() => {
    db.prepare(
      'INSERT INTO sub_requests (class_instance_id, requested_by_instructor_id) VALUES (?, ?)'
    ).run(ci, i1);
  }, /UNIQUE/);
});

test('requestSub validates ownership, future scheduled status, and duplicate open guard', () => {
  const db = testDb();
  const i1 = makeInstructorProfile(db, 'Alice');
  const i2 = makeInstructorProfile(db, 'Bob');
  const ct = makeClassType(db, { name: 'Mat Pilates' });
  const futureCi = makeInstance(db, ct, { hoursFromNow: 48 });
  const pastCi = makeInstance(db, ct, { hoursFromNow: -2 });
  const cancelledCi = makeInstance(db, ct, { hoursFromNow: 48 });
  db.prepare("UPDATE class_instances SET status = 'cancelled' WHERE id = ?").run(cancelledCi);
  assignInstanceInstructor(db, futureCi, i1);
  assignInstanceInstructor(db, pastCi, i1);
  assignInstanceInstructor(db, cancelledCi, i1);

  assert.throws(
    () => requestSub(db, { classInstanceId: futureCi, instructorId: i2 }),
    (err) => err instanceof OperationsError && err.code === 'not_assigned'
  );
  assert.throws(
    () => requestSub(db, { classInstanceId: pastCi, instructorId: i1 }),
    (err) => err instanceof OperationsError && err.code === 'past_class'
  );
  assert.throws(
    () => requestSub(db, { classInstanceId: cancelledCi, instructorId: i1 }),
    (err) => err instanceof OperationsError && err.code === 'not_scheduled'
  );

  const created = requestSub(db, { classInstanceId: futureCi, instructorId: i1, note: 'Dentist appointment' });
  assert.equal(created.status, 'open');
  assert.equal(created.note, 'Dentist appointment');
  assert.equal(created.requested_by_name, 'Alice');

  assert.throws(
    () => requestSub(db, { classInstanceId: futureCi, instructorId: i1 }),
    (err) => err instanceof OperationsError && err.code === 'duplicate_open'
  );
});

test('claimSub atomically transfers class instructor, logs audit, prevents double claim, and allows later sub request', () => {
  const db = testDb();
  const loc = createLocation(db, { name: 'Central Studio' });
  const i1 = makeInstructorProfile(db, 'Alice');
  const i2 = makeInstructorProfile(db, 'Bob');
  const i3 = makeInstructorProfile(db, 'Carol');
  const ct = makeClassType(db, { name: 'Vinyasa' });
  const ci = makeInstance(db, ct, { hoursFromNow: 36 });
  db.prepare('UPDATE class_instances SET instructor_id = ?, location_id = ? WHERE id = ?').run(i1, loc.id, ci);

  const sr = requestSub(db, { classInstanceId: ci, instructorId: i1, note: 'Out of town' });
  const openList = listSubRequests(db, { status: 'open' });
  assert.equal(openList.length, 1);
  assert.equal(openList[0].class_name, 'Vinyasa');
  assert.equal(openList[0].location_name, 'Central Studio');
  assert.equal(openList[0].requested_by_name, 'Alice');

  const claimed = claimSub(db, { subRequestId: sr.id, claimedByInstructorId: i2, actorEmail: 'bob@test.test' });
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.claimed_by_instructor_id, i2);
  assert.equal(claimed.claimed_by_name, 'Bob');
  assert.ok(claimed.resolved_at);

  const updatedInst = db.prepare('SELECT instructor_id FROM class_instances WHERE id = ?').get(ci);
  assert.equal(updatedInst.instructor_id, i2);

  const auditRow = db.prepare("SELECT * FROM audit_log WHERE action = 'sub_claimed'").get();
  assert.ok(auditRow);
  assert.equal(auditRow.who, 'bob@test.test');

  assert.throws(
    () => claimSub(db, { subRequestId: sr.id, claimedByInstructorId: i3, actorEmail: 'carol@test.test' }),
    (err) => err instanceof OperationsError && err.code === 'not_open'
  );
  assert.equal(db.prepare('SELECT instructor_id FROM class_instances WHERE id = ?').get(ci).instructor_id, i2);

  // Partial unique index allows a new open request now that the previous one is claimed.
  const sr2 = requestSub(db, { classInstanceId: ci, instructorId: i2, note: 'Bob also needs cover' });
  assert.equal(sr2.status, 'open');
  const cancelled = cancelSubRequest(db, { subRequestId: sr2.id, actorEmail: 'admin@test.test' });
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(cancelled.resolved_at);
});

test('client intake CRUD and getIntakeAlertsForClients', () => {
  const db = testDb();
  const c1 = makeClient(db, { name: 'Jane Injury', email: 'jane@test.hk' });
  const c2 = makeClient(db, { name: 'Mary Prenatal', email: 'mary@test.hk' });
  const c3 = makeClient(db, { name: 'Sam Healthy', email: 'sam@test.hk' });

  const empty = getClientIntake(db, c1);
  assert.equal(empty.client_id, c1);
  assert.equal(empty.injuries_notes, '');
  assert.equal(empty.prenatal_postnatal, 0);

  upsertClientIntake(db, c1, {
    emergency_contact_name: 'John Doe',
    emergency_contact_phone: '+85299998888',
    injuries_notes: 'Left shoulder impingement',
    experience_level: 'beginner',
    goals: 'Mobility',
    prenatal_postnatal: '0',
  });
  upsertClientIntake(db, c2, {
    prenatal_postnatal: '1',
    experience_level: 'intermediate',
  });
  upsertClientIntake(db, c3, {
    goals: 'Core strength',
    prenatal_postnatal: '0',
  });

  const saved1 = getClientIntake(db, c1);
  assert.equal(saved1.emergency_contact_name, 'John Doe');
  assert.equal(saved1.injuries_notes, 'Left shoulder impingement');
  assert.equal(saved1.prenatal_postnatal, 0);

  const alerts = getIntakeAlertsForClients(db, [c1, c2, c3]);
  assert.deepEqual(alerts[c1], {
    hasInjury: true,
    injuriesNotes: 'Left shoulder impingement',
    prenatal: false,
  });
  assert.deepEqual(alerts[c2], {
    hasInjury: false,
    injuriesNotes: '',
    prenatal: true,
  });
  assert.equal(alerts[c3], undefined);
});

test('instructor sub-board HTTP flow: request, peer visibility, claim, transfer, and cancel', async () => {
  const { db, app } = makeEnvApp();
  const instA = makeInstructorProfile(db, 'Alice Coach');
  const instB = makeInstructorProfile(db, 'Bob Coach');
  const uA = createUser(db, { email: 'alice@test.test', password: 'password123', name: 'Alice Coach', role: 'instructor' });
  createUser(db, { email: 'bob@test.test', password: 'password123', name: 'Bob Coach', role: 'instructor' });

  const ct = makeClassType(db, { name: 'Morning Flow' });
  const ci = makeInstance(db, ct, { hoursFromNow: 24 });
  assignInstanceInstructor(db, ci, instA);
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(uA, ci);

  const agentA = request.agent(app);
  const { _csrf: csrfA } = await login(agentA, 'alice@test.test', 'password123');

  const schedA1 = await agentA.get('/instructor/schedule');
  assert.equal(schedA1.status, 200);
  assert.match(schedA1.text, /Morning Flow/);
  assert.match(schedA1.text, /Request sub/);

  const reqPost = await agentA.post(`/instructor/classes/${ci}/sub`).type('form').send({
    note: 'Family dinner',
    _csrf: csrfA,
  });
  assert.equal(reqPost.status, 302);
  assert.equal(reqPost.headers.location, '/instructor/schedule');

  const schedA2 = await agentA.get('/instructor/schedule');
  assert.match(schedA2.text, /Sub requested/);
  assert.match(schedA2.text, /Cancel sub/);

  // Peer instructor sees open sub request and claims it.
  const agentB = request.agent(app);
  const { _csrf: csrfB } = await login(agentB, 'bob@test.test', 'password123');
  const schedB1 = await agentB.get('/instructor/schedule');
  assert.equal(schedB1.status, 200);
  assert.match(schedB1.text, /Open sub requests/);
  assert.match(schedB1.text, /Alice Coach/);
  assert.match(schedB1.text, /Family dinner/);
  assert.match(schedB1.text, /Claim class/);

  const sr = db.prepare("SELECT * FROM sub_requests WHERE class_instance_id = ? AND status = 'open'").get(ci);
  const claimPost = await agentB.post(`/instructor/subs/${sr.id}/claim`).type('form').send({ _csrf: csrfB });
  assert.equal(claimPost.status, 302);

  assert.equal(db.prepare('SELECT instructor_id FROM class_instances WHERE id = ?').get(ci).instructor_id, instB);
  const schedB2 = await agentB.get('/instructor/schedule');
  assert.match(schedB2.text, /Morning Flow/);
  const rosterB = await agentB.get(`/instructor/classes/${ci}/roster`);
  assert.equal(rosterB.status, 200);

  // Original instructor no longer owns the class.
  const rosterA = await agentA.get(`/instructor/classes/${ci}/roster`);
  assert.equal(rosterA.status, 403);

  // Bob requests a sub and then cancels it.
  await agentB.post(`/instructor/classes/${ci}/sub`).type('form').send({ note: 'Cancel test', _csrf: csrfB });
  const sr2 = db.prepare("SELECT * FROM sub_requests WHERE class_instance_id = ? AND status = 'open'").get(ci);
  const cancelRes = await agentB.post(`/instructor/subs/${sr2.id}/cancel`).type('form').send({ _csrf: csrfB });
  assert.equal(cancelRes.status, 302);
  assert.equal(db.prepare('SELECT status FROM sub_requests WHERE id = ?').get(sr2.id).status, 'cancelled');
});

test('admin /admin/subs assigns and cancels sub requests; instructors get 403', async () => {
  const { db, app } = makeEnvApp();
  const instA = makeInstructorProfile(db, 'Alice Coach');
  const instB = makeInstructorProfile(db, 'Bob Coach');
  createUser(db, { email: 'alice@test.test', password: 'password123', name: 'Alice Coach', role: 'instructor' });

  const ct = makeClassType(db, { name: 'Barre' });
  const ci1 = makeInstance(db, ct, { hoursFromNow: 24 });
  const ci2 = makeInstance(db, ct, { hoursFromNow: 48 });
  assignInstanceInstructor(db, ci1, instA);
  assignInstanceInstructor(db, ci2, instA);
  const sr1 = requestSub(db, { classInstanceId: ci1, instructorId: instA, note: 'Flight' });
  const sr2 = requestSub(db, { classInstanceId: ci2, instructorId: instA, note: 'Sick' });

  const instrAgent = request.agent(app);
  await login(instrAgent, 'alice@test.test', 'password123');
  assert.equal((await instrAgent.get('/admin/subs')).status, 403);

  const adminAgent = request.agent(app);
  const { _csrf } = await login(adminAgent, 'owner@test.test', 'password123');
  const page = await adminAgent.get('/admin/subs');
  assert.equal(page.status, 200);
  assert.match(page.text, /Barre/);
  assert.match(page.text, /Flight/);

  const assignRes = await adminAgent.post(`/admin/subs/${sr1.id}/assign`).type('form').send({
    instructor_id: String(instB),
    _csrf,
  });
  assert.equal(assignRes.status, 302);
  assert.equal(db.prepare('SELECT instructor_id FROM class_instances WHERE id = ?').get(ci1).instructor_id, instB);

  const cancelRes = await adminAgent.post(`/admin/subs/${sr2.id}/cancel`).type('form').send({ _csrf });
  assert.equal(cancelRes.status, 302);
  assert.equal(db.prepare('SELECT status FROM sub_requests WHERE id = ?').get(sr2.id).status, 'cancelled');

  const afterPage = await adminAgent.get('/admin/subs');
  assert.match(afterPage.text, /claimed/);
  assert.match(afterPage.text, /cancelled/);
});

test('/me/intake and /admin/clients/:id/intake save and render; roster and kiosk show safety badges; CSRF enforced', async () => {
  const { db, app } = makeEnvApp();
  const instA = makeInstructorProfile(db, 'Alice Coach');
  const uA = createUser(db, { email: 'alice@test.test', password: 'password123', name: 'Alice Coach', role: 'instructor' });

  const ct = makeClassType(db, { name: 'Reformer Foundations' });
  const ci = makeInstance(db, ct, { hoursFromNow: 2 });
  assignInstanceInstructor(db, ci, instA);
  db.prepare('INSERT INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)').run(uA, ci);

  const c1 = makeClient(db, { name: 'Clara Client', email: 'clara@test.hk' });
  book(db, c1, ci, { paidWith: 'comp' });
  const token = makeMagicToken(db, c1);

  // CSRF failure on /me/intake without _csrf
  const anon = request.agent(app);
  const meBad = await anon.post('/me/intake').type('form').send({ token, injuries_notes: 'No CSRF' });
  assert.equal(meBad.status, 403);

  // Client updates intake via /me
  const meCsrf = await csrfToken(anon, `/me?token=${encodeURIComponent(token)}`);
  const mePage = await anon.get(`/me?token=${encodeURIComponent(token)}`);
  assert.equal(mePage.status, 200);
  assert.match(mePage.text, /Health &amp; intake profile/);

  const mePost = await anon.post('/me/intake').type('form').send({
    _csrf: meCsrf,
    token,
    emergency_contact_name: 'Sam Contact',
    emergency_contact_phone: '+85291112222',
    experience_level: 'beginner',
    goals: 'Posture',
    injuries_notes: 'Lower back disc bulge',
    prenatal_postnatal: '1',
  });
  assert.equal(mePost.status, 302);

  const saved = getClientIntake(db, c1);
  assert.equal(saved.emergency_contact_name, 'Sam Contact');
  assert.equal(saved.injuries_notes, 'Lower back disc bulge');
  assert.equal(saved.prenatal_postnatal, 1);

  // Instructor roster shows Injury and Prenatal badges without leaking email or emergency contact.
  const instrAgent = request.agent(app);
  await login(instrAgent, 'alice@test.test', 'password123');
  const instrRoster = await instrAgent.get(`/instructor/classes/${ci}/roster`);
  assert.equal(instrRoster.status, 200);
  assert.match(instrRoster.text, /alert-pill-danger/);
  assert.match(instrRoster.text, /Injury/);
  assert.match(instrRoster.text, /Lower back disc bulge/);
  assert.match(instrRoster.text, /alert-pill-prenatal/);
  assert.match(instrRoster.text, /Prenatal/);
  assert.doesNotMatch(instrRoster.text, /clara@test\.hk/);
  assert.doesNotMatch(instrRoster.text, /Sam Contact/);

  // Admin client profile, admin roster, and kiosk show intake & safety badges.
  const adminAgent = request.agent(app);
  const { _csrf: adminCsrf } = await login(adminAgent, 'owner@test.test', 'password123');

  const clientPage = await adminAgent.get(`/admin/clients/${c1}`);
  assert.equal(clientPage.status, 200);
  assert.match(clientPage.text, /id="client-intake"/);
  assert.match(clientPage.text, /Sam Contact/);
  assert.match(clientPage.text, /Lower back disc bulge/);

  const adminIntakeBad = await request(app).post(`/admin/clients/${c1}/intake`).type('form').send({ goals: 'Bad' });
  assert.equal(adminIntakeBad.status, 403);

  const adminIntakeOk = await adminAgent.post(`/admin/clients/${c1}/intake`).type('form').send({
    _csrf: adminCsrf,
    emergency_contact_name: 'Updated Contact',
    emergency_contact_phone: '+85293334444',
    experience_level: 'intermediate',
    goals: 'Core & back care',
    injuries_notes: 'Mild knee soreness',
    prenatal_postnatal: '1',
  });
  assert.equal(adminIntakeOk.status, 302);
  assert.equal(getClientIntake(db, c1).emergency_contact_name, 'Updated Contact');

  const adminRoster = await adminAgent.get(`/admin/instances/${ci}`);
  assert.equal(adminRoster.status, 200);
  assert.match(adminRoster.text, /alert-pill-danger/);
  assert.match(adminRoster.text, /Mild knee soreness/);
  assert.match(adminRoster.text, /alert-pill-prenatal/);

  const kiosk = await adminAgent.get(`/admin/kiosk/${ci}`);
  assert.equal(kiosk.status, 200);
  assert.match(kiosk.text, /alert-pill-danger/);
  assert.match(kiosk.text, /Mild knee soreness/);
  assert.match(kiosk.text, /alert-pill-prenatal/);
});
