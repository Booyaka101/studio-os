import { Router } from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { requireAdmin, makeMagicToken, createUser } from '../services/auth.js';
import { getSetting, setSetting, audit } from '../db/index.js';
import { generateInstances, upcomingInstances, resolveScheduleTimezone } from '../services/schedule.js';
import {
  book, cancelBooking, cancelClass, markAttendance, updateInstance, BookingError,
} from '../services/booking.js';
import { getInstanceSpotMap } from '../services/spots.js';
import { listLocations, getLocation } from '../services/locations.js';
import { importClients, importPasses } from '../services/importer.js';
import { emails } from '../services/mailer.js';
import { notifyPromoted, notifyCancelled } from '../services/notify.js';
import { redeemPromo, recordOfflinePaymentLedger } from '../services/commerce.js';
import { localDateStr, localTimeStr, zonedToUtc, addDays, weekdayOf, resolveNow } from '../lib/time.js';
import { isEmail } from '../lib/email.js';
import { sanitizeHttpUrl, sanitizeBrandColor } from '../lib/branding.js';
import { csvCell } from '../lib/csv.js';
import {
  instructorPayoutReport, atRiskClients, lowCreditPasses,
  studioKpis, revenueTrendDaily, consolidatedRevenueBreakdown,
  classUtilizationReport, clientTimeline, tableExists,
} from '../services/analytics.js';
import { buildSparklineSvg, buildBarChartSvg, buildHorizontalBarsSvg } from '../lib/charts.js';
import { pendingFees, resolveFee } from '../services/fees.js';
import {
  normalizeTags, parseTags, exportClientData, applyReferral,
  rewardReferralIfEligible, ensureReferralCode,
} from '../services/growth.js';
import {
  getClientIntake, upsertClientIntake, getIntakeAlertsForClients, syncPortalAssignments,
} from '../services/operations.js';

const VALID_PAYMENT_METHODS = new Set(['cash', 'fps', 'bank_transfer', 'stripe', 'other']);
const VALID_PAYMENT_WHAT = new Set(['drop_in', 'pack', 'membership']);

function parseCents(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 100);
}

function parseIntOpt(raw, fallback, { min = 1, max = Infinity } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: fallback };
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, value: null };
  }
  return { ok: true, value: num };
}

