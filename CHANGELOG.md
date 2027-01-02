# Changelog

## 0.12.0 - 2027-01-02

**Upgrading:** No database migrations are included in this release. The service worker cache bumps to `studio-os-v3` (adding `/js/theme.js`) so returning clients pick up the updated styles and icon automatically.

- **Booyaka v3 Design System (`public/css/custom.css`, `public/js/icon.svg`, `public/manifest.json`):** Refreshes the UI to Pure Paper light (`#f8f8f9`) and Crisp Obsidian dark (`#0c0c0d`) with Signal Terracotta accent (`#d94e2a` / `#f06a43`), fixed forest/ochre/crimson/steel semantic tokens, tabular monospace data helpers, zero CDN requests, and overridden Pico.css defaults.
- **Theme Switching & Embed Sync (`public/js/theme.js`, `views/partials/theme_head.ejs`, `views/partials/{head,foot}.ejs`, `views/setup.ejs`, `views/public/embed_{buy,schedule}.ejs`):** Adds persistent `localStorage['booyaka:theme']` light/dark switching honoring `prefers-color-scheme`, same-origin `booyaka:theme` iframe `postMessage` synchronization, `?embed=1` chrome hiding, the `/` search focus shortcut, and the 16x16 geometric emblem mark and footer attribution. Extracts shared head boot/brand styles and runtime theme handling into a single partial and cached script.
- **Default Brand & Telemetry Tokens (`src/app.js`, `src/db/index.js`, `src/db/schema.sql`, `src/lib/{branding,charts,ratelimit}.js`, `src/routes/{admin,admin_appointments,setup}.js`, `src/services/appointments.js`, `views/admin/{appointments,class_types,dashboard,settings}.ejs`, `views/public/appointments.ejs`):** Updates default studio brand, appointment, email, manifest, and SVG chart colors to v3 tokens (leaving applied migration `016-appointments.sql` unchanged). Replaces inline dashboard capacity bar and quick-action styles with CSS classes.
- **Dependencies:** Includes merged Dependabot updates since `0.11.0` (`marked` and `nodemailer`).

## 0.11.0 - 2027-01-01

**Upgrading:** Back up your SQLite database before upgrading. Schema migration `v21` (`021-bank-transfer-method.sql`) runs automatically on startup and rebuilds `payments` and `retail_sales` with `foreign_keys = OFF` outside the transaction (validated via `PRAGMA foreign_key_check`) to permit `'bank_transfer'` in their `method` CHECK constraints.

- **Invoice Ledger & Bank-Transfer Reconciliation UI (`src/routes/admin_ledger.js`, `views/admin/ledger.ejs`, `src/services/commerce.js`):** Wires the v0.10.0 append-only hash-chained invoice ledger into live admin flows under **Commerce -> Ledger** (`/admin/ledger`). Displays newest-first entries filterable by method and status, live chain verification status, strictly append-only manual entry issuance (`issued`, `settled`, and `void` without SQL-UPDATEing prior rows), owner-only signed audit packet export (`GET /admin/ledger/export.json`; `staff` and `instructor` receive `403`, optional `?scheme=hash-chain-only`), and exact integer-cent CSV/JSON bank-transfer reconciliation (`POST /admin/ledger/reconcile`, reusing `parseCsv` with zero float drift and fail-closed quarantine for malformed rows).
- **Offline Payment & POS Ledger Wiring (`src/routes/admin.js`, `src/services/pos.js`, `src/routes/admin_pos.js`, `views/admin/{client,dashboard,pos}.ejs`):** Adds `bank_transfer` across payment validation, SQL CHECK constraints, and admin/POS dropdowns, plus optional transfer/FPS reference fields. Atomically appends `invoice_ledger` entries inside the same SQLite transaction for paid offline (`cash`, `fps`, `bank_transfer`) passes, memberships, manual payments, settled pending payments, and retail POS sales (using net `remainingDueCents` after gift cards; zero-dollar comps, 100% gift-card sales, and online/card/other tenders skip the ledger). Blank `bank_transfer`/`fps` references use deterministic fallbacks (`PAY-<paymentId>` / `POS-<saleId>`). Supports optional `LEDGER_ED25519_PRIVATE_KEY_PEM` for Ed25519 DSSE signing while keeping `env` out of `app.locals.services`.
- **Per-Location IANA Timezone Display (`src/app.js`, `src/services/schedule.js`, `src/services/confirm.js`, `src/routes/public.js`, `src/routes/embed.js`, `views/public/{schedule,class,book_result,embed_schedule}.ejs`):** Adds `res.locals.fmtDtTz` and shared `formatWhenInTz` so public schedule day grouping, times, class details, embeds, `book_result`, `/confirm` previews, and confirmation/waitlist emails format each class in its location's effective IANA timezone, displaying a timezone badge/label when it differs from `settings.timezone` (`location_id = NULL` stays byte-compatible). Filtering `/` by `?location=` computes the 14-day strip `today` and `countsByDay` in that location's timezone. Passes `from: resolveNow(services.now)` in `src/routes/embed.js`.

