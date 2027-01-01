import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import { resolveNow } from '../lib/time.js';
import { csvCell } from '../lib/csv.js';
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
} from '../services/pos.js';

function parseCartItems(body) {
  const rawJson = String(body.cart_json || '').trim();
  if (rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new PosError('invalid_cart', 'Invalid cart payload.');
    }
    if (!Array.isArray(parsed)) {
      throw new PosError('invalid_cart', 'Invalid cart payload.');
    }
    if (parsed.length > 200) {
      throw new PosError('invalid_cart', 'Too many items in cart.');
    }
    return parsed
      .map((entry) => ({
        productId: Number(entry?.productId ?? entry?.product_id),
        qty: Number(entry?.qty),
      }))
      .filter((entry) => entry.qty !== 0);
  }

  const MAX_CART_ITEMS = 200;
  const rawIds = body.product_id ?? body['product_id[]'];
  const rawQtys = body.qty ?? body['qty[]'];
  const ids = Array.isArray(rawIds)
    ? rawIds.slice(0, MAX_CART_ITEMS)
    : (rawIds !== undefined && typeof rawIds !== 'object' ? [rawIds] : []);
  const qtys = Array.isArray(rawQtys)
    ? rawQtys.slice(0, MAX_CART_ITEMS)
    : (rawQtys !== undefined && typeof rawQtys !== 'object' ? [rawQtys] : []);

  const items = [];
  const count = Math.min(ids.length, MAX_CART_ITEMS);
  for (let i = 0; i < count; i++) {
    const qtyRaw = qtys[i];
    if (qtyRaw === undefined || qtyRaw === null || String(qtyRaw).trim() === '') continue;
    const qty = Number(qtyRaw);
    if (qty === 0) continue;
    items.push({
      productId: Number(ids[i]),
      qty,
    });
  }
  return items;
}

