import { Router } from 'express';
import { getSetting, audit } from '../db/index.js';
import { requireAdmin, makeMagicToken } from '../services/auth.js';
import {
  getWorkshop, listWorkshops, registerWorkshop, markWorkshopRegistration, WorkshopError,
} from '../services/workshops.js';
import { emails } from '../services/mailer.js';
import { buildWorkshopIcs } from '../lib/ics.js';
import { withBrandedHtml } from '../lib/branding.js';
import { zonedToUtc, localDateStr, localTimeStr, resolveNow } from '../lib/time.js';
import { isEmail } from '../lib/email.js';

function parseDateTime(tz, dateStr, timeStr, isoOrLocal) {
  if (dateStr && timeStr) {
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
    const tm = /^([0-2]\d):([0-5]\d)$/.exec(String(timeStr).trim());
    if (!dm || !tm) return null;
    const dt = zonedToUtc(tz, Number(dm[1]), Number(dm[2]), Number(dm[3]), Number(tm[1]), Number(tm[2]));
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  const raw = String(isoOrLocal || '').trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)) {
    const [d, t] = raw.split('T');
    return parseDateTime(tz, d, t, null);
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseWorkshopInput(db, body, tz) {
  const title = String(body.title || '').trim();
  if (!title) return { error: 'Title is required.' };

  const startsAt = parseDateTime(tz, body.start_date, body.start_time, body.starts_at);
  const endsAt = parseDateTime(tz, body.end_date, body.end_time, body.ends_at);
  if (!startsAt || !endsAt) return { error: 'Valid start and end date/time are required.' };
  if (Date.parse(endsAt) <= Date.parse(startsAt)) {
    return { error: 'End date/time must be after start date/time.' };
  }

  const capRaw = body.capacity === undefined || body.capacity === '' ? 16 : Number(body.capacity);
  const capacity = Math.floor(capRaw);
  if (!Number.isInteger(capacity) || capacity < 1) {
    return { error: 'Capacity must be a whole number of at least 1.' };
  }

  let priceCents = 0;
  if (body.price !== undefined && body.price !== '') {
    const p = Number(body.price);
    if (!Number.isFinite(p) || p < 0) return { error: 'Price must be 0 or greater.' };
    priceCents = Math.round(p * 100);
  } else if (body.price_cents !== undefined && body.price_cents !== '') {
    const pc = Math.floor(Number(body.price_cents));
    if (!Number.isInteger(pc) || pc < 0) return { error: 'Price must be 0 or greater.' };
    priceCents = pc;
  }

  const instructorId = body.instructor_id ? Number(body.instructor_id) : null;
  if (instructorId) {
    if (!Number.isInteger(instructorId) || !db.prepare('SELECT id FROM instructors WHERE id = ?').get(instructorId)) {
      return { error: 'Selected instructor was not found.' };
    }
  }

  let locationId = null;
  if (body.location_id !== undefined && body.location_id !== null && String(body.location_id).trim() !== '') {
    const locId = Number(body.location_id);
    if (!Number.isInteger(locId) || locId <= 0 || !db.prepare('SELECT id FROM locations WHERE id = ?').get(locId)) {
      return { error: 'Selected location was not found.' };
    }
    locationId = locId;
  }

  const stripePriceId = String(body.stripe_price_id || '').trim() || null;
  const description = String(body.description || '').trim();
  const sessionsNotes = String(body.sessions_notes || '').trim();

  return {
    value: {
      title,
      description,
      instructorId,
      locationId,
      startsAt,
      endsAt,
      sessionsNotes,
      capacity,
      priceCents,
      stripePriceId,
    },
  };
}

export default function adminWorkshopsRoutes(services) {
  const { db, mailer } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  function sendPromotionEmail(req, res, promotedReg, workshop) {
    const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(promotedReg.client_id);
    if (!client) return;
    const baseUrl = services.baseUrl(req);
    const studio = getSetting(db, 'studio_name', 'the studio') || 'the studio';
    const magicUrl = `${baseUrl}/me?token=${makeMagicToken(db, client.id)}`;
    const when = `${res.locals.fmtDt(workshop.starts_at)} - ${res.locals.fmtDt(workshop.ends_at)}`;
    const tpl = withBrandedHtml(
      db,
      emails.workshopWaitlistPromotion({
        studio,
        clientName: client.name,
        workshopTitle: workshop.title,
        when,
        magicUrl,
      }),
      { ctaUrl: magicUrl, ctaLabel: 'View account' },
    );
    const ics = buildWorkshopIcs({
      workshop,
      registration: promotedReg,
      client,
      studio,
      baseUrl,
      method: 'REQUEST',
      now: resolveNow(services.now),
    });
    mailer.send({ to: client.email, ...tpl, ics });
  }

  function sendCancellationEmail(req, res, reg, workshop, wasOccupying) {
    const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(reg.client_id);
    if (!client) return;
    const baseUrl = services.baseUrl(req);
    const studio = getSetting(db, 'studio_name', 'the studio') || 'the studio';
    const when = `${res.locals.fmtDt(workshop.starts_at)} - ${res.locals.fmtDt(workshop.ends_at)}`;
    const tpl = withBrandedHtml(
      db,
      emails.workshopCancellation({
        studio,
        clientName: client.name,
        workshopTitle: workshop.title,
        when,
      }),
    );
    const ics = wasOccupying
      ? buildWorkshopIcs({
          workshop,
          registration: reg,
          client,
          studio,
          baseUrl,
          method: 'CANCEL',
          now: resolveNow(services.now),
        })
      : undefined;
    mailer.send({ to: client.email, ...tpl, ics });
  }

  r.get('/', (req, res) => {
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const workshops = listWorkshops(db, { upcomingOnly: false, includeInactive: true }).map((w) => ({
      ...w,
      start_date: localDateStr(tz, w.starts_at),
      start_time: localTimeStr(tz, w.starts_at),
      end_date: localDateStr(tz, w.ends_at),
      end_time: localTimeStr(tz, w.ends_at),
    }));
    const instructors = db.prepare('SELECT * FROM instructors ORDER BY active DESC, name').all();
    res.render('admin/workshops', { title: 'Workshops', workshops, instructors });
  });

  r.post('/', (req, res) => {
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const parsed = parseWorkshopInput(db, req.body, tz);
    if (parsed.error) {
      req.session.flash = parsed.error;
      return res.redirect('/admin/workshops');
    }
    const w = parsed.value;
    const info = db.prepare(
      `INSERT INTO workshops (title, description, instructor_id, location_id, starts_at, ends_at, sessions_notes, capacity, price_cents, stripe_price_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      w.title, w.description, w.instructorId, w.locationId, w.startsAt, w.endsAt,
      w.sessionsNotes, w.capacity, w.priceCents, w.stripePriceId,
    );
    audit(db, who(req), 'workshop_create', `workshop:${info.lastInsertRowid} ${w.title}`);
    req.session.flash = `Workshop "${w.title}" created.`;
    res.redirect('/admin/workshops');
  });

  r.get('/:id', (req, res) => {
    const id = Number(req.params.id);
    const workshop = Number.isInteger(id) && id > 0 ? getWorkshop(db, id) : null;
    if (!workshop) {
      return res.status(404).render('error', { title: 'Not found', message: 'Workshop not found.' });
    }
    const roster = db.prepare(
      `SELECT wr.*, c.name AS client_name, c.email
       FROM workshop_registrations wr
       JOIN clients c ON c.id = wr.client_id
       WHERE wr.workshop_id = ? AND wr.status IN ('registered', 'attended')
       ORDER BY wr.created_at ASC, wr.id ASC`
    ).all(workshop.id);
    const waitlist = db.prepare(
      `SELECT wr.*, c.name AS client_name, c.email
       FROM workshop_registrations wr
       JOIN clients c ON c.id = wr.client_id
       WHERE wr.workshop_id = ? AND wr.status = 'waitlist'
       ORDER BY wr.created_at ASC, wr.id ASC`
    ).all(workshop.id);
    const cancelled = db.prepare(
      `SELECT wr.*, c.name AS client_name, c.email
       FROM workshop_registrations wr
       JOIN clients c ON c.id = wr.client_id
       WHERE wr.workshop_id = ? AND wr.status = 'cancelled'
       ORDER BY wr.cancelled_at DESC, wr.id DESC`
    ).all(workshop.id);

    res.render('admin/workshop_roster', {
      title: `Workshop roster - ${workshop.title}`,
      workshop,
      roster,
      waitlist,
      cancelled,
    });
  });

  r.post('/:id', (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) && id > 0 ? getWorkshop(db, id) : null;
    if (!existing) {
      req.session.flash = 'Workshop not found.';
      return res.redirect('/admin/workshops');
    }

    if (req.body.action === 'toggle') {
      db.prepare('UPDATE workshops SET active = 1 - active WHERE id = ?').run(id);
      audit(db, who(req), 'workshop_toggle', `workshop:${id}`);
      req.session.flash = existing.active
        ? `Workshop "${existing.title}" deactivated.`
        : `Workshop "${existing.title}" reactivated.`;
      return res.redirect('/admin/workshops');
    }

    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const parsed = parseWorkshopInput(db, req.body, tz);
    if (parsed.error) {
      req.session.flash = parsed.error;
      return res.redirect('/admin/workshops');
    }
    const w = parsed.value;
    const locationId = req.body.location_id === undefined ? existing.location_id : w.locationId;
    db.prepare(
      `UPDATE workshops
       SET title = ?, description = ?, instructor_id = ?, location_id = ?, starts_at = ?, ends_at = ?,
           sessions_notes = ?, capacity = ?, price_cents = ?, stripe_price_id = ?
       WHERE id = ?`
    ).run(
      w.title, w.description, w.instructorId, locationId, w.startsAt, w.endsAt,
      w.sessionsNotes, w.capacity, w.priceCents, w.stripePriceId, id,
    );
    audit(db, who(req), 'workshop_update', `workshop:${id}`);
    req.session.flash = `Workshop "${w.title}" updated.`;
    res.redirect('/admin/workshops');
  });

  r.post('/:id/registrations/:regId', (req, res) => {
    const workshopId = Number(req.params.id);
    const regId = Number(req.params.regId);
    const workshop = Number.isInteger(workshopId) && workshopId > 0 ? getWorkshop(db, workshopId) : null;
    const existing = Number.isInteger(regId) && regId > 0
      ? db.prepare('SELECT * FROM workshop_registrations WHERE id = ? AND workshop_id = ?').get(regId, workshopId)
      : null;
    if (!workshop || !existing) {
      return res.status(404).render('error', { title: 'Not found', message: 'Registration not found.' });
    }

    try {
      const wasOccupying = existing.status === 'registered' || existing.status === 'attended';
      const { registration, promoted } = markWorkshopRegistration(db, regId, {
        status: req.body.status,
        paymentStatus: req.body.payment_status,
      });
      if (registration.status === 'cancelled' && existing.status !== 'cancelled') {
        sendCancellationEmail(req, res, registration, workshop, wasOccupying);
      }
      if (promoted) {
        sendPromotionEmail(req, res, promoted, workshop);
      }
      audit(
        db,
        who(req),
        'workshop_reg_update',
        `workshop:${workshopId} reg:${regId} status:${registration.status} pay:${registration.payment_status}`,
      );
      req.session.flash = 'Registration updated.';
    } catch (err) {
      if (err instanceof WorkshopError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect(`/admin/workshops/${workshopId}`);
  });

  r.post('/:id/walkin', (req, res) => {
    const workshopId = Number(req.params.id);
    const workshop = Number.isInteger(workshopId) && workshopId > 0 ? getWorkshop(db, workshopId) : null;
    if (!workshop) {
      return res.status(404).render('error', { title: 'Not found', message: 'Workshop not found.' });
    }
    const email = String(req.body.email || '').trim().toLowerCase();
    const name = String(req.body.name || '').trim();
    if (!isEmail(email)) {
      req.session.flash = 'A valid email is required.';
      return res.redirect(`/admin/workshops/${workshopId}`);
    }
    try {
      const nowIso = resolveNow(services.now).toISOString();
      const result = db.transaction(() => {
        let client = db.prepare('SELECT * FROM clients WHERE email = ?').get(email);
        if (!client) {
          const info = db.prepare("INSERT INTO clients (name, email, source) VALUES (?, ?, 'manual')")
            .run(name || email.split('@')[0], email);
          client = db.prepare('SELECT * FROM clients WHERE id = ?').get(info.lastInsertRowid);
        }
        const paymentStatus = req.body.payment_status || (workshop.price_cents === 0 ? 'comp' : 'pending');
        return registerWorkshop(db, client.id, workshopId, { paymentStatus, nowIso });
      })();
      audit(db, who(req), 'workshop_walkin', `workshop:${workshopId} reg:${result.registration.id}`);
      req.session.flash = result.waitlisted ? 'Added to waitlist.' : 'Client registered for workshop.';
    } catch (err) {
      if (err instanceof WorkshopError) {
        req.session.flash = err.message;
      } else {
        throw err;
      }
    }
    res.redirect(`/admin/workshops/${workshopId}`);
  });

  return r;
}
