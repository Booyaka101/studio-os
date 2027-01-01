// Commerce helpers: intro-offer eligibility, promo validation, atomic redemption,
// and a tamper-evident signed/hash-chained cash & bank-transfer invoice ledger.
import crypto from 'node:crypto';
import { getSetting } from '../db/index.js';
import { localDateStr, utcNow } from '../lib/time.js';

export const LEDGER_FORMAT = 'studio-os-invoice-ledger-v1';
export const LEDGER_DSSE_TYPE = 'application/vnd.studio-os.invoice-ledger+json';
export const GENESIS_CHAIN_SHA256 = '0'.repeat(64);
export const SCHEME_HASH_CHAIN = 'hash-chain-only';
export const SCHEME_HMAC_SHA256 = 'hmac-sha256-v1';
export const SCHEME_ED25519_DSSE = 'ed25519-dsse-v1';
export const SUPPORTED_LEDGER_SCHEMES = Object.freeze([
  SCHEME_HASH_CHAIN,
  SCHEME_HMAC_SHA256,
  SCHEME_ED25519_DSSE,
]);
export const OFFLINE_INVOICE_METHODS = new Set(['cash', 'bank_transfer', 'fps']);
const VALID_INVOICE_STATUSES = new Set(['issued', 'settled', 'void']);
const CURRENCY_RE = /^[A-Z]{3}$/;
const MIN_HMAC_KEY_BYTES = 16;

export class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

/**
 * Return true iff no client with this email has any rows in passes, memberships,
 * or paid payments.
 */
export function isEligibleForIntro(db, email) {
  const clean = String(email || '').trim().toLowerCase();
  if (!clean) return false;
  const client = db.prepare('SELECT id FROM clients WHERE email = ?').get(clean);
  if (!client) return true;

  if (db.prepare('SELECT 1 FROM passes WHERE client_id = ? LIMIT 1').get(client.id)) return false;
  if (db.prepare('SELECT 1 FROM memberships WHERE client_id = ? LIMIT 1').get(client.id)) return false;
  if (db.prepare("SELECT 1 FROM payments WHERE client_id = ? AND status = 'paid' LIMIT 1").get(client.id)) {
    return false;
  }
  return true;
}

/**
 * Validate a promo code against scope, active flag, expiry date, and usage cap.
 * Returns { valid, promo?, discountCents, finalCents, error? }.
 */
export function validatePromo(db, rawCode, kind, baseAmountCents, { tz, nowIso } = {}) {
  const base = Math.max(0, Math.round(Number(baseAmountCents) || 0));
  const code = String(rawCode || '').trim();
  if (!code) {
    return { valid: false, discountCents: 0, finalCents: base, error: 'Please enter a promo code.' };
  }

  const promo = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code);
  if (!promo) {
    return { valid: false, discountCents: 0, finalCents: base, error: 'Promo code not found.' };
  }
  if (!promo.active) {
    return { valid: false, promo, discountCents: 0, finalCents: base, error: 'This promo code is inactive.' };
  }

  const studioTz = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const todayLocal = localDateStr(studioTz, nowIso || new Date());
  if (promo.expires_on && promo.expires_on < todayLocal) {
    return { valid: false, promo, discountCents: 0, finalCents: base, error: 'This promo code has expired.' };
  }
  if (promo.max_uses !== null && promo.uses_count >= promo.max_uses) {
    return {
      valid: false,
      promo,
      discountCents: 0,
      finalCents: base,
      error: 'This promo code has reached its maximum number of uses.',
    };
  }
  if (promo.applies_to !== 'all' && promo.applies_to !== kind) {
    return {
      valid: false,
      promo,
      discountCents: 0,
      finalCents: base,
      error: 'This promo code does not apply to this purchase.',
    };
  }

  let discountCents = 0;
  if (promo.discount_type === 'percent') {
    const pct = Math.min(100, Math.max(1, Number(promo.discount_value) || 0));
    discountCents = Math.round((base * pct) / 100);
  } else {
    discountCents = Math.min(base, Math.max(0, Number(promo.discount_value) || 0));
  }
  const finalCents = Math.max(0, base - discountCents);

  return { valid: true, promo, discountCents, finalCents };
}

