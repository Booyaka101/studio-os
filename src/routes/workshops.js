import { Router } from 'express';
import { marked } from 'marked';
import { getSetting, audit } from '../db/index.js';
import { getWorkshop, listWorkshops, registerWorkshop, cancelWorkshopRegistration, WorkshopError } from '../services/workshops.js';
import { makeMagicToken } from '../services/auth.js';
import { emails } from '../services/mailer.js';
import { isEmail } from '../lib/email.js';
import { buildWorkshopIcs } from '../lib/ics.js';
import { withBrandedHtml, renderSafeMarkdown } from '../lib/branding.js';
import { resolveNow } from '../lib/time.js';

function findOrCreateClient(db, name, email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const client = db.prepare('SELECT * FROM clients WHERE email = ?').get(cleanEmail);
  if (client) return client;
  const info = db.prepare(
    "INSERT INTO clients (name, email, source) VALUES (?, ?, 'self')"
  ).run(String(name || cleanEmail.split('@')[0]).trim(), cleanEmail);
  return db.prepare('SELECT * FROM clients WHERE id = ?').get(info.lastInsertRowid);
}

export default function workshopsRoutes(services) {
  const { db, mailer } = services;
  const r = Router();

  r.get('/', (req, res) => {
    const nowIso = resolveNow(services.now).toISOString();
    const workshops = listWorkshops(db, { upcomingOnly: true, includeInactive: false, nowIso });
    res.render('public/workshops', { title: 'Workshops', workshops });
  });

  r.get('/:id.ics', (req, res) => {
    const id = Number(req.params.id);
    const workshop = Number.isInteger(id) && id > 0 ? getWorkshop(db, id) : null;
    if (!workshop || !workshop.active) {
      return res.status(404).type('text/plain').send('Workshop not found.');
    }
    const studio = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';
    const cal = buildWorkshopIcs({
      workshop,
      studio,
      baseUrl: services.baseUrl(req),
      method: 'REQUEST',
      now: resolveNow(services.now),
    });
    res.setHeader('Content-Disposition', `attachment; filename="${cal.filename}"`);
    res.type('text/calendar; charset=utf-8').send(cal.content);
  });

  r.get('/:id', (req, res) => {
    const id = Number(req.params.id);
    const workshop = Number.isInteger(id) && id > 0 ? getWorkshop(db, id) : null;
    if (!workshop || !workshop.active) {
      return res.status(404).render('error', { title: 'Not found', message: 'Workshop not found.' });
    }
    const nowMs = resolveNow(services.now).getTime();
    const past = Date.parse(workshop.starts_at) <= nowMs;
    const full = workshop.registered_count >= workshop.capacity;
    res.render('public/workshop', {
      title: workshop.title,
      workshop,
      full,
      past,
      waiverHtml: renderSafeMarkdown(getSetting(db, 'waiver_markdown', ''), marked.parse),
      error: null,
      form: {},
    });
  });

  r.post('/:id/register', async (req, res, next) => {
    const id = Number(req.params.id);
    const workshop = Number.isInteger(id) && id > 0 ? getWorkshop(db, id) : null;
    if (!workshop || !workshop.active) {
      return res.status(404).render('error', { title: 'Not found', message: 'Workshop not found.' });
    }
    const nowDate = resolveNow(services.now);
    const nowIso = nowDate.toISOString();
    const past = Date.parse(workshop.starts_at) <= nowDate.getTime();
    const { name, email, waiver_agree, pay_mode } = req.body;

    const renderErr = (error, status = 400) => res.status(status).render('public/workshop', {
      title: workshop.title,
      workshop,
      full: workshop.registered_count >= workshop.capacity,
      past,
      waiverHtml: renderSafeMarkdown(getSetting(db, 'waiver_markdown', ''), marked.parse),
      error,
      form: { name, email, pay_mode },
    });

    if (!isEmail(email)) return renderErr('A valid email is required.');

    try {
      const result = db.transaction(() => {
        const client = findOrCreateClient(db, name, email);
        if (!client.waiver_signed_at) {
          if (!waiver_agree) {
            throw new WorkshopError('waiver_required', 'Please read and accept the waiver to register.');
          }
          db.prepare('UPDATE clients SET waiver_signed_at = ? WHERE id = ?')
            .run(nowIso.replace(/\.\d{3}Z$/, 'Z'), client.id);
        }
        const reg = registerWorkshop(db, client.id, workshop.id, { nowIso });
        audit(
          db,
          client.email,
          reg.waitlisted ? 'workshop_waitlist' : 'workshop_register',
          `workshop:${workshop.id} reg:${reg.registration.id}`,
        );
        return { client, ...reg };
      })();

      const wantsOnline = pay_mode === 'online'
        && services.stripe.checkoutReady
        && workshop.price_cents > 0
        && !result.waitlisted;

      let checkoutSession = null;
      if (wantsOnline) {
        try {
          checkoutSession = await services.stripe.createWorkshopCheckout({
            workshop,
            registrationId: result.registration.id,
            clientEmail: result.client.email,
            baseUrl: services.baseUrl(req),
            currency: getSetting(db, 'currency', 'HKD'),
          });
        } catch (err) {
          cancelWorkshopRegistration(db, result.registration.id, { nowIso });
          audit(db, result.client.email, 'workshop_checkout_failed', `workshop:${workshop.id} reg:${result.registration.id}`);
          return renderErr('Could not start online payment. Please try again or pay at the studio.', 502);
        }
      }

      const baseUrl = services.baseUrl(req);
      const token = makeMagicToken(db, result.client.id);
      const magicUrl = `${baseUrl}/me?token=${token}`;
      const when = `${res.locals.fmtDt(workshop.starts_at)} - ${res.locals.fmtDt(workshop.ends_at)}`;
      const studio = getSetting(db, 'studio_name', 'the studio') || 'the studio';
      let paymentNote = 'Pay at studio';
      if (workshop.price_cents === 0) paymentNote = 'Free (complimentary)';
      else if (wantsOnline) paymentNote = 'Online payment (Stripe)';

      const baseTpl = result.waitlisted
        ? emails.workshopWaitlisted({
            studio,
            clientName: result.client.name,
            workshopTitle: workshop.title,
            when,
            magicUrl,
          })
        : emails.workshopConfirmation({
            studio,
            clientName: result.client.name,
            workshopTitle: workshop.title,
            when,
            paymentNote,
            magicUrl,
          });
      const tpl = withBrandedHtml(db, baseTpl, {
        ctaUrl: magicUrl,
        ctaLabel: 'View account',
      });
      const ics = result.waitlisted
        ? undefined
        : buildWorkshopIcs({
            workshop: result.workshop,
            registration: result.registration,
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

      const regRow = result.registration;
      const waitlistPosition = result.waitlisted ? db.prepare(
        `SELECT COUNT(*) AS c FROM workshop_registrations
         WHERE workshop_id = ? AND status = 'waitlist'
           AND (created_at < ? OR (created_at = ? AND id <= ?))`
      ).get(workshop.id, regRow.created_at, regRow.created_at, regRow.id).c : null;

      res.render('public/workshop_result', {
        title: result.waitlisted ? 'Waitlisted' : 'Registered',
        workshop: result.workshop,
        result,
        waitlistPosition,
        magicUrl: mailer.smtpConfigured ? null : magicUrl,
        icsUrl: result.waitlisted ? null : `/workshops/${workshop.id}.ics`,
      });
    } catch (err) {
      if (err instanceof WorkshopError) {
        const status = err.code === 'waiver_required' ? 400 : 409;
        return renderErr(err.message, status);
      }
      throw err;
    }
  });

  return r;
}
