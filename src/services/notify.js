// Emails that more than one route sends.
import { getSetting } from '../db/index.js';
import { makeMagicToken } from './auth.js';
import { emails } from './mailer.js';
import { buildBookingIcs } from '../lib/ics.js';
import { withBrandedHtml } from '../lib/branding.js';

/** Tell a client they've come off the waitlist, with a link to manage the booking. */
export function notifyPromoted(services, req, res, booking, inst) {
  const { db, mailer } = services;
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(booking.client_id);
  if (!client) return;
  const baseUrl = services.baseUrl(req);
  const studio = getSetting(db, 'studio_name', 'the studio');
  const magicUrl = `${baseUrl}/me?token=${makeMagicToken(db, client.id)}`;
  const tpl = withBrandedHtml(
    db,
    emails.waitlistPromotion({
      studio, clientName: client.name,
      className: inst.class_name, when: res.locals.fmtDt(inst.starts_at), magicUrl,
    }),
    { ctaUrl: magicUrl, ctaLabel: 'Manage booking' },
  );
  mailer.send({
    to: client.email,
    ...tpl,
    ics: buildBookingIcs({ booking, instance: inst, client, studio, baseUrl, method: 'REQUEST' }),
  });
}

/** Notify a client that a confirmed or waitlisted booking was cancelled. */
export function notifyCancelled(services, req, res, { client, booking, inst, refunded, wasBooked, classCancelled = false }) {
  const { db, mailer } = services;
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
}