/**
 * Atomically increment uses_count if under max_uses. Returns true iff updated.
 */
export function redeemPromo(db, promoId) {
  if (!promoId) return false;
  const r = db.prepare(
    'UPDATE promo_codes SET uses_count = uses_count + 1 WHERE id = ? AND (max_uses IS NULL OR uses_count < max_uses)'
  ).run(promoId);
  return r.changes === 1;
}

/** Deterministic sorted-key canonical JSON string (matches doze fingerprint convention). */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys
    .filter((k) => value[k] !== undefined)
    .map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k]))
    .join(',') + '}';
}

/** SHA-256 hex digest of a canonical JSON representation (or raw Buffer/string). */
export function sha256Hex(value) {
  const raw = Buffer.isBuffer(value) ? value : Buffer.from(canonicalJson(value), 'utf8');
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/** DSSE v1.0 Pre-Authentication Encoding: "DSSEv1 <len(type)> <type> <len(body)> <body>". */
export function dssePae(payloadType, payloadBytes) {
  if (typeof payloadType !== 'string' || !payloadType) {
    throw new LedgerError('invalid_payload_type', 'DSSE payloadType must be a non-empty string.');
  }
  const typeBuf = Buffer.from(payloadType, 'utf8');
  const bodyBuf = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(String(payloadBytes), 'utf8');
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBuf.length} `, 'utf8'),
    typeBuf,
    Buffer.from(` ${bodyBuf.length} `, 'utf8'),
    bodyBuf,
  ]);
}

function normalizeHmacSecret(secret) {
  const buf = Buffer.isBuffer(secret) ? secret : (typeof secret === 'string' ? Buffer.from(secret, 'utf8') : null);
  if (!buf || buf.length < MIN_HMAC_KEY_BYTES) {
    throw new LedgerError('invalid_hmac_key', `HMAC secret must be at least ${MIN_HMAC_KEY_BYTES} bytes.`);
  }
  return buf;
}

function loadEd25519Key(key, kind) {
  if (!key) throw new LedgerError('invalid_key', `Missing Ed25519 ${kind} key.`);
  try {
    const obj = typeof key === 'string' || Buffer.isBuffer(key)
      ? (kind === 'private' ? crypto.createPrivateKey(key) : crypto.createPublicKey(key))
      : key;
    if (!obj || obj.asymmetricKeyType !== 'ed25519') {
      throw new LedgerError('invalid_key', `Expected an Ed25519 ${kind} key.`);
    }
    return obj;
  } catch (err) {
    if (err instanceof LedgerError) throw err;
    throw new LedgerError('invalid_key', `Invalid Ed25519 ${kind} key: ${err.message}`);
  }
}

/** Deterministic SHA-256 key identifier derived from an Ed25519 SPKI DER public key. */
export function ed25519KeyId(key) {
  const pub = typeof key === 'object' && key !== null && key.type === 'private'
    ? crypto.createPublicKey(key)
    : loadEd25519Key(key, 'public');
  const spki = pub.export({ type: 'spki', format: 'der' });
  return 'sha256:' + crypto.createHash('sha256').update(spki).digest('hex').slice(0, 32);
}

function decodeStrictBase64(text) {
  if (typeof text !== 'string' || !text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    return null;
  }
  const buf = Buffer.from(text, 'base64');
  return buf.toString('base64') === text ? buf : null;
}

function resolveSigningConfig(db, { signingKey, hmacKey, useAppSecret = false, keyId, scheme } = {}) {
  const effectiveHmac = hmacKey ?? (useAppSecret ? getSetting(db, 'app_secret', '') : undefined);
  if (signingKey && effectiveHmac) {
    throw new LedgerError('conflicting_keys', 'Provide either signingKey (Ed25519) or hmacKey, not both.');
  }
  if (scheme && !SUPPORTED_LEDGER_SCHEMES.includes(scheme)) {
    throw new LedgerError('unsupported_scheme', `Unsupported attestation scheme "${scheme}".`);
  }
  const chosen = scheme || (signingKey ? SCHEME_ED25519_DSSE : (effectiveHmac ? SCHEME_HMAC_SHA256 : SCHEME_HASH_CHAIN));
  if (chosen === SCHEME_ED25519_DSSE && !signingKey) {
    throw new LedgerError('missing_key', 'scheme="ed25519-dsse-v1" requires signingKey.');
  }
  if (chosen === SCHEME_HMAC_SHA256 && !effectiveHmac) {
    throw new LedgerError('missing_key', 'scheme="hmac-sha256-v1" requires hmacKey or useAppSecret.');
  }
  if (chosen === SCHEME_HASH_CHAIN && (signingKey || effectiveHmac)) {
    throw new LedgerError('conflicting_keys', 'scheme="hash-chain-only" cannot be combined with a key.');
  }
  if (chosen === SCHEME_ED25519_DSSE) {
    const priv = loadEd25519Key(signingKey, 'private');
    return { scheme: chosen, priv, keyId: keyId || ed25519KeyId(priv) };
  }
  if (chosen === SCHEME_HMAC_SHA256) {
    return { scheme: chosen, hmacSecret: normalizeHmacSecret(effectiveHmac), keyId: keyId || 'hmac-sha256' };
  }
  return { scheme: chosen, keyId: '' };
}

function signStatement(statement, cfg) {
  if (cfg.scheme === SCHEME_HASH_CHAIN) {
    return { scheme: SCHEME_HASH_CHAIN, keyId: '', signature: '', envelope: null };
  }
  const payloadBytes = Buffer.from(canonicalJson(statement), 'utf8');
  const pae = dssePae(LEDGER_DSSE_TYPE, payloadBytes);
  const sigBytes = cfg.scheme === SCHEME_ED25519_DSSE
    ? crypto.sign(null, pae, cfg.priv)
    : crypto.createHmac('sha256', cfg.hmacSecret).update(pae).digest();
  const signature = sigBytes.toString('base64');
  const envelope = {
    payloadType: LEDGER_DSSE_TYPE,
    payload: payloadBytes.toString('base64'),
    signatures: [{ keyid: cfg.keyId, sig: signature }],
  };
  return { scheme: cfg.scheme, keyId: cfg.keyId, signature, envelope };
}

function verifyStatementSignature(statement, { scheme, keyId, signature, envelope }, opts = {}) {
  const { publicKey, hmacKey, requireScheme, expectedKeyId } = opts;
  if (publicKey && hmacKey) {
    return { ok: false, code: 'conflicting_keys', message: 'Provide either publicKey or hmacKey, not both.' };
  }
  if (!SUPPORTED_LEDGER_SCHEMES.includes(scheme)) {
    return { ok: false, code: 'unsupported_scheme', message: `Unsupported attestation scheme "${scheme}".` };
  }
  const enforced = requireScheme || (publicKey ? SCHEME_ED25519_DSSE : (hmacKey ? SCHEME_HMAC_SHA256 : null));
  if (enforced && scheme !== enforced) {
    return { ok: false, code: 'scheme_downgrade', message: `Expected attestation scheme "${enforced}", got "${scheme}".` };
  }
  if (scheme === SCHEME_HASH_CHAIN) {
    if (signature || envelope) {
      return { ok: false, code: 'unexpected_signature', message: 'Unsigned scheme cannot carry a signature.' };
    }
    return { ok: true };
  }
  if (expectedKeyId && keyId !== expectedKeyId) {
    return { ok: false, code: 'key_mismatch', message: `Expected key_id "${expectedKeyId}", got "${keyId}".` };
  }

  const expectedPayload = Buffer.from(canonicalJson(statement), 'utf8');
  let sigB64 = signature;
  if (envelope) {
    if (envelope.payloadType !== LEDGER_DSSE_TYPE || !Array.isArray(envelope.signatures) || envelope.signatures.length !== 1) {
      return { ok: false, code: 'invalid_envelope', message: 'Malformed DSSE envelope.' };
    }
    const decodedPayload = decodeStrictBase64(envelope.payload);
    if (!decodedPayload || !decodedPayload.equals(expectedPayload)) {
      return { ok: false, code: 'payload_mismatch', message: 'DSSE envelope payload does not match statement.' };
    }
    if (expectedKeyId && envelope.signatures[0].keyid !== expectedKeyId) {
      return { ok: false, code: 'key_mismatch', message: `Envelope keyid "${envelope.signatures[0].keyid}" does not match "${expectedKeyId}".` };
    }
    sigB64 = envelope.signatures[0].sig;
  }

  const sigBytes = decodeStrictBase64(sigB64);
  if (!sigBytes) return { ok: false, code: 'invalid_signature_encoding', message: 'Signature is not valid canonical base64.' };
  const pae = dssePae(LEDGER_DSSE_TYPE, expectedPayload);

  if (scheme === SCHEME_ED25519_DSSE) {
    if (!publicKey) return { ok: false, code: 'missing_key', message: 'Ed25519 publicKey is required to verify ed25519-dsse-v1.' };
    const pub = loadEd25519Key(publicKey, 'public');
    const valid = crypto.verify(null, pae, pub, sigBytes);
    return valid ? { ok: true } : { ok: false, code: 'signature_invalid', message: 'Ed25519 signature verification failed.' };
  }

  if (!hmacKey) return { ok: false, code: 'missing_key', message: 'hmacKey is required to verify hmac-sha256-v1.' };
  const secret = normalizeHmacSecret(hmacKey);
  const expectedMac = crypto.createHmac('sha256', secret).update(pae).digest();
  if (sigBytes.length !== expectedMac.length || !crypto.timingSafeEqual(sigBytes, expectedMac)) {
    return { ok: false, code: 'signature_invalid', message: 'HMAC-SHA256 verification failed.' };
  }
  return { ok: true };
}

function entryCanonicalFields(row) {
  return {
    invoice_no: row.invoice_no,
    payment_id: row.payment_id ?? null,
    client_id: row.client_id ?? null,
    method: row.method,
    amount_cents: row.amount_cents,
    currency: row.currency,
    reference: row.reference,
    description: row.description,
    status: row.status,
    issued_by: row.issued_by,
    issued_at: row.issued_at,
  };
}

function computeChainHash(canonicalFields, entrySha256, prevChainSha256) {
  return sha256Hex({ ...canonicalFields, entry_sha256: entrySha256, prev_chain_sha256: prevChainSha256 });
}

function entryStatement(row) {
  return {
    format: LEDGER_FORMAT,
    invoice_no: row.invoice_no,
    entry_sha256: row.entry_sha256,
    prev_chain_sha256: row.prev_chain_sha256,
    chain_sha256: row.chain_sha256,
  };
}

/**
 * Append a cash or bank-transfer/FPS invoice entry into the tamper-evident hash chain.
 * Runs inside an immediate SQLite transaction so prev_chain_sha256 and invoice numbers serialize cleanly.
 */
export function recordInvoiceLedgerEntry(db, input, options = {}) {
  const method = String(input?.method || '').trim().toLowerCase();
  if (!OFFLINE_INVOICE_METHODS.has(method)) {
    throw new LedgerError('invalid_method', 'Invoice ledger method must be cash, bank_transfer, or fps.');
  }
  const amountCents = Number(input?.amountCents);
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new LedgerError('invalid_amount', 'amountCents must be a positive integer number of cents.');
  }
  const currency = String(input?.currency || getSetting(db, 'currency', 'HKD')).trim().toUpperCase();
  if (!CURRENCY_RE.test(currency)) {
    throw new LedgerError('invalid_currency', 'currency must be a 3-letter uppercase ISO code.');
  }
  const reference = String(input?.reference ?? '').trim();
  if ((method === 'bank_transfer' || method === 'fps') && !reference) {
    throw new LedgerError('missing_reference', 'Bank transfer and FPS invoices require a non-empty transfer reference.');
  }
  const status = String(input?.status || 'issued').trim().toLowerCase();
  if (!VALID_INVOICE_STATUSES.has(status)) {
    throw new LedgerError('invalid_status', 'Invoice status must be issued, settled, or void.');
  }
  const issuedAt = String(input?.issuedAt || utcNow()).trim();
  const year = issuedAt.slice(0, 4);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(issuedAt)) {
    throw new LedgerError('invalid_timestamp', 'issuedAt must be a UTC ISO-8601 timestamp (YYYY-MM-DDTHH:MM:SSZ).');
  }
  const signCfg = resolveSigningConfig(db, options);

  return db.transaction(() => {
    const prevRow = db.prepare('SELECT seq, chain_sha256 FROM invoice_ledger ORDER BY seq DESC LIMIT 1').get();
    const nextSeq = prevRow ? prevRow.seq + 1 : 1;
    const prevChain = prevRow ? prevRow.chain_sha256 : GENESIS_CHAIN_SHA256;
    const invoiceNo = input?.invoiceNo
      ? String(input.invoiceNo).trim()
      : `INV-${year}-${String(nextSeq).padStart(6, '0')}`;
    if (!invoiceNo) throw new LedgerError('invalid_invoice_no', 'invoiceNo must be non-empty.');

    const fields = {
      invoice_no: invoiceNo,
      payment_id: input?.paymentId ?? null,
      client_id: input?.clientId ?? null,
      method,
      amount_cents: amountCents,
      currency,
      reference,
      description: String(input?.description ?? '').trim(),
      status,
      issued_by: String(input?.issuedBy ?? '').trim(),
      issued_at: issuedAt,
    };
    const entrySha = sha256Hex(fields);
    const chainSha = computeChainHash(fields, entrySha, prevChain);
    const stmt = entryStatement({
      invoice_no: invoiceNo,
      entry_sha256: entrySha,
      prev_chain_sha256: prevChain,
      chain_sha256: chainSha,
    });
    const signed = signStatement(stmt, signCfg);

    const info = db.prepare(
      `INSERT INTO invoice_ledger
       (invoice_no, payment_id, client_id, method, amount_cents, currency, reference, description,
        status, issued_by, issued_at, prev_chain_sha256, entry_sha256, chain_sha256,
        attestation_scheme, key_id, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      fields.invoice_no, fields.payment_id, fields.client_id, fields.method, fields.amount_cents,
      fields.currency, fields.reference, fields.description, fields.status, fields.issued_by,
      fields.issued_at, prevChain, entrySha, chainSha, signed.scheme, signed.keyId, signed.signature
    );
    const stored = db.prepare('SELECT * FROM invoice_ledger WHERE seq = ?').get(info.lastInsertRowid);
    return { ...stored, dsse_envelope: signed.envelope };
  })();
}

