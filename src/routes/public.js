import { Router } from 'express';
import { marked } from 'marked';
import { getSetting, audit } from '../db/index.js';
import { upcomingInstances, resolveRuleTimezone, resolveScheduleTimezone, formatWhenInTz } from '../services/schedule.js';
import { book, cancelBooking, resolvePayment, BookingError } from '../services/booking.js';
import { getInstanceSpotMap } from '../services/spots.js';
import { listLocations } from '../services/locations.js';
import { isEligibleForIntro, validatePromo, redeemPromo } from '../services/commerce.js';
import { validateGiftCard, redeemGiftCard } from '../services/giftcards.js';
import { addDays, localDateStr, resolveNow } from '../lib/time.js';
import { applyReferral, rewardReferralIfEligible } from '../services/growth.js';
import { makeMagicToken } from '../services/auth.js';
import {
  findOrCreateClient,
  needsEmailConfirmation,
  sendConfirmationRequest,
  setVerifiedClient,
} from '../services/confirm.js';
import { emails } from '../services/mailer.js';
import { isEmail } from '../lib/email.js';
import { buildBookingIcs } from '../lib/ics.js';
import { withBrandedHtml, renderSafeMarkdown } from '../lib/branding.js';

function loadInstanceFull(db, id) {
  const row = db.prepare(
    `SELECT ci.*, ct.name AS class_name, ct.description AS class_description, ct.color,
            ct.credits_required, ct.drop_in_price_cents, i.name AS instructor_name,
            l.name AS location_name, l.address AS location_address,
            l.timezone AS location_timezone,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
               AND b.status IN ('booked','attended','no_show')) AS booked_count
     FROM class_instances ci
     JOIN class_types ct ON ct.id = ci.class_type_id
     LEFT JOIN instructors i ON i.id = ci.instructor_id
     LEFT JOIN locations l ON l.id = ci.location_id
     WHERE ci.id = ?`
  ).get(id);
  if (!row) return null;
  const studioTz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  return {
    ...row,
    effective_timezone: resolveRuleTimezone(row.location_timezone, studioTz),
  };
}

