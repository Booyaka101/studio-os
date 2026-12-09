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
import { createUser } from '../src/services/auth.js';
import { buildBookingIcs } from '../src/lib/ics.js';
import {
  sanitizeBrandColor,
  sanitizeHttpUrl,
  escapeHtml,
  renderBrandedEmailHtml,
} from '../src/lib/branding.js';
import { testDb, makeClassType, makeInstance, csrfToken } from './helpers.js';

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

test('branding defaults and sanitization helpers reject XSS payloads', () => {
  const db = openDb(':memory:');
  assert.equal(getSetting(db, 'brand_color'), '#4f7cac');
  assert.equal(getSetting(db, 'studio_tagline'), '');
  assert.equal(getSetting(db, 'studio_address'), '');
  assert.equal(getSetting(db, 'studio_website'), '');
  assert.equal(getSetting(db, 'logo_url'), '');

  assert.equal(sanitizeBrandColor('#2A9D8F'), '#2a9d8f');
  assert.equal(sanitizeBrandColor('#fff'), '#4f7cac');
  assert.equal(sanitizeBrandColor('red'), '#4f7cac');
  assert.equal(sanitizeBrandColor('#123456;}</style><script>alert(1)</script>'), '#4f7cac');
  assert.equal(sanitizeBrandColor('javascript:alert(1)', '#112233'), '#112233');

  assert.equal(sanitizeHttpUrl(''), '');
  assert.equal(sanitizeHttpUrl('   '), '');
  assert.equal(sanitizeHttpUrl('https://lotus.hk/logo.png'), 'https://lotus.hk/logo.png');
  assert.equal(sanitizeHttpUrl('http://localhost:3000/img.svg'), 'http://localhost:3000/img.svg');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(sanitizeHttpUrl('vbscript:msgbox(1)'), '');
  assert.equal(sanitizeHttpUrl('/relative/path'), '');
  assert.equal(sanitizeHttpUrl('not a url'), '');

  assert.equal(escapeHtml('<script>"\'&'), '&lt;script&gt;&quot;&#39;&amp;');

  const html = renderBrandedEmailHtml({
    studio: 'Lotus <Studio>',
    brandColor: 'javascript:alert(1)',
    tagline: 'Breath & Movement',
    address: '88 Central St',
    subject: 'Booked',
    text: 'First line\nSecond line\n\nSecond paragraph',
    ctaUrl: 'https://lotus.hk/me?token=abc',
    ctaLabel: 'Manage <Booking>',
  });
  assert.match(html, /#4f7cac/);
  assert.match(html, /Lotus &lt;Studio&gt;/);
  assert.match(html, /Breath &amp; Movement/);
  assert.match(html, /88 Central St/);
  assert.match(html, /First line<br>Second line/);
  assert.match(html, /href="https:\/\/lotus\.hk\/me\?token=abc"/);
  assert.match(html, /Manage &lt;Booking&gt;/);

  const unsafeCtaHtml = renderBrandedEmailHtml({
    studio: 'Lotus',
    text: 'Hello',
    ctaUrl: 'javascript:alert(1)',
    ctaLabel: 'Click',
  });
  assert.doesNotMatch(unsafeCtaHtml, /javascript:/);
  assert.doesNotMatch(unsafeCtaHtml, /<a\b/);
});

test('dynamic /manifest.json and public views reflect branding and block XSS', async () => {
  const db = testDb({
    studio_name: 'Harbour Pilates',
    brand_color: '#2b7a78',
    studio_tagline: 'Core & calm',
    studio_address: '10 Wyndham St',
    studio_website: 'https://harbourpilates.hk/home',
    logo_url: 'https://harbourpilates.hk/logo.png',
  });
  const app = createApp({ db, env: {} });

  const manifestRes = await request(app).get('/manifest.json');
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers['content-type'], /application\/json/);
  assert.equal(manifestRes.body.name, 'Harbour Pilates');
  assert.equal(manifestRes.body.short_name, 'Harbour Pilates');
  assert.equal(manifestRes.body.theme_color, '#2b7a78');
  assert.equal(manifestRes.body.background_color, '#ffffff');
  assert.equal(manifestRes.body.display, 'standalone');
  assert.equal(manifestRes.body.start_url, '/');
  assert.equal(manifestRes.body.icons[0].src, '/js/icon.svg');

  const homeRes = await request(app).get('/');
  assert.equal(homeRes.status, 200);
  assert.match(homeRes.text, /<meta name="theme-color" content="#2b7a78">/);
  assert.match(homeRes.text, /--brand-color:\s*#2b7a78/);
  assert.match(homeRes.text, /<img src="https:\/\/harbourpilates\.hk\/logo\.png" alt="" class="studio-logo">/);
  assert.match(homeRes.text, /Core &amp; calm/);
  assert.match(homeRes.text, /10 Wyndham St/);
  assert.match(homeRes.text, /href="https:\/\/harbourpilates\.hk\/home"/);

  // Tamper DB values directly with XSS payloads; output must sanitize/escape them.
  setSetting(db, 'brand_color', 'red;background:url(javascript:alert(1))');
  setSetting(db, 'logo_url', 'javascript:alert(1)');
  setSetting(db, 'studio_website', 'data:text/html,<script>alert(1)</script>');
  setSetting(db, 'studio_tagline', '<script>alert("xss")</script>');

  const tamperedManifest = await request(app).get('/manifest.json');
  assert.equal(tamperedManifest.body.theme_color, '#4f7cac');

  const tamperedHome = await request(app).get('/');
  assert.equal(tamperedHome.status, 200);
  assert.match(tamperedHome.text, /<meta name="theme-color" content="#4f7cac">/);
  assert.doesNotMatch(tamperedHome.text, /class="studio-logo"/);
  assert.doesNotMatch(tamperedHome.text, /javascript:alert/);
  assert.doesNotMatch(tamperedHome.text, /data:text\/html/);
  assert.doesNotMatch(tamperedHome.text, /<script>alert/);
  assert.match(tamperedHome.text, /&lt;script&gt;alert\(&#34;xss&#34;\)&lt;\/script&gt;/);
});

test('/embed/schedule and /embed/buy serve chromeless iframe-friendly views with _top targets', async () => {
  const db = testDb({ brand_color: '#8b5cf6' });
  const i1 = db.prepare("INSERT INTO instructors (name, bio) VALUES ('Mei', '')").run().lastInsertRowid;
  const i2 = db.prepare("INSERT INTO instructors (name, bio) VALUES ('Ken', '')").run().lastInsertRowid;
  const t1 = makeClassType(db, { name: 'Reformer Flow', capacity: 6 });
  const t2 = makeClassType(db, { name: 'Mat Pilates', capacity: 8 });
  const inst1 = db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, ?, 50, 6, 'scheduled')"
  ).run(t1, i1, new Date(Date.now() + 24 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z')).lastInsertRowid;
  db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status) VALUES (?, ?, ?, 50, 8, 'scheduled')"
  ).run(t2, i2, new Date(Date.now() + 48 * 3600000).toISOString().replace(/\.\d{3}Z$/, 'Z'));

  db.prepare(
    'INSERT INTO pack_products (name, credits, price_cents, validity_days) VALUES (?, ?, ?, ?)'
  ).run('5-Class Pack', 5, 100000, 60);
  db.prepare(
    'INSERT INTO membership_plans (name, price_cents, unlimited, credits_per_month) VALUES (?, ?, ?, ?)'
  ).run('Monthly Unlimited', 220000, 1, null);

  const app = createApp({ db, env: {} });

  const schedRes = await request(app).get('/embed/schedule');
  assert.equal(schedRes.status, 200);
  assert.equal(schedRes.headers['content-security-policy'], 'frame-ancestors *');
  assert.equal(schedRes.headers['x-frame-options'], undefined);
  assert.doesNotMatch(schedRes.text, /class="container site-nav"/);
  assert.match(schedRes.text, /--brand-color:\s*#8b5cf6/);
  assert.match(schedRes.text, /Reformer Flow/);
  assert.match(schedRes.text, /Mat Pilates/);
  assert.match(schedRes.text, new RegExp(`href="/class/${inst1}" target="_top"`));

  const filteredRes = await request(app).get(`/embed/schedule?type=${t1}`);
  assert.equal(filteredRes.status, 200);
  assert.match(filteredRes.text, /target="_top">Reformer Flow<\/a>/);
  assert.doesNotMatch(filteredRes.text, /target="_top">Mat Pilates<\/a>/);

  const buyRes = await request(app).get('/embed/buy');
  assert.equal(buyRes.status, 200);
  assert.equal(buyRes.headers['content-security-policy'], 'frame-ancestors *');
  assert.equal(buyRes.headers['x-frame-options'], undefined);
  assert.doesNotMatch(buyRes.text, /class="container site-nav"/);
  assert.match(buyRes.text, /5-Class Pack/);
  assert.match(buyRes.text, /Monthly Unlimited/);
  assert.match(buyRes.text, /<form method="post" action="\/buy\/pack\/\d+" target="_top"><input type="hidden" name="_csrf"/);
  assert.match(buyRes.text, /<form method="post" action="\/buy\/membership\/\d+" target="_top"><input type="hidden" name="_csrf"/);
});

test('mailer emits multipart/alternative and nested multipart/mixed with ICS, and delivers HTML over SMTP', async (t) => {
  const outbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-brand-outbox-'));
  const offlineMailer = createMailer({ env: {}, outboxDir: outbox });

  const ics = buildBookingIcs({
    booking: { id: 10, created_at: '2026-06-01T00:00:00Z' },
    instance: { id: 20, starts_at: '2026-06-05T09:00:00Z', duration_min: 60, class_name: 'Sunrise Flow' },
    client: { id: 30, name: 'Maya', email: 'maya@test.hk' },
    studio: 'Test Studio',
    baseUrl: 'http://localhost:3000',
    method: 'REQUEST',
  });

  // 1. HTML + text without ICS -> multipart/alternative
  assert.equal(await offlineMailer.send({
    to: 'maya@test.hk',
    subject: 'Your link',
    text: 'Plain body',
    html: '<p>Branded body</p>',
  }), true);

  // 2. HTML + text + ICS -> multipart/mixed wrapping multipart/alternative + text/calendar
  assert.equal(await offlineMailer.send({
    to: 'maya@test.hk',
    subject: 'Booked: Sunrise Flow',
    text: 'Plain booking',
    html: '<p>Branded booking</p>',
    ics,
  }), true);

  const files = fs.readdirSync(outbox).sort();
  assert.equal(files.length, 2);

  const emlAlt = fs.readFileSync(path.join(outbox, files[0]), 'utf8');
  assert.match(emlAlt, /Content-Type: multipart\/alternative; boundary="/);
  assert.match(emlAlt, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(emlAlt, /Content-Type: text\/html; charset=utf-8/);
  assert.match(emlAlt, /<p>Branded body<\/p>/);
  assert.doesNotMatch(emlAlt, /text\/calendar/);

  const emlMixed = fs.readFileSync(path.join(outbox, files[1]), 'utf8');
  assert.match(emlMixed, /Content-Type: multipart\/mixed; boundary="/);
  assert.match(emlMixed, /Content-Type: multipart\/alternative; boundary="/);
  assert.match(emlMixed, /Content-Type: text\/plain; charset=utf-8/);
  assert.match(emlMixed, /Content-Type: text\/html; charset=utf-8/);
  assert.match(emlMixed, /<p>Branded booking<\/p>/);
  assert.match(emlMixed, /Content-Type: text\/calendar; method=REQUEST; charset=utf-8/);

  // 3. Real SMTP path delivers text, HTML, and calendar invite
  const { server, received } = smtpSink();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());

  const smtpMailer = createMailer({
    env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(server.address().port), SMTP_FROM: 'studio@test.hk' },
  });
  assert.equal(await smtpMailer.send({
    to: 'maya@test.hk',
    subject: 'Booked: Sunrise Flow',
    text: 'Plain booking',
    html: '<p>Branded HTML booking</p>',
    ics,
  }), true);
  const rawSmtp = await received;
  assert.match(rawSmtp, /text\/plain/i);
  assert.match(rawSmtp, /text\/html/i);
  assert.match(rawSmtp, /Branded HTML booking/);
  assert.match(rawSmtp, /text\/calendar/i);
  assert.match(rawSmtp, /BEGIN:VCALENDAR/);

  // 4. End-to-end booking sends branded HTML + text + ICS email to outbox
  const e2eOutbox = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-e2e-brand-'));
  const db = testDb({
    studio_name: 'Surya Studio',
    brand_color: '#d97706',
    studio_tagline: 'Warm community movement',
    studio_address: '45 Hollywood Rd',
  });
  const typeId = makeClassType(db, { name: 'Slow Flow', capacity: 5 });
  const instId = makeInstance(db, typeId, { hoursFromNow: 24 });
  const app = createApp({ db, mailer: createMailer({ env: {}, outboxDir: e2eOutbox }), env: {} });
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, `/class/${instId}`);
  const bookRes = await agent.post(`/class/${instId}/book`).type('form')
    .send({ name: 'Lena', email: 'lena@test.hk', waiver_agree: '1', _csrf });
  assert.equal(bookRes.status, 200);

  await new Promise((r) => setTimeout(r, 50));
  const e2eFiles = fs.readdirSync(e2eOutbox);
  assert.equal(e2eFiles.length, 1);
  const bookedEml = fs.readFileSync(path.join(e2eOutbox, e2eFiles[0]), 'utf8');
  assert.match(bookedEml, /Content-Type: text\/html; charset=utf-8/);
  assert.match(bookedEml, /#d97706/);
  assert.match(bookedEml, /Warm community movement/);
  assert.match(bookedEml, /45 Hollywood Rd/);
  assert.match(bookedEml, /Manage booking/);
  assert.match(bookedEml, /Content-Type: text\/calendar; method=REQUEST/);
});

test('admin settings round-trip saves branding, surfaces embed snippets, and rejects invalid color/URLs', async () => {
  const db = testDb();
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  const app = createApp({ db, env: { BASE_URL: 'https://book.example.hk' } });
  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  await agent.post('/admin/login').type('form').send({ email: 'owner@test.hk', password: 'password123', _csrf });

  const page = await agent.get('/admin/settings');
  assert.equal(page.status, 200);
  assert.match(page.text, /name="brand_color"/);
  assert.match(page.text, /name="studio_tagline"/);
  assert.match(page.text, /name="studio_address"/);
  assert.match(page.text, /name="studio_website"/);
  assert.match(page.text, /name="logo_url"/);
  assert.match(page.text, /https:\/\/book\.example\.hk\/embed\/schedule/);
  assert.match(page.text, /https:\/\/book\.example\.hk\/embed\/buy/);

  _csrf = page.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const saveRes = await agent.post('/admin/settings').type('form').send({
    _csrf,
    studio_name: 'Studio Lotus',
    timezone: 'Asia/Hong_Kong',
    currency: 'HKD',
    cancellation_window_hours: '12',
    late_cancel_policy: 'forfeit',
    reminder_hours_before: '24',
    pass_expiry_notice_days: '7',
    waiver_markdown: 'Waiver text',
    brand_color: '#1D4ED8',
    studio_tagline: 'Breathe daily',
    studio_address: '99 Pottinger St',
    studio_website: 'https://studiolotus.hk/about',
    logo_url: 'https://studiolotus.hk/logo.svg',
  });
  assert.equal(saveRes.status, 302);
  assert.equal(getSetting(db, 'brand_color'), '#1d4ed8');
  assert.equal(getSetting(db, 'studio_tagline'), 'Breathe daily');
  assert.equal(getSetting(db, 'studio_address'), '99 Pottinger St');
  assert.equal(getSetting(db, 'studio_website'), 'https://studiolotus.hk/about');
  assert.equal(getSetting(db, 'logo_url'), 'https://studiolotus.hk/logo.svg');

  // Invalid values must be rejected and preserve previous valid settings.
  const pageAfter = await agent.get('/admin/settings');
  _csrf = pageAfter.text.match(/name="_csrf" value="([^"]+)"/)[1];
  const badRes = await agent.post('/admin/settings').type('form').send({
    _csrf,
    studio_name: 'Studio Lotus',
    brand_color: 'not-a-color',
    studio_website: 'javascript:alert(1)',
    logo_url: 'data:text/html,xss',
  });
  assert.equal(badRes.status, 302);
  assert.equal(getSetting(db, 'brand_color'), '#1d4ed8');
  assert.equal(getSetting(db, 'studio_website'), 'https://studiolotus.hk/about');
  assert.equal(getSetting(db, 'logo_url'), 'https://studiolotus.hk/logo.svg');
});
