import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createUser } from '../src/services/auth.js';
import { testDb, csrfToken, makeClassType, makeInstance } from './helpers.js';

function bootApp(demoMode) {
  const db = testDb({ studio_name: 'Harbour Movement Studio' });
  createUser(db, { email: 'owner@example.com', password: 'studio-demo', name: 'Demo Owner', role: 'owner' });
  const ctId = makeClassType(db, { name: 'Mat Pilates', capacity: 6 });
  const instId = makeInstance(db, ctId, { hoursFromNow: 24 });
  const app = createApp({
    db,
    env: demoMode ? { DEMO_MODE: '1' } : {},
  });
  return { db, app, instId };
}

test('DEMO_MODE=1 shows demo banner, login hints, and blocks lockout mutations cleanly', async () => {
  const { db, app, instId } = bootApp(true);
  try {
    const agent = request.agent(app);

    const home = await agent.get('/').expect(200);
    assert.match(home.text, /class="demo-banner"/);
    assert.match(home.text, /owner@example\.com/);

    const loginRes = await agent.get('/admin/login').expect(200);
    assert.match(loginRes.text, /class="demo-creds"/);
    assert.match(loginRes.text, /studio-demo/);

    // Log in as demo owner
    const loginCsrf = await csrfToken(agent, '/admin/login');
    await agent.post('/admin/login')
      .type('form')
      .send({ _csrf: loginCsrf, email: 'owner@example.com', password: 'studio-demo' })
      .expect(302);

    const adminHome = await agent.get('/admin').expect(200);
    assert.match(adminHome.text, /Dashboard/);

    // /admin/backup blocked with flash + redirect to /admin/settings
    const backupRes = await agent.get('/admin/backup').expect(302);
    assert.equal(backupRes.headers.location, '/admin/settings');
    const settingsRes = await agent.get('/admin/settings').expect(200);
    assert.match(settingsRes.text, /disabled in live demo mode/i);

    // POST /admin/staff blocked without adding user
    const staffCsrf = await csrfToken(agent, '/admin/settings');
    const addStaffRes = await agent.post('/admin/staff')
      .type('form')
      .send({ _csrf: staffCsrf, email: 'attacker@example.com', password: 'password123', name: 'Attacker' })
      .expect(302);
    assert.equal(addStaffRes.headers.location, '/admin/settings');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM users WHERE email = 'attacker@example.com'").get().c, 0);

    // POST /staff/security/setup blocked without enabling 2FA
    const secCsrf = await csrfToken(agent, '/staff/security');
    const secRes = await agent.post('/staff/security/setup')
      .type('form')
      .send({ _csrf: secCsrf })
      .expect(302);
    assert.equal(secRes.headers.location, '/staff/security');

    // Normal class booking flow still works in demo mode
    const bookCsrf = await csrfToken(agent, `/class/${instId}`);
    const bookRes = await agent.post(`/class/${instId}/book`)
      .type('form')
      .send({ _csrf: bookCsrf, name: 'Demo Client', email: 'client@example.com', waiver_agree: '1' })
      .expect(200);
    assert.match(bookRes.text, /You&#39;re booked|booked/i);
  } finally {
    db.close();
  }
});

test('Default mode (DEMO_MODE unset) hides demo banners and allows owner backup', async () => {
  const { db, app } = bootApp(false);
  try {
    const agent = request.agent(app);

    const home = await agent.get('/').expect(200);
    assert.doesNotMatch(home.text, /class="demo-banner"/);

    const loginRes = await agent.get('/admin/login').expect(200);
    assert.doesNotMatch(loginRes.text, /class="demo-creds"/);

    const loginCsrf = await csrfToken(agent, '/admin/login');
    await agent.post('/admin/login')
      .type('form')
      .send({ _csrf: loginCsrf, email: 'owner@example.com', password: 'studio-demo' })
      .expect(302);

    const backupRes = await agent.get('/admin/backup').expect(200);
    assert.match(backupRes.headers['content-disposition'] || '', /attachment; filename="?studio-backup-/);
  } finally {
    db.close();
  }
});