export async function completeClassBooking(services, req, res, next, { payload, waiverAgree, renderConfirmErr }) {
  const { db, mailer } = services;
  const inst = loadInstanceFull(db, payload.instanceId);
  if (!inst || inst.status !== 'scheduled') {
    return res.status(404).render('error', { title: 'Not found', message: 'Class not found.' });
  }
  const { name, email, spotLabel, payMode, promoCode, ref } = payload;
  const rawRef = String(ref || (req.session && req.session.refCode) || '').trim().toUpperCase();
  const wantsOnline = payMode === 'online' && services.stripe.checkoutReady && inst.drop_in_price_cents > 0;
  const rawPromo = String(promoCode || '').trim();
  const nowMs = resolveNow(services.now).getTime();

  try {
    const result = db.transaction(() => {
      const { client, isNew } = findOrCreateClient(db, name, email);
      if (isNew && rawRef) {
        applyReferral(db, rawRef, client.id);
      }
      if (!client.waiver_signed_at) {
        if (!waiverAgree) {
          throw new BookingError('waiver_required', 'Please read and accept the waiver to book.');
        }
        db.prepare('UPDATE clients SET waiver_signed_at = ? WHERE id = ?')
          .run(new Date(nowMs).toISOString(), client.id);
      }
      const booked = book(db, client.id, inst.id, {
        recordDue: true,
        spotLabel,
        now: new Date(nowMs).toISOString(),
      });
      if (!booked.waitlisted && booked.booking.paid_with !== 'drop_in_manual') {
        rewardReferralIfEligible(db, client.id);
      }
      let promoResult = null;
      if (!booked.waitlisted && booked.booking.paid_with === 'drop_in_manual' && booked.paymentId && rawPromo) {
        promoResult = validatePromo(db, rawPromo, 'drop_in', inst.drop_in_price_cents);
        if (!promoResult.valid) {
          throw new BookingError('invalid_promo', promoResult.error);
        }
        db.prepare(
          'UPDATE payments SET amount_cents = ?, promo_code_id = ?, discount_cents = ? WHERE id = ?'
        ).run(promoResult.finalCents, promoResult.promo.id, promoResult.discountCents, booked.paymentId);
      }
      audit(db, client.email, booked.waitlisted ? 'waitlist_join' : 'booking_create',
        `instance:${inst.id} booking:${booked.booking.id}`);
      return { client, isNew, ...booked, promoResult };
    })();
    if (result.isNew && req.session && req.session.refCode) delete req.session.refCode;
    if (payload.verifiedByConfirm) setVerifiedClient(req, result.client.id, nowMs);

    let checkoutSession = null;
    const goOnline = wantsOnline && !result.waitlisted
      && result.booking.paid_with === 'drop_in_manual' && result.paymentId;
    if (goOnline) {
      const amountCents = result.promoResult ? result.promoResult.finalCents : inst.drop_in_price_cents;
      const discountCents = result.promoResult ? result.promoResult.discountCents : 0;
      const promo = result.promoResult ? result.promoResult.promo : null;
      try {
        checkoutSession = await services.stripe.createDropInCheckout({
          inst,
          paymentId: result.paymentId,
          clientEmail: result.client.email,
          amountCents,
          promo,
          discountCents,
          baseUrl: services.baseUrl(req),
          currency: getSetting(db, 'currency', 'HKD'),
        });
      } catch (err) {
        cancelBooking(db, result.booking.id, { forceRefund: true, allowPast: true });
        audit(db, result.client.email, 'stripe_checkout_failed', `instance:${inst.id} booking:${result.booking.id}`);
        return renderConfirmErr('Could not start online payment. Please try again or pay at the studio.', 502);
      }
    }

    const baseUrl = services.baseUrl(req);
    const token = makeMagicToken(db, result.client.id, { now: nowMs });
    const magicUrl = `${baseUrl}/me?token=${token}`;
    const when = formatWhenInTz(inst.starts_at, inst.effective_timezone, res.locals.tz, res.locals.fmtDt);
    const studio = getSetting(db, 'studio_name', 'the studio');
    const paidWithLabel = goOnline ? 'drop in online' : result.booking.paid_with.replace(/_/g, ' ');
    const baseTpl = result.waitlisted
      ? emails.waitlisted({ studio, clientName: result.client.name, className: inst.class_name, when, magicUrl })
      : emails.bookingConfirmation({
          studio, clientName: result.client.name, className: inst.class_name, when,
          paidWith: paidWithLabel, magicUrl,
        });
    const tpl = withBrandedHtml(db, baseTpl, {
      ctaUrl: magicUrl,
      ctaLabel: result.waitlisted ? 'Manage waitlist' : 'Manage booking',
    });
    const ics = result.waitlisted
      ? undefined
      : buildBookingIcs({ booking: result.booking, instance: inst, client: result.client, studio, baseUrl, method: 'REQUEST' });
    mailer.send({ to: result.client.email, ...tpl, ics });

    if (checkoutSession) {
      return res.redirect(303, checkoutSession.url);
    }

    // Same order promoteNext() uses to pick who gets the next free spot.
    const b = result.booking;
    const waitlistPosition = result.waitlisted ? db.prepare(
      `SELECT COUNT(*) c FROM bookings WHERE class_instance_id = ? AND status = 'waitlist'
         AND (created_at < ? OR (created_at = ? AND id <= ?))`
    ).get(inst.id, b.created_at, b.created_at, b.id).c : null;

    const dueAmountCents = result.promoResult ? result.promoResult.finalCents : inst.drop_in_price_cents;

    // Booking needs nothing but an email, so the link can't go on screen when
    // it can go to the inbox: anyone who knows a client's address could book
    // a class in their name and walk off with their self-service link.
    return res.render('public/book_result', {
      title: result.waitlisted ? 'Waitlisted' : 'Booked',
      inst,
      result,
      dueAmountCents,
      magicUrl: mailer.smtpConfigured ? null : magicUrl,
      icsUrl: (!mailer.smtpConfigured && !result.waitlisted)
        ? `/me/booking/${result.booking.id}.ics?token=${encodeURIComponent(token)}`
        : null,
      waitlistPosition,
    });
  } catch (err) {
    if (err instanceof BookingError) {
      const messages = {
        waiver_required: 'Please read and accept the waiver to book.',
        already_booked: 'You already have a booking for this class. Check your email for your management link.',
        in_past: 'This class has already started.',
        class_cancelled: 'This class has been cancelled.',
        no_credits: 'Your pass no longer has enough credits.',
        invalid_spot: 'Selected spot is not valid for this class.',
        spot_taken: 'That spot was just taken. Please pick another.',
        invalid_promo: err.message,
      };
      return renderConfirmErr(messages[err.code] || err.message, err.code === 'invalid_promo' ? 400 : 409);
    }
    throw err;
  }
}