function verifyRowsChain(rows, verifyOpts) {
  const errors = [];
  let expectedPrev = GENESIS_CHAIN_SHA256;
  let expectedSeq = 1;
  for (const row of rows) {
    if (row.seq !== expectedSeq) {
      errors.push({ seq: row.seq, invoice_no: row.invoice_no, code: 'seq_gap', message: `Expected seq ${expectedSeq}, found ${row.seq}.` });
    }
    expectedSeq = row.seq + 1;

    const fields = entryCanonicalFields(row);
    const computedEntry = sha256Hex(fields);
    if (row.entry_sha256 !== computedEntry) {
      errors.push({ seq: row.seq, invoice_no: row.invoice_no, code: 'entry_tampered', message: 'Entry digest does not match stored fields.' });
    }
    if (row.prev_chain_sha256 !== expectedPrev) {
      errors.push({ seq: row.seq, invoice_no: row.invoice_no, code: 'broken_link', message: 'prev_chain_sha256 does not match previous chain head.' });
    }
    const computedChain = computeChainHash(fields, row.entry_sha256, row.prev_chain_sha256);
    if (row.chain_sha256 !== computedChain) {
      errors.push({ seq: row.seq, invoice_no: row.invoice_no, code: 'chain_tampered', message: 'chain_sha256 does not match entry + previous link.' });
    }
    const sigCheck = verifyStatementSignature(
      entryStatement(row),
      { scheme: row.attestation_scheme, keyId: row.key_id, signature: row.signature },
      verifyOpts
    );
    if (!sigCheck.ok) {
      errors.push({ seq: row.seq, invoice_no: row.invoice_no, code: sigCheck.code, message: sigCheck.message });
    }
    expectedPrev = row.chain_sha256;
  }
  return { ok: errors.length === 0, count: rows.length, genesisSha256: GENESIS_CHAIN_SHA256, headChainSha256: expectedPrev, errors };
}

