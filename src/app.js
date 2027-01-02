import express from 'express';
import cookieSession from 'cookie-session';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSetting, allSettings } from './db/index.js';
import { formatInTz } from './lib/time.js';
import { sanitizeBrandColor, sanitizeHttpUrl } from './lib/branding.js';
import { createRateLimiter } from './lib/ratelimit.js';
import { createMailer } from './services/mailer.js';
import { createSmsService } from './services/sms.js';
import { createStripeService } from './services/stripe.js';
import { createTotpService } from './services/totp.js';
import setupRoutes from './routes/setup.js';
import authRoutes from './routes/auth.js';
import publicRoutes, { completeClassBooking } from './routes/public.js';
import workshopsRoutes, { completeWorkshopRegistration } from './routes/workshops.js';
import appointmentsRoutes, { completeAppointmentBooking } from './routes/appointments.js';
import confirmRoutes from './routes/confirm.js';
import giftCardRoutes from './routes/giftcards.js';
import embedRoutes from './routes/embed.js';
import meRoutes from './routes/me.js';
import adminRoutes from './routes/admin.js';
import adminKioskRoutes from './routes/admin_kiosk.js';
import adminSpotsRoutes from './routes/admin_spots.js';
import adminPromoRoutes from './routes/admin_promos.js';
import adminLocationsRoutes from './routes/admin_locations.js';
import adminWorkshopsRoutes from './routes/admin_workshops.js';
import adminAppointmentsRoutes from './routes/admin_appointments.js';
import adminGiftCardRoutes from './routes/admin_giftcards.js';
import adminPosRoutes from './routes/admin_pos.js';
import adminLedgerRoutes from './routes/admin_ledger.js';
import adminCampaignsRoutes from './routes/admin_campaigns.js';
import adminSubsRoutes from './routes/admin_subs.js';
import instructorRoutes from './routes/instructor.js';
import webhookRoutes from './routes/webhooks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VALID_HOST_RE = /^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;

/**
 * Build the Express app. Dependencies are injectable for tests:
 * createApp({ db, mailer?, smsService?, stripeService?, env?, now? })
 * `now` (clock) is used by the rate limiters so tests can move time.
 */
