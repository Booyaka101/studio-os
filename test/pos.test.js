// Front-desk retail POS: migration 017, inventory CRUD, checkout, gift-card redemption,
// idempotent refunds/restocking, HTTP routes, printable receipts, CSV export, and CSRF.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createUser } from '../src/services/auth.js';
import { createGiftCard } from '../src/services/giftcards.js';
import {
  PosError,
  listProducts,
  createProduct,
  updateStock,
  adjustStock,
  toggleProduct,
  lowStockProducts,
  recordRetailSale,
  refundRetailSale,
  listRecentSales,
  getSaleWithItems,
  retailRevenueSummary,
} from '../src/services/pos.js';
import { testDb, makeClient, csrfToken } from './helpers.js';

function makePosApp({ now } = {}) {
  const db = testDb();
  createUser(db, { email: 'staff@test.hk', password: 'password123', role: 'staff' });
  createUser(db, { email: 'coach@test.hk', password: 'password123', role: 'instructor' });
  const app = createApp({ db, env: {}, now });
  return { db, app };
}

test('migration 017 registers version 17 and creates retail POS tables', () => {
  const db = testDb();
  const ver = db.prepare('SELECT version FROM schema_migrations WHERE version = 17').get();
  assert.ok(ver, 'migration 17 recorded');

  const prodCols = db.prepare("PRAGMA table_info('retail_products')").all().map((c) => c.name);
  for (const col of ['id', 'sku', 'name', 'category', 'price_cents', 'stock_qty', 'low_stock_threshold', 'active', 'created_at']) {
    assert.ok(prodCols.includes(col), `retail_products includes ${col}`);
  }

  const saleCols = db.prepare("PRAGMA table_info('retail_sales')").all().map((c) => c.name);
  for (const col of [
    'id', 'client_id', 'total_cents', 'currency', 'method',
    'gift_card_id', 'gift_card_applied_cents', 'staff_email', 'notes', 'status', 'created_at',
  ]) {
    assert.ok(saleCols.includes(col), `retail_sales includes ${col}`);
  }

  const itemCols = db.prepare("PRAGMA table_info('retail_sale_items')").all().map((c) => c.name);
  for (const col of ['id', 'sale_id', 'product_id', 'product_name', 'qty', 'unit_price_cents', 'line_total_cents']) {
    assert.ok(itemCols.includes(col), `retail_sale_items includes ${col}`);
  }

  // CHECK constraints enforce valid method, status, and non-negative stock
  assert.throws(() => {
    db.prepare("INSERT INTO retail_products (sku, name, price_cents, stock_qty) VALUES ('X', 'Bad', 100, -1)").run();
  });
  assert.throws(() => {
    db.prepare("INSERT INTO retail_sales (total_cents, method) VALUES (100, 'crypto')").run();
  });
});

test('POS product inventory CRUD, stock updates, toggle, and low-stock detection', () => {
  const db = testDb();
  const socks = createProduct(db, {
    sku: 'SOCK-M',
    name: 'Grip Socks (M)',
    category: 'Socks',
    priceCents: 12000,
    stockQty: 5,
    lowStockThreshold: 3,
  }, 'staff@test.hk');

  const water = createProduct(db, {
    sku: 'H2O-500',
    name: 'Electrolyte Water',
    category: 'Drinks',
    priceCents: 2500,
    stockQty: 2,
    lowStockThreshold: 4,
  }, 'staff@test.hk');

  // Duplicate SKU rejected
  assert.throws(
    () => createProduct(db, { sku: 'SOCK-M', name: 'Dup', priceCents: 100 }),
    (err) => err instanceof PosError && err.code === 'duplicate_sku',
  );

  // Low stock only includes items <= threshold
  assert.deepEqual(lowStockProducts(db).map((p) => p.sku), ['H2O-500']);

  // Adjust & update stock, preventing negative stock
  const dec = adjustStock(db, socks.id, -3, 'staff@test.hk');
  assert.equal(dec.stock_qty, 2);
  assert.deepEqual(lowStockProducts(db).map((p) => p.sku), ['H2O-500', 'SOCK-M']);

  assert.throws(
    () => adjustStock(db, socks.id, -5),
    (err) => err instanceof PosError && err.code === 'out_of_stock',
  );

  const setQty = updateStock(db, socks.id, 10, 'staff@test.hk');
  assert.equal(setQty.stock_qty, 10);

  // Deactivated product disappears from active list and low-stock alert
  const toggled = toggleProduct(db, water.id, 'staff@test.hk');
  assert.equal(toggled.active, 0);
  assert.deepEqual(listProducts(db).map((p) => p.sku), ['SOCK-M']);
  assert.equal(listProducts(db, { includeInactive: true }).length, 2);
  assert.equal(lowStockProducts(db).length, 0);
});