export default function publicRoutes(services) {
  const { db, mailer } = services;
  const r = Router();

  // Public schedule, next 14 days, filterable by type, instructor, location, and day.
  r.get('/', (req, res) => {
    const classTypeId = Number(req.query.type) || null;
    const instructorId = Number(req.query.instructor) || null;
    const locationId = Number(req.query.location) || null;
    const rawDay = typeof req.query.day === 'string' ? req.query.day.trim() : '';
    const filterDay = /^\d{4}-\d{2}-\d{2}$/.test(rawDay) ? rawDay : '';

    const studioTz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const stripTz = locationId ? resolveScheduleTimezone(db, locationId) : studioTz;
    const nowDate = resolveNow(services.now);
    const today = localDateStr(stripTz, nowDate);
    const allInstances = upcomingInstances(db, {
      days: 14, from: nowDate, classTypeId, instructorId, locationId,
    });

    const countsByDay = new Map();
    for (const inst of allInstances) {
      const instTz = locationId ? stripTz : (inst.effective_timezone || studioTz);
      const d = localDateStr(instTz, inst.starts_at);
      countsByDay.set(d, (countsByDay.get(d) || 0) + 1);
    }
    const days = [];
    for (let i = 0; i < 14; i++) {
      const date = addDays(today, i);
      const [y, m, dayNum] = date.split('-').map(Number);
      const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' })
        .format(new Date(Date.UTC(y, m - 1, dayNum, 12, 0, 0)));
      days.push({
        date,
        weekday,
        dayNum,
        count: countsByDay.get(date) || 0,
        isToday: i === 0,
      });
    }

    const instances = filterDay
      ? allInstances.filter((inst) => localDateStr(locationId ? stripTz : (inst.effective_timezone || studioTz), inst.starts_at) === filterDay)
      : allInstances;
    const types = db.prepare('SELECT * FROM class_types WHERE active = 1 ORDER BY name').all();
    const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 ORDER BY name').all();
    const locations = listLocations(db, { activeOnly: true });
    res.render('public/schedule', {
      title: 'Schedule',
      instances,
      allCount: allInstances.length,
      days,
      filterDay,
      types,
      instructors,
      locations,
      filterType: classTypeId,
      filterInstructor: instructorId,
      filterLocation: locationId,
      stripTz,
      studioWebsite: res.locals.studioWebsite,
    });
  });

  r.get('/class/:id', (req, res) => {
    const inst = loadInstanceFull(db, req.params.id);
    if (!inst || inst.status !== 'scheduled') {
      return res.status(404).render('error', { title: 'Not found', message: 'Class not found.' });
    }
    res.render('public/class', {
      title: inst.class_name, inst,
      full: inst.booked_count >= inst.capacity,
      spotMap: getInstanceSpotMap(db, inst.id),
      selectedSpot: null,
      waiverHtml: renderSafeMarkdown(getSetting(db, 'waiver_markdown', ''), marked.parse),
      error: null, form: {},
    });
  });

  r.post('/class/:id/book', async (req, res, next) => {
    const inst = loadInstanceFull(db, req.params.id);
    if (!inst || inst.status !== 'scheduled') {
      return res.status(404).render('error', { title: 'Not found', message: 'Class not found.' });
    }
    const { name, email, waiver_agree, spot_label, pay_mode, promo_code, ref, referral_code } = req.body;
    const rawRef = String(ref || referral_code || (req.session && req.session.refCode) || '').trim().toUpperCase();
    const rawPromo = String(promo_code || '').trim();
    const renderErr = (error, status = 400) => res.status(status).render('public/class', {
      title: inst.class_name, inst, full: inst.booked_count >= inst.capacity,
      spotMap: getInstanceSpotMap(db, inst.id),
      selectedSpot: spot_label || null,
      waiverHtml: renderSafeMarkdown(getSetting(db, 'waiver_markdown', ''), marked.parse),
      error, form: { name, email, pay_mode, promo_code, ref: ref || '' },
    });

    if (!isEmail(email)) return renderErr('A valid email is required.');

    const payload = {
      kind: 'class',
      instanceId: inst.id,
      name: String(name || '').trim().slice(0, 120),
      email: String(email).trim().toLowerCase(),
      spotLabel: spot_label ? String(spot_label).trim().slice(0, 40) : '',
      payMode: pay_mode === 'online' ? 'online' : 'manual',
      promoCode: rawPromo.slice(0, 64),
      ref: rawRef.slice(0, 40),
    };
    const nowMs = resolveNow(services.now).getTime();
    if (needsEmailConfirmation(db, mailer, req, payload.email, nowMs)) {
      return sendConfirmationRequest({
        services,
        req,
        res,
        email: payload.email,
        label: inst.class_name,
        when: formatWhenInTz(inst.starts_at, inst.effective_timezone, res.locals.tz, res.locals.fmtDt),
        payload: { ...payload, verifiedByConfirm: true },
      });
    }

    return completeClassBooking(services, req, res, next, {
      payload,
      waiverAgree: waiver_agree,
      renderConfirmErr: renderErr,
    });
  });

  const buyCatalog = () => ({
    packs: db.prepare('SELECT * FROM pack_products WHERE active = 1 ORDER BY price_cents').all(),
    plans: db.prepare('SELECT * FROM membership_plans WHERE active = 1 ORDER BY price_cents').all(),
  });

  // Buy page - packs + memberships.
  r.get('/buy', (req, res) => {
    res.render('public/buy', { title: 'Passes & Memberships', ...buyCatalog(), error: null });
  });

  r.post('/buy/pack/:id', async (req, res, next) => {
    const product = db.prepare('SELECT * FROM pack_products WHERE id = ? AND active = 1').get(req.params.id);
    if (!product) return res.status(404).render('error', { title: 'Not found', message: 'Pack not found.' });
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!isEmail(email)) {
      return res.status(400).render('public/buy', {
        title: 'Passes & Memberships', ...buyCatalog(), error: 'A valid email is required.',
      });
    }
    if (product.intro_only === 1 && !isEligibleForIntro(db, email)) {
      return res.status(400).render('public/buy', {
        title: 'Passes & Memberships',
        ...buyCatalog(),
        error: 'This intro offer is only available to new clients.',
      });
    }
    const rawPromo = String(req.body.promo_code || '').trim();
    let promoCheck = null;
    if (rawPromo) {
      promoCheck = validatePromo(db, rawPromo, 'pack', product.price_cents);
      if (!promoCheck.valid) {
        return res.status(400).render('public/buy', {
          title: 'Passes & Memberships', ...buyCatalog(), error: promoCheck.error,
        });
      }
    }
    const afterPromoCents = promoCheck ? promoCheck.finalCents : product.price_cents;
    const discountCents = promoCheck ? promoCheck.discountCents : 0;
    const promo = promoCheck ? promoCheck.promo : null;
    const refCode = String(req.body.ref || req.body.referral_code || (req.session && req.session.refCode) || '').trim().toUpperCase();

    const rawGiftCode = String(req.body.gift_card_code || '').trim();
    let giftCheck = null;
    if (rawGiftCode) {
      giftCheck = validateGiftCard(db, rawGiftCode, afterPromoCents);
      if (!giftCheck.valid) {
        return res.status(400).render('public/buy', {
          title: 'Passes & Memberships', ...buyCatalog(), error: giftCheck.error,
        });
      }
    }
    const giftCard = giftCheck ? giftCheck.card : null;
    const giftAppliedCents = giftCheck ? giftCheck.appliedCents : 0;
    const finalCents = giftCheck ? giftCheck.remainingDueCents : afterPromoCents;

    if (finalCents === 0 && giftCard) {
      try {
        const redeemed = db.transaction(() => {
          const { client, isNew } = findOrCreateClient(db, '', email);
          if (isNew && refCode) applyReferral(db, refCode, client.id);
          if (promo && !redeemPromo(db, promo.id)) {
            throw new Error('Promo code limit reached.');
          }
          let updatedCard = giftCard;
          if (giftAppliedCents > 0) {
            const resRedeem = redeemGiftCard(db, giftCard.id, {
              clientId: client.id,
              amountCents: giftAppliedCents,
              reference: `pack:${product.name}`,
            });
            updatedCard = resRedeem.card;
          }
          const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
          const expiresOn = product.validity_days
            ? addDays(localDateStr(tz), product.validity_days) : null;
          db.prepare(
            `INSERT INTO passes (client_id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source)
             VALUES (?, ?, ?, ?, ?, ?, 'purchase')`
          ).run(client.id, product.name, product.credits, product.credits, expiresOn, giftAppliedCents);
          rewardReferralIfEligible(db, client.id);
          audit(db, client.email, 'pack_gift_card_fulfilled', `client:${client.id} product:${product.id} gift_card:${giftCard.id}`);
          return { client, updatedCard };
        })();
        return res.render('public/buy_thanks', {
          title: 'Pass ready',
          giftCardPass: {
            productName: product.name,
            credits: product.credits,
            email: redeemed.client.email,
            code: redeemed.updatedCard.code,
            appliedCents: giftAppliedCents,
            remainingBalanceCents: redeemed.updatedCard.balance_cents,
          },
        });
      } catch (err) {
        return res.status(400).render('public/buy', {
          title: 'Passes & Memberships',
          ...buyCatalog(),
          error: err.message || 'Could not redeem gift card.',
        });
      }
    }

    if (services.stripe.checkoutReady) {
      try {
        const session = await services.stripe.createPackCheckout({
          product,
          clientEmail: email,
          baseUrl: services.baseUrl(req),
          currency: getSetting(db, 'currency', 'HKD'),
          finalAmountCents: finalCents,
          promoCode: promo ? promo.code : null,
          promoCodeId: promo ? promo.id : null,
          discountCents,
          giftCardId: giftCard ? giftCard.id : null,
          giftCardAppliedCents: giftAppliedCents,
          refCode,
        });
        return res.redirect(303, session.url);
      } catch (err) {
        return next(err);
      }
    }
    res.render('public/buy_manual', {
      title: 'Almost there', product, plan: null, email, error: null,
      promo, discountCents, giftCard, giftAppliedCents, finalCents,
    });
  });

  r.post('/buy/membership/:id', async (req, res, next) => {
    const plan = db.prepare('SELECT * FROM membership_plans WHERE id = ? AND active = 1').get(req.params.id);
    if (!plan) return res.status(404).render('error', { title: 'Not found', message: 'Plan not found.' });
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!isEmail(email)) {
      return res.status(400).render('public/buy', {
        title: 'Passes & Memberships', ...buyCatalog(), error: 'A valid email is required.',
      });
    }
    if (plan.intro_only === 1 && !isEligibleForIntro(db, email)) {
      return res.status(400).render('public/buy', {
        title: 'Passes & Memberships',
        ...buyCatalog(),
        error: 'This intro offer is only available to new clients.',
      });
    }
    const rawPromo = String(req.body.promo_code || '').trim();
    let promoCheck = null;
    if (rawPromo) {
      promoCheck = validatePromo(db, rawPromo, 'membership', plan.price_cents);
      if (!promoCheck.valid) {
        return res.status(400).render('public/buy', {
          title: 'Passes & Memberships', ...buyCatalog(), error: promoCheck.error,
        });
      }
    }
    const finalCents = promoCheck ? promoCheck.finalCents : plan.price_cents;
    const discountCents = promoCheck ? promoCheck.discountCents : 0;
    const promo = promoCheck ? promoCheck.promo : null;
    const refCode = String(req.body.ref || req.body.referral_code || (req.session && req.session.refCode) || '').trim().toUpperCase();
    if (services.stripe.checkoutReady && plan.stripe_price_id) {
      try {
        const session = await services.stripe.createMembershipCheckout({
          plan,
          clientEmail: email,
          baseUrl: services.baseUrl(req),
          promoCodeId: promo ? promo.id : null,
          discountCents,
          refCode,
        });
        return res.redirect(303, session.url);
      } catch (err) {
        return next(err);
      }
    }
    res.render('public/buy_manual', {
      title: 'Almost there', product: null, plan, email, error: null,
      promo, discountCents, finalCents,
    });
  });

  r.get('/buy/thanks', (req, res) => {
    res.render('public/buy_thanks', { title: 'Thank you' });
  });

  // Request a magic link by email.
  r.get('/magic-link', (req, res) => {
    res.render('public/magic_request', { title: 'My bookings', sent: false, magicUrl: null, error: null });
  });

  r.post('/magic-link', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const client = db.prepare('SELECT * FROM clients WHERE email = ?').get(email);
    if (!client) {
      // Don't leak which emails exist; show the same confirmation.
      return res.render('public/magic_request', { title: 'My bookings', sent: true, magicUrl: null, error: null });
    }
    const magicUrl = `${services.baseUrl(req)}/me?token=${makeMagicToken(db, client.id)}`;
    const studio = getSetting(db, 'studio_name', 'the studio');
    const tpl = withBrandedHtml(
      db,
      emails.magicLink({ studio, clientName: client.name, magicUrl }),
      { ctaUrl: magicUrl, ctaLabel: 'View my bookings' },
    );
    if (mailer.smtpConfigured) {
      mailer.send({ to: email, ...tpl });
      return res.render('public/magic_request', { title: 'My bookings', sent: true, magicUrl: null, error: null });
    }
    // SMTP off: surface the link on screen (spec: testable without SMTP).
    mailer.send({ to: email, ...tpl });
    res.render('public/magic_request', { title: 'My bookings', sent: true, magicUrl, error: null });
  });

  return r;
}