## 0.10.3 - 2026-12-30

- **Security:** When SMTP is configured, public class, workshop, and appointment booking forms now require inbox confirmation before deducting membership or class-pack credits, recording waivers, or reserving seats, unless the browser session has already verified that email address (via `/me?token=...` or a prior confirmation) (#82). Adds read-only `GET /confirm` previews, CSRF-protected and rate-limited `POST /confirm`, and shared `src/services/confirm.js` with no DB migration.

## 0.10.2 - 2026-12-27

- **Packaging:** Added an explicit `files` allowlist (`src`, `views`, `public`, `scripts`) and `test/pack-hygiene.test.js` so published npm tarballs exclude dev, test, docs, and local state files (#80).
- **CI:** Added `.github/workflows/publish.yml` for npm OIDC Trusted Publishing with provenance and synced `SPEC.md` licensing to `AGPL-3.0-or-later` (#79).
- **Docs:** Refreshed live README telemetry assets.

## 0.10.1 - 2026-12-26

- **Licensing:** Dual-licensed under GNU AGPL-3.0-or-later and a Commercial License, with author metadata updated in `package.json` (#76). Earlier MIT-licensed releases remain MIT.
- **Dependencies:** Updated lockfile dependencies via Dependabot (#72): `express-rate-limit` (`8.7.5` -> `8.7.6`), `marked` (`18.4.1` -> `18.4.2`), `nodemailer` (`10.6.4` -> `10.6.8`), and `stripe` (`23.2.0` -> `23.4.0`), and synced the root `package-lock.json` license field to `AGPL-3.0-or-later`.
- **Docs:** Upgraded `README.md` to the Booyaka Instrument kit with animated SVG assets and `.github/workflows/readme-telemetry.yml` (#75), refreshed live telemetry SVGs, and tightened the above-the-fold README summary, Docker quickstart, and license note (#77).

## 0.10.0 - 2026-12-20

**Upgrading:** Back up your SQLite database before upgrading. Schema migration `v20` (`020-invoice-ledger.sql`) runs automatically on startup and adds the `invoice_ledger` table without modifying existing tables.

- **Per-Location IANA Timezone Scheduling (`src/services/schedule.js`, `src/lib/time.js`, `src/routes/admin.js`):** Materializes `schedule_rules` and one-off classes in each location's IANA timezone (validated via `Intl.DateTimeFormat`, falling back cleanly to the studio timezone), handling DST transitions and international date-line offsets accurately, and surfaces `location_timezone` and `effective_timezone` in `upcomingInstances`.
- **Signed Hash-Chained Cash & Bank-Transfer Invoice Ledger (`src/services/commerce.js`, `src/db/020-invoice-ledger.sql`):** Adds tamper-evident SHA-256 hash chaining (`recordInvoiceLedgerEntry`, `verifyInvoiceLedger`), portable signed audit packets (`exportInvoiceLedgerPacket`, `verifyInvoiceLedgerPacket`) using DSSE v1.0 PAE with Ed25519, HMAC-SHA256, or explicit `hash-chain-only` attestation (strict anti-downgrade verification, zero new npm dependencies), and exact integer-cent bank-transfer/FPS reconciliation (`reconcileBankTransfers`).

## 0.9.0 - 2026-12-09

**Upgrading:** Back up your SQLite database before upgrading. Database migrations (`v7` through `v19`) run automatically on startup. `/admin/backup` is now restricted to owner accounts (`staff` receives `403`). Service worker cache bumped to `studio-os-v2` so clients pull updated assets on next visit. Configure the Stripe Customer Billing Portal in your Stripe Dashboard before surfacing member portal links, and optionally set `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, and `TWILIO_FROM` for SMS notifications.

- **1:1 Appointments & Staff Roster:** Bookable 1:1 appointment services, per-instructor availability windows and time-off blocks, staff commission/payroll splits, and magic-token protected `.ics` exports (`/appointments/booking/:id.ics`).
- **Retail POS & Receipts:** Front-desk POS catalog, multi-tender checkout (card, cash, gift card, promo), itemised receipts, partial/full refunds with atomic gift card balance restoration, and net retail revenue tracking.
- **Campaigns & Automations:** Broadcast email/SMS campaigns, automated onboarding, win-back, and class-reminder sequences, Twilio SMS adapter support, and Stripe Customer Billing Portal integration.
- **Studio Operations & Safety:** Instructor substitute request board with atomic claiming and assignment sync (`instructor_class_assignments`), digital intake/PAR-Q waiver safety flags (`alert-pill-danger`, `alert-pill-prenatal`), and floorplan spot pickers (`/admin/spots`).
- **Command & UI/UX:** Boutique design tokens with grouped single-row admin navigation, 14-day `.date-strip` schedule filter, SVG analytics charts, Client 360 profile & timeline (`/admin/clients/:id`), responsive mobile tables, and updated `Dockerfile` `HEALTHCHECK`.
- **Hardening & Quality:** Fixed CSV formula injection via shared `csvCell`, XSS-safe branding markdown (`renderSafeMarkdown`), `req.ip` + CSRF handling in `ratelimit.js`, gift card/promo/drop-in Stripe TOCTOU races, and schedule-rule edit slot restoration across `19` migrations with zero new npm dependencies and `371` passing automated tests.

## 0.8.0 - 2026-12-09

**Upgrading:** back up the database before starting this version. Schema v6
migrates automatically, adding `email_reminders` on `clients` (default enabled)
and the `reminder_log` deduplication table, plus default settings
`reminder_hours_before` (`24`) and `pass_expiry_notice_days` (`7`). Set either
to `0` under Admin -> Settings to disable that reminder class.

- Add RFC 5545 `.ics` calendar integration (`src/lib/ics.js`) with UTC
  timestamps, text escaping, 75-octet UTF-8 line folding, CRLF endings, and
  deterministic `SEQUENCE` values.
- Attach `METHOD:REQUEST` `.ics` calendar invites to confirmed booking and
  waitlist-promotion emails (not waitlist joins) and `METHOD:CANCEL` `.ics`
  updates on client cancellations, studio class cancellations, and admin roster
  cancellations of confirmed bookings.
- Extend `createMailer()` (`src/services/mailer.js`) to pass `icalEvent` via
  nodemailer when SMTP is configured and write `multipart/mixed` MIME messages
  to `data/outbox/*.eml` offline.
- Add magic-token-protected `GET /me/calendar.ics` subscription feed and
  `GET /me/booking/:bookingId.ics` single-class download, plus per-booking
  calendar links, a copyable feed URL, and CSRF-protected reminder opt-out
  (`POST /me/preferences`) on the client self-service page.
- Add automated hourly reminder scheduler (`runReminders` in
  `src/services/reminders.js`, scheduled in `src/server.js`) for upcoming
  confirmed classes and expiring class packs, deduplicated in `reminder_log`
  and respecting client opt-out and Admin -> Settings controls.
- Tests: 190 -> 199, covering schema v6, RFC 5545 folding/escaping, outbox MIME
  and SMTP `icalEvent`, booking/waitlist/cancellation `.ics` flows, `/me`
  feed and preferences, reminder deduplication, DST/timezone boundaries,
  opt-out, and `"0"` disable settings.

## 0.7.1 - 2026-11-17

- Fix upcoming schedule windows so fractional-second start times exclude classes
  that have already started, and timezone-offset inputs match their UTC equivalents.
- Add regression coverage for midnight rollover, empty schedule windows, DST
  offsets and the public schedule's fractional-second boundaries.
- Include dependency updates merged since 0.7.0.

**Upgrading:** no schema or configuration changes. Existing 0.7.0 installations
can upgrade normally; back up the database before upgrading.

## 0.7.0 - 2026-11-03

**Upgrading:** back up the database before starting this version. Schema v5
migrates automatically and preserves existing accounts. Existing staff sessions
must sign in again. To offer optional staff 2FA, configure a persistent, random
64-hex-character `TOTP_ENCRYPTION_KEY` and back it up separately from the database.
Also use a separate external random `APP_SECRET`. Keep the original encryption
key after enrollment; enrolled accounts require it at startup. Save recovery codes
when shown. Authenticated logout now signs out all devices for that account.
Client magic links are unchanged.

- Add opt-in TOTP two-factor authentication for owners, staff and instructors,
  with password-confirmed setup, ten single-use recovery codes, regeneration
  and disable controls under Account security. Client magic links are unchanged.
- Encrypt authenticator secrets with a separately configured TOTP_ENCRYPTION_KEY.
  Keep pending challenges in SQLite, hash recovery codes, reject accepted TOTP
  steps, and persist per-account failed-code limits across sessions and restarts.
- Version staff sessions and revoke other sessions after security changes;
  validate session expiry server-side. Existing staff sessions must sign in again
  after upgrading. Document key backup requirements and recovery limitations.
- Recover gracefully from unreadable pending authenticator setup after key
  changes or ciphertext damage, and warn when two or fewer recovery codes remain.
- Make authenticated logout revoke all account sessions, copied cookies and
  pending security state; label the action "Log out all devices". Reject bodyless
  authentication requests normally instead of returning HTTP 500.
- Reject structured credential fields without string coercion or HTTP 500.
  Add CSRF-protected cancellation of pending authenticator setup, scoped to
  its enrollment nonce so stale tabs cannot cancel replacement setup.
- Make the rule-capacity web test select a future class rather than depending on
  the current weekday and time.

## 0.6.0 — 2026-09-27

**Upgrading:** in the Stripe dashboard, add `customer.subscription.updated`
to your webhook endpoint's events. Without it, failed renewals still won't
pause memberships. No database changes.

- **A failed renewal left the membership active.** When a card was declined
  the subscription went past due, but the client kept booking on it. The
  membership now pauses until the payment goes through, and resumes by
  itself when it does.
- **Pausing or cancelling a Stripe membership didn't stop the billing.**
  The buttons on the client page only changed the app's record. They now
  pause, resume or cancel the subscription itself, and if Stripe says no,
  nothing changes. An unrecognised status used to 500.
- **Capacity changes skipped classes already on the schedule.** Raising a
  class type's capacity, or a rule's override, left every class already
  generated at the old size. Upcoming classes still at that size now follow,
  and the extra spots go to the waitlist, same as editing one class.
  Classes resized by hand keep their own number.
- **Rate limiting on every route.** Magic links, login and booking already
  had tight limits. Everything else now sits under a 1000 requests per
  15 minutes ceiling per address, well above what a busy front desk uses.
  IPv6 clients are counted per /56, so rotating addresses no longer gets
  around any limit.
- **A long junk email could stall the server.** The email check backtracked
  on a 50kb input for about a second, blocking every other request. It's
  linear now.
- **Dependencies**: express-rate-limit 8.7.0 added.
- **Tests**: 144 → 151.

## 0.5.0 — 2026-09-27

**Upgrading:** the database migrates itself on start (schema v4, one new
column on `payments`). Drop-in dues recorded before the upgrade aren't linked
to a booking, so they won't clear themselves if that booking is cancelled.
Check the dashboard's Pending payments for stale ones.

- **Editing a weekly rule moved nothing and doubled the schedule.** Changing
  a rule's day or time left every future class at the old slot and then
  generated a second set at the new one. Empty future classes now move with
  the rule, and booked ones stay put with a note saying how many. A malformed
  time used to save, 500, and then break the daily generator for every rule.
  It's rejected now.
- **Drop-in dues were charged to people who never got a spot.** Booking
  onto the waitlist recorded a pending drop-in payment, and cancelling never
  removed one. Dues are now tied to the booking: recorded when the client
  holds a spot (including when the waitlist promotes them), dropped when
  they cancel in time or the studio cancels the class. A forfeited late
  cancel still owes, same as it would lose a pack credit.
- **The waitlist got promoted into classes that had already started.** A
  late cancel or a staff roster edit after start time moved the next person
  in and charged them for a class they'd missed. Clients also can't cancel
  once a class has started. Staff still can, to tidy the roster.
- **The booking form renamed existing clients.** Anyone who typed a known
  email with a different name overwrote that client's name. An existing
  client now keeps theirs.
- **Edit a single class.** The roster page can change one class's capacity,
  instructor and notes. Extra capacity goes to the waitlist in order, and
  those clients are emailed.
- A two-credit class said "1 credit deducted". The purchase thank-you page
  said the pass was active before Stripe had confirmed the payment.
- **Dependencies**: dotenv → 18.0.3, marked → 18.0.14, supertest → 7.3.0.
- **Tests**: 135 → 144.

## 0.4.0 — 2026-09-27

**Upgrading with Stripe:** add `checkout.session.async_payment_succeeded` and
`invoice.paid` to your webhook endpoint's events. Without them, delayed
payments never turn into passes and renewals still go unrecorded. The database
migrates itself on start (schema v3, one new column on `payments`).

- **Security: booking in someone else's name handed over their magic link.**
  Booking takes only a name and an email, and the confirmation page always
  showed the booked client's `/me` link, a 7-day token to their bookings,
  passes and cancel buttons. With SMTP configured the link now only goes out
  by email. Without SMTP it's still shown on screen, as before, and the
  README says what that means.
- **Security: a 100kb POST to any public form leaked a stack trace.** The
  body-size 413 reached the error handler before the layout locals were set,
  `error.ejs` threw, and Express's fallback answered 500 with the
  ReferenceError and server paths (hidden only when `NODE_ENV=production`,
  which the Docker image sets). The error page now renders on its own and 4xx
  statuses stay 4xx.
- **Stripe renewals were never recorded.** Only a membership's first month
  showed up as a payment, so the revenue report undercounted every
  subscription after month one. `invoice.paid` now records each renewal,
  keyed on the invoice id so webhook retries can't count a month twice.
- **Delayed Stripe payments got a pass before the money cleared.** Bank
  debits and other delayed methods complete Checkout with `payment_status:
  unpaid`, and fulfilment ignored that. Unpaid sessions now wait for
  `checkout.session.async_payment_succeeded`.
- **Mindbody imports past a few hundred clients got a 413.** Admin → Import
  now accepts up to 20mb.
- **The waitlist page said "You're # in line"** with no number. It now shows
  the actual position.
- `GET /me` without a token answered 500 instead of the "link expired" page.
- **Dependencies**: dotenv 17 → 18, nodemailer → 10.0.10.
- **Tests**: 127 → 135.

## 0.3.0 — 2026-09-17

- **Security: magic links were emailed as `http://` behind a reverse proxy.**
  `TRUST_PROXY` was read by the rate limiter but Express's own `trust proxy`
  setting was never applied, so with TLS terminating at the proxy
  `req.protocol` read `http` and every emailed link carried its 7-day auth
  token over plaintext. Stripe's success/cancel redirects had the same scheme.
  Setting `TRUST_PROXY=1` now also makes the app honour `X-Forwarded-Proto`,
  and the session cookie picks up its `Secure` flag over https (it stays off
  on plain http, so local dev is unchanged). If you run behind Caddy/nginx/
  Traefik, set `TRUST_PROXY=1` or pin `BASE_URL` to your https origin.
- **Security: the staff login could enumerate accounts.** `authenticate()`
  returned early for an unknown email and skipped bcrypt entirely, answering
  ~3000x faster than for a real one. Both paths now do one bcrypt comparison.
  `app_secret` is also no longer reachable from templates.
- **A half-configured Stripe took money and delivered nothing.** Online
  checkout was offered whenever `STRIPE_SECRET_KEY` was set, but fulfilment
  needs `STRIPE_WEBHOOK_SECRET` too. Without it the client paid at Stripe,
  `/webhooks/stripe` rejected the callback with 501, and no pass and no payment
  row was created. Checkout is now offered only when both are set, otherwise
  purchases use the existing pay-at-studio flow. The admin dashboard and
  settings page say which key is missing instead of reporting "connected".
- **Membership credit cycles drifted for end-of-month joins.** Cycles were
  stepped from the previous cycle, so February's day clamp compounded: a
  membership joined on the 31st became the 28th and stayed there. Cycles now
  anchor on the join date (31 Jan, 28 Feb, 31 Mar). Correcting an
  already-drifted membership does not refill its credits mid-month.
- **Node 22 is now the minimum** (was 20), and better-sqlite3 moves 11 → 13.
  The Docker image already ships Node 22, so this only matters if you run the
  app straight off your own Node. README and SPEC still said 20+; they now
  agree with `engines`.
- **Dependencies**: stripe 16 → 22, nodemailer 9 → 10 (clears
  GHSA-8m3c-c648-2xjj), marked → 18.0.13. `npm audit` is clean.
- **Tests**: 110 → 127. The Stripe and mailer suites only ever ran against a
  mock client and the offline outbox, so neither package was imported under
  test and a major bump could not have failed CI. New tests exercise the real
  packages, including webhook signature verification.

## 0.2.0 — 2026-07-28

- **Instructor logins.** New `instructor` user role alongside the existing
  owner/staff (admin) roles — existing accounts are untouched by the
  migration (v2 rebuilds the `users` CHECK; SQLite cannot alter one in
  place). Instructors sign in on the same staff login form (`/login` now
  aliases `/admin/login`) and land on their own portal:
  - `GET /instructor/schedule` — the classes they are assigned to, from
    today onward, sorted by date
  - `GET /instructor/classes/:id/roster` — attendee list with status
    (booked / checked-in / no-show / cancelled), class time and capacity;
    client emails are *not* exposed to instructors
  - `POST /instructor/classes/:id/checkin/:booking_id` — check an attendee
    in (same `markAttendance` business logic as the admin roster)
  - Route guards: every `/admin/*` route returns **403** for instructor
    accounts; rosters and check-in return **403** for classes the
    instructor is not assigned to.
- **Admin: instructor account management.** The Instructors page gains an
  "Instructor logins" section; `/admin/instructors/new` creates an account
  (name, email, password ≥ 8 chars, role `instructor`);
  `/admin/instructors/:id/classes` assigns/unassigns upcoming classes via
  checkboxes (many-to-many `instructor_class_assignments` table, cascade
  on account/instance deletion; past assignments are left untouched).
- 12 new tests (guards, scoping, check-in, admin CRUD, migration; the four
  new views covered by the integrity suite) — 110 total, no network.
  Upgrade path verified against a real v1 database file.

## 0.1.0-hardening — 2026-07-28

- **Fix: CSRF inputs injected inside attribute values.** The hardening pass had
  inserted the hidden `_csrf` input at the wrong offset in 22 forms whose
  `action` contained an EJS expression, corrupting the submit URL and leaking
  markup as visible text. All POST forms now carry the token immediately after
  the form open tag, enforced by a new static views-integrity test suite
  (`test/views.test.js`), and verified with a real in-browser form submission.
- **README screenshots**: 8 captured views of the seeded demo studio (public
  schedule/booking/buy, admin dashboard/schedule/roster/client/reports).
- **Docker verified end-to-end**: `docker compose build && up -d` → setup
  wizard, admin class creation, public schedule and a guest booking all
  exercised against the running container, then `down -v`. Fixed
  `docker-compose.yml`: an `environment:` key with only commented entries is
  invalid YAML for compose ("must be a mapping") — the example block is now
  fully commented out.
- **Rate limiting**: dependency-free in-memory fixed-window limiter
  (`src/lib/ratelimit.js`), keyed per client IP + route: magic-link requests
  5/15 min, admin login 10/15 min, public booking/buy POSTs 30/15 min;
  friendly 429 with `Retry-After`. `X-Forwarded-For` is honored only when
  `TRUST_PROXY` is set. Single-process counters (reset on restart) — see the
  new README Security section.
- **CSRF protection**: session-bound random token (stored in the signed
  cookie-session, no deprecated `csurf` dependency), hidden `_csrf` input on
  every state-changing form (public booking/buy/magic-link, client cancel,
  setup wizard, admin login and all admin forms); POST/PUT/DELETE/PATCH
  without a valid token → 403. `/webhooks/stripe` exempt (Stripe-signature
  verified raw body instead). `x-csrf-token` header accepted as an
  alternative to the form field.

## 0.1.0 — 2026-07-27

First release. Single-studio, self-hosted, bring-your-own Stripe.

- Public schedule (14-day view, filters), class pages, guest booking with
  waiver capture, returning-client booking by email
- Booking engine: membership → soonest-expiring pack → drop-in payment
  resolution; atomic capacity; FIFO waitlist with auto-promotion;
  cancellation-window refunds; late-cancel forfeit/refund policy; attendance
- Client self-service via HMAC magic links (no client passwords): view
  upcoming bookings, cancel within policy
- Rolling 8-week schedule materialization from weekly rules (boot + daily +
  on change), one-off classes, class cancellation with notify + refund
- Admin: dashboard (today's rosters, week revenue, expiring passes), class
  types / instructors / weekly rules CRUD, roster check-in/no-show/walk-in,
  client profiles (manual passes, memberships, payments, waiver, magic link),
  products (packs + membership plans), revenue & attendance reports + CSV,
  settings, SQLite backup via `VACUUM INTO`
- Buy page: Stripe Checkout for packs (one-time) and memberships
  (subscription) with signature-verified, idempotent webhook fulfillment;
  full manual "pay at studio" fallback when Stripe is unconfigured
- Email via SMTP, or `data/outbox/*.eml` + on-screen links when unset
- Mindbody CSV importer (clients + pricing options): CLI + admin page,
  JSON column mapping with defaults, dry-run, idempotent by email
- Seed script (`npm run seed`), Dockerfile + docker-compose, PWA manifest +
  service worker, vendored htmx/Pico.css (no CDN), 67 tests (no network)
