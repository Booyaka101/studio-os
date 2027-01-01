// Front-desk retail POS product inventory, checkout, gift-card redemption, and refunds.
import { audit, getSetting } from '../db/index.js';
import { validateGiftCard, redeemGiftCard } from './giftcards.js';
import { recordOfflinePaymentLedger } from './commerce.js';

export class PosError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const VALID_METHODS = new Set(['cash', 'bank_transfer', 'fps', 'card', 'gift_card', 'other']);

function parseNonNegInt(value, code, label) {
  const num = Number(value);
  if (!Number.isInteger(num) || num < 0) {
    throw new PosError(code, `${label} must be a whole number of 0 or greater.`);
  }
  return num;
}

/**
 * List retail products ordered by active status, category, and name.
 */
export function listProducts(db, { includeInactive = false, category } = {}) {
  const clauses = [];
  const params = [];
  if (!includeInactive) clauses.push('active = 1');
  if (category) {
    clauses.push('category = ?');
    params.push(String(category).trim());
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(
    `SELECT * FROM retail_products ${where} ORDER BY active DESC, category ASC, name ASC, id ASC`
  ).all(...params);
}

/**
 * Create a new retail SKU/product.
 */
export function createProduct(db, {
  sku,
  name,
  category = 'Merchandise',
  priceCents,
  stockQty = 0,
  lowStockThreshold = 3,
  active = true,
} = {}, staffEmail = '') {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) throw new PosError('invalid_sku', 'SKU is required.');
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new PosError('invalid_name', 'Product name is required.');
  const cleanCategory = String(category || '').trim() || 'Merchandise';

  const price = parseNonNegInt(priceCents, 'invalid_price', 'Price');
  const stock = parseNonNegInt(stockQty, 'invalid_stock', 'Stock quantity');
  const threshold = parseNonNegInt(lowStockThreshold, 'invalid_threshold', 'Low stock threshold');

  try {
    const info = db.prepare(
      `INSERT INTO retail_products (sku, name, category, price_cents, stock_qty, low_stock_threshold, active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(cleanSku.slice(0, 64), cleanName.slice(0, 160), cleanCategory.slice(0, 80), price, stock, threshold, active ? 1 : 0);

    const product = db.prepare('SELECT * FROM retail_products WHERE id = ?').get(info.lastInsertRowid);
    audit(db, staffEmail, 'pos_product_create', `retail_product:${product.id} sku:${product.sku}`);
    return product;
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      throw new PosError('duplicate_sku', `SKU "${cleanSku}" already exists.`);
    }
    throw err;
  }
}

/**
 * Set a retail product's exact stock quantity (or pass { stockQty } / { delta }).
 */
export function updateStock(db, productId, stockOrOpts, staffEmail = '') {
  const id = Number(productId);
  if (!Number.isInteger(id) || id <= 0) throw new PosError('not_found', 'Product not found.');

  if (stockOrOpts && typeof stockOrOpts === 'object') {
    if (stockOrOpts.delta !== undefined && stockOrOpts.delta !== null && stockOrOpts.delta !== '') {
      return adjustStock(db, id, stockOrOpts.delta, staffEmail);
    }
    return updateStock(db, id, stockOrOpts.stockQty, staffEmail);
  }

  const nextQty = parseNonNegInt(stockOrOpts, 'invalid_stock', 'Stock quantity');
  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM retail_products WHERE id = ?').get(id);
    if (!existing) throw new PosError('not_found', 'Product not found.');

    db.prepare('UPDATE retail_products SET stock_qty = ? WHERE id = ?').run(nextQty, id);
    audit(db, staffEmail, 'pos_stock_update', `retail_product:${id} qty:${existing.stock_qty}->${nextQty}`);
    return db.prepare('SELECT * FROM retail_products WHERE id = ?').get(id);
  })();
}

/**
 * Atomically increment or decrement a retail product's stock quantity.
 */
export function adjustStock(db, productId, delta, staffEmail = '') {
  const id = Number(productId);
  if (!Number.isInteger(id) || id <= 0) throw new PosError('not_found', 'Product not found.');
  const change = Number(delta);
  if (!Number.isInteger(change)) {
    throw new PosError('invalid_stock', 'Stock adjustment must be a whole number.');
  }

  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM retail_products WHERE id = ?').get(id);
    if (!existing) throw new PosError('not_found', 'Product not found.');

    const res = db.prepare(
      'UPDATE retail_products SET stock_qty = stock_qty + ? WHERE id = ? AND stock_qty + ? >= 0'
    ).run(change, id, change);
    if (res.changes !== 1) {
      throw new PosError('out_of_stock', `Cannot reduce stock of ${existing.name} below 0.`);
    }
    const updated = db.prepare('SELECT * FROM retail_products WHERE id = ?').get(id);
    audit(db, staffEmail, 'pos_stock_adjust', `retail_product:${id} delta:${change} qty:${updated.stock_qty}`);
    return updated;
  })();
}

/**
 * Toggle a retail product's active flag.
 */
export function toggleProduct(db, productId, staffEmail = '') {
  const id = Number(productId);
  if (!Number.isInteger(id) || id <= 0) throw new PosError('not_found', 'Product not found.');
  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM retail_products WHERE id = ?').get(id);
    if (!existing) throw new PosError('not_found', 'Product not found.');
    const nextActive = existing.active ? 0 : 1;
    db.prepare('UPDATE retail_products SET active = ? WHERE id = ?').run(nextActive, id);
    audit(db, staffEmail, 'pos_product_toggle', `retail_product:${id} active:${nextActive}`);
    return db.prepare('SELECT * FROM retail_products WHERE id = ?').get(id);
  })();
}

/**
 * Return active products at or below their low-stock threshold.
 */
export function lowStockProducts(db) {
  return db.prepare(
    `SELECT * FROM retail_products
     WHERE active = 1 AND stock_qty <= low_stock_threshold
     ORDER BY stock_qty ASC, name ASC, id ASC`
  ).all();
}

function normalizeSaleItems(items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new PosError('empty_cart', 'Add at least one item to complete a sale.');
  }
  const merged = new Map();
  for (const raw of items) {
    const productId = Number(raw?.productId ?? raw?.product_id);
    const qty = Number(raw?.qty);
    if (!Number.isInteger(productId) || productId <= 0) {
      throw new PosError('invalid_product', 'Invalid product in cart.');
    }
    if (!Number.isInteger(qty) || qty < 1) {
      throw new PosError('invalid_qty', 'Item quantity must be a whole number of at least 1.');
    }
    merged.set(productId, (merged.get(productId) || 0) + qty);
  }
  return Array.from(merged.entries()).map(([productId, qty]) => ({ productId, qty }));
}

/**
 * Record a front-desk retail sale atomically: validates stock and active products,
 * computes totals, optionally validates and redeems a gift card (full or partial),
 * decrements stock, inserts sale + line items, and logs an audit entry.
 */
export function recordRetailSale(db, {
  items,
  clientId = null,
  method = 'cash',
  giftCardCode = '',
  reference = '',
  staffEmail = '',
  notes = '',
} = {}, { nowIso, tz, env = process.env } = {}) {
  const cleanMethod = String(method || 'cash').trim().toLowerCase();
  if (!VALID_METHODS.has(cleanMethod)) {
    throw new PosError('invalid_method', `Unsupported payment method: ${method}`);
  }
  const cleanCode = String(giftCardCode || '').trim().toUpperCase();
  if (cleanMethod === 'gift_card' && !cleanCode) {
    throw new PosError('gift_card_required', 'Please enter a gift card code.');
  }

  const normalizedItems = normalizeSaleItems(items);
  const hasClientId = clientId !== undefined && clientId !== null && String(clientId).trim() !== '';
  const resolvedClientId = hasClientId ? Number(clientId) : null;
  if (hasClientId && (!Number.isInteger(resolvedClientId) || resolvedClientId <= 0)) {
    throw new PosError('client_not_found', 'Selected client was not found.');
  }

  const cleanNotes = String(notes || '').trim().slice(0, 500);
  const cleanStaff = String(staffEmail || '').trim().slice(0, 160);
  const currency = String(getSetting(db, 'currency', 'HKD') || 'HKD').trim().toUpperCase();

  return db.transaction(() => {
    if (resolvedClientId !== null) {
      const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(resolvedClientId);
      if (!client) throw new PosError('client_not_found', 'Selected client was not found.');
    }

    const lines = [];
    let totalCents = 0;

    for (const item of normalizedItems) {
      const product = db.prepare('SELECT * FROM retail_products WHERE id = ?').get(item.productId);
      if (!product) {
        throw new PosError('product_not_found', `Product #${item.productId} was not found.`);
      }
      if (!product.active) {
        throw new PosError('product_inactive', `${product.name} is inactive and cannot be sold.`);
      }
      if (product.stock_qty < item.qty) {
        throw new PosError(
          'out_of_stock',
          `Insufficient stock for ${product.name} (${product.stock_qty} available, ${item.qty} requested).`
        );
      }
      const unitPriceCents = product.price_cents;
      const lineTotalCents = unitPriceCents * item.qty;
      totalCents += lineTotalCents;
      lines.push({
        productId: product.id,
        productName: product.name,
        qty: item.qty,
        unitPriceCents,
        lineTotalCents,
      });
    }

    let giftCardId = null;
    let giftCardAppliedCents = 0;
    if (cleanCode) {
      const vc = validateGiftCard(db, cleanCode, totalCents, { tz, nowIso });
      if (!vc.valid) {
        throw new PosError('invalid_gift_card', vc.error || 'Gift card is invalid.');
      }
      giftCardId = vc.card.id;
      giftCardAppliedCents = vc.appliedCents;
    }

    const decStmt = db.prepare(
      'UPDATE retail_products SET stock_qty = stock_qty - ? WHERE id = ? AND active = 1 AND stock_qty >= ?'
    );
    for (const line of lines) {
      const upd = decStmt.run(line.qty, line.productId, line.qty);
      if (upd.changes !== 1) {
        throw new PosError('out_of_stock', `Insufficient stock for ${line.productName}.`);
      }
    }

    const saleInfo = db.prepare(
      `INSERT INTO retail_sales
         (client_id, total_cents, currency, method, gift_card_id, gift_card_applied_cents, staff_email, notes, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paid')`
    ).run(resolvedClientId, totalCents, currency, cleanMethod, giftCardId, giftCardAppliedCents, cleanStaff, cleanNotes);

    const saleId = saleInfo.lastInsertRowid;
    const itemStmt = db.prepare(
      `INSERT INTO retail_sale_items (sale_id, product_id, product_name, qty, unit_price_cents, line_total_cents)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const line of lines) {
      itemStmt.run(saleId, line.productId, line.productName, line.qty, line.unitPriceCents, line.lineTotalCents);
    }

    if (giftCardId && giftCardAppliedCents > 0) {
      redeemGiftCard(db, giftCardId, {
        clientId: resolvedClientId,
        amountCents: giftCardAppliedCents,
        reference: `retail_sale:${saleId}`,
      });
    }

    const remainingDueCents = Math.max(0, totalCents - giftCardAppliedCents);
    recordOfflinePaymentLedger(db, {
      paymentId: null,
      clientId: resolvedClientId,
      method: cleanMethod,
      amountCents: remainingDueCents,
      currency,
      reference,
      fallbackRef: `POS-${saleId}`,
      description: `Retail POS sale #${saleId}`,
      staffEmail: cleanStaff,
      issuedAt: nowIso,
      env,
    });

    audit(db, cleanStaff, 'pos_sale', `retail_sale:${saleId} total:${totalCents} method:${cleanMethod}`);
    const sale = getSaleWithItems(db, saleId);
    return {
      ...sale,
      remainingDueCents,
    };
  })();
}