export default function adminPosRoutes(services, { env = process.env } = {}) {
  const { db } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  r.get('/', (req, res) => {
    const products = listProducts(db, { includeInactive: true });
    const activeProducts = products.filter((p) => p.active);
    const lowStock = lowStockProducts(db);
    const clients = db.prepare('SELECT id, name, email FROM clients ORDER BY name ASC, id ASC').all();
    const sales = listRecentSales(db, { limit: 30 });
    const summary = retailRevenueSummary(db);
    res.render('admin/pos', {
      title: 'Retail POS',
      products,
      activeProducts,
      lowStock,
      clients,
      sales,
      summary,
    });
  });

  r.post('/products', (req, res) => {
    const b = req.body || {};
    let priceCents;
    if (b.price !== undefined && String(b.price).trim() !== '') {
      const parsed = Number(b.price);
      if (!Number.isFinite(parsed) || parsed < 0) {
        req.session.flash = 'Price must be 0 or greater.';
        return res.redirect('/admin/pos');
      }
      priceCents = Math.round(parsed * 100);
    } else if (b.price_cents !== undefined && String(b.price_cents).trim() !== '') {
      priceCents = Number(b.price_cents);
    } else {
      req.session.flash = 'Price is required.';
      return res.redirect('/admin/pos');
    }

    const stockQty = b.stock_qty === undefined || String(b.stock_qty).trim() === '' ? 0 : Number(b.stock_qty);
    const lowStockThreshold = b.low_stock_threshold === undefined || String(b.low_stock_threshold).trim() === ''
      ? 3
      : Number(b.low_stock_threshold);

    try {
      const product = createProduct(db, {
        sku: b.sku,
        name: b.name,
        category: b.category,
        priceCents,
        stockQty,
        lowStockThreshold,
      }, who(req));
      req.session.flash = `Product ${product.name} (${product.sku}) added.`;
    } catch (err) {
      if (err instanceof PosError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect('/admin/pos');
  });

  r.post('/products/:id/stock', (req, res) => {
    const id = Number(req.params.id);
    const b = req.body || {};
    try {
      let product;
      if (b.delta !== undefined && String(b.delta).trim() !== '') {
        product = adjustStock(db, id, Number(b.delta), who(req));
      } else if (b.stock_qty !== undefined && String(b.stock_qty).trim() !== '') {
        product = updateStock(db, id, Number(b.stock_qty), who(req));
      } else {
        req.session.flash = 'Enter a stock quantity or adjustment.';
        return res.redirect('/admin/pos');
      }
      req.session.flash = `Stock updated for ${product.name}: ${product.stock_qty} in stock.`;
    } catch (err) {
      if (err instanceof PosError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect('/admin/pos');
  });

  r.post('/products/:id/toggle', (req, res) => {
    const id = Number(req.params.id);
    try {
      const product = toggleProduct(db, id, who(req));
      req.session.flash = `${product.name} is now ${product.active ? 'active' : 'inactive'}.`;
    } catch (err) {
      if (err instanceof PosError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect('/admin/pos');
  });

  r.post('/checkout', (req, res) => {
    const b = req.body || {};
    try {
      const items = parseCartItems(b);
      const rawClientId = b.client_id === undefined || b.client_id === null ? '' : String(b.client_id).trim();
      let clientId = null;
      if (rawClientId !== '') {
        const parsed = Number(rawClientId);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new PosError('invalid_client', 'Selected client is invalid.');
        }
        clientId = parsed;
      }
      const sale = recordRetailSale(db, {
        items,
        clientId,
        method: b.method || 'cash',
        giftCardCode: b.gift_card_code || '',
        reference: b.reference || '',
        staffEmail: who(req),
        notes: b.notes || '',
      }, {
        nowIso: resolveNow(services.now).toISOString(),
        tz: res.locals.tz,
        env,
      });
      req.session.flash = `Sale #${sale.id} completed (${res.locals.fmtMoney(sale.total_cents)}).`;
      return res.redirect(`/admin/pos/sales/${sale.id}`);
    } catch (err) {
      if (err instanceof PosError) {
        req.session.flash = err.message;
        return res.redirect('/admin/pos');
      }
      throw err;
    }
  });

  r.get('/sales.csv', (req, res) => {
    const sales = listRecentSales(db, { limit: 500 });
    const headers = [
      'sale_id', 'created_at', 'status', 'client_name', 'client_email',
      'method', 'gift_card_code', 'gift_card_applied_cents', 'total_cents',
      'currency', 'staff_email', 'items', 'notes',
    ];
    const rows = sales.map((s) => ({
      sale_id: s.id,
      created_at: s.created_at,
      status: s.status,
      client_name: s.client_name || 'Walk-in',
      client_email: s.client_email || '',
      method: s.method,
      gift_card_code: s.gift_card_code || '',
      gift_card_applied_cents: s.gift_card_applied_cents,
      total_cents: s.total_cents,
      currency: s.currency,
      staff_email: s.staff_email,
      items: s.items.map((it) => `${it.product_name} x${it.qty}`).join('; '),
      notes: s.notes,
    }));
    const csv = [
      headers.join(','),
      ...rows.map((row) => headers.map((h) => csvCell(row[h])).join(',')),
    ].join('\r\n');
    res.setHeader('Content-Disposition', 'attachment; filename="retail-sales.csv"');
    res.type('text/csv').send(csv);
  });

  r.get('/sales/:id', (req, res) => {
    const sale = getSaleWithItems(db, Number(req.params.id));
    if (!sale) {
      return res.status(404).render('error', { title: 'Not found', message: 'Receipt not found.' });
    }
    res.render('admin/pos_receipt', {
      title: `Receipt #${sale.id}`,
      sale,
    });
  });

  r.post('/sales/:id/refund', (req, res) => {
    const id = Number(req.params.id);
    try {
      const result = refundRetailSale(db, id, who(req));
      if (result.alreadyRefunded) {
        req.session.flash = `Sale #${result.sale.id} was already refunded.`;
      } else {
        req.session.flash = `Sale #${result.sale.id} refunded and items restocked.`;
      }
      if (req.body && req.body.return_to === 'receipt') {
        return res.redirect(`/admin/pos/sales/${result.sale.id}`);
      }
    } catch (err) {
      if (err instanceof PosError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect('/admin/pos');
  });

  return r;
}
