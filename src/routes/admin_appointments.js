import { Router } from 'express';
import { audit, getSetting } from '../db/index.js';
import { requireAdmin } from '../services/auth.js';
import { listLocations } from '../services/locations.js';
import { emails } from '../services/mailer.js';
import { buildAppointmentIcs } from '../lib/ics.js';
import { withBrandedHtml } from '../lib/branding.js';
import { resolveNow } from '../lib/time.js';
import {
  addAvailability,
  AppointmentError,
  cancelAppointment,
  createAppointmentType,
  deleteAvailability,
  getAppointment,
  listAppointments,
  listAppointmentTypes,
  listAvailability,
  markAppointmentStatus,
  toggleAppointmentType,
} from '../services/appointments.js';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export default function adminAppointmentsRoutes(services) {
  const { db, mailer } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  function sendCancellationEmail(req, res, appt) {
    if (!appt || !appt.client_email) return;
    const studio = getSetting(db, 'studio_name', 'the studio') || 'the studio';
    const baseUrl = services.baseUrl(req);
    const when = `${res.locals.fmtDt(appt.starts_at)} - ${res.locals.fmtDt(appt.ends_at)}`;
    const tpl = withBrandedHtml(
      db,
      emails.appointmentCancelled({
        studio,
        clientName: appt.client_name,
        typeName: appt.type_name,
        instructorName: appt.instructor_name,
        when,
      }),
    );
    const ics = buildAppointmentIcs({
      appointment: appt,
      client: { id: appt.client_id, name: appt.client_name, email: appt.client_email },
      studio,
      baseUrl,
      method: 'CANCEL',
      now: resolveNow(services.now),
    });
    mailer.send({ to: appt.client_email, ...tpl, ics });
  }

  r.get('/', (req, res) => {
    const appointmentTypes = listAppointmentTypes(db, { includeInactive: true });
    const availability = listAvailability(db, { includeInactive: false });
    const appointments = listAppointments(db, {});
    const instructors = db.prepare('SELECT * FROM instructors ORDER BY active DESC, name').all();
    const locations = listLocations(db, { activeOnly: true });
    res.render('admin/appointments', {
      title: 'Private appointments',
      appointmentTypes,
      availability,
      appointments,
      instructors,
      locations,
      weekdays: WEEKDAYS,
    });
  });

  r.post('/types', (req, res) => {
    const b = req.body || {};
    let priceCents = 0;
    if (b.price !== undefined && b.price !== '') {
      const p = Number(b.price);
      if (!Number.isFinite(p) || p < 0) {
        req.session.flash = 'Price must be 0 or greater.';
        return res.redirect('/admin/appointments');
      }
      priceCents = Math.round(p * 100);
    } else if (b.price_cents !== undefined && b.price_cents !== '') {
      const pc = Math.floor(Number(b.price_cents));
      if (!Number.isInteger(pc) || pc < 0) {
        req.session.flash = 'Price must be 0 or greater.';
        return res.redirect('/admin/appointments');
      }
      priceCents = pc;
    }

    try {
      const created = createAppointmentType(db, {
        name: b.name,
        description: b.description,
        durationMin: b.duration_min === undefined || b.duration_min === '' ? 60 : Number(b.duration_min),
        priceCents,
        bufferMin: b.buffer_min === undefined || b.buffer_min === '' ? 15 : Number(b.buffer_min),
        color: b.color || '#2d6a4f',
      });
      audit(db, who(req), 'appointment_type_create', `appointment_type:${created.id} ${created.name}`);
      req.session.flash = `Session type "${created.name}" created.`;
    } catch (err) {
      if (!(err instanceof AppointmentError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/admin/appointments');
  });

  r.post('/types/:id/toggle', (req, res) => {
    const updated = toggleAppointmentType(db, req.params.id);
    if (!updated) {
      req.session.flash = 'Session type not found.';
      return res.redirect('/admin/appointments');
    }
    audit(db, who(req), 'appointment_type_toggle', `appointment_type:${updated.id}`);
    req.session.flash = updated.active
      ? `Session type "${updated.name}" activated.`
      : `Session type "${updated.name}" deactivated.`;
    res.redirect('/admin/appointments');
  });

  r.post('/availability', (req, res) => {
    const b = req.body || {};
    try {
      const created = addAvailability(db, {
        instructorId: b.instructor_id,
        locationId: b.location_id || null,
        weekday: b.weekday,
        startTime: b.start_time,
        endTime: b.end_time,
      });
      audit(
        db,
        who(req),
        'availability_add',
        `availability:${created.id} instructor:${created.instructor_id} day:${created.weekday}`,
      );
      req.session.flash = `Added ${WEEKDAYS[created.weekday]} ${created.start_time}-${created.end_time} for ${created.instructor_name}.`;
    } catch (err) {
      if (!(err instanceof AppointmentError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/admin/appointments');
  });

  r.post('/availability/:id/delete', (req, res) => {
    const id = Number(req.params.id);
    const removed = deleteAvailability(db, id);
    if (!removed) {
      req.session.flash = 'Availability window not found.';
      return res.redirect('/admin/appointments');
    }
    audit(db, who(req), 'availability_delete', `availability:${id}`);
    req.session.flash = 'Availability window removed.';
    res.redirect('/admin/appointments');
  });

  r.post('/:id/status', (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) && id > 0 ? getAppointment(db, id) : null;
    if (!existing) {
      req.session.flash = 'Appointment not found.';
      return res.redirect('/admin/appointments');
    }

    const nowIso = resolveNow(services.now).toISOString();
    const rawStatus = String(req.body.status || '').trim();
    const rawAction = String(req.body.action || '').trim();
    const rawPaymentStatus = String(req.body.payment_status || '').trim();

    try {
      if (rawAction === 'mark_paid' || rawStatus === 'mark_paid') {
        const updated = markAppointmentStatus(db, id, { paymentStatus: 'paid', nowIso });
        audit(db, who(req), 'appointment_mark_paid', `appointment:${updated.id}`);
        req.session.flash = 'Appointment marked as paid.';
      } else if (rawStatus === 'cancelled' || rawAction === 'cancelled') {
        if (existing.status !== 'cancelled') {
          const updated = cancelAppointment(db, id, { nowIso });
          sendCancellationEmail(req, res, updated);
          audit(db, who(req), 'appointment_cancel', `appointment:${updated.id}`);
          req.session.flash = 'Appointment cancelled.';
        } else {
          req.session.flash = 'Appointment is already cancelled.';
        }
      } else {
        const updated = markAppointmentStatus(db, id, {
          status: rawStatus || undefined,
          paymentStatus: rawPaymentStatus || undefined,
          nowIso,
        });
        audit(
          db,
          who(req),
          'appointment_status_update',
          `appointment:${updated.id} status:${updated.status} pay:${updated.payment_status}`,
        );
        req.session.flash = 'Appointment updated.';
      }
    } catch (err) {
      if (!(err instanceof AppointmentError)) throw err;
      req.session.flash = err.message;
    }

    res.redirect('/admin/appointments');
  });

  return r;
}
