<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg" />
  <img alt="Studio OS: self-hosted booking, class packs, memberships, and waivers on your own Stripe account" src=".github/assets/banner-light.svg" width="100%" />
</picture>

<br /><br />

<a href="https://studio-os-demo.fly.dev"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-1-dark.svg" /><source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-1-light.svg" /><img alt="Live Demo" src=".github/assets/btn-1-light.svg" height="34" /></picture></a>&nbsp;&nbsp;<a href="#5-minute-quickstart"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-2-dark.svg" /><source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-2-light.svg" /><img alt="Quickstart" src=".github/assets/btn-2-light.svg" height="34" /></picture></a>&nbsp;&nbsp;<a href="https://github.com/Booyaka101/studio-os/releases/latest"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-3-dark.svg" /><source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-3-light.svg" /><img alt="Release v0.10.1" src=".github/assets/btn-3-light.svg" height="34" /></picture></a>

<br /><br />

<a href="https://github.com/Booyaka101/studio-os/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/Booyaka101/studio-os?style=flat-square&label=release&labelColor=181816&color=c24d2c" /></a>
<a href="https://github.com/Booyaka101/studio-os/actions/workflows/ci.yml"><img alt="CI" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/studio-os/ci.yml?branch=main&style=flat-square&label=ci&labelColor=181816&color=1f6f4a" /></a>
<a href="https://github.com/Booyaka101/studio-os/actions/workflows/guards.yml"><img alt="Guards" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/studio-os/guards.yml?branch=main&style=flat-square&label=guards&labelColor=181816&color=1f6f4a" /></a>
<a href="https://www.npmjs.com/package/studio-os"><img alt="npm" src="https://img.shields.io/npm/v/studio-os?style=flat-square&label=npm&labelColor=181816&color=5c5a54" /></a>
<a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-5c5a54?style=flat-square&labelColor=181816" /></a>

<br /><br />

<a href="#5-minute-quickstart">Quickstart</a>&nbsp;&middot;&nbsp;<a href="#pipeline">Pipeline</a>&nbsp;&middot;&nbsp;<a href="#screenshots">Screenshots</a>&nbsp;&middot;&nbsp;<a href="#telemetry">Telemetry</a>&nbsp;&middot;&nbsp;<a href="#reference">Reference</a>

</div>

<br />

**Self-hosted studio management** for yoga, pilates, martial arts, climbing, dance, and small gyms. Booking, class packs, memberships, and waivers run on your own Stripe account directly, with no Mindbody fees, platform markup, or contracts.