test('recordRetailSale decrements stock atomically, rejects insufficient stock, and leaves payments untouched', () => {
  const db = testDb();
  const clientId = makeClient(db, { name: 'Maya Lin', email: 'maya@test.hk' });
  const socks = createProduct(db, { sku: 'SOCK-S', name: 'Grip Socks (S)', priceCents: 12000, stockQty: 4 });
  const mat = createProduct(db, { sku: 'MAT-01', name: 'Studio Mat', priceCents: 45000, stockQty: 1 });
  const retired = createProduct(db, { sku: 'OLD-1', name: 'Old Towel', priceCents: 5000, stockQty: 3, active: false });

  // Insufficient stock on second line rolls back entire sale (socks stock stays 4)
  assert.throws(
    () => recordRetailSale(db, {
      items: [{ productId: socks.id, qty: 2 }, { productId: mat.id, qty: 2 }],
      clientId,
      method: 'card',
    }),
    (err) => err instanceof PosError && err.code === 'out_of_stock',
  );
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(socks.id).stock_qty, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM retail_sales').get().c, 0);

  // Inactive product rejected
  assert.throws(
    () => recordRetailSale(db, { items: [{ productId: retired.id, qty: 1 }], method: 'cash' }),
    (err) => err instanceof PosError && err.code === 'product_inactive',
  );

  // Successful multi-item sale (also merges duplicate productId lines)
  const sale = recordRetailSale(db, {
    items: [
      { productId: socks.id, qty: 1 },
      { productId: socks.id, qty: 2 },
      { productId: mat.id, qty: 1 },
    ],
    clientId,
    method: 'fps',
    staffEmail: 'staff@test.hk',
    notes: 'Front desk checkout',
  });

  assert.equal(sale.total_cents, 3 * 12000 + 45000);
  assert.equal(sale.status, 'paid');
  assert.equal(sale.method, 'fps');
  assert.equal(sale.items.length, 2);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(socks.id).stock_qty, 1);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(mat.id).stock_qty, 0);

  // Never touches payments table (which has CHECK what IN ('drop_in','pack','membership'))
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM payments').get().c, 0);
  assert.ok(db.prepare("SELECT * FROM audit_log WHERE action = 'pos_sale'").get());
});

test('recordRetailSale supports full and partial gift card redemption and rolls back on invalid cards', () => {
  const db = testDb();
  const clientId = makeClient(db, { name: 'Ben Ho', email: 'ben@test.hk' });
  const mat = createProduct(db, { sku: 'MAT-PRO', name: 'Pro Mat', priceCents: 50000, stockQty: 5 });
  const water = createProduct(db, { sku: 'WTR-1', name: 'Sparkling Water', priceCents: 3000, stockQty: 10 });

  const gcFull = createGiftCard(db, { initialCents: 10000 });
  const gcPartial = createGiftCard(db, { initialCents: 20000 });
  const gcVoid = createGiftCard(db, { initialCents: 10000, status: 'void' });

  // Void gift card fails and preserves inventory
  assert.throws(
    () => recordRetailSale(db, {
      items: [{ productId: water.id, qty: 2 }],
      method: 'gift_card',
      giftCardCode: gcVoid.code,
    }),
    (err) => err instanceof PosError && err.code === 'invalid_gift_card',
  );
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 10);

  // Full coverage by gift card (total 6000 out of 10000 balance)
  const s1 = recordRetailSale(db, {
    items: [{ productId: water.id, qty: 2 }],
    clientId,
    method: 'gift_card',
    giftCardCode: gcFull.code,
    staffEmail: 'staff@test.hk',
  });
  assert.equal(s1.total_cents, 6000);
  assert.equal(s1.gift_card_applied_cents, 6000);
  assert.equal(s1.remainingDueCents, 0);

  const gcFullAfter = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(gcFull.id);
  assert.equal(gcFullAfter.balance_cents, 4000);
  assert.equal(gcFullAfter.status, 'active');

  // Partial coverage by gift card (20000 applied on 50000 sale, remaining 30000 via card)
  const s2 = recordRetailSale(db, {
    items: [{ productId: mat.id, qty: 1 }],
    clientId,
    method: 'card',
    giftCardCode: gcPartial.code,
    staffEmail: 'staff@test.hk',
  });
  assert.equal(s2.total_cents, 50000);
  assert.equal(s2.gift_card_applied_cents, 20000);
  assert.equal(s2.remainingDueCents, 30000);

  const gcPartialAfter = db.prepare('SELECT * FROM gift_cards WHERE id = ?').get(gcPartial.id);
  assert.equal(gcPartialAfter.balance_cents, 0);
  assert.equal(gcPartialAfter.status, 'redeemed');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM gift_card_redemptions').get().c, 2);
});

