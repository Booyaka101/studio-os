// Client self-service via signed magic links. No passwords.
import { Router } from 'express';
import { verifyMagicToken } from '../services/auth.js';
import { cancelBooking, BookingError } from '../services/booking.js';
import { getSetting, audit } from '../db/index.js';
import { notifyPromoted, notifyCancelled } from '../services/notify.js';
import { buildBookingIcs, buildCalendarFeedIcs } from '../lib/ics.js';

export default function meRoutes(services) {
  const { db } = services;
  const r = Router();

  function currentNow() {
    const raw = services.now ? services.now() : Date.now();
    return raw instanceof Date ? raw : new Date(raw);
  }

  function requireClient(req, res, { plain401 = false } = {}) {
    const token = req.query.token || (req.body && req.body.token);
    const clientId = verifyMagicToken(db, token, { now: currentNow().getTime() });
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
    return { client, token };
  }

  r.get('/', (req, res) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    const nowIso = currentNow().toISOString();
    const bookings = db.prepare(
      `SELECT b.*, ci.starts_at, ci.status AS instance_status, ct.name AS class_name,
              i.name AS instructor_name
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       WHERE b.client_id = ? AND b.status IN ('booked','waitlist') AND ci.starts_at >= ?
       ORDER BY ci.starts_at`
    ).all(client.id, nowIso);
    const passes = db.prepare(
      'SELECT * FROM passes WHERE client_id = ? AND credits_remaining > 0 ORDER BY expires_on IS NULL, expires_on'
    ).all(client.id);
    const memberships = db.prepare(
      "SELECT * FROM memberships WHERE client_id = ? AND status = 'active'"
    ).all(client.id);
    const windowHours = Number(getSetting(db, 'cancellation_window_hours', '12'));
    const calendarUrl = `${services.baseUrl(req)}/me/calendar.ics?token=${encodeURIComponent(token)}`;
    // NB: the local is named clientInfo because `client` is a reserved EJS
    // option name (client-mode compilation) when present in render data.
    res.render('public/me', {
      title: 'My bookings', clientInfo: client, token, bookings, passes, memberships, windowHours, calendarUrl,
    });
  });

  r.get('/calendar.ics', (req, res) => {
    const auth = requireClient(req, res, { plain401: true });
    if (!auth) return;
    const { client } = auth;
    const nowDate = currentNow();
    const nowMs = nowDate.getTime();
    const sqlFloor = new Date(nowMs - 2000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const rows = db.prepare(
      `SELECT b.*, ci.starts_at, ci.duration_min, ci.status AS instance_status, ci.notes,
              ct.name AS class_name, i.name AS instructor_name
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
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
    const row = db.prepare(
      `SELECT b.*, ci.starts_at, ci.duration_min, ci.status AS instance_status, ci.notes,
              ct.name AS class_name, i.name AS instructor_name
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       WHERE b.id = ?`
    ).get(req.params.bookingId);
    if (!row || row.client_id !== client.id || row.status === 'waitlist') {
      return res.status(404).type('text/plain').send('Booking not found.');
    }
    const studio = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';
    const method = (row.status === 'cancelled' || row.instance_status === 'cancelled') ? 'CANCEL' : 'REQUEST';
    const cal = buildBookingIcs({
      booking: row,
      instance: {
        id: row.class_instance_id,
        starts_at: row.starts_at,
        duration_min: row.duration_min,
        class_name: row.class_name,
        instructor_name: row.instructor_name,
        notes: row.notes,
        status: row.instance_status,
      },
      client,
      studio,
      baseUrl: services.baseUrl(req),
      method,
      now: currentNow(),
    });
    res.setHeader('Content-Disposition', `attachment; filename="${cal.filename}"`);
    res.type('text/calendar; charset=utf-8').send(cal.content);
  });

  r.post('/preferences', (req, res) => {
    const auth = requireClient(req, res);
    if (!auth) return;
    const { client, token } = auth;
    const enabled = req.body.email_reminders === '1' ? 1 : 0;
    db.prepare('UPDATE clients SET email_reminders = ? WHERE id = ?').run(enabled, client.id);
    audit(db, client.email, 'client_preferences', `email_reminders:${enabled}`);
    req.session.flash = enabled
      ? 'Reminder emails enabled.'
      : 'Reminder emails turned off. You will still receive booking confirmations, cancellations, and sign-in links.';
    res.redirect(`/me?token=${encodeURIComponent(token)}`);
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
      req.session.flash = result.refunded
        ? 'Booking cancelled — your credit has been returned.'
        : (result.late ? 'Booking cancelled. This was a late cancellation, so the credit was not returned.' : 'Booking cancelled.');
    } catch (err) {
      if (err instanceof BookingError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect(`/me?token=${encodeURIComponent(token)}`);
  });

  return r;
}