/**
 * Verify every hash link and cryptographic signature in `invoice_ledger`.
 * Never silently downgrades: supplying `publicKey` requires `ed25519-dsse-v1`, supplying `hmacKey`
 * (or `useAppSecret: true`) requires `hmac-sha256-v1`, and signed rows fail closed if no key is given.
 */
export function verifyInvoiceLedger(db, options = {}) {
  const effectiveHmac = options.hmacKey ?? (options.useAppSecret ? getSetting(db, 'app_secret', '') : undefined);
  const rows = db.prepare('SELECT * FROM invoice_ledger ORDER BY seq ASC').all();
  return verifyRowsChain(rows, { ...options, hmacKey: effectiveHmac });
}

function resolveLedgerEnvOptions(env = process.env, { forVerify = false } = {}) {
  const rawPem = String(env?.LEDGER_ED25519_PRIVATE_KEY_PEM || '').trim();
  if (!rawPem) return { useAppSecret: true };
  const pem = rawPem.replace(/\\n/g, '\n');
  return forVerify
    ? { publicKey: crypto.createPublicKey(loadEd25519Key(pem, 'private')) }
    : { signingKey: pem };
}

export const resolveLedgerSigningOptions = (env) => resolveLedgerEnvOptions(env);
export const resolveLedgerVerifyOptions = (env) => resolveLedgerEnvOptions(env, { forVerify: true });