test('refundRetailSale restocks items once and guards against double-refunds', () => {
  const db = testDb();
  const socks = createProduct(db, { sku: 'SOCK-L', name: 'Grip Socks (L)', priceCents: 12000, stockQty: 6 });
  const water = createProduct(db, { sku: 'H2O-L', name: 'Mineral Water', priceCents: 2000, stockQty: 8 });

  const sale = recordRetailSale(db, {
    items: [{ productId: socks.id, qty: 2 }, { productId: water.id, qty: 3 }],
    method: 'cash',
    staffEmail: 'staff@test.hk',
  });
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(socks.id).stock_qty, 4);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 5);

  const r1 = refundRetailSale(db, sale.id, 'staff@test.hk');
  assert.equal(r1.refunded, true);
  assert.equal(r1.alreadyRefunded, false);
  assert.equal(r1.sale.status, 'refunded');
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(socks.id).stock_qty, 6);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 8);

  // Second refund is idempotent and does NOT restock a second time
  const r2 = refundRetailSale(db, sale.id, 'staff@test.hk');
  assert.equal(r2.refunded, false);
  assert.equal(r2.alreadyRefunded, true);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(socks.id).stock_qty, 6);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 8);

  const summary = retailRevenueSummary(db);
  assert.equal(summary.salesCount, 0);
  assert.equal(summary.totalCents, 0);
  assert.equal(summary.refundedCount, 1);
  assert.equal(summary.refundedCents, 2 * 12000 + 3 * 2000);
});

