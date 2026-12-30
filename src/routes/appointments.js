import { Router } from 'express';
import { audit, getSetting } from '../db/index.js';
import { isEmail } from '../lib/email.js';
import { buildAppointmentIcs } from '../lib/ics.js';
import { renderSafeMarkdown, withBrandedHtml } from '../lib/branding.js';
import { resolveNow } from '../lib/time.js';
import { makeMagicToken, verifyMagicToken } from '../services/auth.js';
import {
  findOrCreateClient,
  needsEmailConfirmation,
  sendConfirmationRequest,
  setVerifiedClient,
} from '../services/confirm.js';
import { listLocations } from '../services/locations.js';
import { emails } from '../services/mailer.js';
import {
  AppointmentError,
  bookAppointment,
  cancelAppointment,
  getAppointment,
  getAppointmentType,
  getAvailableSlots,
  listAppointmentTypes,
} from '../services/appointments.js';

function parseSlotInput(body) {
  if (body.slot) {
    const parts = String(body.slot).split('|');
    if (parts.length >= 2) {
      return {
        instructorId: Number(parts[0]),
        startsAt: parts[1],
        locationId: parts[2] ? Number(parts[2]) : null,
      };
    }
  }
  return {
    instructorId: Number(body.instructor_id),
    startsAt: String(body.starts_at || '').trim(),
    locationId: body.location_id ? Number(body.location_id) : null,
  };
}

export async function completeAppointmentBooking(services, req, res, next, { payload, waiverAgree, renderConfirmErr }) {
  const { db, mailer } = services;
  const type = getAppointmentType(db, payload.typeId);
  if (!type || !type.active) {
    return res.status(404).render('error', { title: 'Not found', message: 'Appointment type not found.' });
  }
  const nowDate = resolveNow(services.now);
  const nowIso = nowDate.toISOString();
  const { name, email, notes, payMode, instructorId, locationId, startsAt } = payload;

  try {
    const result = db.transaction(() => {
      const { client } = findOrCreateClient(db, name, email);
      if (!client.waiver_signed_at) {
        if (!waiverAgree) {
          throw new AppointmentError('waiver_required', 'Please read and accept the waiver to book.');
        }
        db.prepare('UPDATE clients SET waiver_signed_at = ? WHERE id = ?')
          .run(nowIso.replace(/\.\d{3}Z$/, 'Z'), client.id);
      }
      const appointment = bookAppointment(db, {
        appointmentTypeId: type.id,
        instructorId,
        locationId,
        clientId: client.id,
        startsAt,
        notes,
        nowIso,
      });
      audit(
        db,
        client.email,
        'appointment_book',
        `appointment:${appointment.id} type:${type.id}`,
      );
      return { client, appointment };
    })();
    if (payload.verifiedByConfirm) setVerifiedClient(req, result.client.id, nowDate.getTime());

    const wantsOnline = payMode === 'online'
      && services.stripe.checkoutReady
      && type.price_cents > 0;

    let checkoutSession = null;
    if (wantsOnline) {
      try {
        checkoutSession = await services.stripe.createAppointmentCheckout({
          appointment: result.appointment,
          appointmentType: type,
          clientEmail: result.client.email,
          baseUrl: services.baseUrl(req),
          currency: getSetting(db, 'currency', 'HKD'),
        });
      } catch (err) {
        try {
          cancelAppointment(db, result.appointment.id, { nowIso });
        } catch (_) {
          // Best-effort cleanup if cancellation fails.
        }
        return next(err);
      }
    }

    const baseUrl = services.baseUrl(req);
    const token = makeMagicToken(db, result.client.id, { now: nowDate.getTime() });
    const magicUrl = `${baseUrl}/me?token=${token}`;
    const baseIcsUrl = `/appointments/booking/${result.appointment.id}.ics?token=${encodeURIComponent(token)}`;
    const when = `${res.locals.fmtDt(result.appointment.starts_at)} - ${res.locals.fmtDt(result.appointment.ends_at)}`;
    const studio = getSetting(db, 'studio_name', 'the studio') || 'the studio';
    let paymentNote = 'Pay at studio';
    if (type.price_cents === 0) paymentNote = 'Complimentary (free)';
    else if (wantsOnline) paymentNote = 'Online payment (Stripe)';

    const baseTpl = emails.appointmentConfirmation({
      studio,
      clientName: result.client.name,
      typeName: type.name,
      instructorName: result.appointment.instructor_name,
      when,
      locationName: result.appointment.location_name,
      paymentNote,
      magicUrl,
    });
    const tpl = withBrandedHtml(db, baseTpl, {
      ctaUrl: magicUrl,
      ctaLabel: 'View account',
    });
    const ics = buildAppointmentIcs({
      appointment: result.appointment,
      client: result.client,
      studio,
      baseUrl,
      method: 'REQUEST',
      now: nowDate,
    });
    mailer.send({ to: result.client.email, ...tpl, ics });

    if (checkoutSession) {
      return res.redirect(303, checkoutSession.url);
    }

    return res.render('public/appointment_result', {
      title: 'Session booked',
      appointment: result.appointment,
      appointmentType: type,
      magicUrl: mailer.smtpConfigured ? null : magicUrl,
      icsUrl: !mailer.smtpConfigured ? baseIcsUrl : null,
    });
  } catch (err) {
    if (err instanceof AppointmentError) {
      const status = err.code === 'waiver_required' ? 400 : 409;
      return renderConfirmErr(err.message, status);
    }
    throw err;
  }
}