/**
 * Append an invoice ledger entry when a paid offline payment has positive amount.
 * Returns the stored ledger row, or null for non-offline methods or zero-amount comps.
 */
export function recordOfflinePaymentLedger(db, {
  paymentId = null,
  clientId = null,
  method,
  amountCents,
  currency,
  reference = '',
  fallbackRef = '',
  description = '',
  staffEmail = '',
  status = 'settled',
  issuedAt,
  env = process.env,
} = {}) {
  const cleanMethod = String(method || '').trim().toLowerCase();
  const cents = Number(amountCents);
  if (!OFFLINE_INVOICE_METHODS.has(cleanMethod) || !Number.isInteger(cents) || cents <= 0) {
    return null;
  }
  const cleanRef = String(reference ?? '').trim() || String(fallbackRef ?? '').trim();
  const cleanIssuedAt = issuedAt
    ? new Date(issuedAt).toISOString().replace(/\.\d{3}Z$/, 'Z')
    : utcNow();
  return recordInvoiceLedgerEntry(
    db,
    {
      paymentId: paymentId ?? null,
      clientId: clientId ?? null,
      method: cleanMethod,
      amountCents: cents,
      currency,
      reference: cleanRef,
      description,
      status,
      issuedBy: staffEmail,
      issuedAt: cleanIssuedAt,
    },
    resolveLedgerSigningOptions(env)
  );
}

