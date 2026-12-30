// Client self-service via signed magic links. No passwords.
import { Router } from 'express';
import { verifyMagicToken } from '../services/auth.js';
import { setVerifiedClient } from '../services/confirm.js';
import { cancelBooking, BookingError } from '../services/booking.js';
import { pendingFees } from '../services/fees.js';
import { getSetting, audit } from '../db/index.js';
import { notifyPromoted, notifyCancelled } from '../services/notify.js';
import { normalizePhone } from '../services/sms.js';
import { ensureReferralCode } from '../services/growth.js';
import { getClientIntake, upsertClientIntake } from '../services/operations.js';
import { buildBookingIcs, buildCalendarFeedIcs, instanceFromBookingRow } from '../lib/ics.js';
import { resolveNow, localDateStr } from '../lib/time.js';

export default function meRoutes(services) {
  const { db } = services;
  const r = Router();

  function requireClient(req, res, { plain401 = false } = {}) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.set('Referrer-Policy', 'no-referrer');
    const token = req.query.token || (req.body && req.body.token);
    const clientId = verifyMagicToken(db, token, { now: resolveNow(services.now).getTime() });
    if (!clientId) {
      if (plain401) {
        res.status(401).type('text/plain').send('Unauthorized');
      } else {
        res.status(401).render('public/magic_request', {
          title: 'My bookings', sent: false, magicUrl: null,
          error: 'That link is invalid or has expired. Request a new one below.',
        });
      }
      return null;
    }
    const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId);
    if (!client) {
      if (plain401) {
        res.status(401).type('text/plain').send('Unauthorized');
      } else {
        res.status(401).render('public/magic_request', {
          title: 'My bookings', sent: false, magicUrl: null, error: 'Unknown client.',
        });
      }
      return null;
    }
    setVerifiedClient(req, client.id, resolveNow(services.now).getTime());
    return { client, token };
  }

  r.get('/', (req, res) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    const nowDate = resolveNow(services.now);
    const nowMs = nowDate.getTime();
    const sqlFloor = new Date(nowMs - 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const today = localDateStr(tz, nowDate);
    const bookings = db.prepare(
      `SELECT b.*, ci.starts_at, ci.status AS instance_status, ct.name AS class_name,
              i.name AS instructor_name, l.name AS location_name, l.address AS location_address
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       LEFT JOIN locations l ON l.id = ci.location_id
       WHERE b.client_id = ? AND b.status IN ('booked','waitlist') AND ci.starts_at >= ?
       ORDER BY ci.starts_at`
    ).all(client.id, sqlFloor).filter((row) => Date.parse(row.starts_at) >= nowMs);
    const passes = db.prepare(
      'SELECT * FROM passes WHERE client_id = ? AND credits_remaining > 0 ORDER BY expires_on IS NULL, expires_on'
    ).all(client.id);
    const memberships = db.prepare(
      "SELECT * FROM memberships WHERE client_id = ? AND status = 'active'"
    ).all(client.id);
    const payments = db.prepare(
      'SELECT * FROM payments WHERE client_id = ? ORDER BY created_at DESC, id DESC LIMIT 20'
    ).all(client.id);
    const fees = pendingFees(db, { clientId: client.id });
    const hasLowCreditPass = passes.some(
      (p) => p.credits_remaining <= 1 && (!p.expires_on || p.expires_on >= today)
    );
    const windowHours = Number(getSetting(db, 'cancellation_window_hours', '12'));
    const calendarUrl = `${services.baseUrl(req)}/me/calendar.ics?token=${encodeURIComponent(token)}`;
    const referralCode = ensureReferralCode(db, client.id);
    const referralUrl = `${services.baseUrl(req)}/?ref=${encodeURIComponent(referralCode)}`;
    const referralStats = db.prepare(
      `SELECT COUNT(*) AS total_count,
              COALESCE(SUM(CASE WHEN status = 'rewarded' THEN 1 ELSE 0 END), 0) AS rewarded_count,
              COALESCE(SUM(CASE WHEN status = 'rewarded' THEN reward_credits ELSE 0 END), 0) AS credits_earned
       FROM referrals WHERE referrer_client_id = ?`
    ).get(client.id);
    const referralRewardCredits = Math.max(0, Math.floor(Number(getSetting(db, 'referral_reward_credits', '1')) || 0));
    const intake = getClientIntake(db, client.id);
    // NB: the local is named clientInfo because `client` is a reserved EJS
    // option name (client-mode compilation) when present in render data.
    res.render('public/me', {
      title: 'My bookings', clientInfo: client, token, bookings, passes, memberships,
      payments, pendingFees: fees, hasLowCreditPass, windowHours, calendarUrl,
      referralCode, referralUrl, referralStats, referralRewardCredits, intake,
    });
  });

  r.get('/calendar.ics', (req, res) => {
    const auth = requireClient(req, res, { plain401: true });
    if (!auth) return;
    const { client } = auth;
    const nowDate = resolveNow(services.now);
    const nowMs = nowDate.getTime();
    const sqlFloor = new Date(nowMs - 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const rows = db.prepare(
      `SELECT b.*, ci.starts_at, ci.duration_min, ci.status AS instance_status, ci.notes,
              ct.name AS class_name, i.name AS instructor_name,
              l.name AS location_name, l.address AS location_address
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       LEFT JOIN locations l ON l.id = ci.location_id
       WHERE b.client_id = ? AND b.status = 'booked' AND ci.status = 'scheduled' AND ci.starts_at >= ?
       ORDER BY ci.starts_at`
    ).all(client.id, sqlFloor).filter((row) => Date.parse(row.starts_at) >= nowMs);

    const studio = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';
    const ics = buildCalendarFeedIcs({
      rows,
      client,
      studio,
      baseUrl: services.baseUrl(req),
      now: nowDate,
    });
    res.setHeader('Content-Disposition', 'inline; filename="studio-calendar.ics"');
    res.type('text/calendar; charset=utf-8').send(ics);
  });

  r.get('/booking/:bookingId.ics', (req, res) => {
    const auth = requireClient(req, res, { plain401: true });
    if (!auth) return;
    const { client } = auth;
    const bookingId = Number(req.params.bookingId);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return res.status(404).type('text/plain').send('Booking not found.');
    }
    const row = db.prepare(
      `SELECT b.*, ci.starts_at, ci.duration_min, ci.status AS instance_status, ci.notes,
              ct.name AS class_name, i.name AS instructor_name,
              l.name AS location_name, l.address AS location_address
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       LEFT JOIN locations l ON l.id = ci.location_id
       WHERE b.id = ?`
    ).get(bookingId);
    if (!row || row.client_id !== client.id || row.status === 'waitlist') {
      return res.status(404).type('text/plain').send('Booking not found.');
    }
    const studio = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';
    const method = (row.status === 'cancelled' || row.instance_status === 'cancelled') ? 'CANCEL' : 'REQUEST';
    const cal = buildBookingIcs({
      booking: row,
      instance: instanceFromBookingRow(row),
      client,
      studio,
      baseUrl: services.baseUrl(req),
      method,
      now: resolveNow(services.now),
    });
    res.setHeader('Content-Disposition', `attachment; filename="${cal.filename}"`);
    res.type('text/calendar; charset=utf-8').send(cal.content);
  });

  r.post('/preferences', (req, res) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    const emailEnabled = req.body.email_reminders === '1' ? 1 : 0;
    const smsEnabled = req.body.sms_reminders === '1' ? 1 : 0;
    const hasPhoneField = req.body.phone !== undefined;
    const rawPhone = hasPhoneField ? String(req.body.phone || '').trim() : String(client.phone || '').trim();
    const normalizedPhone = rawPhone ? normalizePhone(rawPhone) : '';

    if (rawPhone && !normalizedPhone) {
      req.session.flash = 'Please enter a valid phone number with country code (e.g. +85291234567).';
      return res.redirect(`/me?token=${encodeURIComponent(token)}`);
    }
    if (smsEnabled && !normalizedPhone) {
      req.session.flash = 'Please enter a valid phone number (e.g. +85291234567) to enable SMS alerts.';
      return res.redirect(`/me?token=${encodeURIComponent(token)}`);
    }

    const phoneToSave = hasPhoneField ? normalizedPhone : client.phone;
    db.prepare('UPDATE clients SET email_reminders = ?, phone = ?, sms_reminders = ? WHERE id = ?')
      .run(emailEnabled, phoneToSave, smsEnabled, client.id);
    audit(db, client.email, 'client_preferences', `email_reminders:${emailEnabled} sms_reminders:${smsEnabled}`);
    req.session.flash = smsEnabled
      ? 'Preferences saved. SMS reminders and waitlist alerts enabled.'
      : (emailEnabled
        ? 'Reminder emails enabled.'
        : 'Reminder emails turned off. You will still receive booking confirmations, cancellations, and sign-in links.');
    res.redirect(`/me?token=${encodeURIComponent(token)}`);
  });

  function redirectBackWith(req, res, token, message) {
    req.session.flash = message;
    return res.redirect(`/me?token=${encodeURIComponent(token)}`);
  }

  r.post('/intake', (req, res) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    upsertClientIntake(db, client.id, req.body);
    audit(db, client.email, 'client_intake_update', `client:${client.id}`);
    return redirectBackWith(req, res, token, 'Health & intake profile saved.');
  });

  r.post('/cancel/:bookingId', (req, res) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.bookingId);
    if (!booking || booking.client_id !== client.id) {
      return res.status(404).render('error', { title: 'Not found', message: 'Booking not found.' });
    }
    try {
      const wasBooked = booking.status === 'booked';
      const result = cancelBooking(db, booking.id);
      audit(db, client.email, 'client_cancel', `booking:${booking.id}`);
      notifyCancelled(services, req, res, {
        client,
        booking: result.booking,
        inst: result.instance,
        refunded: result.refunded,
        wasBooked,
      });
      if (result.promoted) notifyPromoted(services, req, res, result.promoted, result.instance);
      const feeNote = result.feeId ? ' A late-cancellation fee has been added to your account.' : '';
      req.session.flash = (result.refunded
        ? 'Booking cancelled. Your credit has been returned.'
        : (result.late ? 'Booking cancelled. This was a late cancellation, so the credit was not returned.' : 'Booking cancelled.'))
        + feeNote;
    } catch (err) {
      if (err instanceof BookingError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect(`/me?token=${encodeURIComponent(token)}`);
  });

  r.post('/billing-portal', async (req, res, next) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    if (!services.stripe.configured || !client.stripe_customer_id) {
      req.session.flash = 'Billing portal is not available for this account.';
      return res.redirect(`/me?token=${encodeURIComponent(token)}`);
    }
    try {
      const returnUrl = `${services.baseUrl(req)}/me?token=${encodeURIComponent(token)}`;
      const session = await services.stripe.createBillingPortalSession({
        customerId: client.stripe_customer_id,
        returnUrl,
      });
      audit(db, client.email, 'billing_portal_open', `client:${client.id}`);
      return res.redirect(303, session.url);
    } catch (err) {
      return next(err);
    }
  });

  r.post('/fees/:id/pay', async (req, res, next) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    const fee = db.prepare(
      `SELECT f.*, ct.name AS class_name
       FROM fee_charges f
       LEFT JOIN bookings b ON b.id = f.booking_id
       LEFT JOIN class_instances ci ON ci.id = b.class_instance_id
       LEFT JOIN class_types ct ON ct.id = ci.class_type_id
       WHERE f.id = ?`
    ).get(req.params.id);
    if (!fee || fee.client_id !== client.id) {
      return res.status(404).render('error', { title: 'Not found', message: 'Fee not found.' });
    }
    if (fee.status !== 'pending') {
      req.session.flash = 'This fee has already been resolved.';
      return res.redirect(`/me?token=${encodeURIComponent(token)}`);
    }
    if (!services.stripe.checkoutReady) {
      req.session.flash = 'Online payment is not available right now. Please settle this fee at the studio.';
      return res.redirect(`/me?token=${encodeURIComponent(token)}`);
    }
    try {
      const baseUrl = services.baseUrl(req);
      const session = await services.stripe.createFeeCheckout({
        fee,
        clientEmail: client.email,
        baseUrl,
        cancelUrl: `${baseUrl}/me?token=${encodeURIComponent(token)}`,
      });
      return res.redirect(303, session.url);
    } catch (err) {
      return next(err);
    }
  });

  return r;
}