- **Docker quickstart:** `git clone https://github.com/Booyaka101/studio-os.git && cd studio-os && docker compose up -d` (setup wizard at `http://localhost:3000`; bare Node 22+ also supported)
- **License:** Dual-licensed under [AGPL-3.0-or-later](LICENSE) and a Commercial License (see [License](#license); earlier MIT releases remain MIT).

> **Live Demo:** [studio-os-demo.fly.dev](https://studio-os-demo.fly.dev). Explore the public schedule, 1:1 sessions, client portal, retail POS, and admin dashboard live.
> Staff login: `owner@example.com` / `studio-demo` (Owner) or `mei@example.com` / `studio-demo` (Instructor).
> The sandbox resets automatically every 6 hours, with email/SMS writing to the local outbox instead of live sends.

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/public-schedule.png" alt="Public schedule with 14-day filter" width="100%" /><br /><sub><b>Public schedule</b>: 14-day date strip, filters, studio branding.</sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/admin-dashboard.png" alt="Admin command dashboard" width="100%" /><br /><sub><b>Admin dashboard</b>: live capacity, revenue, and alerts.</sub></td>
  </tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/demo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/demo-light.svg" />
  <img alt="Studio OS terminal replay: Docker startup, Mindbody dry-run import, and demo seed" src=".github/assets/demo-light.svg" width="100%" />
</picture>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## 5-minute quickstart

> **Want a turnkey launch pack?** Get the [Studio OS v0.9 Turnkey Launch Pack ($49)](https://boschwave8.gumroad.com/l/studio-os-launch-pack): tested Fly.io, Render, and Docker + Caddy HTTPS configs, WAL-safe SQLite backup script, Mindbody CSV cutover playbook, editable waivers, and website embeds (with an optional $149 Done-With-You deploy tier).

### Docker

```sh
git clone https://github.com/Booyaka101/studio-os.git studio-os && cd studio-os
docker compose up -d
# open http://localhost:3000 -> setup wizard creates your studio + owner login
```

The database persists in the `studio-data` volume. Configure SMTP/Stripe by uncommenting the `environment:` block in `docker-compose.yml`.

### Bare Node (Node 22+)

```sh
git clone https://github.com/Booyaka101/studio-os.git studio-os && cd studio-os
npm install
npm start
# open http://localhost:3000 -> setup wizard
```

The database is a single file at `data/studio.db` (override with `DB_PATH`). Copy `.env.example` to `.env` to configure port, SMTP, and Stripe. Nothing is required: with zero config the app runs fully offline.

Want to look around with data first?

```sh
npm run seed   # demo studio: locations, spot layout, classes, workshops, 1:1s, POS, promos, gift card, clients
npm start      # admin login: owner@example.com / studio-demo | instructor: mei@example.com / studio-demo
```

<details>
<summary><strong>Docker verification log &amp; first-run walkthrough</strong></summary>

Verified end-to-end (Docker Engine 28.x, linux/amd64, `node:22-slim` base, where `better-sqlite3` uses its prebuilt glibc binary with no compiler stage needed):

```sh
docker compose build
docker compose up -d
curl -i http://localhost:3000/   # 302 -> /setup on a fresh volume
# setup wizard -> admin one-off class -> public schedule -> guest booking: all OK
docker compose down -v           # stop + remove the data volume
```

**First-run walkthrough:**

1. Setup wizard: studio name, timezone, currency, owner account.
2. Admin -> Class types: create your classes (duration, capacity, drop-in price, credits).
3. Admin -> Schedule: add weekly rules. Instances materialize on a rolling 8-week horizon automatically (at boot, daily, and on rule changes).
4. Share the public schedule (`/`). Clients book with just name + email and sign the waiver on first booking.
5. Sell packs/memberships from a client's profile (manual), or connect Stripe for online purchase.
6. Optional: Admin -> Instructors -> "Add instructor login", then tick the classes they teach. Instructors sign in on the same staff login page and get a portal with just their schedule and rosters (with check-in), zero admin access.

</details>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Pipeline

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pipeline-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/pipeline-light.svg" />
  <img alt="Studio OS architecture pipeline: Schedule, Book, Pay, Notify, Operate" src=".github/assets/pipeline-light.svg" width="100%" />
</picture>

<br />

- **Public schedule & booking**: 14-day date strip, location and instructor filters, studio branding, embeddable widgets (`/embed/schedule`, `/embed/buy`), and waiver capture. Clients need no passwords: signed magic links handle self-service cancellation, personal `.ics` calendar downloads/feeds, email and SMS reminder preferences, digital health intake (`/me/intake`), fee payment, and Stripe Billing Portal.
- **Commerce & offerings**: Class packs (credits, intro offers), memberships (unlimited or N/month), drop-ins, promo codes (`/admin/promos`), digital gift cards (`/gift-cards`), workshops and special events (`/workshops`) with capacity, FIFO waitlist, and `.ics` invites, plus 1:1 private appointments (`/appointments`) with instructor availability, buffer windows, and class/appointment collision prevention.
- **Capacity, spots & locations**: Interactive floorplan / spot picker layouts (`/admin/spots`), multi-location support (`/admin/locations`) with per-location addresses, atomic capacity, FIFO waitlist with auto-promotion, cancellation-window policy, and automated late-cancel / no-show fees.
- **Admin operations**: Studio command dashboard, rosters + one-tap check-in kiosk (`/admin/kiosk`), Client 360 timelines, tags, referrals, GDPR JSON export (`/admin/clients/:id/export.json`), retail POS (`/admin/pos`) with inventory and sales CSV, broadcast campaigns & lifecycle automations (`/admin/campaigns`), substitute request board (`/admin/subs`), instructor pay rates + SVG analytics/payout/retention reports + CSV, and one-click SQLite backup.
- **Instructor portal**: Per-class assignments, a scoped schedule + roster portal with attendee check-in, health intake safety alerts, and an open sub request board, with zero admin access.
- **Offline-first & BYO integrations**: Mindbody CSV importer (clients + pricing options), idempotent and dry-runnable. Optional Stripe Checkout + Billing Portal, optional branded HTML + `.ics` SMTP email (falls back to `data/outbox/`), and optional Twilio SMS reminders (`data/outbox/sms_*.txt` when unconfigured). Everything is server-rendered (EJS + HTMX + Pico.css, all vendored, no CDN, no build step, works offline), SQLite in one file, with a dynamic PWA manifest + service worker.

### Key routes by role

| Role | Routes |
|---|---|
| **Public** | `/` (schedule + 14-day date strip), `/class/:id`, `/buy`, `/workshops`, `/appointments`, `/gift-cards`, `/magic-link`, `/embed/schedule`, `/embed/buy` |
| **Client (`/me`)** | `/me`, `/me/preferences`, `/me/intake`, `/me/calendar.ics`, `/me/billing-portal`, `/me/fees/:id/pay` |
| **Instructor** | `/instructor/schedule`, `/instructor/classes/:id/roster` |
| **Admin** | `/admin`, `/admin/schedule`, `/admin/workshops`, `/admin/appointments`, `/admin/rules`, `/admin/class-types`, `/admin/spots`, `/admin/locations`, `/admin/clients`, `/admin/clients/:id/export.json`, `/admin/instructors`, `/admin/subs`, `/admin/campaigns`, `/admin/products`, `/admin/promos`, `/admin/gift-cards`, `/admin/kiosk`, `/admin/pos`, `/admin/reports`, `/admin/import`, `/admin/settings` |

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Screenshots

**Public booking site & client portal:** no account needed; the waiver is collected on first booking, and returning clients are matched by email so membership or pack credits apply automatically.

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/public-booking.png" alt="Booking form and spot floorplan" width="100%" /><br /><sub><b>Booking &amp; spot floorplan</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/public-buy.png" alt="Passes and memberships" width="100%" /><br /><sub><b>Passes &amp; memberships</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/public-appointments.png" alt="1:1 Appointments" width="100%" /><br /><sub><b>1:1 Sessions</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/public-me.png" alt="Client portal" width="100%" /><br /><sub><b>Client portal (<code>/me</code>)</b></sub></td>
  </tr>
</table>

<details>
<summary><strong>More admin screenshots (roster, kiosk, POS, campaigns, schedule, Client 360, reports)</strong></summary>

<table>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/admin-roster.png" alt="Roster and safety alerts" width="100%" /><br /><sub><b>Roster &amp; safety alerts</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/admin-kiosk.png" alt="Front-desk Kiosk" width="100%" /><br /><sub><b>Front-desk Kiosk</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/admin-pos.png" alt="Retail POS" width="100%" /><br /><sub><b>Retail POS</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/admin-campaigns.png" alt="Campaigns and automations" width="100%" /><br /><sub><b>Campaigns &amp; automations</b></sub></td>
  </tr>
  <tr>
    <td width="50%" valign="top"><img src="docs/screenshots/admin-schedule.png" alt="Schedule rules" width="100%" /><br /><sub><b>Schedule rules</b></sub></td>
    <td width="50%" valign="top"><img src="docs/screenshots/admin-client.png" alt="Client 360" width="100%" /><br /><sub><b>Client 360</b></sub></td>
  </tr>
  <tr>
    <td colspan="2" valign="top"><img src="docs/screenshots/admin-reports.png" alt="Analytics and reports" width="100%" /><br /><sub><b>Analytics &amp; reports</b></sub></td>
  </tr>
</table>

</details>

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Telemetry

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/metrics-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/metrics-light.svg" />
  <img alt="Studio OS repository snapshot: 370+ automated tests, 20 schema migrations, 10 npm runtime packages, 0% platform fee" src=".github/assets/metrics-light.svg" width="100%" />
</picture>

Stack: Node 22+, Express, `better-sqlite3` (WAL), EJS + HTMX + Pico.css (vendored), zero frontend build step. `370+` automated tests cover the booking engine (capacity races, waitlist FIFO, credit deduct/refund, late-cancel policy, spot maps), schedule materialization across timezones, schema migrations, 1:1 appointments, workshops, gift cards, retail POS, broadcast campaigns, Twilio SMS outbox/delivery, web/CSV/RBAC flows, importer idempotency, and Stripe webhook fulfillment against a mock client.

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-light.svg" width="100%" />
</picture>

## Reference

<details>
<summary><strong>Migrating from Mindbody (CSV importer)</strong></summary>

You need two CSV exports from Mindbody:

1. **Clients**: Reports -> Clients (or Clients -> Export). Standard columns: `First Name, Last Name, Email, Mobile Phone, Notes, Liability Waiver, ...`
2. **Pricing options** (remaining passes): Reports -> Pricing Options / "Remaining sessions". Standard columns: `Client, Email, Pricing Option, Remaining, Total, Expiration, Price Paid, ...`

Then either paste the CSVs into **Admin -> Import** (dry-run checkbox included), or run the CLI:

```sh
# preview first: prints every row's action, writes nothing
node scripts/import-mindbody.mjs --clients clients.csv --passes pricing.csv --dry-run

# real import
node scripts/import-mindbody.mjs --clients clients.csv --passes pricing.csv
```

Behavior:

- **Idempotent by email**: re-running updates existing clients/passes, never duplicates. Safe to re-export from Mindbody and re-import on cutover day.
- Rows without a valid email are skipped and reported (Mindbody allows email-less clients; Studio OS keys everything on email).
- Passes for emails not in the clients file auto-create a bare client record.
- A signed `Liability Waiver = Yes` column marks the waiver as signed so clients aren't re-prompted.
- Non-standard column names? Pass `--mapping mapping.json`:

```json
{
  "clients": { "email": ["E-Mail-Adresse"], "firstName": ["Vorname"] },
  "passes": { "remaining": ["Sessions Left"] }
}
```

Keys you provide override the defaults; everything else keeps sane defaults (see `DEFAULT_MAPPING` in `src/services/importer.js`). Dates accept `M/D/YYYY` and ISO; money accepts `$1,500.00`-style strings.

</details>

<details>
<summary><strong>Stripe setup (optional, bring-your-own account)</strong></summary>

Without Stripe, every purchase flow falls back to "pay at studio / FPS" and you activate purchases manually from the client profile. Fully usable cash-only.

1. Create a [Stripe](https://stripe.com) account (test mode is fine to start).
2. Set env vars (`.env` or compose environment):
   - `STRIPE_SECRET_KEY` (Developers -> API keys)
   - `STRIPE_PUBLISHABLE_KEY`
   - `STRIPE_WEBHOOK_SECRET` (see step 3)
3. Add a webhook endpoint in Stripe: `https://your-domain/webhooks/stripe`, events:
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded` (fulfils payments that clear later, like bank debits; card-only studios never see it)
   - `invoice.paid` (records each membership renewal in the revenue report)
   - `customer.subscription.updated` (pauses a membership whose renewal failed until the card goes through)
   - `customer.subscription.deleted`

   Copy the signing secret into `STRIPE_WEBHOOK_SECRET`. (Local testing: `stripe listen --forward-to localhost:3000/webhooks/stripe`.) The webhook secret is not optional: online payment stays off until it is set, because the webhook is what fulfils online payments. Admin -> Settings tells you which half is missing.
4. **Online Checkout flows**: once configured, Stripe Checkout handles **class packs**, **memberships** (recurring Price `price_...` set on the plan in Admin -> Products), **drop-in bookings**, **workshops**, **1:1 appointments**, **digital gift cards**, and **late-cancel / no-show fees**, with optional **promo codes** and **gift card balance** applied at checkout.
5. **Stripe Billing Portal**: clients with a Stripe customer ID can open the self-service Billing Portal from `/me` (`POST /me/billing-portal`) to manage cards and subscriptions. Enable the Customer Portal in your Stripe Dashboard before using this button.

Fulfillment is idempotent (keyed on the Checkout session id). Stripe's webhook retries can't double-credit. Card data never touches your server; clients pay on Stripe-hosted Checkout. Set `BASE_URL` so success/cancel redirects and emailed links use your public domain.

</details>

<details>
<summary><strong>Invoice ledger &amp; bank-transfer reconciliation (<code>/admin/ledger</code>)</strong></summary>

Every paid offline payment (`cash`, `fps`, `bank_transfer`) with a positive net amount recorded through manual passes, memberships, manual payments, pending-payment settlement, or front-desk retail POS (`remainingDueCents` after gift cards) atomically appends an entry to `invoice_ledger` inside the same SQLite transaction. Zero-dollar comps, 100% gift-card sales, and Stripe/card/other tenders skip the ledger. Blank `bank_transfer` or `fps` references fall back deterministically to `PAY-<paymentId>` or `POS-<saleId>`.

Open **Commerce -> Ledger** (`/admin/ledger`) to:

- Inspect ledger rows newest-first, filter by method or status, and view live hash-chain verification status (`hmac-sha256-v1` using `app_secret` by default, or `ed25519-dsse-v1` when `LEDGER_ED25519_PRIVATE_KEY_PEM` is set in the environment).
- Append manual `issued`, `settled`, or `void` entries via `POST /admin/ledger/issue`. The ledger is strictly append-only and never updates earlier hash-chained rows.
- Export a portable, verifiable JSON audit packet at `GET /admin/ledger/export.json` (owner only; `staff` receives `403`). Pass `?scheme=hash-chain-only` to export unsigned hash-chain data explicitly.
- Reconcile pasted CSV (`id,reference,amount_cents,currency` or `id,reference,amount,currency`) or JSON bank statements in exact integer cents with zero floating-point drift, quarantine malformed rows fail-closed, and view matched totals, exception categories, and a deterministic report SHA-256.

</details>

<details>
<summary><strong>Email (SMTP + .ics) &amp; Twilio SMS reminders (optional)</strong></summary>

### Email (SMTP)

Set `SMTP_HOST` (+ `SMTP_PORT`/`SMTP_USER`/`SMTP_PASS`/`SMTP_FROM`) to send booking confirmations, cancellation notices, waitlist promotions, automated class and expiring-pass reminders, gift card deliveries, broadcast campaigns, and magic links. Without SMTP, every email is written to `data/outbox/` as a `.eml` file and magic links are shown directly in the UI, so everything remains testable offline.

Emails are sent as branded HTML + plain-text `multipart/alternative` messages using your studio `brand_color` and `logo_url`. Confirmed bookings, workshops, 1:1 appointments, waitlist promotions, and cancellations include RFC 5545 `.ics` calendar invites/cancellations (`multipart/mixed` MIME in `data/outbox/` and `icalEvent` over SMTP). Clients can also download individual `.ics` files, copy their personal `GET /me/calendar.ics?token=...` feed URL, and opt out of automated reminders from their `/me` page (`/me/preferences`). Automated pre-class and pass-expiry reminder windows are configurable under Admin -> Settings (set either to `0` to disable).

### Twilio SMS reminders

Configure Twilio credentials to send SMS class reminders, waitlist promotions, cancellation notices, and SMS broadcast campaigns (clients opt in via `/me/preferences`, the kiosk, or their client profile):

- `TWILIO_ACCOUNT_SID`: Twilio Account SID (`AC...`)
- `TWILIO_AUTH_TOKEN`: Twilio Auth Token
- `TWILIO_FROM_NUMBER`: E.164 sender number (for example `+15005550006`)

Phone numbers are normalized to E.164 automatically. The reminder timing window is controlled by `sms_reminder_hours_before` in Admin -> Settings (default `2` hours before class; set to `0` to disable). When Twilio env vars are unset, messages are written to `data/outbox/sms_*.txt` and recorded in `sms_log` so SMS workflows remain testable offline.

</details>

<details>
<summary><strong>Security &amp; optional staff 2FA</strong></summary>

What's protected out of the box:

- **CSRF**: every state-changing form carries a session-bound token; POSTs without a valid token get a 403. The Stripe webhook is exempt and authenticated by Stripe's signature over the raw body instead.
- **Rate limiting** (in-memory fixed window, per IP + route): magic-link requests 5/15 min, admin login 10/15 min, public booking/buy POSTs 30/15 min, and 1000/15 min across the whole app. IPv6 clients are counted per `/56`, so rotating addresses doesn't reset the count. Over the limit returns a friendly 429. Behind a reverse proxy, set `TRUST_PROXY=1` so limits key on the first `X-Forwarded-For` hop; without it that header is ignored (it's spoofable).
- **Reverse-proxy awareness**: `TRUST_PROXY=1` also makes the app honour `X-Forwarded-Proto`. TLS usually terminates at the proxy, so without it every emailed magic link is built as `http://` (putting a 7-day auth token on the wire in plaintext) and the session cookie never gets its `Secure` flag. Set it, or pin `BASE_URL` to your https origin.
- **Auth & sessions**: Passwords are bcrypt-hashed; client self-service uses expiring HMAC-signed magic links (no client passwords); sessions are signed `SameSite=Lax` `HttpOnly` cookies (`Secure` too, over https); webhook fulfillment is idempotent. The staff login does the same bcrypt work whether or not the email exists, so it can't be used to enumerate accounts.
- **Optional staff 2FA**: owners, staff and instructors can enroll a TOTP authenticator under **Account security**. The operator first sets `TOTP_ENCRYPTION_KEY` to 64 random hexadecimal characters (32 bytes). Generate it with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`. Keep it separate from the database and back it up securely. Set a separate random `APP_SECRET` outside the database too: its default stored value lets a database reader forge signed sessions, regardless of authenticator encryption. Authenticator secrets use AES-256-GCM bound to the user ID; recovery codes are random 128-bit values stored only as hashes. No external QR service is used. Unreadable pending setup can be restarted without enabling 2FA. Changing the key does not repair already-enrolled authenticators: keep the original key or use an unused recovery code and the current password to disable and re-enroll.
- Enrollment requires the current password and a working authenticator code. Before enabling, **Cancel authenticator setup** invalidates that setup key's enrollment nonce. A stale setup tab cannot cancel a replacement enrollment. Save the ten single-use recovery codes when shown: they cannot be retrieved later. Disabling 2FA or replacing recovery codes requires the current password plus a fresh authenticator code or unused recovery code. Account security warns when two or fewer recovery codes remain. Each change revokes other sessions for that account. Existing sessions are signed out once when upgrading to this session format; completed logins expire server-side after 30 days. Client magic links are unchanged. **Log out all devices** increments the account's session version and cancels pending sign-ins and enrollment, invalidating copied cookies as well as other devices. Logging out during an uncompleted sign-in only cancels that challenge.
- Password-only sign-in cannot access protected routes on an enrolled account. Login challenges and setup expire after 10 minutes. TOTP uses six digits, SHA-1 and a 30-second step with one adjacent step of clock tolerance. Accepted steps cannot be reused, including the enrollment code. Five failed codes lock that account's factor verification for the remainder of a 15-minute window, persisted in SQLite across login attempts and restarts. Verification and security changes also share an IP limit of 10 requests per 15 minutes.

What's *not* there yet (plan accordingly):

- Staff 2FA is **opt-in**, not an organization-wide enforcement policy. Losing both the authenticator and recovery codes has no web-admin bypass. Restore a known-good backup or perform a deliberate operator-controlled database repair after verifying the account holder. Do not send authenticator keys or recovery codes in support requests. If an enrolled account exists, startup requires `TOTP_ENCRYPTION_KEY`; a wrong key rejects TOTP codes rather than bypassing 2FA.
- **Without SMTP, client links are shown on screen**, so anyone who knows a client's email can open their bookings page. That's fine for trying the app out; configure SMTP before real clients use it. With SMTP on, links only ever go to the inbox.
- The rate limiter is **single-instance and in-memory**: counters are per-process and reset on restart. Fine for the one-container target; a multi-instance deployment needs a shared store (or limit at the proxy).
- **HTTPS is your reverse proxy's job**: run behind Caddy/Traefik/nginx.

</details>

<details>
<summary><strong>Backups</strong></summary>

Admin -> Settings -> **Download backup** (owner only; `staff` accounts get `403`) produces a consistent snapshot via SQLite `VACUUM INTO`. Or just copy `data/studio.db` while the app is stopped. It's one file; cron it anywhere.

Back up `TOTP_ENCRYPTION_KEY` and any externally configured `APP_SECRET` separately and securely. A database backup alone cannot decrypt enrolled authenticator secrets without the original encryption key. Restoring an old database can restore previously consumed codes and sessions, so treat restores as a security event and replace recovery codes afterwards.

</details>

<details>
<summary><strong>Development, current limitations &amp; roadmap</strong></summary>

### Development

```sh
npm install
npm test        # node:test + supertest, no network
npm run dev     # --watch mode
```

### Current limitations

- **1:1 appointment timezone:** Class schedules, class detail pages, embeds, `/confirm` previews, and class booking/waitlist emails render in each location's effective IANA timezone (falling back to `settings.timezone` when blank or invalid). 1:1 appointment displays still use the studio-wide `settings.timezone`.
- See **Security & optional staff 2FA** above for what is and isn't covered (opt-in staff 2FA; single-instance in-memory rate limiter; HTTPS via your reverse proxy).
- Membership renewal bookkeeping is driven by Stripe webhooks; cash memberships need manual renewal (mark paid each cycle).
- Monthly-credit memberships reset on a simple cycle from `cycle_started_on`; no proration.
- English UI only (currency is a setting, no hardcoded symbols).

### Roadmap

- Video / on-demand class library
- Full staff payroll deductions and automated payouts (per-instructor teaching pay reports are already built)
- Recurring cash membership invoicing + automated renewal reminders
- Native mobile apps
- Multi-language UI (i18n)

</details>

<br />

## License

Dual-licensed under GNU AGPL-3.0-or-later ([LICENSE](LICENSE)) and a Commercial License.

Copyright (c) 2026 Christo Bosch (Booyaka101).

Previously published MIT releases remain available under MIT. Changes on `main` and future releases are licensed under AGPL-3.0-or-later unless covered by a commercial license.

For commercial licensing inquiries, contact `cbosch101@gmail.com`.