/**
 * Idempotently refund a retail sale and restock all sold items into retail_products.
 */
export function refundRetailSale(db, saleId, staffEmail = '') {
  const id = Number(saleId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new PosError('sale_not_found', 'Sale not found.');
  }

  return db.transaction(() => {
    const existing = db.prepare('SELECT * FROM retail_sales WHERE id = ?').get(id);
    if (!existing) {
      throw new PosError('sale_not_found', 'Sale not found.');
    }
    if (existing.status === 'refunded') {
      return { refunded: false, alreadyRefunded: true, sale: getSaleWithItems(db, id) };
    }

    const upd = db.prepare(
      "UPDATE retail_sales SET status = 'refunded' WHERE id = ? AND status = 'paid'"
    ).run(id);
    if (upd.changes !== 1) {
      return { refunded: false, alreadyRefunded: true, sale: getSaleWithItems(db, id) };
    }

    const items = db.prepare('SELECT * FROM retail_sale_items WHERE sale_id = ? ORDER BY id ASC').all(id);
    const restockStmt = db.prepare('UPDATE retail_products SET stock_qty = stock_qty + ? WHERE id = ?');
    for (const item of items) {
      restockStmt.run(item.qty, item.product_id);
    }

    const cleanStaff = String(staffEmail || '').trim();
    if (existing.gift_card_id && existing.gift_card_applied_cents > 0) {
      const card = db.prepare('SELECT id, status FROM gift_cards WHERE id = ?').get(existing.gift_card_id);
      if (card && card.status !== 'void') {
        db.prepare(
          `UPDATE gift_cards
           SET balance_cents = balance_cents + ?,
               status = CASE WHEN status = 'redeemed' THEN 'active' ELSE status END
           WHERE id = ? AND status != 'void'`
        ).run(existing.gift_card_applied_cents, existing.gift_card_id);
        audit(
          db,
          cleanStaff,
          'gift_card_refund',
          `gift_card:${existing.gift_card_id} retail_sale:${id} amount:${existing.gift_card_applied_cents}`
        );
      }
    }

    audit(db, cleanStaff, 'pos_refund', `retail_sale:${id}`);
    return { refunded: true, alreadyRefunded: false, sale: getSaleWithItems(db, id) };
  })();
}