export function summarizeLedgerTotals(rows) {
  const totals = {};
  for (const row of rows) {
    if (row.status === 'void') continue;
    const key = `${row.currency}:${row.method}`;
    totals[key] = (totals[key] || 0) + row.amount_cents;
  }
  return totals;
}

/**
 * Export a portable, tamper-evident JSON audit packet of the cash & bank-transfer invoice ledger,
 * signed with DSSE v1.0 Ed25519 or HMAC-SHA256 (or explicit hash-chain-only).
 */
export function exportInvoiceLedgerPacket(db, options = {}) {
  const signCfg = resolveSigningConfig(db, options);
  const rows = db.prepare('SELECT * FROM invoice_ledger ORDER BY seq ASC').all();
  const headChain = rows.length ? rows[rows.length - 1].chain_sha256 : GENESIS_CHAIN_SHA256;
  const body = {
    format: LEDGER_FORMAT,
    entry_count: rows.length,
    genesis_sha256: GENESIS_CHAIN_SHA256,
    head_chain_sha256: headChain,
    totals_cents: summarizeLedgerTotals(rows),
    entries: rows,
  };
  const packetSha256 = sha256Hex(body);
  const statement = {
    format: LEDGER_FORMAT,
    packet_sha256: packetSha256,
    head_chain_sha256: headChain,
    entry_count: rows.length,
  };
  const signed = signStatement(statement, signCfg);
  return {
    ...body,
    packet_sha256: packetSha256,
    attestation: { scheme: signed.scheme, key_id: signed.keyId, envelope: signed.envelope },
  };
}

