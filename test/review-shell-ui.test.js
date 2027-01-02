// Security, rate-limit, CSV, Markdown XSS, service worker, CSS, and EJS view regression tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import ejs from 'ejs';
import { marked } from 'marked';
import { createApp } from '../src/app.js';
import { createUser } from '../src/services/auth.js';
import { createMailer } from '../src/services/mailer.js';
import { csvCell, toCsv } from '../src/lib/csv.js';
import { renderSafeMarkdown, sanitizeBrandColor, sanitizeHttpUrl, escapeHtml, buildBrandedEmailHtml, withBrandedHtml } from '../src/lib/branding.js';
import { clientIp } from '../src/lib/ratelimit.js';
import { testDb, csrfToken } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VIEWS_DIR = path.join(ROOT, 'views');

function listEjsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listEjsFiles(full) : entry.name.endsWith('.ejs') ? [full] : [];
  });
}

test('csv.js: csvCell neutralizes spreadsheet formula triggers and quotes RFC-4180 cells', () => {
  assert.equal(csvCell('=cmd|"/C calc"!A0'), '"\'=cmd|""/C calc""!A0"');
  assert.equal(csvCell('+1+1'), '"\'+1+1"');
  assert.equal(csvCell('-2+3'), '"\'-2+3"');
  assert.equal(csvCell('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');
  assert.equal(csvCell('\t=1+1'), '"\'\t=1+1"');
  assert.equal(csvCell('\r=1+1'), '"\'\r=1+1"');
  assert.equal(csvCell('  \uFEFF=1+1'), '"\'  \uFEFF=1+1"');
  assert.equal(csvCell('Jane "Ace", Chan'), '"Jane ""Ace"", Chan"');
  assert.equal(csvCell(null), '""');

  const csv = toCsv(['name', 'note'], [
    { name: '=EVIL()', note: 'normal, "quoted"' },
    ['Alice', '+42'],
  ]);
  assert.equal(
    csv,
    '"name","note"\r\n"\'=EVIL()","normal, ""quoted"""\r\n"Alice","\'+42"'
  );
  assert.equal(toCsv([], []), '');
});

test('branding.js: renderSafeMarkdown blocks raw HTML, event handlers, and dangerous URLs', () => {
  const payload = [
    '# Waiver',
    '',
    '> Please read carefully',
    '',
    '<script>alert(1)</script>',
    '',
    'Nested <scr<script>ipt>alert(1)</scr</script>ipt>',
    '',
    '<svg onload=alert(1)>',
    '',
    '<img src=x onerror=alert(1)>',
    '',
    '[click js](javascript:alert(1))',
    '[click mixed](JaVaScRiPt:alert(1))',
    '[click entity](&#106;avascript:alert(1))',
    '[click data](data:text/html,<script>alert(1)</script>)',
    '[click vbs](vbscript:msgbox(1))',
    '![bad img](javascript:alert(1))',
    '[safe](https://example.com/terms)',
    '[portal](/me?token=abc)',
  ].join('\n');

  for (const out of [renderSafeMarkdown(payload), renderSafeMarkdown(payload, marked.parse)]) {
    assert.doesNotMatch(out, /<script\b/i);
    assert.doesNotMatch(out, /<svg\b/i);
    assert.doesNotMatch(out, /<[a-z][^>]*\bon[a-z]+\s*=/i);
    assert.match(out, /&lt;script&gt;/i);
    assert.match(out, /&lt;img\b/i);
    assert.doesNotMatch(out, /javascript:/i);
    assert.doesNotMatch(out, /vbscript:/i);
    assert.doesNotMatch(out, /href="data:/i);
    assert.match(out, /<h1>Waiver<\/h1>/);
    assert.match(out, /<blockquote>/);
    assert.match(out, /href="https:\/\/example\.com\/terms"/);
    assert.match(out, /href="\/me\?token=abc"/);
    assert.match(out, /href="#"/);
  }

  // Existing exports remain intact
  assert.equal(sanitizeBrandColor('#AABBCC'), '#aabbcc');
  assert.equal(sanitizeHttpUrl('javascript:alert(1)'), '');
  assert.equal(escapeHtml('<b>'), '&lt;b&gt;');
  assert.equal(typeof buildBrandedEmailHtml, 'function');
  assert.equal(typeof withBrandedHtml, 'function');
});

test('ratelimit.js: clientIp trusts req.ip when TRUST_PROXY=1 instead of leftmost X-Forwarded-For', () => {
  const spoofReq = {
    ip: '203.0.113.50',
    get: () => '198.51.100.1, 203.0.113.50',
    socket: { remoteAddress: '10.0.0.2' },
  };
  assert.equal(clientIp(spoofReq, { TRUST_PROXY: '1' }), '203.0.113.50');
  assert.equal(clientIp(spoofReq, {}), '10.0.0.2');
});

test('logged-in staff hitting a route rate limiter renders 429 cleanly without csrfToken ReferenceError', async () => {
  const db = testDb();
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  const mailer = createMailer({ env: {} });
  const app = createApp({ db, mailer, env: {}, now: () => 1000 * 60 * 15 });
  const agent = request.agent(app);

  // Sign in as owner so res.locals.user is populated when rate-limit error renders head.ejs
  const loginCsrf = await csrfToken(agent, '/admin/login');
  const loginRes = await agent.post('/admin/login').type('form').send({
    email: 'owner@test.test',
    password: 'password123',
    _csrf: loginCsrf,
  });
  assert.equal(loginRes.status, 302);

  // Exhaust /staff/security/cancel rate limit (max: 10)
  const secCsrf = await csrfToken(agent, '/staff/security');
  for (let i = 0; i < 10; i++) {
    const r = await agent.post('/staff/security/cancel').type('form').send({ _csrf: secCsrf });
    assert.notEqual(r.status, 500);
  }
  const blocked = await agent.post('/staff/security/cancel').type('form').send({ _csrf: secCsrf });
  assert.equal(blocked.status, 429);
  assert.match(blocked.text, /Too many security attempts/);
  assert.match(blocked.text, /action="\/admin\/logout"/);
  assert.doesNotMatch(blocked.text, /csrfToken is not defined/);
});

test('app.js: baseUrl validates Host header against injection and warns in production when BASE_URL unset', () => {
  const db = testDb();
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let app;
  try {
    app = createApp({ db, env: { NODE_ENV: 'production' } });
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warnings.some((w) => w.includes('BASE_URL')), 'expected production BASE_URL warning');

  const { baseUrl } = app.locals.services;
  assert.equal(
    baseUrl({ protocol: 'https', get: () => 'studio.example.com:8443' }),
    'https://studio.example.com:8443'
  );
  assert.equal(
    baseUrl({ protocol: 'http', get: () => 'evil.com/phish' }),
    'http://localhost'
  );
  assert.equal(
    baseUrl({ protocol: 'http', get: () => 'good.example@evil.com' }),
    'http://localhost'
  );
});

test('admin settings view gates backup download on owner role only', async () => {
  const db = testDb();
  createUser(db, { email: 'owner@test.test', password: 'password123', role: 'owner' });
  createUser(db, { email: 'staff@test.test', password: 'password123', role: 'staff' });
  const app = createApp({ db, env: {} });

  const staffAgent = request.agent(app);
  const staffCsrf = await csrfToken(staffAgent, '/admin/login');
  await staffAgent.post('/admin/login').type('form').send({
    email: 'staff@test.test', password: 'password123', _csrf: staffCsrf,
  });
  const staffSettings = await staffAgent.get('/admin/settings');
  assert.equal(staffSettings.status, 200);
  assert.doesNotMatch(staffSettings.text, /\/admin\/backup/);

  const ownerAgent = request.agent(app);
  const ownerCsrf = await csrfToken(ownerAgent, '/admin/login');
  await ownerAgent.post('/admin/login').type('form').send({
    email: 'owner@test.test', password: 'password123', _csrf: ownerCsrf,
  });
  const ownerSettings = await ownerAgent.get('/admin/settings');
  assert.equal(ownerSettings.status, 200);
  assert.match(ownerSettings.text, /\/admin\/backup/);
});

test('public/js/sw.js bumps cache to v3, caches theme.js, excludes manifest.json from STATIC, guards origin, and uses SWR for css/js', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'public', 'js', 'sw.js'), 'utf8');
  assert.match(sw, /const CACHE = 'studio-os-v3';/);
  const staticLine = sw.match(/const STATIC = \[[^\]]*\];/);
  assert.ok(staticLine, 'STATIC array defined');
  assert.match(staticLine[0], /\/js\/theme\.js/);
  assert.doesNotMatch(staticLine[0], /\/manifest\.json/);
  assert.match(sw, /url\.origin !== self\.location\.origin/);
  for (const prefix of ['/admin', '/me', '/setup', '/staff', '/instructor', '/webhooks', '/manifest.json']) {
    assert.ok(sw.includes(`'${prefix}'`), `sw.js bypasses ${prefix}`);
  }
  assert.match(sw, /\/css\//);
  assert.match(sw, /\/js\//);
  assert.match(sw, /cache\.put\(event\.request/);
});

test('public/css/custom.css includes required layout, contrast, dot, and dropdown fixes', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'custom.css'), 'utf8');
  assert.match(css, /\.dot\s*\{[^}]*border-radius:\s*999px/);
  assert.match(css, /\.pos-tile\s*\{[^}]*color:\s*var\(--studio-ink\)/);
  assert.match(css, /\.pos-tile small\s*\{[^}]*color:\s*var\(--studio-muted\)/);
  assert.match(css, /\.pricing-grid\s*\{[^}]*minmax\(min\(22rem,\s*100%\),\s*1fr\)/);
  assert.match(css, /\.spot-grid\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(css, /\.admin-nav:has\(details\.nav-dropdown\[open\]\)\s*\{\s*z-index:\s*50;/);
  assert.match(css, /li:last-child\s+ul\.nav-dropdown-menu\s*\{\s*left:\s*auto;\s*right:\s*0;/);
  assert.match(css, /\.right\s+\.capacity-bar\s*\{\s*margin-left:\s*auto;/);
});

test('every .ejs view compiles cleanly, has zero em dashes, and preserves immediate _csrf + security/layout fixes', () => {
  const csrfInput = '<input type="hidden" name="_csrf" value="<%= csrfToken %>">';
  const formOpenRe = /<form\b(?:<%[\s\S]*?%>|[^>])*>/g;

  for (const file of listEjsFiles(VIEWS_DIR)) {
    const rel = path.relative(VIEWS_DIR, file);
    const src = fs.readFileSync(file, 'utf8');

    // Compile template syntax cleanly (with filename so relative includes resolve)
    assert.doesNotThrow(() => ejs.compile(src, { filename: file }), `EJS compile failed: ${rel}`);
    assert.ok(!src.includes('\u2014'), `Em dash found in ${rel}`);

    for (const m of src.matchAll(formOpenRe)) {
      if (!/method\s*=\s*"post"/i.test(m[0])) continue;
      const after = src.slice(m.index + m[0].length);
      assert.ok(after.startsWith(csrfInput), `Missing immediate _csrf in ${rel}`);
    }
  }

  const foot = fs.readFileSync(path.join(VIEWS_DIR, 'partials', 'foot.ejs'), 'utf8');
  assert.match(foot, /rel="noopener noreferrer"/);

  const clientView = fs.readFileSync(path.join(VIEWS_DIR, 'admin', 'client.ejs'), 'utf8');
  assert.match(clientView, /<ul class="timeline-list">/);
  assert.doesNotMatch(clientView, /<p class="slim-row">(?:(?!<\/p>)[\s\S])*<form\b/);
  assert.match(clientView, /<div class="slim-row"><%= m\.plan_name/);
  assert.match(clientView, /<div class="slim-row"><%= fmtDt\(p\.created_at\)/);

  const posView = fs.readFileSync(path.join(VIEWS_DIR, 'admin', 'pos.ejs'), 'utf8');
  assert.doesNotMatch(posView, /class="outline pos-tile"/);

  const apptResult = fs.readFileSync(path.join(VIEWS_DIR, 'public', 'appointment_result.ejs'), 'utf8');
  assert.match(apptResult, /typeof icsUrl !== 'undefined' && icsUrl/);
});