/**
 * Fetch a single retail sale with client metadata, gift card code, and line items.
 */
export function getSaleWithItems(db, saleId) {
  const id = Number(saleId);
  if (!Number.isInteger(id) || id <= 0) return null;

  const sale = db.prepare(
    `SELECT rs.*, c.name AS client_name, c.email AS client_email, gc.code AS gift_card_code
     FROM retail_sales rs
     LEFT JOIN clients c ON c.id = rs.client_id
     LEFT JOIN gift_cards gc ON gc.id = rs.gift_card_id
     WHERE rs.id = ?`
  ).get(id);
  if (!sale) return null;

  const items = db.prepare(
    `SELECT rsi.*, rp.sku AS product_sku
     FROM retail_sale_items rsi
     LEFT JOIN retail_products rp ON rp.id = rsi.product_id
     WHERE rsi.sale_id = ?
     ORDER BY rsi.id ASC`
  ).all(id);

  return {
    ...sale,
    items,
    remaining_due_cents: Math.max(0, sale.total_cents - sale.gift_card_applied_cents),
  };
}

/**
 * List recent retail sales with attached line items.
 */
export function listRecentSales(db, { limit = 30 } = {}) {
  const lim = Math.max(1, Math.min(500, Math.floor(Number(limit) || 30)));
  const sales = db.prepare(
    `SELECT rs.*, c.name AS client_name, c.email AS client_email, gc.code AS gift_card_code
     FROM retail_sales rs
     LEFT JOIN clients c ON c.id = rs.client_id
     LEFT JOIN gift_cards gc ON gc.id = rs.gift_card_id
     ORDER BY rs.created_at DESC, rs.id DESC
     LIMIT ?`
  ).all(lim);

  if (!sales.length) return [];

  const placeholders = sales.map(() => '?').join(',');
  const allItems = db.prepare(
    `SELECT rsi.*, rp.sku AS product_sku
     FROM retail_sale_items rsi
     LEFT JOIN retail_products rp ON rp.id = rsi.product_id
     WHERE rsi.sale_id IN (${placeholders})
     ORDER BY rsi.id ASC`
  ).all(...sales.map((s) => s.id));

  const bySale = new Map();
  for (const item of allItems) {
    if (!bySale.has(item.sale_id)) bySale.set(item.sale_id, []);
    bySale.get(item.sale_id).push(item);
  }

  return sales.map((s) => ({
    ...s,
    items: bySale.get(s.id) || [],
  }));
}