/**
 * Offline verifier for an exported invoice ledger audit packet.
 * Verifies the packet digest, rollup totals, every chained row, and the DSSE attestation envelope.
 */
export function verifyInvoiceLedgerPacket(packet, options = {}) {
  const errors = [];
  if (!packet || typeof packet !== 'object' || packet.format !== LEDGER_FORMAT || !Array.isArray(packet.entries)) {
    return { ok: false, count: 0, errors: [{ code: 'invalid_packet', message: 'Unsupported or malformed invoice ledger packet.' }] };
  }
  const { packet_sha256: packetSha, attestation, ...body } = packet;
  const computedPacketSha = sha256Hex(body);
  if (packetSha !== computedPacketSha) {
    errors.push({ code: 'packet_tampered', message: 'packet_sha256 does not match packet contents.' });
  }
  if (packet.entry_count !== packet.entries.length) {
    errors.push({ code: 'count_mismatch', message: `entry_count ${packet.entry_count} does not match ${packet.entries.length} entries.` });
  }
  if (canonicalJson(packet.totals_cents) !== canonicalJson(summarizeLedgerTotals(packet.entries))) {
    errors.push({ code: 'totals_mismatch', message: 'totals_cents rollup does not match non-void ledger entries.' });
  }

  const rowVerify = verifyRowsChain(packet.entries, options.verifyRows === false ? {} : options);
  errors.push(...rowVerify.errors);
  if (packet.head_chain_sha256 !== rowVerify.headChainSha256) {
    errors.push({ code: 'head_mismatch', message: 'head_chain_sha256 does not match last entry.' });
  }

  const statement = {
    format: LEDGER_FORMAT,
    packet_sha256: packetSha,
    head_chain_sha256: packet.head_chain_sha256,
    entry_count: packet.entry_count,
  };
  const attCheck = verifyStatementSignature(
    statement,
    { scheme: attestation?.scheme, keyId: attestation?.key_id || '', envelope: attestation?.envelope },
    options
  );
  if (!attCheck.ok) errors.push(attCheck);

  return { ok: errors.length === 0, count: packet.entries.length, headChainSha256: rowVerify.headChainSha256, errors };
}

/**
 * Exact integer-cent reconciliation between non-void bank_transfer/fps invoice ledger entries
 * and imported bank transfer records [{ id, reference, amountCents, currency }].
 * Reuses doze's fail-closed reconciliation rules: no float math, no guessing on ambiguity,
 * currency conflicts or duplicate bank IDs.
 */