export default function appointmentsRoutes(services) {
  const { db, mailer } = services;
  const r = Router();

  r.get('/', (req, res) => {
    const types = listAppointmentTypes(db, { includeInactive: false });
    const hasAvailability = db.prepare(
      'SELECT COUNT(*) AS c FROM instructor_availability WHERE active = 1'
    ).get().c > 0;
    res.render('public/appointments', {
      title: 'Private sessions',
      types,
      hasAvailability,
    });
  });

  r.get('/booking/:id.ics', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const tokenClientId = verifyMagicToken(db, token, { now: resolveNow(services.now).getTime() });
    if (!tokenClientId) {
      return res.status(403).type('text/plain').send('Forbidden.');
    }
    const id = Number(req.params.id);
    const appt = Number.isInteger(id) && id > 0 ? getAppointment(db, id) : null;
    if (!appt) {
      return res.status(404).type('text/plain').send('Appointment not found.');
    }
    if (appt.client_id !== tokenClientId) {
      return res.status(403).type('text/plain').send('Forbidden.');
    }
    const studio = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';
    const cal = buildAppointmentIcs({
      appointment: appt,
      client: { id: appt.client_id, name: appt.client_name, email: appt.client_email },
      studio,
      baseUrl: services.baseUrl(req),
      method: appt.status === 'cancelled' ? 'CANCEL' : 'REQUEST',
      now: resolveNow(services.now),
    });
    res.setHeader('Content-Disposition', `attachment; filename="${cal.filename}"`);
    res.type('text/calendar; charset=utf-8').send(cal.content);
  });

  r.get('/:typeId', (req, res) => {
    const type = getAppointmentType(db, req.params.typeId);
    if (!type || !type.active) {
      return res.status(404).render('error', { title: 'Not found', message: 'Appointment type not found.' });
    }

    const filterInstructor = Number(req.query.instructor) || null;
    const filterLocation = Number(req.query.location) || null;
    const filterDay = typeof req.query.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.day.trim())
      ? req.query.day.trim()
      : '';
    const nowIso = resolveNow(services.now).toISOString();

    const allSlots = getAvailableSlots(db, {
      appointmentTypeId: type.id,
      instructorId: filterInstructor,
      locationId: filterLocation,
      days: 14,
      nowIso,
    });
    const availableDays = [...new Set(allSlots.map((s) => s.localDate))];
    const slots = filterDay ? allSlots.filter((s) => s.localDate === filterDay) : allSlots;

    const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 ORDER BY name').all();
    const locations = listLocations(db, { activeOnly: true });

    res.render('public/appointment_book', {
      title: type.name,
      type,
      slots,
      availableDays,
      instructors,
      locations,
      filterInstructor,
      filterLocation,
      filterDay,
      waiverHtml: renderSafeMarkdown(getSetting(db, 'waiver_markdown', '')),
      error: null,
      form: {},
    });
  });

  r.post('/:typeId/book', async (req, res, next) => {
    const type = getAppointmentType(db, req.params.typeId);
    if (!type || !type.active) {
      return res.status(404).render('error', { title: 'Not found', message: 'Appointment type not found.' });
    }

    const nowDate = resolveNow(services.now);
    const nowIso = nowDate.toISOString();
    const { name, email, notes, waiver_agree, pay_mode } = req.body;
    const parsedSlot = parseSlotInput(req.body);
    const filterInstructor = Number(req.body.filter_instructor) || null;
    const filterLocation = Number(req.body.filter_location) || null;
    const filterDay = typeof req.body.filter_day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.filter_day.trim())
      ? req.body.filter_day.trim()
      : '';

    const renderErr = (error, status = 400) => {
      const allSlots = getAvailableSlots(db, {
        appointmentTypeId: type.id,
        instructorId: filterInstructor,
        locationId: filterLocation,
        days: 14,
        nowIso,
      });
      const availableDays = [...new Set(allSlots.map((s) => s.localDate))];
      const slots = filterDay ? allSlots.filter((s) => s.localDate === filterDay) : allSlots;
      const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 ORDER BY name').all();
      const locations = listLocations(db, { activeOnly: true });
      return res.status(status).render('public/appointment_book', {
        title: type.name,
        type,
        slots,
        availableDays,
        instructors,
        locations,
        filterInstructor,
        filterLocation,
        filterDay,
        waiverHtml: renderSafeMarkdown(getSetting(db, 'waiver_markdown', '')),
        error,
        form: {
          name,
          email,
          notes,
          pay_mode,
          slot: req.body.slot || '',
        },
      });
    };

    if (!isEmail(email)) return renderErr('A valid email is required.');
    if (!Number.isInteger(parsedSlot.instructorId) || parsedSlot.instructorId <= 0 || !parsedSlot.startsAt) {
      return renderErr('Please select an available time slot.');
    }

    const payload = {
      kind: 'appointment',
      typeId: type.id,
      name: String(name || '').trim().slice(0, 120),
      email: String(email).trim().toLowerCase(),
      notes: String(notes || '').trim().slice(0, 500),
      payMode: pay_mode === 'online' ? 'online' : 'manual',
      instructorId: parsedSlot.instructorId,
      locationId: parsedSlot.locationId,
      startsAt: parsedSlot.startsAt,
    };
    if (needsEmailConfirmation(db, mailer, req, payload.email, nowDate.getTime())) {
      return sendConfirmationRequest({
        services,
        req,
        res,
        email: payload.email,
        label: type.name,
        when: res.locals.fmtDt(parsedSlot.startsAt),
        payload: { ...payload, verifiedByConfirm: true },
      });
    }

    return completeAppointmentBooking(services, req, res, next, {
      payload,
      waiverAgree: waiver_agree,
      renderConfirmErr: renderErr,
    });
  });

  return r;
}
