import { Router } from 'express';
import { resolveNow } from '../lib/time.js';
import { resolveConfirmSummary, verifyConfirmToken } from '../services/confirm.js';

export default function confirmRoutes(services, handlers) {
  const { db } = services;
  const r = Router();

  function parseRequestToken(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const token = typeof (req.query.token ?? req.body?.token) === 'string'
      ? (req.query.token ?? req.body.token)
      : '';
    const payload = verifyConfirmToken(db, token, { now: resolveNow(services.now).getTime() });
    if (!payload) {
      res.status(400).render('error', {
        title: 'Link expired',
        message: 'This confirmation link is invalid or has expired. Please submit your booking again.',
      });
      return null;
    }
    return { token, payload };
  }

  r.get('/', (req, res) => {
    const parsed = parseRequestToken(req, res);
    if (!parsed) return;
    const summary = resolveConfirmSummary(db, parsed.payload, res.locals.fmtDt);
    if (!summary) {
      return res.status(404).render('error', {
        title: 'Not available',
        message: 'This class, workshop, or appointment is no longer available.',
      });
    }
    res.render('public/confirm_booking', {
      title: 'Confirm booking',
      token: parsed.token,
      summary,
      error: null,
    });
  });

  r.post('/', async (req, res, next) => {
    const parsed = parseRequestToken(req, res);
    if (!parsed) return;
    let handler = null;
    switch (parsed.payload.kind) {
      case 'class': handler = handlers.class; break;
      case 'workshop': handler = handlers.workshop; break;
      case 'appointment': handler = handlers.appointment; break;
      default: break;
    }
    if (!handler) {
      return res.status(400).render('error', {
        title: 'Invalid request',
        message: 'Could not process this confirmation link.',
      });
    }
    const renderConfirmErr = (error, status = 400) => {
      const summary = resolveConfirmSummary(db, parsed.payload, res.locals.fmtDt);
      if (!summary) {
        return res.status(404).render('error', {
          title: 'Not available',
          message: 'This class, workshop, or appointment is no longer available.',
        });
      }
      return res.status(status).render('public/confirm_booking', {
        title: 'Confirm booking',
        token: parsed.token,
        summary,
        error,
      });
    };
    return handler(services, req, res, next, {
      payload: parsed.payload,
      waiverAgree: req.body.waiver_agree,
      renderConfirmErr,
    });
  });

  return r;
}