export function createApp({ db, mailer, smsService, stripeService, env = process.env, now = Date.now }) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, '..', 'views'));
  app.disable('x-powered-by');

  // Behind a TLS-terminating proxy the socket is plain HTTP, so req.protocol
  // reads 'http' and every emailed magic link ships a 7-day auth token over
  // plaintext. Honouring X-Forwarded-Proto is what makes baseUrl() correct.
  // TRUST_PROXY is a hop count ('1') or any Express trust-proxy value.
  if (env.TRUST_PROXY) {
    const n = Number(env.TRUST_PROXY);
    app.set('trust proxy', Number.isInteger(n) && n > 0 ? n : env.TRUST_PROXY);
  }

  if (env.NODE_ENV === 'production' && !env.BASE_URL) {
    console.warn('[security] BASE_URL is unset in production; set BASE_URL to prevent Host-header poisoning in magic links and redirects.');
  }

  const services = {
    db,
    mailer: mailer || createMailer({ env }),
    sms: smsService || createSmsService({ db, env }),
    stripe: stripeService || createStripeService({ env }),
    now,
    totp: createTotpService({ db, env, now }),
    baseUrl(req) {
      if (env.BASE_URL) return env.BASE_URL;
      const rawHost = String(req.get('host') || '').trim();
      const safeHost = VALID_HOST_RE.test(rawHost) ? rawHost : 'localhost';
      const proto = req.protocol === 'https' ? 'https' : 'http';
      return `${proto}://${safeHost}`;
    },
  };
  app.locals.services = services;

  // Stripe webhook needs the raw body for signature verification - mount
  // before any body parser.
  app.use('/webhooks/stripe', express.raw({ type: '*/*' }), webhookRoutes(services));

  // A pasted Mindbody client export is 100+ bytes a row once URL-encoded, so
  // the 100kb default refused any studio with more than a few hundred clients.
  app.use('/admin/import', express.urlencoded({ extended: true, limit: '20mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Dynamic PWA manifest reflecting studio name and brand color (mounted before express.static).
  app.get('/manifest.json', (req, res) => {
    const studioName = getSetting(db, 'studio_name', '') || 'Studio OS';
    const themeColor = sanitizeBrandColor(getSetting(db, 'brand_color', '#d94e2a'));
    res.json({
      name: studioName,
      short_name: studioName,
      description: 'Class schedule and bookings',
      start_url: '/',
      display: 'standalone',
      background_color: '#f8f8f9',
      theme_color: themeColor,
      icons: [
        {
          src: '/js/icon.svg',
          sizes: 'any',
          type: 'image/svg+xml',
          purpose: 'any',
        },
      ],
    });
  });

  app.use(express.static(path.join(__dirname, '..', 'public')));
  // A ceiling on everything else, well above what a busy front desk or a
  // shared studio wifi does. Static files don't count, and the Stripe
  // webhook is mounted before this so a burst of events is never refused.
  app.use(createRateLimiter({
    windowMs: 15 * 60 * 1000, max: 1000, env, now, perRoute: false,
  }));
  app.use(cookieSession({
    name: 'studio_session',
    keys: [getSetting(db, 'app_secret', 'dev-secret')],
    sameSite: 'lax',
    httpOnly: true,
    maxAge: 30 * 24 * 3600000,
  }));

  // View locals: settings + formatting helpers, refreshed per request.
  app.use((req, res, next) => {
    // app_secret signs the session cookie and every magic-link token, so it
    // stays out of the object every template can reach. No view renders it
    // today; this is so none can start to.
    const { app_secret: _secret, ...s } = allSettings(db);
    res.locals.settings = s;
    res.locals.brandColor = sanitizeBrandColor(s.brand_color);
    res.locals.logoUrl = sanitizeHttpUrl(s.logo_url);
    res.locals.studioWebsite = sanitizeHttpUrl(s.studio_website);
    res.locals.tz = s.timezone || 'Asia/Hong_Kong';
    res.locals.currency = s.currency || 'HKD';
    res.locals.fmtDt = (iso, opts) => formatInTz(res.locals.tz, iso, opts);
    res.locals.fmtDtTz = (iso, tz, opts) => formatInTz(tz || res.locals.tz, iso, opts);
    res.locals.fmtMoney = (cents) => new Intl.NumberFormat('en', {
      style: 'currency', currency: res.locals.currency, minimumFractionDigits: 0,
    }).format((cents || 0) / 100);
    const account = req.session && req.session.userId
      ? db.prepare('SELECT id, email, name, role, auth_version FROM users WHERE id = ?').get(req.session.userId)
      : null;
    const valid = account && req.session.authVersion === account.auth_version && req.session.authExpires > now();
    res.locals.user = valid ? { id: account.id, email: account.email, name: account.name, role: account.role } : null;
    if (req.session.userId && !valid) req.session = {};
    // Public views ask "can we take money online?", which needs both keys.
    res.locals.stripeConfigured = services.stripe.checkoutReady;
    res.locals.stripeKeySet = services.stripe.configured;
    res.locals.stripeWebhookSet = services.stripe.webhookConfigured;
    res.locals.smtpConfigured = services.mailer.smtpConfigured;
    res.locals.smsConfigured = services.sms.twilioConfigured;
    res.locals.demoMode = env.DEMO_MODE === '1';
    const rawRef = typeof req.query.ref === 'string' ? req.query.ref.trim().toUpperCase() : '';
    if (rawRef && /^[A-Z0-9-]{4,24}$/.test(rawRef)) {
      req.session.refCode = rawRef;
    }
    res.locals.refCode = (req.session && req.session.refCode) || '';
    res.locals.currentPath = req.path;
    res.locals.flash = req.session ? req.session.flash : null;
    if (req.session) delete req.session.flash;
    if (req.session && !req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
    res.locals.csrfToken = (req.session && req.session.csrf) || '';
    next();
  });

  // Rate limiting (before CSRF so hammering can't even probe tokens):
  // in-memory fixed window, per IP + route. Single-process; resets on restart.
  const RL_WINDOW = 15 * 60 * 1000;
  app.post('/magic-link', createRateLimiter({
    windowMs: RL_WINDOW, max: 5, env, now,
    message: 'Too many link requests - please wait 15 minutes and try again.',
  }));
  app.post('/admin/login', createRateLimiter({
    windowMs: RL_WINDOW, max: 10, env, now,
    message: 'Too many login attempts - please wait 15 minutes and try again.',
  }));
  app.post(['/admin/login/verify', '/staff/security/setup', '/staff/security/cancel', '/staff/security/enable',
    '/staff/security/disable', '/staff/security/regenerate'], createRateLimiter({
    windowMs: RL_WINDOW, max: 10, env, now, perRoute: false,
    message: 'Too many security attempts. Please wait 15 minutes and try again.',
  }));
  app.post(['/class/:id/book', '/buy/pack/:id', '/buy/membership/:id'], createRateLimiter({
    windowMs: RL_WINDOW, max: 30, env, now,
    message: 'Too many booking attempts from your address - please wait a few minutes and try again.',
  }));
  app.post('/workshops/:id/register', createRateLimiter({
    windowMs: RL_WINDOW, max: 30, env, now,
    message: 'Too many registration attempts from your address - please wait a few minutes and try again.',
  }));
  app.post('/appointments/:typeId/book', createRateLimiter({
    windowMs: RL_WINDOW, max: 30, env, now,
    message: 'Too many booking attempts from your address - please wait a few minutes and try again.',
  }));
  app.post('/confirm', createRateLimiter({
    windowMs: RL_WINDOW, max: 30, env, now,
    message: 'Too many confirmation attempts from your address - please wait a few minutes and try again.',
  }));
  app.post('/gift-cards/balance', createRateLimiter({
    windowMs: RL_WINDOW, max: 30, env, now,
    message: 'Too many balance lookup attempts. Please wait 15 minutes and try again.',
  }));
  app.post('/gift-cards/buy', createRateLimiter({
    windowMs: RL_WINDOW, max: 20, env, now,
    message: 'Too many gift card purchase attempts. Please wait 15 minutes and try again.',
  }));

  // CSRF protection: a random per-session token lives in the signed cookie
  // session and must be echoed back (hidden `_csrf` input or `x-csrf-token`
  // header) on every state-changing request. /webhooks/stripe is exempt - it
  // is mounted before this middleware and authenticated by Stripe signature.
  app.use((req, res, next) => {
    if (!req.session.csrf) req.session.csrf = crypto.randomBytes(24).toString('hex');
    res.locals.csrfToken = req.session.csrf;
    if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) return next();
    if (req.path.startsWith('/webhooks/')) return next();
    const sent = (req.body && req.body._csrf) || req.get('x-csrf-token') || '';
    const a = Buffer.from(String(sent));
    const b = Buffer.from(req.session.csrf);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).render('error', {
        title: 'Session expired',
        message: 'Your form session expired or the security token was missing. Please go back, refresh the page, and try again.',
      });
    }
    next();
  });

  // In live demo mode, block account-lockout mutations and full DB backup downloads.
  if (env.DEMO_MODE === '1') {
    app.use((req, res, next) => {
      const blockedStaffPost = req.method === 'POST'
        && (req.path.startsWith('/staff/security') || req.path.startsWith('/admin/staff'));
      const blockedBackupGet = req.method === 'GET' && req.path === '/admin/backup';
      if (!blockedStaffPost && !blockedBackupGet) return next();
      if (!res.locals.user) return res.redirect('/admin/login');
      if (blockedBackupGet) {
        req.session.flash = 'Database backup downloads are disabled in live demo mode.';
        return res.redirect('/admin/settings');
      }
      req.session.flash = 'Staff and 2FA changes are disabled in live demo mode.';
      return res.redirect(req.path.startsWith('/staff/security') ? '/staff/security' : '/admin/settings');
    });
  }

  // First-run gate: until setup completes, everything routes to the wizard.
  app.use((req, res, next) => {
    const done = getSetting(db, 'setup_complete', '0') === '1';
    if (!done && !req.path.startsWith('/setup') && !req.path.startsWith('/vendor')
        && !req.path.startsWith('/css') && !req.path.startsWith('/js')) {
      return res.redirect('/setup');
    }
    if (done && req.path.startsWith('/setup')) return res.redirect('/');
    next();
  });

  app.use('/setup', setupRoutes(services));
  app.use('/', authRoutes(services));
  app.use('/admin/kiosk', adminKioskRoutes(services));
  app.use('/admin/spots', adminSpotsRoutes(services));
  app.use('/admin/promos', adminPromoRoutes(services));
  app.use('/admin/locations', adminLocationsRoutes(services));
  app.use('/admin/workshops', adminWorkshopsRoutes(services));
  app.use('/admin/appointments', adminAppointmentsRoutes(services));
  app.use('/admin/gift-cards', adminGiftCardRoutes(services));
  const ledgerOpts = { env: { LEDGER_ED25519_PRIVATE_KEY_PEM: env.LEDGER_ED25519_PRIVATE_KEY_PEM } };
  app.use('/admin/pos', adminPosRoutes(services, ledgerOpts));
  app.use('/admin/ledger', adminLedgerRoutes(services, ledgerOpts));
  app.use('/admin/campaigns', adminCampaignsRoutes(services));
  app.use('/admin/subs', adminSubsRoutes(services));
  app.use('/admin', adminRoutes(services, ledgerOpts));
  app.use('/instructor', instructorRoutes(services));
  app.use('/me', meRoutes(services));
  app.use('/embed', embedRoutes(services));
  app.use('/workshops', workshopsRoutes(services));
  app.use('/appointments', appointmentsRoutes(services));
  app.use('/gift-cards', giftCardRoutes(services));
  app.use('/confirm', confirmRoutes(services, {
    class: completeClassBooking,
    workshop: completeWorkshopRegistration,
    appointment: completeAppointmentBooking,
  }));
  app.use('/', publicRoutes(services));

  // 404 + error handler
  app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'Page not found.' }));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error('[error]', err);
    // Body-parser errors (oversized or malformed bodies) arrive before the
    // locals middleware has run, and the layout can't render without these.
    res.locals = {
      settings: {}, user: null, flash: null,
      brandColor: '#d94e2a', logoUrl: '', studioWebsite: '',
      smsConfigured: services.sms.twilioConfigured,
      demoMode: env.DEMO_MODE === '1',
      refCode: '',
      currentPath: '',
      csrfToken: (req.session && req.session.csrf) || '',
      ...res.locals,
    };
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    res.status(status).render('error', { title: 'Error', message: err.expose ? err.message : 'Something went wrong.' });
  });

  return app;
}