test('HTTP routes: /admin/pos auth, SKU CRUD, cart_json & non-JS checkout, receipt, refund, CSV, and CSRF', async () => {
  const { db, app } = makePosApp();
  const clientId = makeClient(db, { name: 'Chloe "Ace", Chan', email: 'chloe@test.hk' });
  const gc = createGiftCard(db, { initialCents: 5000 });

  // Unauthenticated redirects to login; instructor gets 403
  const anon = await request(app).get('/admin/pos');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.location, '/admin/login');

  const coachAgent = request.agent(app);
  let coachCsrf = await csrfToken(coachAgent, '/admin/login');
  await coachAgent.post('/admin/login').type('form').send({
    _csrf: coachCsrf, email: 'coach@test.hk', password: 'password123',
  });
  const forbidden = await coachAgent.get('/admin/pos');
  assert.equal(forbidden.status, 403);

  // Staff login
  const agent = request.agent(app);
  let _csrf = await csrfToken(agent, '/admin/login');
  const loginRes = await agent.post('/admin/login').type('form').send({
    _csrf, email: 'staff@test.hk', password: 'password123',
  });
  assert.equal(loginRes.status, 302);

  // Missing CSRF is rejected 403
  const noCsrf = await agent.post('/admin/pos/products').type('form').send({
    sku: 'BAD', name: 'Blocked', price: '10', stock_qty: '1',
  });
  assert.equal(noCsrf.status, 403);

  // Create two SKUs via HTTP
  _csrf = await csrfToken(agent, '/admin/pos');
  const add1 = await agent.post('/admin/pos/products').type('form').send({
    _csrf, sku: 'SOCK-GRIP', name: 'Grip Socks', category: 'Socks', price: '120', stock_qty: '5', low_stock_threshold: '2',
  });
  assert.equal(add1.status, 302);

  const add2 = await agent.post('/admin/pos/products').type('form').send({
    _csrf, sku: 'WATER-01', name: 'Coconut Water', category: 'Drinks', price: '30', stock_qty: '2', low_stock_threshold: '3',
  });
  assert.equal(add2.status, 302);

  const posPage = await agent.get('/admin/pos');
  assert.equal(posPage.status, 200);
  assert.match(posPage.text, /Grip Socks/);
  assert.match(posPage.text, /Low stock alert/);
  assert.match(posPage.text, /Coconut Water/);

  const socks = listProducts(db).find((p) => p.sku === 'SOCK-GRIP');
  const water = listProducts(db).find((p) => p.sku === 'WATER-01');

  // Stock update & toggle
  await agent.post(`/admin/pos/products/${water.id}/stock`).type('form').send({ _csrf, stock_qty: '6' });
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 6);

  await agent.post(`/admin/pos/products/${water.id}/toggle`).type('form').send({ _csrf });
  assert.equal(db.prepare('SELECT active FROM retail_products WHERE id = ?').get(water.id).active, 0);
  await agent.post(`/admin/pos/products/${water.id}/toggle`).type('form').send({ _csrf });
  assert.equal(db.prepare('SELECT active FROM retail_products WHERE id = ?').get(water.id).active, 1);

  // Checkout via cart_json + gift card + client + notes
  const checkout1 = await agent.post('/admin/pos/checkout').type('form').send({
    _csrf,
    cart_json: JSON.stringify([{ productId: socks.id, qty: 2 }]),
    client_id: String(clientId),
    method: 'card',
    gift_card_code: gc.code,
    notes: 'Thank you, "VIP"',
  });
  assert.equal(checkout1.status, 302);
  assert.match(checkout1.headers.location, /^\/admin\/pos\/sales\/\d+$/);

  const receiptRes = await agent.get(checkout1.headers.location);
  assert.equal(receiptRes.status, 200);
  assert.match(receiptRes.text, /Grip Socks/);
  assert.match(receiptRes.text, /window\.print\(\)/);
  assert.match(receiptRes.text, new RegExp(gc.code));

  // Checkout via non-JS form arrays (product_id[] / qty[])
  const checkout2 = await agent.post('/admin/pos/checkout').type('form').send({
    _csrf,
    'product_id[]': [String(socks.id), String(water.id)],
    'qty[]': ['0', '2'],
    method: 'cash',
  });
  assert.equal(checkout2.status, 302);
  assert.match(checkout2.headers.location, /^\/admin\/pos\/sales\/\d+$/);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 4);

  // Refund second sale via HTTP and verify restock + idempotency
  const sale2Id = Number(checkout2.headers.location.split('/').pop());
  const refundRes = await agent.post(`/admin/pos/sales/${sale2Id}/refund`).type('form').send({
    _csrf, return_to: 'receipt',
  });
  assert.equal(refundRes.status, 302);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 6);

  const refundAgain = await agent.post(`/admin/pos/sales/${sale2Id}/refund`).type('form').send({ _csrf });
  assert.equal(refundAgain.status, 302);
  assert.equal(db.prepare('SELECT stock_qty FROM retail_products WHERE id = ?').get(water.id).stock_qty, 6);

  // CSV export checks escaping for quotes and commas
  const csvRes = await agent.get('/admin/pos/sales.csv');
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers['content-type'], /text\/csv/);
  assert.match(csvRes.headers['content-disposition'], /retail-sales\.csv/);
  assert.match(csvRes.text, /"Chloe ""Ace"", Chan"/);
  assert.match(csvRes.text, /"Thank you, ""VIP"""/);
  assert.ok(listRecentSales(db).length === 2);
  assert.ok(getSaleWithItems(db, sale2Id).status === 'refunded');
});
