import { Router } from 'express';
import { getSetting, audit } from '../db/index.js';
import { requireAdmin } from '../services/auth.js';
import { localDateStr, resolveNow } from '../lib/time.js';
import { parseCsv } from '../services/importer.js';
import {
  LedgerError,
  OFFLINE_INVOICE_METHODS,
  SCHEME_HASH_CHAIN,
  recordInvoiceLedgerEntry,
  verifyInvoiceLedger,
  exportInvoiceLedgerPacket,
  reconcileBankTransfers,
  summarizeLedgerTotals,
  resolveLedgerSigningOptions,
  resolveLedgerVerifyOptions,
} from '../services/commerce.js';

const VALID_STATUS_FILTERS = new Set(['issued', 'settled', 'void']);
const MAX_RECONCILE_ROWS = 5000;
const DECIMAL_MONEY_RE = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/;
const UNSIGNED_INT_RE = /^\d+$/;

function parseDecimalCents(raw) {
  const s = String(raw ?? '').trim();
  const match = DECIMAL_MONEY_RE.exec(s);
  if (!match) return null;
  const clean = s.replace(/,/g, '');
  const [wholePart, fracPart = ''] = clean.split('.');
  const cents = Number(wholePart) * 100 + Number(fracPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  return cents;
}

function parseExactPositiveCents(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  const s = String(raw ?? '').trim();
  if (!UNSIGNED_INT_RE.test(s)) return null;
  const cents = Number(s);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

function parseTransferAmount(row, rowLabel, parseErrors) {
  const hasCentsField = row.amountCents !== undefined && row.amountCents !== null && String(row.amountCents).trim() !== '';
  const hasSnakeCents = row.amount_cents !== undefined && row.amount_cents !== null && String(row.amount_cents).trim() !== '';
  if (hasCentsField || hasSnakeCents) {
    const raw = hasCentsField ? row.amountCents : row.amount_cents;
    const cents = parseExactPositiveCents(raw);
    if (cents === null) {
      parseErrors.push(`${rowLabel}: invalid amount_cents "${String(raw).trim()}". Expected a positive integer.`);
      return NaN;
    }
    return cents;
  }
  if (row.amount !== undefined && row.amount !== null && String(row.amount).trim() !== '') {
    const cents = parseDecimalCents(row.amount);
    if (cents === null) {
      parseErrors.push(`${rowLabel}: invalid amount "${String(row.amount).trim()}". Expected a positive decimal with at most 2 fraction digits.`);
      return NaN;
    }
    return cents;
  }
  parseErrors.push(`${rowLabel}: missing amount or amount_cents.`);
  return NaN;
}

function lowerKeys(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    out[String(k).trim().toLowerCase()] = v;
  }
  return out;
}

export function parseReconcileInput(rawText, formatHint = 'auto') {
  const trimmed = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    return { error: 'Paste CSV rows or a JSON array of bank transfers.' };
  }
  const wantsJson = formatHint === 'json'
    || (formatHint !== 'csv' && (trimmed.startsWith('[') || trimmed.startsWith('{')));

  const parseErrors = [];
  let sourceRows;
  if (wantsJson) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { error: `Invalid JSON: ${err.message}` };
    }
    sourceRows = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.transfers) ? parsed.transfers : null);
    if (!sourceRows) {
      return { error: 'JSON payload must be an array of transfers or an object with a "transfers" array.' };
    }
    if (!sourceRows.length) {
      return { error: 'No transfer records found in JSON payload.' };
    }
  } else {
    const csvRows = parseCsv(trimmed);
    if (!csvRows.length) {
      return { error: 'No transfer rows found. Include a header row (id,reference,amount_cents,currency or id,reference,amount,currency).' };
    }
    const headers = Object.keys(lowerKeys(csvRows[0]));
    const hasAmountCol = headers.includes('amount_cents') || headers.includes('amountcents') || headers.includes('amount');
    const missing = ['id', 'reference', 'currency'].filter((col) => !headers.includes(col));
    if (!hasAmountCol) missing.push('amount_cents or amount');
    if (missing.length) {
      return { error: `CSV is missing required column(s): ${missing.join(', ')}.` };
    }
    sourceRows = csvRows.map((row) => {
      const lc = lowerKeys(row);
      return {
        id: lc.id,
        reference: lc.reference,
        currency: lc.currency,
        amount_cents: lc.amount_cents ?? lc.amountcents,
        amount: lc.amount,
      };
    });
  }

  if (sourceRows.length > MAX_RECONCILE_ROWS) {
    return { error: `Too many transfer rows (${sourceRows.length}). Maximum is ${MAX_RECONCILE_ROWS} per run.` };
  }

  const records = sourceRows.map((raw, idx) => {
    const rowLabel = wantsJson ? `Record ${idx + 1}` : `Row ${idx + 2}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      parseErrors.push(`${rowLabel}: expected an object.`);
      return { id: '', reference: '', currency: '', amountCents: NaN };
    }
    const amountCents = parseTransferAmount(raw, rowLabel, parseErrors);
    return {
      id: raw.id ?? '',
      reference: raw.reference ?? '',
      currency: raw.currency ?? '',
      amountCents,
    };
  });

  return { records, parseErrors };
}

export default function adminLedgerRoutes(services, { env = process.env } = {}) {
  const { db } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  const isOwner = (req, res) => {
    const me = res.locals.user || (req.session.userId
      ? db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.session.userId)
      : null);
    return Boolean(me && me.role === 'owner');
  };

  function buildLedgerViewModel(req, res, overrides = {}) {
    const rawMethod = typeof req.query.method === 'string' ? req.query.method.trim().toLowerCase() : '';
    const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : '';
    const filterMethod = OFFLINE_INVOICE_METHODS.has(rawMethod) ? rawMethod : '';
    const filterStatus = VALID_STATUS_FILTERS.has(rawStatus) ? rawStatus : '';

    const clauses = [];
    const params = [];
    if (filterMethod) { clauses.push('il.method = ?'); params.push(filterMethod); }
    if (filterStatus) { clauses.push('il.status = ?'); params.push(filterStatus); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

    const entries = db.prepare(
      `SELECT il.*, c.name AS client_name, c.email AS client_email
       FROM invoice_ledger il
       LEFT JOIN clients c ON c.id = il.client_id
       ${where}
       ORDER BY il.seq DESC`
    ).all(...params);
    const allEntries = db.prepare('SELECT currency, method, amount_cents, status FROM invoice_ledger ORDER BY seq ASC').all();
    const totals = summarizeLedgerTotals(allEntries);
    const verifyOpts = resolveLedgerVerifyOptions(env);
    const verification = verifyInvoiceLedger(db, verifyOpts);
    const signOpts = resolveLedgerSigningOptions(env);
    const activeScheme = signOpts.signingKey ? 'ed25519-dsse-v1' : 'hmac-sha256-v1';
    const clients = db.prepare('SELECT id, name, email FROM clients ORDER BY name ASC, id ASC').all();

    return {
      title: 'Invoice Ledger',
      entries,
      totalCount: allEntries.length,
      totals,
      verification,
      activeScheme,
      filterMethod,
      filterStatus,
      clients,
      isOwner: isOwner(req, res),
      issueError: null,
      issueForm: {},
      reconcileReport: null,
      reconcileError: null,
      reconcileParseErrors: [],
      reconcileInput: '',
      reconcileFormat: 'auto',
      ...overrides,
    };
  }

  r.get('/', (req, res) => {
    res.render('admin/ledger', buildLedgerViewModel(req, res));
  });

  // Strictly append-only: manual issued, settled, and void entries call
  // recordInvoiceLedgerEntry and never UPDATE existing hash-chained rows.
  r.post('/issue', (req, res) => {
    const b = req.body || {};
    const method = String(b.method || '').trim().toLowerCase();
    const status = String(b.status || 'issued').trim().toLowerCase();
    const currency = String(b.currency || getSetting(db, 'currency', 'HKD')).trim().toUpperCase();
    const reference = String(b.reference || '').trim();
    const description = String(b.description || '').trim();
    const rawClientId = String(b.client_id || '').trim();
    const rawAmount = String(b.amount ?? '').trim();
    const rawAmountCents = String(b.amount_cents ?? '').trim();

    let clientId = null;
    if (rawClientId !== '') {
      const parsedId = Number(rawClientId);
      if (!Number.isInteger(parsedId) || parsedId <= 0
          || !db.prepare('SELECT id FROM clients WHERE id = ?').get(parsedId)) {
        return res.status(400).render('admin/ledger', buildLedgerViewModel(req, res, {
          issueError: 'Selected client was not found.',
          issueForm: b,
        }));
      }
      clientId = parsedId;
    }

    const amountCents = rawAmount !== ''
      ? parseDecimalCents(rawAmount)
      : (rawAmountCents !== '' ? parseExactPositiveCents(rawAmountCents) : null);
    if (amountCents === null) {
      return res.status(400).render('admin/ledger', buildLedgerViewModel(req, res, {
        issueError: 'Enter a positive amount with at most 2 decimal places.',
        issueForm: b,
      }));
    }

    const issuedAt = resolveNow(services.now).toISOString().replace(/\.\d{3}Z$/, 'Z');
    try {
      const entry = recordInvoiceLedgerEntry(
        db,
        {
          clientId,
          method,
          amountCents,
          currency,
          reference,
          description,
          status,
          issuedBy: who(req),
          issuedAt,
        },
        resolveLedgerSigningOptions(env)
      );
      audit(db, who(req), 'ledger_issue', `invoice:${entry.invoice_no} seq:${entry.seq} status:${entry.status}`);
      req.session.flash = `Recorded ${entry.invoice_no} (seq #${entry.seq}, ${entry.status}).`;
      return res.redirect('/admin/ledger');
    } catch (err) {
      if (err instanceof LedgerError) {
        return res.status(400).render('admin/ledger', buildLedgerViewModel(req, res, {
          issueError: err.message,
          issueForm: b,
        }));
      }
      throw err;
    }
  });

  r.get('/export.json', (req, res) => {
    if (!isOwner(req, res)) {
      return res.status(403).render('error', {
        title: 'Forbidden',
        message: 'Only the studio owner can export signed invoice ledger packets.',
      });
    }
    const requestedScheme = typeof req.query.scheme === 'string' ? req.query.scheme.trim() : '';
    let signOpts;
    if (!requestedScheme) {
      signOpts = resolveLedgerSigningOptions(env);
    } else if (requestedScheme === SCHEME_HASH_CHAIN) {
      signOpts = { scheme: SCHEME_HASH_CHAIN };
    } else {
      return res.status(400).render('error', {
        title: 'Invalid export scheme',
        message: 'Unsupported export scheme requested.',
      });
    }
    const packet = exportInvoiceLedgerPacket(db, signOpts);
    audit(db, who(req), 'ledger_export', `entries:${packet.entry_count} scheme:${packet.attestation.scheme}`);
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const dateStamp = localDateStr(tz, resolveNow(services.now));
    res.setHeader('Content-Disposition', `attachment; filename="invoice-ledger-${dateStamp}.json"`);
    res.type('application/json').send(JSON.stringify(packet, null, 2));
  });

  r.post('/reconcile', (req, res) => {
    const b = req.body || {};
    const reconcileInput = String(b.payload ?? '');
    const reconcileFormat = ['auto', 'csv', 'json'].includes(b.format) ? b.format : 'auto';
    const parsed = parseReconcileInput(reconcileInput, reconcileFormat);
    if (parsed.error) {
      return res.status(400).render('admin/ledger', buildLedgerViewModel(req, res, {
        reconcileError: parsed.error,
        reconcileInput,
        reconcileFormat,
      }));
    }
    const report = reconcileBankTransfers(db, parsed.records);
    audit(db, who(req), 'ledger_reconcile', `matched:${report.matched} exceptions:${report.exceptions} issues:${report.issues.length}`);
    return res.render('admin/ledger', buildLedgerViewModel(req, res, {
      reconcileReport: report,
      reconcileParseErrors: parsed.parseErrors,
      reconcileInput,
      reconcileFormat,
    }));
  });

  return r;
}
