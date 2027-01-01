import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { openDb, setSetting } from '../src/db/index.js';
import { createUser } from '../src/services/auth.js';
import { createGiftCard } from '../src/services/giftcards.js';
import { createProduct, recordRetailSale } from '../src/services/pos.js';
import {
  SCHEME_HMAC_SHA256,
  SCHEME_ED25519_DSSE,
  SCHEME_HASH_CHAIN,
  recordInvoiceLedgerEntry,
  verifyInvoiceLedger,
  verifyInvoiceLedgerPacket,
} from '../src/services/commerce.js';
import { parseReconcileInput } from '../src/routes/admin_ledger.js';
import { testDb, makeClient, csrfToken } from './helpers.js';

function makeLedgerApp({ env = {}, now } = {}) {
  const db = testDb();
  createUser(db, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  createUser(db, { email: 'staff@test.hk', password: 'password123', role: 'staff' });
  createUser(db, { email: 'coach@test.hk', password: 'password123', role: 'instructor' });
  const app = createApp({ db, env, now });
  return { db, app };
}

async function loginAs(app, email, password = 'password123') {
  const agent = request.agent(app);
  const _csrf = await csrfToken(agent, '/admin/login');
  const res = await agent.post('/admin/login').type('form').send({ _csrf, email, password });
  assert.equal(res.status, 302);
  return agent;
}

test('migration 021 upgrades populated v20 DB cleanly with FKs intact and allows bank_transfer', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v20-v21-'));
  const tmpFile = path.join(tmpDir, 'studio.db');
  try {
    const raw = new Database(tmpFile);
    raw.pragma('foreign_keys = ON');
    raw.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    const dbDir = path.join(process.cwd(), 'src', 'db');
    const files = [
      [1, 'schema.sql'], [2, '002-instructor-role.sql'], [3, '003-stripe-invoices.sql'],
      [4, '004-payment-booking.sql'], [5, '005-staff-totp.sql'], [6, '006-calendar-reminders.sql'],
      [7, '007-spot-layouts.sql'], [8, '008-promos-intro.sql'], [9, '009-instructor-pay.sql'],
      [10, '010-locations.sql'], [11, '011-workshops.sql'], [12, '012-gift-cards.sql'],
      [13, '013-sms-reminders.sql'], [14, '014-fees-portal.sql'], [15, '015-growth-crm.sql'],
      [16, '016-appointments.sql'], [17, '017-retail-pos.sql'], [18, '018-campaigns.sql'],
      [19, '019-sub-intake.sql'], [20, '020-invoice-ledger.sql'],
    ];
    for (const [ver, file] of files) {
      raw.exec(fs.readFileSync(path.join(dbDir, file), 'utf8'));
      raw.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(ver, '2026-12-20T00:00:00Z');
    }
    const clientId = raw.prepare("INSERT INTO clients (name, email, source) VALUES ('Ava', 'ava@test.hk', 'manual')").run().lastInsertRowid;
    const payId = raw.prepare(
      "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 20000, 'HKD', 'cash', 'INIT', 'drop_in', 'paid')"
    ).run(clientId).lastInsertRowid;
    raw.prepare(
      `INSERT INTO invoice_ledger
       (invoice_no, payment_id, client_id, method, amount_cents, currency, reference, description, status, issued_by, issued_at, prev_chain_sha256, entry_sha256, chain_sha256, attestation_scheme)
       VALUES ('INV-2026-000001', ?, ?, 'cash', 20000, 'HKD', 'INIT', 'Existing', 'settled', 'owner@test.hk', '2026-12-20T00:00:00Z', ?, ?, ?, 'hash-chain-only')`
    ).run(payId, clientId, '0'.repeat(64), 'a'.repeat(64), 'b'.repeat(64));
    const prodId = raw.prepare("INSERT INTO retail_products (sku, name, price_cents, stock_qty) VALUES ('MAT', 'Mat', 50000, 5)").run().lastInsertRowid;
    const saleId = raw.prepare("INSERT INTO retail_sales (client_id, total_cents, method) VALUES (?, 50000, 'cash')").run(clientId).lastInsertRowid;
    raw.prepare("INSERT INTO retail_sale_items (sale_id, product_id, product_name, qty, unit_price_cents, line_total_cents) VALUES (?, ?, 'Mat', 1, 50000, 50000)").run(saleId, prodId);
    raw.close();

    const migrated = openDb(tmpFile);
    try {
      assert.equal(migrated.prepare('SELECT MAX(version) v FROM schema_migrations').get().v, 21);
      assert.deepEqual(migrated.pragma('foreign_key_check'), []);
      assert.equal(migrated.pragma('foreign_keys', { simple: true }), 1);
      assert.equal(migrated.prepare('SELECT COUNT(*) c FROM invoice_ledger').get().c, 1);
      assert.equal(migrated.prepare('SELECT COUNT(*) c FROM retail_sale_items').get().c, 1);

      migrated.prepare(
        "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 15000, 'HKD', 'bank_transfer', 'BT-1', 'drop_in', 'paid')"
      ).run(clientId);
      migrated.prepare("INSERT INTO retail_sales (client_id, total_cents, method) VALUES (?, 15000, 'bank_transfer')").run(clientId);
      assert.throws(() => {
        migrated.prepare("INSERT INTO payments (client_id, amount_cents, currency, method, what) VALUES (?, 100, 'HKD', 'crypto', 'drop_in')").run(clientId);
      });
      assert.throws(() => {
        migrated.prepare("INSERT INTO retail_sales (total_cents, method) VALUES (100, 'crypto')").run();
      });
    } finally {
      migrated.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('offline payment flows and retail POS append to invoice_ledger atomically with fallback refs and skip comps', async () => {
  const fixedNow = () => Date.parse('2027-01-01T08:00:00Z');
  const { db, app } = makeLedgerApp({ now: fixedNow });
  const clientId = makeClient(db, { name: 'Ben Lee', email: 'ben@test.hk' });
  const planId = db.prepare(
    "INSERT INTO membership_plans (name, price_cents, unlimited) VALUES ('Unlimited', 120000, 1)"
  ).run().lastInsertRowid;
  const socks = createProduct(db, { sku: 'SOCK-BT', name: 'Grip Socks', priceCents: 20000, stockQty: 10 });
  const fullGc = createGiftCard(db, { initialCents: 20000 });
  const partGc = createGiftCard(db, { initialCents: 5000 });

  const owner = await loginAs(app, 'owner@test.hk');

  // Verify bank_transfer dropdown and Ledger nav link appear across admin views
  const clientPage = await owner.get(`/admin/clients/${clientId}`);
  assert.equal(clientPage.status, 200);
  assert.match(clientPage.text, /href="\/admin\/ledger"/);
  assert.match(clientPage.text, /value="bank_transfer"/);
  const pendingDashId = db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 15000, 'HKD', 'other', '', 'drop_in', 'pending')"
  ).run(clientId).lastInsertRowid;
  const dashPage = await owner.get('/admin');
  assert.match(dashPage.text, /value="bank_transfer"/);
  assert.match(dashPage.text, /name="reference"/);
  db.prepare('DELETE FROM payments WHERE id = ?').run(pendingDashId);
  const posPage = await owner.get('/admin/pos');
  assert.match(posPage.text, /value="bank_transfer"/);
  assert.match(posPage.text, /name="reference"/);

  let _csrf = await csrfToken(owner, `/admin/clients/${clientId}`);

  // Worked example: HKD 280 fps payment with explicit ref FPS-2027-0101 -> seq=1, 28000, hmac-sha256-v1
  const r1 = await owner.post(`/admin/clients/${clientId}/payments`).type('form').send({
    _csrf, amount: '280', what: 'drop_in', method: 'fps', reference: 'FPS-2027-0101',
  });
  assert.equal(r1.status, 302);
  const seq1 = db.prepare('SELECT * FROM invoice_ledger WHERE seq = 1').get();
  assert.equal(seq1.amount_cents, 28000);
  assert.equal(seq1.currency, 'HKD');
  assert.equal(seq1.method, 'fps');
  assert.equal(seq1.reference, 'FPS-2027-0101');
  assert.equal(seq1.attestation_scheme, SCHEME_HMAC_SHA256);
  assert.equal(seq1.status, 'settled');
  assert.equal(seq1.issued_by, 'owner@test.hk');

  // Zero-dollar comp & online stripe method skip invoice_ledger
  await owner.post(`/admin/clients/${clientId}/payments`).type('form').send({
    _csrf, amount: '0', what: 'drop_in', method: 'cash', reference: '',
  });
  await owner.post(`/admin/clients/${clientId}/payments`).type('form').send({
    _csrf, amount: '300', what: 'drop_in', method: 'stripe', reference: 'ch_123',
  });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM invoice_ledger').get().c, 1);

  // Manual pass with bank_transfer and blank reference -> PAY-<paymentId> fallback
  await owner.post(`/admin/clients/${clientId}/passes`).type('form').send({
    _csrf, name: '5-pack', credits: '5', price: '500', method: 'bank_transfer', record_payment: '1', reference: '',
  });
  const passPay = db.prepare("SELECT * FROM payments WHERE what = 'pack'").get();
  const passLedger = db.prepare('SELECT * FROM invoice_ledger WHERE payment_id = ?').get(passPay.id);
  assert.equal(passLedger.method, 'bank_transfer');
  assert.equal(passLedger.amount_cents, 50000);
  assert.equal(passLedger.reference, `PAY-${passPay.id}`);

  // Manual membership with bank_transfer and explicit ref
  await owner.post(`/admin/clients/${clientId}/memberships`).type('form').send({
    _csrf, plan_id: String(planId), method: 'bank_transfer', record_payment: '1', reference: 'BT-MEM-01',
  });
  const memPay = db.prepare("SELECT * FROM payments WHERE what = 'membership'").get();
  const memLedger = db.prepare('SELECT * FROM invoice_ledger WHERE payment_id = ?').get(memPay.id);
  assert.equal(memLedger.reference, 'BT-MEM-01');
  assert.equal(memLedger.amount_cents, 120000);

  // Settle pending payment via POST /admin/payments/:id/paid with bank_transfer and blank ref -> PAY-<id>
  const pendingId = db.prepare(
    "INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status) VALUES (?, 15000, 'HKD', 'other', '', 'drop_in', 'pending')"
  ).run(clientId).lastInsertRowid;
  await owner.post(`/admin/payments/${pendingId}/paid`).type('form').send({
    _csrf, method: 'bank_transfer', reference: '',
  });
  const settledLedger = db.prepare('SELECT * FROM invoice_ledger WHERE payment_id = ?').get(pendingId);
  assert.equal(settledLedger.method, 'bank_transfer');
  assert.equal(settledLedger.amount_cents, 15000);
  assert.equal(settledLedger.reference, `PAY-${pendingId}`);

  // POS retail sale: bank_transfer with blank ref -> POS-<saleId> fallback, payment_id = NULL
  _csrf = await csrfToken(owner, '/admin/pos');
  const posRes = await owner.post('/admin/pos/checkout').type('form').send({
    _csrf,
    cart_json: JSON.stringify([{ productId: socks.id, qty: 1 }]),
    client_id: String(clientId),
    method: 'bank_transfer',
    reference: '',
  });
  assert.equal(posRes.status, 302);
  const saleId = Number(posRes.headers.location.split('/').pop());
  const posLedger = db.prepare('SELECT * FROM invoice_ledger WHERE reference = ?').get(`POS-${saleId}`);
  assert.ok(posLedger);
  assert.equal(posLedger.payment_id, null);
  assert.equal(posLedger.amount_cents, 20000);

  // POS partial gift card (5000 on 20000 -> net 15000 in ledger)
  const partialSale = recordRetailSale(db, {
    items: [{ productId: socks.id, qty: 1 }],
    method: 'fps',
    giftCardCode: partGc.code,
    reference: 'FPS-POS-PART',
    staffEmail: 'owner@test.hk',
  }, { nowIso: new Date(fixedNow()).toISOString() });
  assert.equal(partialSale.remainingDueCents, 15000);
  const partLedger = db.prepare('SELECT * FROM invoice_ledger WHERE reference = ?').get('FPS-POS-PART');
  assert.equal(partLedger.amount_cents, 15000);

  // POS 100% gift card skips invoice_ledger
  const beforeCount = db.prepare('SELECT COUNT(*) c FROM invoice_ledger').get().c;
  recordRetailSale(db, {
    items: [{ productId: socks.id, qty: 1 }],
    method: 'cash',
    giftCardCode: fullGc.code,
    staffEmail: 'owner@test.hk',
  }, { nowIso: new Date(fixedNow()).toISOString() });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM invoice_ledger').get().c, beforeCount);

  assert.equal(verifyInvoiceLedger(db, { useAppSecret: true }).ok, true);

  // Reconcile worked example CSV against seq=1 (FPS-2027-0101)
  _csrf = await csrfToken(owner, '/admin/ledger');
  const recRes = await owner.post('/admin/ledger/reconcile').type('form').send({
    _csrf,
    format: 'csv',
    payload: 'id,reference,amount_cents,currency\nTX1,FPS-2027-0101,28000,HKD',
  });
  assert.equal(recRes.status, 200);
  assert.match(recRes.text, /Matched:\s*<strong>1<\/strong>/);
  assert.match(recRes.text, /FPS-2027-0101/);
  assert.match(recRes.text, /Report SHA-256:/);
});

test('/admin/ledger auth, CSRF, filtering, append-only voiding, owner-only export, and tamper detection', async () => {
  const { db, app } = makeLedgerApp({ now: () => Date.parse('2027-01-02T10:00:00Z') });

  // Unauthenticated redirects; instructor gets 403
  const anon = await request(app).get('/admin/ledger');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.location, '/admin/login');
  const coach = await loginAs(app, 'coach@test.hk');
  assert.equal((await coach.get('/admin/ledger')).status, 403);
  assert.equal((await coach.get('/admin/ledger/export.json')).status, 403);

  // Staff can access /admin/ledger but gets 403 on export.json
  const staff = await loginAs(app, 'staff@test.hk');
  const staffPage = await staff.get('/admin/ledger');
  assert.equal(staffPage.status, 200);
  assert.match(staffPage.text, /owner-only/i);
  assert.equal((await staff.get('/admin/ledger/export.json')).status, 403);

  // CSRF required on issue and reconcile POSTs
  assert.equal((await staff.post('/admin/ledger/issue').type('form').send({ method: 'cash', amount: '100' })).status, 403);
  assert.equal((await staff.post('/admin/ledger/reconcile').type('form').send({ payload: 'id,reference,amount_cents,currency\n1,A,100,HKD' })).status, 403);

  const owner = await loginAs(app, 'owner@test.hk');
  const _csrf = await csrfToken(owner, '/admin/ledger');

  // Validation: blank reference on bank_transfer returns 400 cleanly
  const badRef = await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'bank_transfer', status: 'issued', amount: '19.99', currency: 'HKD', reference: '',
  });
  assert.equal(badRef.status, 400);
  assert.match(badRef.text, /non-empty transfer reference/i);

  // Validation: >2 decimals rejected cleanly
  const badDec = await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'cash', status: 'issued', amount: '12.345', currency: 'HKD',
  });
  assert.equal(badDec.status, 400);

  // Append cash, fps, and append-only void entry
  await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'cash', status: 'issued', amount: '19.99', currency: 'HKD', description: 'Cash walk-in',
  });
  const row1Before = db.prepare('SELECT * FROM invoice_ledger WHERE seq = 1').get();
  assert.equal(row1Before.amount_cents, 1999);

  await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'fps', status: 'settled', amount: '1,234.56', currency: 'HKD', reference: 'FPS-VOID-ME',
  });
  const row2 = db.prepare('SELECT * FROM invoice_ledger WHERE seq = 2').get();
  assert.equal(row2.amount_cents, 123456);

  await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'fps', status: 'void', amount: '1234.56', currency: 'HKD', reference: 'FPS-VOID-ME', description: `Void ${row2.invoice_no}`,
  });
  // Strictly append-only: row 1 and row 2 remain unmodified and chain stays valid
  assert.deepEqual(db.prepare('SELECT * FROM invoice_ledger WHERE seq = 1').get(), row1Before);
  assert.equal(db.prepare('SELECT status FROM invoice_ledger WHERE seq = 2').get().status, 'settled');
  assert.equal(db.prepare('SELECT status FROM invoice_ledger WHERE seq = 3').get().status, 'void');
  assert.equal(verifyInvoiceLedger(db, { useAppSecret: true }).ok, true);

  // Filter by method and status
  const filtered = await owner.get('/admin/ledger?method=fps&status=void');
  assert.equal(filtered.status, 200);
  assert.match(filtered.text, /Void INV-2027-000002/);
  assert.doesNotMatch(filtered.text, /Cash walk-in/);

  // Owner export.json returns valid verifiable packet
  const exported = await owner.get('/admin/ledger/export.json');
  assert.equal(exported.status, 200);
  assert.match(exported.headers['content-disposition'], /invoice-ledger-2027-01-02\.json/);
  const packet = JSON.parse(exported.text);
  assert.equal(packet.entry_count, 3);
  assert.equal(packet.attestation.scheme, SCHEME_HMAC_SHA256);
  const appSecret = db.prepare("SELECT value FROM settings WHERE key = 'app_secret'").get().value;
  assert.equal(verifyInvoiceLedgerPacket(packet, { hmacKey: appSecret }).ok, true);

  // Invalid export scheme rejected with 400
  assert.equal((await owner.get('/admin/ledger/export.json?scheme=bogus')).status, 400);

  // Tamper DB row -> GET /admin/ledger shows verification failure
  db.prepare('UPDATE invoice_ledger SET amount_cents = 100 WHERE seq = 1').run();
  const tamperedPage = await owner.get('/admin/ledger');
  assert.equal(tamperedPage.status, 200);
  assert.match(tamperedPage.text, /Verification failed/);
  assert.match(tamperedPage.text, /entry_tampered/);

  // Explicit hash-chain-only export works on an un-tampered ledger
  const db2 = testDb();
  createUser(db2, { email: 'owner@test.hk', password: 'password123', role: 'owner' });
  recordInvoiceLedgerEntry(db2, { method: 'cash', amountCents: 1000, currency: 'HKD', issuedAt: '2027-01-02T10:00:00Z' }, { scheme: SCHEME_HASH_CHAIN });
  const app2 = createApp({ db: db2, env: {} });
  const owner2 = await loginAs(app2, 'owner@test.hk');
  const unsignedExp = await owner2.get('/admin/ledger/export.json?scheme=hash-chain-only');
  assert.equal(unsignedExp.status, 200);
  assert.equal(JSON.parse(unsignedExp.text).attestation.scheme, SCHEME_HASH_CHAIN);
});