/**
 * Summarize paid and refunded retail POS revenue (optionally since an ISO timestamp).
 */
export function retailRevenueSummary(db, { sinceIso } = {}) {
  const params = [];
  const sinceClause = sinceIso ? 'AND created_at >= ?' : '';
  if (sinceIso) params.push(sinceIso);

  const paid = db.prepare(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(total_cents), 0) AS total_cents,
            COALESCE(SUM(gift_card_applied_cents), 0) AS gift_card_applied_cents
     FROM retail_sales
     WHERE status = 'paid' ${sinceClause}`
  ).get(...params);

  const refunded = db.prepare(
    `SELECT COUNT(*) AS count,
            COALESCE(SUM(total_cents), 0) AS total_cents
     FROM retail_sales
     WHERE status = 'refunded' ${sinceClause}`
  ).get(...params);

  const methodRows = db.prepare(
    `SELECT method, COUNT(*) AS count, COALESCE(SUM(total_cents), 0) AS total_cents
     FROM retail_sales
     WHERE status = 'paid' ${sinceClause}
     GROUP BY method`
  ).all(...params);

  const byMethod = { cash: 0, bank_transfer: 0, fps: 0, card: 0, gift_card: 0, other: 0 };
  for (const row of methodRows) {
    byMethod[row.method] = row.total_cents;
  }

  return {
    salesCount: paid.count,
    totalCents: paid.total_cents,
    giftCardAppliedCents: paid.gift_card_applied_cents,
    cashPaidCents: Math.max(0, paid.total_cents - paid.gift_card_applied_cents),
    refundedCount: refunded.count,
    refundedCents: refunded.total_cents,
    byMethod,
  };
}