export function reconcileBankTransfers(db, bankTransfers = []) {
  const ledgerRows = db.prepare(
    "SELECT * FROM invoice_ledger WHERE method IN ('bank_transfer','fps') AND status != 'void' ORDER BY seq ASC"
  ).all();

  const issues = [];
  const blockedRefs = new Set();
  const idCounts = new Map();
  for (const row of bankTransfers) {
    const id = String(row?.id ?? '').trim();
    if (id) idCounts.set(id, (idCounts.get(id) || 0) + 1);
  }

  const bankByRef = new Map();
  for (let i = 0; i < bankTransfers.length; i++) {
    const raw = bankTransfers[i] || {};
    const id = String(raw.id ?? '').trim();
    const reference = String(raw.reference ?? '').trim();
    const currency = String(raw.currency ?? '').trim().toUpperCase();
    const amountCents = Number(raw.amountCents);
    let error = null;
    if (!id || !reference) error = 'Missing bank transfer id or reference.';
    else if (idCounts.get(id) !== 1) error = 'Duplicate bank transfer id; quarantined instead of deduplicating.';
    else if (!CURRENCY_RE.test(currency)) error = 'Bank transfer currency must be a 3-letter uppercase ISO code.';
    else if (!Number.isInteger(amountCents) || amountCents <= 0) error = 'Bank transfer amountCents must be a positive integer.';
    if (error) {
      issues.push({ record: i + 1, id, reference, reason: error });
      if (reference) blockedRefs.add(reference);
      continue;
    }
    const list = bankByRef.get(reference) || [];
    list.push({ record: i + 1, id, reference, currency, amountCents });
    bankByRef.set(reference, list);
  }

  const ledgerByRef = new Map();
  for (const row of ledgerRows) {
    const list = ledgerByRef.get(row.reference) || [];
    list.push(row);
    ledgerByRef.set(row.reference, list);
  }

  const allRefs = [...new Set([...ledgerByRef.keys(), ...bankByRef.keys(), ...blockedRefs])].sort();
  const settlements = [];
  const totals = {};
  for (const reference of allRefs) {
    const invoices = ledgerByRef.get(reference) || [];
    const transfers = bankByRef.get(reference) || [];
    const currencies = new Set([...invoices.map((r) => r.currency), ...transfers.map((r) => r.currency)]);
    const expectedCents = invoices.reduce((sum, r) => sum + r.amount_cents, 0);
    const receivedCents = transfers.reduce((sum, r) => sum + r.amountCents, 0);
    let status;
    let reason = '';
    if (blockedRefs.has(reference)) {
      status = 'invalid';
      reason = 'At least one bank record for this reference was quarantined.';
    } else if (currencies.size !== 1) {
      status = 'currency_conflict';
      reason = 'Different currencies must never be combined or matched.';
    } else if (!invoices.length) {
      status = 'orphan';
      reason = 'Bank transfer has no matching bank_transfer/fps invoice ledger entry.';
    } else if (!transfers.length) {
      status = 'missing';
      reason = 'No bank transfer carries this exact reference.';
    } else if (transfers.length !== 1) {
      status = 'ambiguous';
      reason = 'Multiple bank transfers share this reference; human review required.';
    } else if (expectedCents !== receivedCents) {
      status = 'mismatch';
      reason = 'Expected invoice total does not equal bank transfer amount to the cent.';
    } else {
      status = 'matched';
      const cur = [...currencies][0];
      totals[cur] = (totals[cur] || 0) + receivedCents;
    }
    settlements.push({
      reference,
      status,
      reason,
      currency: currencies.size === 1 ? [...currencies][0] : null,
      expectedCents,
      receivedCents,
      differenceCents: receivedCents - expectedCents,
      invoiceNos: invoices.map((r) => r.invoice_no),
      bankIds: transfers.map((r) => r.id),
    });
  }

  const matched = settlements.filter((s) => s.status === 'matched').length;
  const exceptions = settlements.length - matched;
  const report = {
    format: 'studio-os-bank-reconcile-v1',
    ready: exceptions === 0 && issues.length === 0,
    matched,
    exceptions,
    settlements,
    issues,
    totals_cents: totals,
  };
  return { ...report, sha256: sha256Hex(report) };
}