test('LEDGER_ED25519_PRIVATE_KEY_PEM signs entries and owner export with Ed25519 DSSE', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const { db, app } = makeLedgerApp({ env: { LEDGER_ED25519_PRIVATE_KEY_PEM: privPem } });
  const owner = await loginAs(app, 'owner@test.hk');
  const _csrf = await csrfToken(owner, '/admin/ledger');

  const res = await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'bank_transfer', status: 'settled', amount: '500.00', currency: 'HKD', reference: 'BT-ED-1',
  });
  assert.equal(res.status, 302);
  const row = db.prepare('SELECT * FROM invoice_ledger WHERE seq = 1').get();
  assert.equal(row.attestation_scheme, SCHEME_ED25519_DSSE);

  const page = await owner.get('/admin/ledger');
  assert.match(page.text, /Verified/);
  assert.match(page.text, /ed25519-dsse-v1/);

  const exp = await owner.get('/admin/ledger/export.json');
  assert.equal(exp.status, 200);
  const packet = JSON.parse(exp.text);
  assert.equal(verifyInvoiceLedgerPacket(packet, { publicKey: pubPem }).ok, true);
});

test('reconcile parses exact decimal CSV/JSON with zero float drift and surfaces malformed rows cleanly', async () => {
  // Unit checks for parseReconcileInput exactness
  const decCsv = parseReconcileInput('id,reference,amount,currency\nT1,R1,19.99,HKD\nT2,R2,"1,234.50",HKD', 'csv');
  assert.equal(decCsv.parseErrors.length, 0);
  assert.equal(decCsv.records[0].amountCents, 1999);
  assert.equal(decCsv.records[1].amountCents, 123450);

  const badRow = parseReconcileInput('id,reference,amount,currency\nT1,R1,12.345,HKD\nT2,R2,abc,HKD', 'csv');
  assert.equal(badRow.parseErrors.length, 2);
  assert.ok(Number.isNaN(badRow.records[0].amountCents));
  assert.match(parseReconcileInput('foo,bar\n1,2', 'csv').error, /missing required column/i);
  assert.match(parseReconcileInput('{not-json', 'json').error, /Invalid JSON/i);

  const { db, app } = makeLedgerApp({ now: () => Date.parse('2027-01-03T00:00:00Z') });
  setSetting(db, 'currency', 'HKD');
  const owner = await loginAs(app, 'owner@test.hk');
  const _csrf = await csrfToken(owner, '/admin/ledger');

  await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'bank_transfer', status: 'settled', amount: '19.99', currency: 'HKD', reference: 'REF-DEC',
  });
  await owner.post('/admin/ledger/issue').type('form').send({
    _csrf, method: 'fps', status: 'settled', amount: '50.00', currency: 'HKD', reference: 'REF-MISS',
  });

  // Malformed CSV missing required columns returns 400 cleanly
  const badCsv = await owner.post('/admin/ledger/reconcile').type('form').send({
    _csrf, format: 'csv', payload: 'colA,colB\n1,2',
  });
  assert.equal(badCsv.status, 400);
  assert.match(badCsv.text, /missing required column/i);

  // Malformed JSON returns 400 cleanly
  const badJson = await owner.post('/admin/ledger/reconcile').type('form').send({
    _csrf, format: 'json', payload: '[{broken}]',
  });
  assert.equal(badJson.status, 400);
  assert.match(badJson.text, /Invalid JSON/i);

  // Mixed good + malformed CSV row quarantines cleanly and matches exact decimal 19.99
  const mixedRes = await owner.post('/admin/ledger/reconcile').type('form').send({
    _csrf,
    format: 'auto',
    payload: [
      'id,reference,amount,currency',
      'B1,REF-DEC,19.99,HKD',
      'B2,REF-ORPHAN,10.00,HKD',
      'B3,REF-BAD,9.999,HKD',
    ].join('\n'),
  });
  assert.equal(mixedRes.status, 200);
  assert.match(mixedRes.text, /Exceptions found/);
  assert.match(mixedRes.text, /Malformed rows quarantined/);
  assert.match(mixedRes.text, /matched/);
  assert.match(mixedRes.text, /orphan/);
  assert.match(mixedRes.text, /missing/);
  assert.match(mixedRes.text, /invalid/);

  // JSON array exact reconciliation with deterministic SHA-256
  const jsonPayload = JSON.stringify([
    { id: 'J1', reference: 'REF-DEC', amountCents: 1999, currency: 'HKD' },
    { id: 'J2', reference: 'REF-MISS', amount: '50.00', currency: 'HKD' },
  ]);
  const j1 = await owner.post('/admin/ledger/reconcile').type('form').send({ _csrf, format: 'json', payload: jsonPayload });
  const j2 = await owner.post('/admin/ledger/reconcile').type('form').send({ _csrf, format: 'json', payload: jsonPayload });
  assert.equal(j1.status, 200);
  assert.match(j1.text, />\s*Ready\s*</);
  const sha1 = j1.text.match(/Report SHA-256:\s*<code[^>]*>([0-9a-f]{64})<\/code>/)[1];
  const sha2 = j2.text.match(/Report SHA-256:\s*<code[^>]*>([0-9a-f]{64})<\/code>/)[1];
  assert.equal(sha1, sha2);
});
