// Emails that more than one route sends.
import { getSetting } from '../db/index.js';
import { makeMagicToken } from './auth.js';
import { emails } from './mailer.js';
import { normalizePhone, smsTemplates } from './sms.js';
import { buildBookingIcs } from '../lib/ics.js';
import { withBrandedHtml } from '../lib/branding.js';

/** Tell a client they've come off the waitlist, with a link to manage the booking. */
export function notifyPromoted(services, req, res, booking, inst) {
  const { db, mailer, sms } = services;
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(booking.client_id);
  if (!client) return;
  const baseUrl = services.baseUrl(req);
  const studio = getSetting(db, 'studio_name', 'the studio');
  const when = res.locals.fmtDt(inst.starts_at);
  const magicUrl = `${baseUrl}/me?token=${makeMagicToken(db, client.id)}`;
  const tpl = withBrandedHtml(
    db,
    emails.waitlistPromotion({
      studio, clientName: client.name,
      className: inst.class_name, when, magicUrl,
    }),
    { ctaUrl: magicUrl, ctaLabel: 'Manage booking' },
  );
  mailer.send({
    to: client.email,
    ...tpl,
    ics: buildBookingIcs({ booking, instance: inst, client, studio, baseUrl, method: 'REQUEST' }),
  });
  if (sms && client.sms_reminders === 1) {
    const phone = normalizePhone(client.phone);
    if (phone) {
      sms.send({
        to: phone,
        body: smsTemplates.waitlistPromotion({ studio, className: inst.class_name, when }),
        clientId: client.id,
        kind: 'waitlist_promotion',
      });
    }
  }
}

/** Notify a client that a confirmed or waitlisted booking was cancelled. */
export function notifyCancelled(services, req, res, { client, booking, inst, refunded, wasBooked, classCancelled = false }) {
  const { db, mailer, sms } = services;
  const studio = getSetting(db, 'studio_name', 'the studio');
  const when = res.locals.fmtDt(inst.starts_at);
  const baseTpl = classCancelled
    ? emails.classCancelled({ studio, clientName: client.name, className: inst.class_name, when })
    : emails.cancellation({ studio, clientName: client.name, className: inst.class_name, when, refunded });
  const tpl = withBrandedHtml(db, baseTpl);
  mailer.send({
    to: client.email,
    ...tpl,
    ics: wasBooked
      ? buildBookingIcs({
          booking,
          instance: inst,
          client,
          studio,
          baseUrl: services.baseUrl(req),
          method: 'CANCEL',
        })
      : undefined,
  });
  if (classCancelled && sms && client && client.sms_reminders === 1) {
    const phone = normalizePhone(client.phone);
    if (phone) {
      sms.send({
        to: phone,
        body: smsTemplates.classCancelled({ studio, className: inst.class_name, when }),
        clientId: client.id,
        kind: 'class_cancelled',
      });
    }
  }
}