export default function adminRoutes(services, { env = process.env } = {}) {
  const { db, mailer, stripe } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  const insertPaidPaymentAndLedger = (clientId, {
    amountCents, method, paymentReference, ledgerReference, what, description, staffEmail, issuedAt,
  }) => {
    const currency = getSetting(db, 'currency', 'HKD');
    const payInfo = db.prepare(
      `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status)
       VALUES (?, ?, ?, ?, ?, ?, 'paid')`
    ).run(clientId, amountCents, currency, method, paymentReference, what);
    const paymentId = Number(payInfo.lastInsertRowid);
    recordOfflinePaymentLedger(db, {
      paymentId,
      clientId,
      method,
      amountCents,
      currency,
      reference: ledgerReference,
      fallbackRef: `PAY-${paymentId}`,
      description,
      staffEmail,
      issuedAt,
      env,
    });
    return paymentId;
  };

  const parseLocationId = (raw) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return { ok: true, locationId: null };
    }
    const lid = Number(raw);
    if (!Number.isInteger(lid) || !getLocation(db, lid)) {
      return { ok: false, locationId: null };
    }
    return { ok: true, locationId: lid };
  };

  const safeAdminReferer = (req, fallback = '/admin') => {
    const ref = req.get('referer');
    if (!ref) return fallback;
    try {
      const base = new URL(services.baseUrl(req));
      const u = new URL(ref, base);
      if (u.origin === base.origin && u.pathname.startsWith('/admin') && !u.pathname.startsWith('//')) {
        return u.pathname + u.search;
      }
    } catch { /* ignore invalid referer */ }
    return fallback;
  };

  // ---------------------------------------------------------------- dashboard
  r.get('/', (req, res) => {
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const nowDate = resolveNow(services.now);
    const nowIso = nowDate.toISOString();
    const today = localDateStr(tz, nowDate);
    const [y, m, d] = today.split('-').map(Number);
    const dayStart = zonedToUtc(tz, y, m, d, 0, 0).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const nextDay = addDays(today, 1);
    const [ny, nm, nd] = nextDay.split('-').map(Number);
    const dayEnd = zonedToUtc(tz, ny, nm, nd, 0, 0).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const todayClasses = db.prepare(
      `SELECT ci.*, ct.name AS class_name, ct.color, i.name AS instructor_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
                 AND b.status IN ('booked','attended','no_show')) AS booked_count,
              (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
                 AND b.status = 'waitlist') AS waitlist_count
       FROM class_instances ci JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       WHERE ci.starts_at >= ? AND ci.starts_at < ? ORDER BY ci.starts_at`
    ).all(dayStart, dayEnd);

    const kpis = studioKpis(db, { nowIso, tz });
    const revenueTrend = revenueTrendDaily(db, { days: 14, nowIso, tz });
    const revenueSparklineSvg = buildSparklineSvg(
      revenueTrend.map((pt) => ({ label: pt.label, value: pt.amountCents })),
      { label: '14-day revenue trend', formatValue: (v) => res.locals.fmtMoney(v) }
    );
    const openSubsCount = tableExists(db, 'sub_requests')
      ? db.prepare("SELECT COUNT(*) AS c FROM sub_requests WHERE status = 'open'").get().c
      : 0;
    const weekRevenue = kpis.weekRevenueCents;
    const pendingPayments = db.prepare(
      `SELECT p.*, c.name AS client_name FROM payments p LEFT JOIN clients c ON c.id = p.client_id
       WHERE p.status = 'pending' ORDER BY p.created_at DESC LIMIT 20`
    ).all();
    const soon = addDays(today, 30);
    const expiringPasses = db.prepare(
      `SELECT p.*, c.name AS client_name FROM passes p JOIN clients c ON c.id = p.client_id
       WHERE p.credits_remaining > 0 AND p.expires_on IS NOT NULL AND p.expires_on BETWEEN ? AND ?
       ORDER BY p.expires_on LIMIT 20`
    ).all(today, soon);
    const atRisk = atRiskClients(db, { tz, nowIso });
    const lowCredits = lowCreditPasses(db, { tz, nowIso, maxCredits: 1 });
    const pendingFeeRows = pendingFees(db, { limit: 50 });
    res.render('admin/dashboard', {
      title: 'Dashboard', todayClasses, weekRevenue, expiringPasses, pendingPayments,
      pendingFees: pendingFeeRows, atRisk, lowCredits,
      kpis, revenueTrend, revenueSparklineSvg, openSubsCount,
    });
  });

  // ---------------------------------------------------------- class types CRUD
  r.get('/class-types', (req, res) => {
    const types = db.prepare('SELECT * FROM class_types ORDER BY active DESC, name').all();
    const layouts = db.prepare('SELECT * FROM spot_layouts ORDER BY active DESC, name').all();
    res.render('admin/class_types', { title: 'Class types', types, layouts });
  });

  r.post('/class-types', (req, res) => {
    const b = req.body;
    const name = String(b.name || '').trim();
    if (!name) {
      req.session.flash = 'Class type name is required.';
      return res.redirect('/admin/class-types');
    }
    const duration = parseIntOpt(b.duration_min, 60, { min: 1 });
    const capacity = parseIntOpt(b.capacity, 10, { min: 1 });
    const credits = parseIntOpt(b.credits_required, 1, { min: 1 });
    const priceCents = parseCents(b.drop_in_price);
    if (!duration.ok || !capacity.ok || !credits.ok || priceCents === null) {
      req.session.flash = 'Duration, capacity, credits, and drop-in price must be valid non-negative numbers.';
      return res.redirect('/admin/class-types');
    }
    const spotLayoutId = b.spot_layout_id ? Number(b.spot_layout_id) : null;
    if (spotLayoutId && (!Number.isInteger(spotLayoutId) || !db.prepare('SELECT id FROM spot_layouts WHERE id = ?').get(spotLayoutId))) {
      req.session.flash = 'Selected spot layout not found.';
      return res.redirect('/admin/class-types');
    }
    const color = sanitizeBrandColor(b.color);
    db.prepare(
      'INSERT INTO class_types (name, description, duration_min, capacity, drop_in_price_cents, credits_required, color, spot_layout_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(name, b.description || '', duration.value, capacity.value,
      priceCents, credits.value, color, spotLayoutId);
    audit(db, who(req), 'class_type_create', name);
    res.redirect('/admin/class-types');
  });

  // Future classes still at the old size follow a capacity change, and anyone
  // who moves up from the waitlist is emailed. A class resized by hand on its
  // roster keeps its own number.
  function resizeFuture(req, res, instanceIds, capacity) {
    const results = db.transaction(() => instanceIds.map((id) => updateInstance(db, id, { capacity })))();
    let promoted = 0;
    for (const { instance, promoted: rows } of results) {
      for (const p of rows) notifyPromoted(services, req, res, p, instance);
      promoted += rows.length;
    }
    return promoted;
  }
  const resizedNote = (count, promoted) => (count
    ? ` ${count} upcoming class(es) resized${promoted ? `, ${promoted} moved up from the waitlist and emailed` : ''}.`
    : '');

  r.post('/class-types/:id', (req, res) => {
    const b = req.body;
    if (b.action === 'toggle') {
      db.prepare('UPDATE class_types SET active = 1 - active WHERE id = ?').run(req.params.id);
    } else {
      const name = String(b.name || '').trim();
      if (!name) {
        req.session.flash = 'Class type name is required.';
        return res.redirect('/admin/class-types');
      }
      const capacityOpt = parseIntOpt(b.capacity, 10, { min: 1 });
      const durationOpt = parseIntOpt(b.duration_min, 60, { min: 1 });
      const creditsOpt = parseIntOpt(b.credits_required, 1, { min: 1 });
      const priceCents = parseCents(b.drop_in_price);
      if (!capacityOpt.ok) {
        req.session.flash = 'Capacity must be a whole number, at least 1.';
        return res.redirect('/admin/class-types');
      }
      if (!durationOpt.ok || !creditsOpt.ok || priceCents === null) {
        req.session.flash = 'Duration, credits, and drop-in price must be valid non-negative numbers.';
        return res.redirect('/admin/class-types');
      }
      const capacity = capacityOpt.value;
      const type = db.prepare('SELECT capacity FROM class_types WHERE id = ?').get(req.params.id);
      if (!type) return res.redirect('/admin/class-types');
      const spotLayoutId = b.spot_layout_id ? Number(b.spot_layout_id) : null;
      if (spotLayoutId && (!Number.isInteger(spotLayoutId) || !db.prepare('SELECT id FROM spot_layouts WHERE id = ?').get(spotLayoutId))) {
        req.session.flash = 'Selected spot layout not found.';
        return res.redirect('/admin/class-types');
      }
      const color = sanitizeBrandColor(b.color);
      db.prepare(
        'UPDATE class_types SET name=?, description=?, duration_min=?, capacity=?, drop_in_price_cents=?, credits_required=?, color=?, spot_layout_id=? WHERE id=?'
      ).run(name, b.description || '', durationOpt.value, capacity,
        priceCents, creditsOpt.value, color, spotLayoutId, req.params.id);
      const ids = capacity === type.capacity ? [] : db.prepare(
        `SELECT ci.id FROM class_instances ci LEFT JOIN schedule_rules sr ON sr.id = ci.rule_id
         WHERE ci.class_type_id = ? AND ci.status = 'scheduled' AND ci.starts_at > ?
         AND ci.capacity = ? AND sr.capacity_override IS NULL`
      ).pluck().all(req.params.id, new Date().toISOString(), type.capacity);
      const promoted = resizeFuture(req, res, ids, capacity);
      req.session.flash = `Class type updated.${resizedNote(ids.length, promoted)}`;
    }
    audit(db, who(req), 'class_type_update', `class_type:${req.params.id}`);
    res.redirect('/admin/class-types');
  });

  // ---------------------------------------------------------- instructors CRUD
  r.get('/instructors', (req, res) => {
    const instructors = db.prepare('SELECT * FROM instructors ORDER BY active DESC, name').all();
    const accounts = db.prepare(
      `SELECT u.id, u.name, u.email, u.created_at,
              (SELECT COUNT(*) FROM instructor_class_assignments ica
                 JOIN class_instances ci ON ci.id = ica.class_id
                 WHERE ica.instructor_id = u.id AND ci.starts_at >= ?) AS upcoming_count
       FROM users u WHERE u.role = 'instructor' ORDER BY u.name, u.email`
    ).all(new Date().toISOString());
    res.render('admin/instructors', { title: 'Instructors', instructors, accounts });
  });

  r.post('/instructors', (req, res) => {
    const name = String(req.body.name || '').trim();
    const payPerClassCents = parseCents(req.body.pay_per_class);
    const payPerAttendeeCents = parseCents(req.body.pay_per_attendee);
    if (!name) {
      req.session.flash = 'Instructor name is required.';
      return res.redirect('/admin/instructors');
    }
    if (payPerClassCents === null || payPerAttendeeCents === null) {
      req.session.flash = 'Pay rates must be zero or positive numbers.';
      return res.redirect('/admin/instructors');
    }
    db.prepare(
      'INSERT INTO instructors (name, bio, pay_per_class_cents, pay_per_attendee_cents) VALUES (?, ?, ?, ?)'
    ).run(name, req.body.bio || '', payPerClassCents, payPerAttendeeCents);
    audit(db, who(req), 'instructor_create', name);
    res.redirect('/admin/instructors');
  });

  // ------------------------------------------------------- instructor logins
  r.get('/instructors/new', (req, res) => {
    res.render('admin/instructor_new', { title: 'New instructor login', error: null, values: {} });
  });

  r.post('/instructors/new', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!isEmail(email) || password.length < 8) {
      return res.status(400).render('admin/instructor_new', {
        title: 'New instructor login',
        error: 'A valid email and a password of at least 8 characters are required.',
        values: { name: req.body.name || '', email },
      });
    }
    try {
      const id = createUser(db, { email, password, name: req.body.name || '', role: 'instructor' });
      audit(db, who(req), 'instructor_account_create', email);
      req.session.flash = 'Instructor login created - now assign their classes.';
      res.redirect(`/admin/instructors/${id}/classes`);
    } catch (err) {
      res.status(400).render('admin/instructor_new', {
        title: 'New instructor login',
        error: err.message.includes('UNIQUE') ? 'That email already has an account.' : err.message,
        values: { name: req.body.name || '', email },
      });
    }
  });

  // Upcoming-class window shared by the assignment form's GET and POST so a
  // save only rewrites assignments for the instances that were displayed.
  const assignableInstances = () => db.prepare(
    `SELECT ci.id, ci.starts_at, ci.capacity, ct.name AS class_name, i.name AS instructor_name
     FROM class_instances ci JOIN class_types ct ON ct.id = ci.class_type_id
     LEFT JOIN instructors i ON i.id = ci.instructor_id
     WHERE ci.starts_at >= ? AND ci.status = 'scheduled' ORDER BY ci.starts_at`
  ).all(new Date().toISOString());

  const instructorAccount = (id) => db.prepare(
    "SELECT * FROM users WHERE id = ? AND role = 'instructor'"
  ).get(id);

  r.get('/instructors/:id/classes', (req, res) => {
    const account = instructorAccount(req.params.id);
    if (!account) return res.status(404).render('error', { title: 'Not found', message: 'Instructor login not found.' });
    const instances = assignableInstances();
    const assigned = new Set(db.prepare(
      'SELECT class_id FROM instructor_class_assignments WHERE instructor_id = ?'
    ).all(account.id).map((r2) => r2.class_id));
    res.render('admin/instructor_classes', {
      title: `Assign classes - ${account.name || account.email}`, account, instances, assigned,
    });
  });

  r.post('/instructors/:id/classes', (req, res) => {
    const account = instructorAccount(req.params.id);
    if (!account) return res.status(404).render('error', { title: 'Not found', message: 'Instructor login not found.' });
    const checked = new Set([].concat(req.body.class_ids || []).map(Number).filter(Number.isInteger));
    const shown = assignableInstances();
    db.transaction(() => {
      const del = db.prepare('DELETE FROM instructor_class_assignments WHERE instructor_id = ? AND class_id = ?');
      const ins = db.prepare('INSERT OR IGNORE INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)');
      for (const inst of shown) {
        if (checked.has(inst.id)) ins.run(account.id, inst.id);
        else del.run(account.id, inst.id);
      }
    })();
    audit(db, who(req), 'instructor_assign', `user:${account.id} classes:${checked.size}`);
    req.session.flash = `Assignments saved - ${checked.size} upcoming class(es).`;
    res.redirect(`/admin/instructors/${account.id}/classes`);
  });

  r.post('/instructors/:id', (req, res) => {
    if (req.body.action === 'toggle') {
      db.prepare('UPDATE instructors SET active = 1 - active WHERE id = ?').run(req.params.id);
    } else {
      const name = String(req.body.name || '').trim();
      const payPerClassCents = parseCents(req.body.pay_per_class);
      const payPerAttendeeCents = parseCents(req.body.pay_per_attendee);
      if (!name) {
        req.session.flash = 'Instructor name is required.';
        return res.redirect('/admin/instructors');
      }
      if (payPerClassCents === null || payPerAttendeeCents === null) {
        req.session.flash = 'Pay rates must be zero or positive numbers.';
        return res.redirect('/admin/instructors');
      }
      db.prepare(
        'UPDATE instructors SET name = ?, bio = ?, pay_per_class_cents = ?, pay_per_attendee_cents = ? WHERE id = ?'
      ).run(name, req.body.bio || '', payPerClassCents, payPerAttendeeCents, req.params.id);
    }
    audit(db, who(req), 'instructor_update', `instructor:${req.params.id}`);
    res.redirect('/admin/instructors');
  });

  // ---------------------------------------------------------- weekly rules CRUD
  r.get('/rules', (req, res) => {
    const rules = db.prepare(
      `SELECT sr.*, ct.name AS class_name, i.name AS instructor_name, l.name AS location_name
       FROM schedule_rules sr JOIN class_types ct ON ct.id = sr.class_type_id
       LEFT JOIN instructors i ON i.id = sr.instructor_id
       LEFT JOIN locations l ON l.id = sr.location_id
       ORDER BY sr.weekday, sr.start_time`
    ).all();
    const types = db.prepare('SELECT * FROM class_types WHERE active = 1 ORDER BY name').all();
    const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 ORDER BY name').all();
    const locations = listLocations(db);
    res.render('admin/rules', { title: 'Weekly schedule rules', rules, types, instructors, locations });
  });

  r.post('/rules', (req, res) => {
    const b = req.body;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.start_time || '')) {
      req.session.flash = 'Start time must be HH:MM.';
      return res.redirect('/admin/rules');
    }
    const classTypeId = Number(b.class_type_id);
    if (!Number.isInteger(classTypeId) || !db.prepare('SELECT id FROM class_types WHERE id = ?').get(classTypeId)) {
      req.session.flash = 'Selected class type not found.';
      return res.redirect('/admin/rules');
    }
    const instrIdOpt = parseIntOpt(b.instructor_id, null, { min: 1 });
    if (!instrIdOpt.ok || (instrIdOpt.value !== null && !db.prepare('SELECT id FROM instructors WHERE id = ?').get(instrIdOpt.value))) {
      req.session.flash = 'Selected instructor not found.';
      return res.redirect('/admin/rules');
    }
    const weekdayOpt = parseIntOpt(b.weekday, null, { min: 0, max: 6 });
    if (!weekdayOpt.ok || weekdayOpt.value === null) {
      req.session.flash = 'Weekday must be between 0 and 6.';
      return res.redirect('/admin/rules');
    }
    const overrideOpt = parseIntOpt(b.capacity_override, null, { min: 1 });
    if (!overrideOpt.ok) {
      req.session.flash = 'Capacity override must be a whole number, at least 1.';
      return res.redirect('/admin/rules');
    }
    const loc = parseLocationId(b.location_id);
    if (!loc.ok) {
      req.session.flash = 'Selected location not found.';
      return res.redirect('/admin/rules');
    }
    db.prepare(
      'INSERT INTO schedule_rules (class_type_id, instructor_id, weekday, start_time, capacity_override, active_from, active_until, location_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(classTypeId, instrIdOpt.value, weekdayOpt.value,
      b.start_time, overrideOpt.value, b.active_from || null, b.active_until || null, loc.locationId);
    const created = generateInstances(db);
    audit(db, who(req), 'rule_create', `generated:${created}`);
    req.session.flash = `Rule created - ${created} class instances materialized.`;
    res.redirect('/admin/rules');
  });

  // Future classes from a rule that nobody has booked are safe to drop, and
  // have to go when the rule changes or the old slot stays alongside the new.
  // Instances referenced by cancelled bookings or sub_requests are cancelled
  // instead of deleted so foreign keys are never violated.
  const dropUnbookedFutureInstances = (ruleId) => {
    const nowIso = new Date().toISOString();
    db.prepare(
      `DELETE FROM class_instances WHERE rule_id = ? AND starts_at > ? AND status = 'scheduled'
       AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.class_instance_id = class_instances.id)
       AND NOT EXISTS (SELECT 1 FROM sub_requests sr WHERE sr.class_instance_id = class_instances.id)`
    ).run(ruleId, nowIso);
    const softCancelledIds = db.prepare(
      `SELECT id FROM class_instances
       WHERE rule_id = ? AND starts_at > ? AND status = 'scheduled'
         AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.class_instance_id = class_instances.id AND b.status != 'cancelled')`
    ).pluck().all(ruleId, nowIso);
    if (softCancelledIds.length) {
      if (tableExists(db, 'sub_requests')) {
        db.prepare(
          `UPDATE sub_requests SET status = 'cancelled', resolved_at = COALESCE(resolved_at, ?)
           WHERE status = 'open'
             AND class_instance_id IN (
               SELECT id FROM class_instances
               WHERE rule_id = ? AND starts_at > ? AND status = 'scheduled'
                 AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.class_instance_id = class_instances.id AND b.status != 'cancelled')
             )`
        ).run(nowIso.replace(/\.\d{3}Z$/, 'Z'), ruleId, nowIso);
      }
      db.prepare(
        `UPDATE class_instances SET status = 'cancelled'
         WHERE rule_id = ? AND starts_at > ? AND status = 'scheduled'
           AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.class_instance_id = class_instances.id AND b.status != 'cancelled')`
      ).run(ruleId, nowIso);
    }
    return softCancelledIds;
  };

  r.post('/rules/:id', (req, res) => {
    const b = req.body;
    if (b.action === 'delete') {
      // keep past instances; drop future not-yet-booked ones from this rule
      db.transaction(() => {
        db.prepare('UPDATE schedule_rules SET active = 0 WHERE id = ?').run(req.params.id);
        dropUnbookedFutureInstances(req.params.id);
      })();
      req.session.flash = 'Rule deactivated. Future empty instances removed; booked ones kept.';
    } else {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.start_time || '')) {
        req.session.flash = 'Start time must be HH:MM.';
        return res.redirect('/admin/rules');
      }
      const classTypeId = Number(b.class_type_id);
      if (!Number.isInteger(classTypeId) || !db.prepare('SELECT id FROM class_types WHERE id = ?').get(classTypeId)) {
        req.session.flash = 'Selected class type not found.';
        return res.redirect('/admin/rules');
      }
      const instrIdOpt = parseIntOpt(b.instructor_id, null, { min: 1 });
      if (!instrIdOpt.ok || (instrIdOpt.value !== null && !db.prepare('SELECT id FROM instructors WHERE id = ?').get(instrIdOpt.value))) {
        req.session.flash = 'Selected instructor not found.';
        return res.redirect('/admin/rules');
      }
      const weekdayOpt = parseIntOpt(b.weekday, null, { min: 0, max: 6 });
      if (!weekdayOpt.ok || weekdayOpt.value === null) {
        req.session.flash = 'Weekday must be between 0 and 6.';
        return res.redirect('/admin/rules');
      }
      const overrideOpt = parseIntOpt(b.capacity_override, null, { min: 1 });
      if (!overrideOpt.ok) {
        req.session.flash = 'Capacity override must be a whole number, at least 1.';
        return res.redirect('/admin/rules');
      }
      const override = overrideOpt.value;
      const loc = parseLocationId(b.location_id);
      if (!loc.ok) {
        req.session.flash = 'Selected location not found.';
        return res.redirect('/admin/rules');
      }
      const effectiveCapacity = (ruleId) => db.prepare(
        `SELECT COALESCE(sr.capacity_override, ct.capacity) FROM schedule_rules sr
         JOIN class_types ct ON ct.id = sr.class_type_id WHERE sr.id = ?`
      ).pluck().get(ruleId);
      const before = effectiveCapacity(req.params.id);
      const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
      db.transaction(() => {
        db.prepare(
          'UPDATE schedule_rules SET class_type_id=?, instructor_id=?, weekday=?, start_time=?, capacity_override=?, active_from=?, active_until=?, location_id=? WHERE id=?'
        ).run(classTypeId, instrIdOpt.value, weekdayOpt.value,
          b.start_time, override, b.active_from || null,
          b.active_until || null, loc.locationId, req.params.id);
        const softCancelledIds = dropUnbookedFutureInstances(req.params.id);
        generateInstances(db);
        if (softCancelledIds.length) {
          const ruleRow = db.prepare(
            `SELECT sr.*, ct.capacity AS type_capacity, ct.duration_min, ct.spot_layout_id, ct.active AS type_active
             FROM schedule_rules sr JOIN class_types ct ON ct.id = sr.class_type_id
             WHERE sr.id = ?`
          ).get(req.params.id);
          if (ruleRow && ruleRow.active === 1 && ruleRow.type_active === 1) {
            const nowIso = new Date().toISOString();
            const restoredCapacity = ruleRow.capacity_override ?? ruleRow.type_capacity;
            const placeholders = softCancelledIds.map(() => '?').join(', ');
            const candidates = db.prepare(
              `SELECT id, starts_at, instructor_id FROM class_instances
               WHERE id IN (${placeholders}) AND starts_at > ?`
            ).all(...softCancelledIds, nowIso);
            const restoreStmt = db.prepare(
              `UPDATE class_instances
               SET status = 'scheduled', class_type_id = ?, instructor_id = ?, location_id = ?,
                   spot_layout_id = ?, duration_min = ?, capacity = ?
               WHERE id = ?`
            );
            const nextInstr = ruleRow.instructor_id
              ? db.prepare('SELECT name FROM instructors WHERE id = ?').get(ruleRow.instructor_id)
              : null;
            for (const ci of candidates) {
              const day = localDateStr(tz, ci.starts_at);
              if (weekdayOf(day) !== ruleRow.weekday) continue;
              if (localTimeStr(tz, ci.starts_at) !== ruleRow.start_time) continue;
              if (ruleRow.active_from && day < ruleRow.active_from) continue;
              if (ruleRow.active_until && day > ruleRow.active_until) continue;
              restoreStmt.run(
                ruleRow.class_type_id,
                ruleRow.instructor_id,
                ruleRow.location_id ?? null,
                ruleRow.spot_layout_id ?? null,
                ruleRow.duration_min,
                restoredCapacity,
                ci.id
              );
              if (ci.instructor_id !== ruleRow.instructor_id) {
                syncPortalAssignments(db, ci.id, ci.instructor_id, nextInstr ? nextInstr.name : null);
              }
            }
          }
        }
      })();
      const after = effectiveCapacity(req.params.id);
      const ids = after === before ? [] : db.prepare(
        `SELECT id FROM class_instances WHERE rule_id = ? AND class_type_id = ? AND status = 'scheduled'
         AND starts_at > ? AND capacity = ?`
      ).pluck().all(req.params.id, classTypeId, new Date().toISOString(), before);
      const promoted = resizeFuture(req, res, ids, after);
      // Booked classes stay where they were, so say if any are now off-pattern.
      const stranded = db.prepare(
        "SELECT starts_at FROM class_instances WHERE rule_id = ? AND starts_at > ? AND status = 'scheduled'"
      ).all(req.params.id, new Date().toISOString()).filter((ci) => (
        weekdayOf(localDateStr(tz, ci.starts_at)) !== Number(b.weekday)
        || localTimeStr(tz, ci.starts_at) !== b.start_time
      )).length;
      req.session.flash = (stranded
        ? `Rule updated. ${stranded} booked class(es) are still at the old time; cancel them from the schedule if they've moved.`
        : 'Rule updated and schedule regenerated.') + resizedNote(ids.length, promoted);
    }
    audit(db, who(req), 'rule_update', `rule:${req.params.id}`);
    res.redirect('/admin/rules');
  });

  // ---------------------------------------------------------------- schedule
  r.get('/schedule', (req, res) => {
    const instances = upcomingInstances(db, { days: 14, includeCancelled: true });
    const types = db.prepare('SELECT * FROM class_types WHERE active = 1 ORDER BY name').all();
    const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 ORDER BY name').all();
    const layouts = db.prepare('SELECT * FROM spot_layouts WHERE active = 1 ORDER BY name').all();
    const locations = listLocations(db, { activeOnly: true });
    res.render('admin/schedule', { title: 'Schedule', instances, types, instructors, layouts, locations });
  });

  // one-off class instance
  r.post('/schedule', (req, res) => {
    const b = req.body;
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const type = db.prepare('SELECT * FROM class_types WHERE id = ?').get(Number(b.class_type_id));
    if (!type || !/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') || !/^\d{2}:\d{2}$/.test(b.time || '')) {
      req.session.flash = 'Class type, date (YYYY-MM-DD) and time (HH:MM) are required.';
      return res.redirect('/admin/schedule');
    }
    const loc = parseLocationId(b.location_id);
    if (!loc.ok) {
      req.session.flash = 'Selected location not found.';
      return res.redirect('/admin/schedule');
    }
    let spotLayoutId = type.spot_layout_id ?? null;
    if (b.spot_layout_id === 'none') {
      spotLayoutId = null;
    } else if (b.spot_layout_id) {
      const lid = Number(b.spot_layout_id);
      if (!Number.isInteger(lid) || !db.prepare('SELECT id FROM spot_layouts WHERE id = ?').get(lid)) {
        req.session.flash = 'Selected spot layout not found.';
        return res.redirect('/admin/schedule');
      }
      spotLayoutId = lid;
    }
    const instrIdOpt = parseIntOpt(b.instructor_id, null, { min: 1 });
    if (!instrIdOpt.ok || (instrIdOpt.value !== null && !db.prepare('SELECT id FROM instructors WHERE id = ?').get(instrIdOpt.value))) {
      req.session.flash = 'Selected instructor not found.';
      return res.redirect('/admin/schedule');
    }
    const capacityOpt = parseIntOpt(b.capacity, type.capacity, { min: 1 });
    if (!capacityOpt.ok) {
      req.session.flash = 'Capacity must be a whole number, at least 1.';
      return res.redirect('/admin/schedule');
    }
    const [y, m, d] = b.date.split('-').map(Number);
    const [hh, mm] = b.time.split(':').map(Number);
    const classTz = resolveScheduleTimezone(db, loc.locationId);
    const startsAt = zonedToUtc(classTz, y, m, d, hh, mm).toISOString().replace(/\.\d{3}Z$/, 'Z');
    db.prepare(
      "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status, notes, spot_layout_id, location_id) VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?, ?)"
    ).run(type.id, instrIdOpt.value, startsAt, type.duration_min,
      capacityOpt.value, b.notes || '', spotLayoutId, loc.locationId);
    audit(db, who(req), 'instance_create', startsAt);
    req.session.flash = 'One-off class created.';
    res.redirect('/admin/schedule');
  });

  r.post('/instances/:id/cancel', (req, res) => {
    try {
      const { instance, affected } = cancelClass(db, Number(req.params.id));
      audit(db, who(req), 'class_cancel', `instance:${instance.id} bookings:${affected.length}`);
      for (const bk of affected) {
        const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(bk.client_id);
        if (client) {
          notifyCancelled(services, req, res, {
            client,
            booking: bk,
            inst: instance,
            wasBooked: bk.status === 'booked',
            classCancelled: true,
          });
        }
      }
      req.session.flash = `Class cancelled. ${affected.length} booking(s) refunded and notified.`;
    } catch (err) {
      if (!(err instanceof BookingError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/admin/schedule');
  });

  // ------------------------------------------------------------------ roster
  r.get('/instances/:id', (req, res) => {
    const inst = db.prepare(
      `SELECT ci.*, ct.name AS class_name, ct.credits_required, i.name AS instructor_name,
              l.name AS location_name, l.address AS location_address
       FROM class_instances ci JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       LEFT JOIN locations l ON l.id = ci.location_id
       WHERE ci.id = ?`
    ).get(req.params.id);
    if (!inst) return res.status(404).render('error', { title: 'Not found', message: 'Class not found.' });
    const roster = db.prepare(
      `SELECT b.*, c.name AS client_name, c.email, c.tags FROM bookings b JOIN clients c ON c.id = b.client_id
       WHERE b.class_instance_id = ? AND b.status IN ('booked','attended','no_show')
       ORDER BY b.created_at`
    ).all(inst.id);
    const waitlist = db.prepare(
      `SELECT b.*, c.name AS client_name, c.email, c.tags FROM bookings b JOIN clients c ON c.id = b.client_id
       WHERE b.class_instance_id = ? AND b.status = 'waitlist' ORDER BY b.created_at`
    ).all(inst.id);
    // A retired instructor still shows as the current one, so saving doesn't unassign them.
    const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 OR id = ? ORDER BY name')
      .all(inst.instructor_id);
    const spotMap = getInstanceSpotMap(db, inst.id);
    const intakeAlerts = getIntakeAlertsForClients(
      db,
      [...roster, ...waitlist].map((b) => b.client_id)
    );
    res.render('admin/roster', {
      title: `Roster - ${inst.class_name}`, inst, roster, waitlist, instructors, spotMap, parseTags, intakeAlerts,
    });
  });

  r.post('/bookings/:id/status', (req, res) => {
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.id);
    if (!booking) return res.status(404).render('error', { title: 'Not found', message: 'Booking not found.' });
    const status = req.body.status;
    try {
      if (status === 'cancelled') {
        const wasBooked = booking.status === 'booked';
        const result = cancelBooking(db, booking.id, { forceRefund: req.body.refund === '1', allowPast: true });
        if (wasBooked) {
          const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(booking.client_id);
          if (client) {
            notifyCancelled(services, req, res, {
              client,
              booking: result.booking,
              inst: result.instance,
              refunded: result.refunded,
              wasBooked: true,
            });
          }
        }
        if (result.promoted) notifyPromoted(services, req, res, result.promoted, result.instance);
      } else {
        markAttendance(db, booking.id, status);
      }
      audit(db, who(req), `booking_${status}`, `booking:${booking.id}`);
    } catch (err) {
      if (!(err instanceof BookingError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect(`/admin/instances/${booking.class_instance_id}`);
  });

  r.post('/instances/:id/edit', (req, res) => {
    const b = req.body;
    const instrIdOpt = parseIntOpt(b.instructor_id, null, { min: 1 });
    const instanceId = Number(req.params.id);
    try {
      if (!instrIdOpt.ok || (instrIdOpt.value !== null && !db.prepare('SELECT id FROM instructors WHERE id = ?').get(instrIdOpt.value))) {
        throw new BookingError('bad_instructor', 'Unknown instructor.');
      }
      const instructorId = instrIdOpt.value;
      const { instance, promoted } = db.transaction(() => {
        const prev = db.prepare('SELECT instructor_id FROM class_instances WHERE id = ?').get(instanceId);
        const resUpdate = updateInstance(db, instanceId, {
          capacity: Number(b.capacity), instructor_id: instructorId, notes: String(b.notes || '').trim(),
        });
        if (prev && prev.instructor_id !== instructorId) {
          const nextInstr = instructorId
            ? db.prepare('SELECT name FROM instructors WHERE id = ?').get(instructorId)
            : null;
          syncPortalAssignments(db, instanceId, prev.instructor_id, nextInstr ? nextInstr.name : null);
        }
        return resUpdate;
      })();
      for (const p of promoted) notifyPromoted(services, req, res, p, instance);
      audit(db, who(req), 'instance_update', `instance:${instance.id} capacity:${instance.capacity}`);
      req.session.flash = promoted.length
        ? `Class updated. ${promoted.length} moved up from the waitlist and emailed.`
        : 'Class updated.';
    } catch (err) {
      if (!(err instanceof BookingError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect(`/admin/instances/${req.params.id}`);
  });

  r.post('/instances/:id/walkin', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const name = String(req.body.name || '').trim();
    if (!isEmail(email)) {
      req.session.flash = 'A valid email is required for walk-ins.';
      return res.redirect(`/admin/instances/${req.params.id}`);
    }
    try {
      db.transaction(() => {
        let client = db.prepare('SELECT * FROM clients WHERE email = ?').get(email);
        if (!client) {
          const info = db.prepare(
            "INSERT INTO clients (name, email, source) VALUES (?, ?, 'manual')"
          ).run(name || email.split('@')[0], email);
          client = { id: info.lastInsertRowid };
        }
        const paidWith = req.body.paid_with === 'comp' ? 'comp'
          : (req.body.paid_with === 'auto' ? 'auto' : 'drop_in_manual');
        const booked = book(db, client.id, Number(req.params.id), {
          paidWith,
          allowPast: true,
          spotLabel: req.body.spot_label || undefined,
        });
        if (!booked.waitlisted && booked.booking.paid_with !== 'comp') {
          rewardReferralIfEligible(db, client.id);
        }
      })();
      req.session.flash = 'Walk-in added.';
      audit(db, who(req), 'walkin_add', `instance:${req.params.id} ${email}`);
    } catch (err) {
      if (!(err instanceof BookingError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect(`/admin/instances/${req.params.id}`);
  });

  // ------------------------------------------------------------------ clients
  r.get('/clients', (req, res) => {
    const q = String(req.query.q || '').trim();
    const tag = String(req.query.tag || '').trim();
    const allTagSet = new Map();
    for (const row of db.prepare("SELECT tags FROM clients WHERE tags != ''").all()) {
      for (const t of parseTags(row.tags)) {
        const k = t.toLowerCase();
        if (!allTagSet.has(k)) allTagSet.set(k, t);
      }
    }
    const allTags = [...allTagSet.values()].sort((a, b) => a.localeCompare(b));

    let sql = 'SELECT * FROM clients WHERE 1=1';
    const params = [];
    if (q) {
      sql += ' AND (name LIKE ? OR email LIKE ? OR phone LIKE ?)';
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (tag) {
      sql += ' AND LOWER(tags) LIKE ?';
      params.push(`%${tag.toLowerCase()}%`);
    }
    sql += q ? ' ORDER BY name' : ' ORDER BY created_at DESC';
    if (!tag) sql += ' LIMIT 200';

    let clients = db.prepare(sql).all(...params);
    if (tag) {
      const needle = tag.toLowerCase();
      clients = clients.filter((c) => parseTags(c.tags).some((t) => t.toLowerCase() === needle)).slice(0, 200);
    }
    res.render('admin/clients', { title: 'Clients', clients, q, tag, allTags, parseTags });
  });

  r.post('/clients', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!isEmail(email)) {
      req.session.flash = 'A valid email is required.';
      return res.redirect('/admin/clients');
    }
    try {
      const tags = normalizeTags(req.body.tags || '');
      const info = db.prepare(
        "INSERT INTO clients (name, email, phone, tags, source) VALUES (?, ?, ?, ?, 'manual')"
      ).run(req.body.name || email.split('@')[0], email, req.body.phone || '', tags);
      const refCode = String(req.body.ref || req.body.referral_code || '').trim();
      if (refCode) applyReferral(db, refCode, info.lastInsertRowid);
      audit(db, who(req), 'client_create', email);
      res.redirect(`/admin/clients/${info.lastInsertRowid}`);
    } catch (err) {
      req.session.flash = err.message.includes('UNIQUE') ? 'A client with that email already exists.' : err.message;
      res.redirect('/admin/clients');
    }
  });

  r.get('/clients/:id/export.json', (req, res) => {
    const data = exportClientData(db, Number(req.params.id));
    if (!data) return res.status(404).render('error', { title: 'Not found', message: 'Client not found.' });
    audit(db, who(req), 'client_export_json', `client:${data.client.id}`);
    res.setHeader('Content-Disposition', `attachment; filename="client-${data.client.id}.json"`);
    res.json(data);
  });

  r.get('/clients/:id', (req, res) => {
    const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
    if (!client) return res.status(404).render('error', { title: 'Not found', message: 'Client not found.' });
    const bookings = db.prepare(
      `SELECT b.*, ci.starts_at, ct.name AS class_name FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       WHERE b.client_id = ? ORDER BY ci.starts_at DESC LIMIT 100`
    ).all(client.id);
    const passes = db.prepare('SELECT * FROM passes WHERE client_id = ? ORDER BY created_at DESC').all(client.id);
    const memberships = db.prepare('SELECT * FROM memberships WHERE client_id = ? ORDER BY id DESC').all(client.id);
    const payments = db.prepare('SELECT * FROM payments WHERE client_id = ? ORDER BY created_at DESC LIMIT 100').all(client.id);
    const plans = db.prepare('SELECT * FROM membership_plans WHERE active = 1').all();
    const packProducts = db.prepare('SELECT * FROM pack_products WHERE active = 1').all();
    const clientPendingFees = pendingFees(db, { clientId: client.id });
    const intake = getClientIntake(db, client.id);
    const magicUrl = `${services.baseUrl(req)}/me?token=${makeMagicToken(db, client.id)}`;
    const timelineData = clientTimeline(db, client.id, { limit: 40 });
    const totalAttended = timelineData.totalAttended;
    const milestoneLabel = totalAttended >= 100 ? '100+ Club'
      : totalAttended >= 50 ? '50+ Classes'
        : totalAttended >= 25 ? '25+ Classes'
          : totalAttended >= 10 ? '10+ Classes'
            : totalAttended >= 1 ? `${totalAttended} Class${totalAttended === 1 ? '' : 'es'}` : 'New Client';
    const clientStats = {
      totalAttended,
      lifetimeSpendCents: timelineData.lifetimeSpendCents,
      firstVisitAt: timelineData.firstVisitAt,
      milestoneLabel,
    };
    const referralCode = ensureReferralCode(db, client.id);
    const refRow = db.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'rewarded' THEN 1 ELSE 0 END) AS rewarded,
              COALESCE(SUM(CASE WHEN status = 'rewarded' THEN reward_credits ELSE 0 END), 0) AS credits_earned
       FROM referrals WHERE referrer_client_id = ?`
    ).get(client.id);
    const referralStats = {
      total: refRow.total || 0,
      rewarded: refRow.rewarded || 0,
      creditsEarned: refRow.credits_earned || 0,
    };
    const baseUrl = services.baseUrl(req);
    // `client` is a reserved EJS option name - pass as clientInfo.
    res.render('admin/client', {
      title: client.name, clientInfo: client, bookings, passes, memberships, payments,
      pendingFees: clientPendingFees, plans, packProducts, magicUrl, parseTags, intake,
      timeline: timelineData.events, clientStats, referralCode, referralStats, baseUrl,
    });
  });

  r.post('/clients/:id', (req, res) => {
    const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(req.params.id);
    if (!client) return res.status(404).render('error', { title: 'Not found', message: 'Client not found.' });
    if (req.body.action === 'waiver_toggle') {
      db.prepare('UPDATE clients SET waiver_signed_at = ? WHERE id = ?')
        .run(client.waiver_signed_at ? null : new Date().toISOString(), client.id);
    } else {
      const tags = req.body.tags !== undefined ? normalizeTags(req.body.tags) : client.tags;
      db.prepare('UPDATE clients SET name = ?, phone = ?, notes = ?, tags = ? WHERE id = ?')
        .run(req.body.name || client.name, req.body.phone ?? client.phone, req.body.notes ?? client.notes, tags, client.id);
    }
    audit(db, who(req), 'client_update', `client:${client.id}`);
    res.redirect(`/admin/clients/${client.id}`);
  });

  r.post('/clients/:id/intake', (req, res) => {
    const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(req.params.id);
    if (!client) return res.status(404).render('error', { title: 'Not found', message: 'Client not found.' });
    upsertClientIntake(db, client.id, req.body);
    audit(db, who(req), 'client_intake_update', `client:${client.id}`);
    req.session.flash = 'Client intake profile saved.';
    res.redirect(`/admin/clients/${client.id}`);
  });

  r.post('/clients/:id/passes', (req, res) => {
    const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(req.params.id);
    if (!client) return res.status(404).render('error', { title: 'Not found', message: 'Client not found.' });
    const b = req.body;
    const creditsOpt = parseIntOpt(b.credits, 10, { min: 1 });
    const priceCents = parseCents(b.price);
    const method = (b.method === undefined || String(b.method).trim() === '') ? 'cash' : String(b.method).trim();
    if (!creditsOpt.ok) {
      req.session.flash = 'Credits must be a whole number, at least 1.';
      return res.redirect(`/admin/clients/${client.id}`);
    }
    if (priceCents === null) {
      req.session.flash = 'Price must be zero or a positive number.';
      return res.redirect(`/admin/clients/${client.id}`);
    }
    if (!VALID_PAYMENT_METHODS.has(method)) {
      req.session.flash = 'Invalid payment method.';
      return res.redirect(`/admin/clients/${client.id}`);
    }
    const credits = creditsOpt.value;
    const packName = String(b.name || '').trim() || `${credits}-class pack`;
    const refInput = String(b.reference || '').trim();
    const staffEmail = who(req);
    const issuedAt = resolveNow(services.now).toISOString();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO passes (client_id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source)
         VALUES (?, ?, ?, ?, ?, ?, 'manual')`
      ).run(client.id, packName, credits, credits, b.expires_on || null, priceCents);
      if (b.record_payment === '1' && priceCents > 0) {
        insertPaidPaymentAndLedger(client.id, {
          amountCents: priceCents,
          method,
          paymentReference: refInput || packName,
          ledgerReference: refInput,
          what: 'pack',
          description: packName,
          staffEmail,
          issuedAt,
        });
      }
      rewardReferralIfEligible(db, client.id);
    })();
    audit(db, staffEmail, 'pass_add', `client:${client.id}`);
    res.redirect(`/admin/clients/${client.id}`);
  });

  r.post('/clients/:id/memberships', async (req, res) => {
    const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(req.params.id);
    if (!client) return res.status(404).render('error', { title: 'Not found', message: 'Client not found.' });
    const b = req.body;
    const back = `/admin/clients/${client.id}`;
    if (b.action === 'status' && b.membership_id) {
      const m = db.prepare('SELECT * FROM memberships WHERE id = ? AND client_id = ?')
        .get(b.membership_id, client.id);
      if (!m || !['active', 'paused', 'cancelled'].includes(b.status)) {
        req.session.flash = 'Membership or status not recognised.';
        return res.redirect(back);
      }
      if (m.stripe_subscription_id && !stripe.configured) {
        req.session.flash = "Stripe isn't configured, so the subscription behind this membership wasn't changed. Change it in the Stripe dashboard too.";
      } else if (m.stripe_subscription_id) {
        try {
          await stripe.setSubscriptionStatus(m.stripe_subscription_id, b.status);
        } catch (err) {
          req.session.flash = `Stripe refused the change, so nothing changed here either: ${err.message}`;
          return res.redirect(back);
        }
      }
      db.prepare('UPDATE memberships SET status = ? WHERE id = ?').run(b.status, m.id);
      audit(db, who(req), 'membership_status', `membership:${m.id} -> ${b.status}`);
      return res.redirect(back);
    }
    const planIdOpt = parseIntOpt(b.plan_id, null, { min: 1 });
    if (!planIdOpt.ok) {
      req.session.flash = 'Selected membership plan not found.';
      return res.redirect(back);
    }
    const plan = planIdOpt.value !== null
      ? db.prepare('SELECT * FROM membership_plans WHERE id = ?').get(planIdOpt.value)
      : null;
    if (planIdOpt.value !== null && !plan) {
      req.session.flash = 'Selected membership plan not found.';
      return res.redirect(back);
    }
    const creditsPerMonthOpt = parseIntOpt(b.credits_per_month, null, { min: 1 });
    if (!plan && b.unlimited !== '1' && !creditsPerMonthOpt.ok) {
      req.session.flash = 'Credits per month must be a whole number, at least 1.';
      return res.redirect(back);
    }
    const method = (b.method === undefined || String(b.method).trim() === '') ? 'cash' : String(b.method).trim();
    if (!VALID_PAYMENT_METHODS.has(method)) {
      req.session.flash = 'Invalid payment method.';
      return res.redirect(back);
    }
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const today = localDateStr(tz);
    const refInput = String(b.reference || '').trim();
    const staffEmail = who(req);
    const issuedAt = resolveNow(services.now).toISOString();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO memberships (client_id, plan_id, plan_name, status, started_on, unlimited, credits_per_month, cycle_started_on)
         VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`
      ).run(client.id, plan ? plan.id : null,
        plan ? plan.name : (String(b.plan_name || '').trim() || 'Membership'), today,
        plan ? plan.unlimited : (b.unlimited === '1' ? 1 : 0),
        plan ? plan.credits_per_month : creditsPerMonthOpt.value, today);
      if (plan && b.record_payment === '1') {
        insertPaidPaymentAndLedger(client.id, {
          amountCents: plan.price_cents,
          method,
          paymentReference: refInput || plan.name,
          ledgerReference: refInput,
          what: 'membership',
          description: plan.name,
          staffEmail,
          issuedAt,
        });
      }
      rewardReferralIfEligible(db, client.id);
    })();
    audit(db, staffEmail, 'membership_add', `client:${client.id}`);
    res.redirect(back);
  });

  r.post('/clients/:id/payments', (req, res) => {
    const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(req.params.id);
    if (!client) return res.status(404).render('error', { title: 'Not found', message: 'Client not found.' });
    const b = req.body;
    const hasAmount = b.amount !== undefined && b.amount !== null && String(b.amount).trim() !== '';
    const amountCents = hasAmount ? parseCents(b.amount) : null;
    const method = (b.method === undefined || String(b.method).trim() === '') ? 'cash' : String(b.method).trim();
    const what = (b.what === undefined || String(b.what).trim() === '') ? 'drop_in' : String(b.what).trim();
    if (amountCents === null) {
      req.session.flash = 'Amount must be zero or a positive number.';
      return res.redirect(`/admin/clients/${client.id}`);
    }
    if (!VALID_PAYMENT_METHODS.has(method)) {
      req.session.flash = 'Invalid payment method.';
      return res.redirect(`/admin/clients/${client.id}`);
    }
    if (!VALID_PAYMENT_WHAT.has(what)) {
      req.session.flash = 'Invalid payment category.';
      return res.redirect(`/admin/clients/${client.id}`);
    }
    const refInput = String(b.reference || '').trim();
    const staffEmail = who(req);
    const issuedAt = resolveNow(services.now).toISOString();
    db.transaction(() => {
      insertPaidPaymentAndLedger(client.id, {
        amountCents,
        method,
        paymentReference: refInput,
        ledgerReference: refInput,
        what,
        description: `Manual ${what.replace(/_/g, ' ')} payment`,
        staffEmail,
        issuedAt,
      });
    })();
    audit(db, staffEmail, 'payment_record', `client:${client.id}`);
    res.redirect(`/admin/clients/${client.id}`);
  });

  r.post('/payments/:id/paid', (req, res) => {
    const method = (req.body.method === undefined || String(req.body.method).trim() === '')
      ? 'cash'
      : String(req.body.method).trim();
    if (!VALID_PAYMENT_METHODS.has(method)) {
      req.session.flash = 'Invalid payment method.';
      return res.redirect(safeAdminReferer(req));
    }
    const refInput = String(req.body.reference || '').trim();
    const staffEmail = who(req);
    const issuedAt = resolveNow(services.now).toISOString();
    db.transaction(() => {
      const payment = db.prepare("SELECT * FROM payments WHERE id = ? AND status = 'pending'").get(req.params.id);
      if (!payment) return;
      const upd = db.prepare(
        `UPDATE payments
         SET status = 'paid', method = ?, reference = CASE WHEN ? != '' THEN ? ELSE reference END
         WHERE id = ? AND status = 'pending'`
      ).run(method, refInput, refInput, req.params.id);
      if (upd.changes !== 1) return;
      recordOfflinePaymentLedger(db, {
        paymentId: payment.id,
        clientId: payment.client_id,
        method,
        amountCents: payment.amount_cents,
        currency: payment.currency,
        reference: refInput || payment.reference,
        fallbackRef: `PAY-${payment.id}`,
        description: `Settled ${payment.what.replace(/_/g, ' ')} payment`,
        staffEmail,
        issuedAt,
        env,
      });
      if (payment.promo_code_id) redeemPromo(db, payment.promo_code_id);
      if (payment.client_id) rewardReferralIfEligible(db, payment.client_id);
    })();
    audit(db, staffEmail, 'payment_mark_paid', `payment:${req.params.id}`);
    res.redirect(safeAdminReferer(req));
  });

  r.post('/fees/:id/resolve', (req, res) => {
    const fee = db.prepare('SELECT * FROM fee_charges WHERE id = ?').get(req.params.id);
    if (!fee) return res.status(404).render('error', { title: 'Not found', message: 'Fee not found.' });
    const status = req.body.status === 'waived' ? 'waived' : (req.body.status === 'paid' ? 'paid' : null);
    const rawMethod = req.body.method === undefined || String(req.body.method).trim() === ''
      ? 'cash'
      : String(req.body.method).trim();
    if (!status) {
      req.session.flash = 'Invalid fee action.';
    } else if (!VALID_PAYMENT_METHODS.has(rawMethod)) {
      req.session.flash = 'Invalid payment method.';
    } else {
      const ok = resolveFee(db, fee.id, { status, method: rawMethod, who: who(req) });
      req.session.flash = ok
        ? (status === 'paid' ? 'Fee marked paid.' : 'Fee waived.')
        : 'Fee was already resolved.';
    }
    res.redirect(safeAdminReferer(req, `/admin/clients/${fee.client_id}`));
  });

  // ---------------------------------------------------------------- products
  r.get('/products', (req, res) => {
    const packs = db.prepare('SELECT * FROM pack_products ORDER BY active DESC, price_cents').all();
    const plans = db.prepare('SELECT * FROM membership_plans ORDER BY active DESC, price_cents').all();
    res.render('admin/products', { title: 'Products', packs, plans });
  });

  r.post('/products/pack', (req, res) => {
    const b = req.body;
    const name = String(b.name || '').trim();
    const creditsOpt = parseIntOpt(b.credits, 10, { min: 1 });
    const priceCents = parseCents(b.price);
    const validityOpt = parseIntOpt(b.validity_days, null, { min: 1 });
    if (!name) {
      req.session.flash = 'Pack name is required.';
      return res.redirect('/admin/products');
    }
    if (!creditsOpt.ok || priceCents === null || !validityOpt.ok) {
      req.session.flash = 'Credits, price, and validity days must be valid non-negative numbers.';
      return res.redirect('/admin/products');
    }
    db.prepare(
      'INSERT INTO pack_products (name, credits, price_cents, validity_days, stripe_price_id, intro_only) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(name, creditsOpt.value, priceCents, validityOpt.value, b.stripe_price_id || null, b.intro_only === '1' ? 1 : 0);
    audit(db, who(req), 'pack_product_create', name);
    res.redirect('/admin/products');
  });

  r.post('/products/pack/:id', (req, res) => {
    const b = req.body;
    if (b.action === 'toggle') {
      db.prepare('UPDATE pack_products SET active = 1 - active WHERE id = ?').run(req.params.id);
    } else {
      const name = String(b.name || '').trim();
      const creditsOpt = parseIntOpt(b.credits, 10, { min: 1 });
      const priceCents = parseCents(b.price);
      const validityOpt = parseIntOpt(b.validity_days, null, { min: 1 });
      if (!name) {
        req.session.flash = 'Pack name is required.';
        return res.redirect('/admin/products');
      }
      if (!creditsOpt.ok || priceCents === null || !validityOpt.ok) {
        req.session.flash = 'Credits, price, and validity days must be valid non-negative numbers.';
        return res.redirect('/admin/products');
      }
      db.prepare(
        'UPDATE pack_products SET name=?, credits=?, price_cents=?, validity_days=?, stripe_price_id=?, intro_only=? WHERE id=?'
      ).run(name, creditsOpt.value, priceCents, validityOpt.value, b.stripe_price_id || null, b.intro_only === '1' ? 1 : 0, req.params.id);
    }
    res.redirect('/admin/products');
  });

  r.post('/products/plan', (req, res) => {
    const b = req.body;
    const name = String(b.name || '').trim();
    const priceCents = parseCents(b.price);
    const unlimited = b.unlimited === '1' ? 1 : 0;
    const creditsPerMonthOpt = parseIntOpt(b.credits_per_month, 8, { min: 1 });
    if (!name) {
      req.session.flash = 'Plan name is required.';
      return res.redirect('/admin/products');
    }
    if (priceCents === null || (!unlimited && !creditsPerMonthOpt.ok)) {
      req.session.flash = 'Plan price and credits per month must be valid non-negative numbers.';
      return res.redirect('/admin/products');
    }
    db.prepare(
      'INSERT INTO membership_plans (name, price_cents, unlimited, credits_per_month, stripe_price_id, intro_only) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(name, priceCents, unlimited, unlimited ? null : creditsPerMonthOpt.value,
      b.stripe_price_id || null, b.intro_only === '1' ? 1 : 0);
    audit(db, who(req), 'plan_create', name);
    res.redirect('/admin/products');
  });

  r.post('/products/plan/:id', (req, res) => {
    const b = req.body;
    if (b.action === 'toggle') {
      db.prepare('UPDATE membership_plans SET active = 1 - active WHERE id = ?').run(req.params.id);
    } else {
      const name = String(b.name || '').trim();
      const priceCents = parseCents(b.price);
      const unlimited = b.unlimited === '1' ? 1 : 0;
      const creditsPerMonthOpt = parseIntOpt(b.credits_per_month, 8, { min: 1 });
      if (!name) {
        req.session.flash = 'Plan name is required.';
        return res.redirect('/admin/products');
      }
      if (priceCents === null || (!unlimited && !creditsPerMonthOpt.ok)) {
        req.session.flash = 'Plan price and credits per month must be valid non-negative numbers.';
        return res.redirect('/admin/products');
      }
      db.prepare(
        'UPDATE membership_plans SET name=?, price_cents=?, unlimited=?, credits_per_month=?, stripe_price_id=?, intro_only=? WHERE id=?'
      ).run(name, priceCents, unlimited, unlimited ? null : creditsPerMonthOpt.value,
        b.stripe_price_id || null, b.intro_only === '1' ? 1 : 0, req.params.id);
    }
    res.redirect('/admin/products');
  });

  // ----------------------------------------------------------------- reports
  function revenueByMonth() {
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const rows = db.prepare(
      "SELECT created_at, amount_cents, what FROM payments WHERE status = 'paid'"
    ).all();
    const byMonth = new Map();
    for (const p of rows) {
      const month = localDateStr(tz, p.created_at).slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, { month, total: 0, drop_in: 0, pack: 0, membership: 0, count: 0 });
      const m = byMonth.get(month);
      m.total += p.amount_cents;
      m[p.what] += p.amount_cents;
      m.count++;
    }
    return [...byMonth.values()].sort((a, b) => b.month.localeCompare(a.month));
  }

  function attendanceByType() {
    return db.prepare(
      `SELECT ct.name AS class_type,
              SUM(CASE WHEN b.status = 'attended' THEN 1 ELSE 0 END) AS attended,
              SUM(CASE WHEN b.status = 'no_show' THEN 1 ELSE 0 END) AS no_shows,
              SUM(CASE WHEN b.status = 'booked' THEN 1 ELSE 0 END) AS booked,
              COUNT(*) AS total
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       WHERE b.status IN ('attended','no_show','booked')
       GROUP BY ct.id ORDER BY total DESC`
    ).all();
  }

  r.get('/reports', (req, res) => {
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const nowIso = resolveNow(services.now).toISOString();
    const payouts = instructorPayoutReport(db, {
      month: req.query.month,
      nowIso,
    });
    const consolidatedRevenue = consolidatedRevenueBreakdown(db, { months: 6, tz, nowIso });
    const utilization = classUtilizationReport(db, { days: 30, nowIso });
    const monthlyBarSvg = buildBarChartSvg(
      [...consolidatedRevenue].reverse().map((row) => ({ label: row.month, value: row.totalCents })),
      { label: 'Monthly revenue trend', formatValue: (v) => res.locals.fmtMoney(v) }
    );
    const utilizationBarsSvg = buildHorizontalBarsSvg(
      utilization.map((u) => ({
        className: u.className,
        pct: u.pct,
        booked: u.bookedCount,
        capacity: u.capacityTotal,
      })),
      { label: 'Class type fill rate' }
    );
    res.render('admin/reports', {
      title: 'Reports',
      revenue: revenueByMonth(),
      attendance: attendanceByType(),
      payouts,
      consolidatedRevenue,
      utilization,
      monthlyBarSvg,
      utilizationBarsSvg,
    });
  });

  r.get('/reports.csv', (req, res) => {
    const report = req.query.report === 'attendance'
      ? 'attendance'
      : (req.query.report === 'payouts' ? 'payouts' : 'revenue');
    let rows;
    let filename = `${report}.csv`;
    if (report === 'attendance') {
      rows = attendanceByType();
    } else if (report === 'payouts') {
      const payout = instructorPayoutReport(db, {
        month: req.query.month,
        nowIso: resolveNow(services.now).toISOString(),
      });
      rows = payout.rows;
      filename = `payouts-${payout.month}.csv`;
    } else {
      rows = revenueByMonth();
    }
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (!rows.length) return res.type('text/csv').send('');
    const headers = Object.keys(rows[0]);
    const csv = [headers.join(','), ...rows.map((r2) => headers.map((h) => csvCell(r2[h])).join(','))].join('\r\n');
    res.type('text/csv').send(csv);
  });

  // ---------------------------------------------------------------- settings
  r.get('/settings', (req, res) => {
    const recentSmsSince = new Date(resolveNow(services.now).getTime() - 30 * 86400000).toISOString();
    const recentSmsCount = db.prepare('SELECT COUNT(*) AS c FROM sms_log WHERE created_at >= ?').get(recentSmsSince).c;
    res.render('admin/settings', { title: 'Settings', baseUrl: services.baseUrl(req), recentSmsCount });
  });

  r.post('/settings', (req, res) => {
    const b = req.body;
    const errors = [];
    if (b.studio_name) setSetting(db, 'studio_name', b.studio_name.trim());
    if (b.currency) setSetting(db, 'currency', b.currency.toUpperCase().slice(0, 3));
    if (b.timezone) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: b.timezone });
        setSetting(db, 'timezone', b.timezone);
      } catch { errors.push('Invalid timezone, not saved.'); }
    }
    if (b.cancellation_window_hours !== undefined) {
      setSetting(db, 'cancellation_window_hours', String(Math.max(0, Number(b.cancellation_window_hours) || 0)));
    }
    if (b.reminder_hours_before !== undefined) {
      setSetting(db, 'reminder_hours_before', String(Math.max(0, Number(b.reminder_hours_before) || 0)));
    }
    if (b.sms_reminder_hours_before !== undefined) {
      setSetting(db, 'sms_reminder_hours_before', String(Math.max(0, Number(b.sms_reminder_hours_before) || 0)));
    }
    if (b.pass_expiry_notice_days !== undefined) {
      setSetting(db, 'pass_expiry_notice_days', String(Math.max(0, Math.floor(Number(b.pass_expiry_notice_days) || 0))));
    }
    if (b.referral_reward_credits !== undefined) {
      setSetting(db, 'referral_reward_credits', String(Math.max(0, Math.floor(Number(b.referral_reward_credits) || 0))));
    }
    if (b.late_cancel_policy) {
      setSetting(db, 'late_cancel_policy', b.late_cancel_policy === 'refund' ? 'refund' : 'forfeit');
    }
    if (b.late_cancel_fee !== undefined) {
      const cents = parseCents(b.late_cancel_fee);
      if (cents === null) errors.push('Late-cancel fee must be zero or a positive number.');
      else setSetting(db, 'late_cancel_fee_cents', String(cents));
    }
    if (b.no_show_fee !== undefined) {
      const cents = parseCents(b.no_show_fee);
      if (cents === null) errors.push('No-show fee must be zero or a positive number.');
      else setSetting(db, 'no_show_fee_cents', String(cents));
    }
    if (b.waiver_markdown !== undefined) setSetting(db, 'waiver_markdown', b.waiver_markdown);
    if (b.brand_color !== undefined) {
      const color = String(b.brand_color).trim();
      if (!color) {
        setSetting(db, 'brand_color', '#4f7cac');
      } else if (/^#[0-9a-fA-F]{6}$/.test(color)) {
        setSetting(db, 'brand_color', color.toLowerCase());
      } else {
        errors.push('Invalid brand color (must be #rrggbb).');
      }
    }
    if (b.studio_tagline !== undefined) {
      setSetting(db, 'studio_tagline', String(b.studio_tagline).trim().slice(0, 200));
    }
    if (b.studio_address !== undefined) {
      setSetting(db, 'studio_address', String(b.studio_address).trim().slice(0, 300));
    }
    if (b.studio_website !== undefined) {
      const rawWeb = String(b.studio_website).trim();
      if (!rawWeb) {
        setSetting(db, 'studio_website', '');
      } else {
        const safeWeb = sanitizeHttpUrl(rawWeb);
        if (safeWeb) setSetting(db, 'studio_website', safeWeb);
        else errors.push('Invalid studio website URL (must use http:// or https://).');
      }
    }
    if (b.logo_url !== undefined) {
      const rawLogo = String(b.logo_url).trim();
      if (!rawLogo) {
        setSetting(db, 'logo_url', '');
      } else {
        const safeLogo = sanitizeHttpUrl(rawLogo);
        if (safeLogo) setSetting(db, 'logo_url', safeLogo);
        else errors.push('Invalid logo URL (must use http:// or https://).');
      }
    }
    audit(db, who(req), 'settings_update', 'settings');
    req.session.flash = errors.length ? errors.join(' ') : 'Settings saved.';
    res.redirect('/admin/settings');
  });

  r.get('/backup', (req, res, next) => {
    const me = res.locals.user || (req.session.userId
      ? db.prepare('SELECT id, role FROM users WHERE id = ?').get(req.session.userId)
      : null);
    if (!me || me.role !== 'owner') {
      return res.status(403).render('error', {
        title: 'Forbidden',
        message: 'Only the studio owner can download database backups.',
      });
    }
    try {
      const tmp = path.join(os.tmpdir(), `studio-backup-${Date.now()}.db`);
      db.prepare('VACUUM INTO ?').run(tmp);
      audit(db, who(req), 'backup_download', 'studio.db');
      res.download(tmp, `studio-backup-${localDateStr(getSetting(db, 'timezone', 'UTC'))}.db`, (err) => {
        fs.unlink(tmp, () => {});
        if (err && !res.headersSent) next(err);
      });
    } catch (err) { next(err); }
  });

  // ------------------------------------------------------------------- staff
  r.post('/staff', (req, res) => {
    const me = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.userId);
    if (!me || me.role !== 'owner') {
      req.session.flash = 'Only the owner can add staff.';
      return res.redirect('/admin/settings');
    }
    try {
      createUser(db, {
        email: req.body.email, password: req.body.password,
        name: req.body.name || '', role: 'staff',
      });
      req.session.flash = 'Staff account created.';
      audit(db, who(req), 'staff_create', req.body.email);
    } catch (err) {
      req.session.flash = err.message.includes('UNIQUE') ? 'That email already has an account.' : err.message;
    }
    res.redirect('/admin/settings');
  });

  // ------------------------------------------------------------------ import
  r.get('/import', (req, res) => {
    res.render('admin/import', { title: 'Mindbody import', result: null, kind: null, dryRun: true });
  });

  r.post('/import', (req, res) => {
    const kind = req.body.kind === 'passes' ? 'passes' : 'clients';
    const dryRun = req.body.dry_run === '1';
    const csv = String(req.body.csv || '');
    if (!csv.trim()) {
      req.session.flash = 'Paste CSV content first.';
      return res.redirect('/admin/import');
    }
    const result = kind === 'passes'
      ? importPasses(db, csv, { dryRun })
      : importClients(db, csv, { dryRun });
    audit(db, who(req), `import_${kind}${dryRun ? '_dryrun' : ''}`,
      `created:${result.created} updated:${result.updated} skipped:${result.skipped}`);
    res.render('admin/import', { title: 'Mindbody import', result, kind, dryRun });
  });

  return r;
}
