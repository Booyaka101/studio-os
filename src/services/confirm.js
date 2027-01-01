// Inbox-confirmation tokens and verified-client session helpers for public
// booking routes. Keeps credit deduction, waiver signing, and seat reservation
// behind proof of email ownership when SMTP is configured, with no DB migration.
import crypto from 'node:crypto';
import { marked } from 'marked';
import { getSetting } from '../db/index.js';
import { isEmail } from '../lib/email.js';
import { renderSafeMarkdown, withBrandedHtml } from '../lib/branding.js';
import { resolveNow } from '../lib/time.js';
import { emails } from './mailer.js';
import { getWorkshop } from './workshops.js';
import { getAppointmentType } from './appointments.js';
import { formatWhenInTz } from './schedule.js';

const DOMAIN = 'confirm_v1';
const CONFIRM_TTL_MS = 30 * 60 * 1000;
const VERIFIED_SESSION_TTL_MS = 7 * 24 * 3600000;
const VALID_KINDS = new Set(['class', 'workshop', 'appointment']);

function hmac(secret, body) {
  return crypto.createHmac('sha256', secret).update(`${DOMAIN}.${body}`).digest('base64url');
}

export function findOrCreateClient(db, name, email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const client = db.prepare('SELECT * FROM clients WHERE email = ?').get(cleanEmail);
  // Existing clients keep their stored name; unauthenticated input cannot rename them.
  if (client) return { client, isNew: false };
  const info = db.prepare(
    "INSERT INTO clients (name, email, source) VALUES (?, ?, 'self')"
  ).run(String(name || cleanEmail.split('@')[0]).trim(), cleanEmail);
  return { client: db.prepare('SELECT * FROM clients WHERE id = ?').get(info.lastInsertRowid), isNew: true };
}

export function getVerifiedClientId(req, nowMs = Date.now()) {
  const id = Number(req.session && req.session.clientId);
  const exp = Number(req.session && req.session.clientExp);
  if (!Number.isInteger(id) || id <= 0 || !Number.isFinite(exp) || exp < nowMs) return null;
  return id;
}

export function setVerifiedClient(req, clientId, nowMs = Date.now()) {
  if (!req.session) return;
  req.session.clientId = clientId;
  req.session.clientExp = nowMs + VERIFIED_SESSION_TTL_MS;
}

export function needsEmailConfirmation(db, mailer, req, email, nowMs = Date.now()) {
  if (!mailer || !mailer.smtpConfigured) return false;
  const verifiedId = getVerifiedClientId(req, nowMs);
  if (!verifiedId) return true;
  const cleanEmail = String(email || '').trim().toLowerCase();
  const client = db.prepare('SELECT id, email FROM clients WHERE id = ?').get(verifiedId);
  return !client || client.email !== cleanEmail;
}

export function makeConfirmToken(db, payload, { ttlMs = CONFIRM_TTL_MS, now = Date.now() } = {}) {
  const secret = getSetting(db, 'app_secret');
  const data = { ...payload, exp: now + ttlMs };
  const encoded = Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
  return `${DOMAIN}.${encoded}.${hmac(secret, encoded)}`;
}

export function verifyConfirmToken(db, token, { now = Date.now() } = {}) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== DOMAIN) return null;
  const [, encoded, sig] = parts;
  const secret = getSetting(db, 'app_secret');
  const expected = hmac(secret, encoded);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let data;
  try {
    data = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (!VALID_KINDS.has(data.kind) || !isEmail(data.email)) return null;
  if (!Number.isFinite(data.exp) || data.exp < now) return null;
  return data;
}

export function sendConfirmationRequest({ services, req, res, email, label, when, payload }) {
  const { db, mailer } = services;
  const nowMs = resolveNow(services.now).getTime();
  const token = makeConfirmToken(db, { ...payload, email: String(email).trim().toLowerCase() }, { now: nowMs });
  const confirmUrl = `${services.baseUrl(req)}/confirm?token=${encodeURIComponent(token)}`;
  const studio = getSetting(db, 'studio_name', 'the studio') || 'the studio';
  const baseTpl = emails.bookingConfirmRequired({ studio, label, when, confirmUrl });
  const tpl = withBrandedHtml(db, baseTpl, { ctaUrl: confirmUrl, ctaLabel: 'Confirm booking' });
  mailer.send({ to: String(email).trim().toLowerCase(), ...tpl });
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return res.render('public/confirm_sent', { title: 'Confirm your booking', label, when });
}

export function resolveConfirmSummary(db, payload, fmtDt) {
  const existing = db.prepare('SELECT id, waiver_signed_at FROM clients WHERE email = ?').get(payload.email);
  const needsWaiver = !existing || !existing.waiver_signed_at;
  const waiverHtml = needsWaiver
    ? renderSafeMarkdown(getSetting(db, 'waiver_markdown', ''), marked.parse)
    : '';
  if (payload.kind === 'class') {
    const inst = db.prepare(
      `SELECT ci.id, ci.starts_at, ci.status, ct.name AS class_name, i.name AS instructor_name,
              l.timezone AS location_timezone
       FROM class_instances ci
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       LEFT JOIN locations l ON l.id = ci.location_id
       WHERE ci.id = ?`
    ).get(payload.instanceId);
    if (!inst || inst.status !== 'scheduled') return null;
    const studioTz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const when = formatWhenInTz(inst.starts_at, inst.location_timezone, studioTz, fmtDt);
    return {
      heading: inst.class_name,
      detail: inst.instructor_name ? `with ${inst.instructor_name}` : '',
      when,
      email: payload.email,
      needsWaiver,
      waiverHtml,
    };
  }
  if (payload.kind === 'workshop') {
    const workshop = getWorkshop(db, payload.workshopId);
    if (!workshop || !workshop.active) return null;
    return {
      heading: workshop.title,
      detail: workshop.instructor_name ? `with ${workshop.instructor_name}` : '',
      when: `${fmtDt(workshop.starts_at)} - ${fmtDt(workshop.ends_at)}`,
      email: payload.email,
      needsWaiver,
      waiverHtml,
    };
  }
  if (payload.kind === 'appointment') {
    const type = getAppointmentType(db, payload.typeId);
    if (!type || !type.active) return null;
    return {
      heading: type.name,
      detail: '',
      when: fmtDt(payload.startsAt),
      email: payload.email,
      needsWaiver,
      waiverHtml,
    };
  }
  return null;
}
