#!/usr/bin/env node
// Seed a demo studio: settings + owner login, instructors, class types,
// weekly schedule rules (materialized), pack products, membership plans,
// a few clients with passes/memberships and two demo bookings.
//
// Usage: npm run seed            (refuses to touch a non-empty database)
//        npm run seed -- --force (seed anyway)
//        DB_PATH=... npm run seed
import process from 'node:process';
import { openDb, setSetting, getSetting } from '../src/db/index.js';
import { createUser } from '../src/services/auth.js';
import { generateInstances } from '../src/services/schedule.js';
import { book } from '../src/services/booking.js';
import { buildDefaultSpots } from '../src/services/spots.js';
import { localDateStr, zonedToUtc } from '../src/lib/time.js';

const force = process.argv.includes('--force');
const db = openDb(process.argv.includes('--db') ? process.argv[process.argv.indexOf('--db') + 1] : undefined);

const hasData = getSetting(db, 'setup_complete', '0') === '1'
  || db.prepare('SELECT COUNT(*) c FROM clients').get().c > 0;
if (hasData && !force) {
  console.error('Database already has data - refusing to seed. Re-run with --force to seed anyway.');
  process.exit(1);
}

const OWNER_EMAIL = 'owner@example.com';
const OWNER_PASSWORD = 'studio-demo';

db.transaction(() => {
  // --- settings + owner ------------------------------------------------
  setSetting(db, 'studio_name', 'Harbour Movement Studio');
  setSetting(db, 'timezone', 'Asia/Hong_Kong');
  setSetting(db, 'currency', 'HKD');
  setSetting(db, 'cancellation_window_hours', '12');
  setSetting(db, 'late_cancel_policy', 'forfeit');
  setSetting(db, 'late_cancel_fee_cents', '10000');
  setSetting(db, 'no_show_fee_cents', '15000');
  setSetting(db, 'referral_reward_credits', '1');
  setSetting(db, 'brand_color', '#2d6a4f');
  setSetting(db, 'studio_tagline', 'Yoga, Reformer Pilates & Mobility');
  setSetting(db, 'studio_address', '88 Wyndham St, Central, Hong Kong');
  setSetting(db, 'studio_website', 'https://harbourmovement.example.com');
  setSetting(db, 'waiver_markdown', [
    '## Liability waiver',
    '',
    'I understand that participation in classes at **Harbour Movement Studio** involves physical activity',
    'and carries a risk of injury. I confirm that I am physically fit to participate, and I agree to',
    'inform the instructor of any injuries or conditions before class.',
    '',
    'I release the studio and its instructors from liability for injuries sustained during normal',
    'class activity, except where caused by negligence.',
  ].join('\n'));
  if (!db.prepare('SELECT id FROM users WHERE email = ?').get(OWNER_EMAIL)) {
    createUser(db, { email: OWNER_EMAIL, password: OWNER_PASSWORD, name: 'Demo Owner', role: 'owner' });
  }
  if (!db.prepare('SELECT id FROM users WHERE email = ?').get('mei@example.com')) {
    createUser(db, { email: 'mei@example.com', password: OWNER_PASSWORD, name: 'Mei Ling', role: 'instructor' });
  }
  setSetting(db, 'setup_complete', '1');

  // --- instructors ------------------------------------------------------
  const insInstructor = db.prepare(
    'INSERT INTO instructors (name, bio, pay_per_class_cents, pay_per_attendee_cents) VALUES (?, ?, ?, ?)'
  );
  const mei = insInstructor.run('Mei Ling', 'RYT-500 vinyasa and yin teacher, 8 years.', 45000, 3000).lastInsertRowid;
  const carlos = insInstructor.run('Carlos Reyes', 'Former gymnast; handstands and mobility.', 50000, 4000).lastInsertRowid;
  const priya = insInstructor.run('Priya Nair', 'Mat and reformer pilates, pre/post-natal certified.', 55000, 3500).lastInsertRowid;

  // --- locations --------------------------------------------------------
  const insLoc = db.prepare(
    'INSERT INTO locations (name, address, timezone, active) VALUES (?, ?, ?, 1)'
  );
  const centralLoc = insLoc.run('Central Flagship', '88 Wyndham St, Central, Hong Kong', 'Asia/Hong_Kong').lastInsertRowid;
  const wanChaiLoc = insLoc.run('Wan Chai Loft', '18 Ship St, Wan Chai, Hong Kong', 'Asia/Hong_Kong').lastInsertRowid;

  // --- spot layouts -----------------------------------------------------
  const reformerCells = buildDefaultSpots(2, 5, 'R').map((c, idx) => ({
    ...c,
    label: `R${idx + 1}`,
  }));
  const reformerLayoutId = db.prepare(
    'INSERT INTO spot_layouts (name, rows, cols, spots_json, location_id) VALUES (?, ?, ?, ?, ?)'
  ).run('Reformer Studio (2x5)', 2, 5, JSON.stringify(reformerCells), centralLoc).lastInsertRowid;

  // --- class types ------------------------------------------------------
  const insType = db.prepare(
    'INSERT INTO class_types (name, description, duration_min, capacity, drop_in_price_cents, credits_required, color, spot_layout_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const vinyasa = insType.run('Vinyasa Flow', 'Breath-led flowing yoga, all levels.', 60, 14, 18000, 1, '#4f7cac', null).lastInsertRowid;
  const pilates = insType.run('Mat Pilates', 'Core-focused mat work.', 55, 10, 20000, 1, '#a06cd5', null).lastInsertRowid;
  const reformer = insType.run('Reformer Pilates', 'Precision machine work with pick-your-carriage spot map.', 55, 10, 28000, 1, '#2d6a4f', reformerLayoutId).lastInsertRowid;
  const handstand = insType.run('Handstand Basics', 'Wall drills to freestanding holds.', 75, 8, 25000, 2, '#e07a5f', null).lastInsertRowid;
  const yin = insType.run('Yin & Restore', 'Slow deep stretch. Great for beginners.', 60, 16, 16000, 1, '#3d8168', null).lastInsertRowid;

  // --- weekly rules (studio-local times) --------------------------------
  const insRule = db.prepare(
    'INSERT INTO schedule_rules (class_type_id, instructor_id, weekday, start_time, location_id) VALUES (?, ?, ?, ?, ?)'
  );
  insRule.run(vinyasa, mei, 1, '07:15', centralLoc);    // Mon
  insRule.run(vinyasa, mei, 3, '07:15', centralLoc);    // Wed
  insRule.run(vinyasa, mei, 6, '10:00', centralLoc);    // Sat
  insRule.run(pilates, priya, 2, '18:30', wanChaiLoc);  // Tue
  insRule.run(pilates, priya, 4, '18:30', wanChaiLoc);  // Thu
  insRule.run(reformer, priya, 1, '18:00', centralLoc); // Mon
  insRule.run(reformer, priya, 3, '18:00', centralLoc); // Wed
  insRule.run(reformer, priya, 5, '12:30', centralLoc); // Fri
  insRule.run(handstand, carlos, 6, '14:00', centralLoc); // Sat
  insRule.run(yin, mei, 0, '17:00', wanChaiLoc);        // Sun
  insRule.run(yin, priya, 5, '19:30', wanChaiLoc);      // Fri

  // --- products & promos ------------------------------------------------
  const insPack = db.prepare('INSERT INTO pack_products (name, credits, price_cents, validity_days, intro_only) VALUES (?, ?, ?, ?, ?)');
  insPack.run('3-Class Intro Pack', 3, 39000, 30, 1);
  insPack.run('5 Class Pack', 5, 80000, 90, 0);
  insPack.run('10 Class Pack', 10, 150000, 180, 0);
  insPack.run('20 Class Pack', 20, 280000, 365, 0);
  const insPlan = db.prepare('INSERT INTO membership_plans (name, price_cents, unlimited, credits_per_month, intro_only) VALUES (?, ?, ?, ?, ?)');
  insPlan.run('Unlimited Monthly', 128000, 1, null, 0);
  insPlan.run('8 Classes / Month', 88000, 0, 8, 0);
  db.prepare(
    "INSERT INTO promo_codes (code, discount_type, discount_value, applies_to, max_uses) VALUES ('WELCOME15', 'percent', 15, 'all', 100)"
  ).run();

  // --- clients, passes, memberships, referrals, gift cards --------------
  const insClient = db.prepare(
    "INSERT INTO clients (name, email, phone, waiver_signed_at, source, tags, referral_code, referred_by_client_id, sms_reminders) VALUES (?, ?, ?, ?, 'manual', ?, ?, ?, ?)"
  );
  const now = new Date().toISOString();
  const alice = insClient.run('Alice Chan', 'alice.chan@example.com', '+852 9123 0001', now, 'VIP', 'REF-DEMO01', null, 1).lastInsertRowid;
  const ben = insClient.run('Ben Kwok', 'ben.kwok@example.com', '+852 9123 0002', now, '', null, alice, 0).lastInsertRowid;
  const carmen = insClient.run('Carmen Ho', 'carmen.ho@example.com', '+852 9123 0003', now, 'Evening', null, null, 0).lastInsertRowid;
  const dev = insClient.run('Dev Patel', 'dev.patel@example.com', '+852 9123 0004', null, 'Injury: left knee', null, null, 0).lastInsertRowid; // no waiver yet

  db.prepare(
    `INSERT INTO referrals (referrer_client_id, referred_client_id, reward_credits, status, rewarded_at)
     VALUES (?, ?, 1, 'rewarded', ?)`
  ).run(alice, ben, now);

  db.prepare(
    `INSERT INTO gift_cards (code, initial_cents, balance_cents, currency, purchaser_email, recipient_name, recipient_email, message, status)
     VALUES ('GC-DEMO-2026-YOGA', 50000, 50000, 'HKD', 'ben.kwok@example.com', 'Alice Chan', 'alice.chan@example.com', 'Enjoy a few classes on me!', 'active')`
  ).run();

  // --- workshops & special events ---------------------------------------
  const futureIso = (days, hourUtc, min = 0) => {
    const d = new Date(Date.now() + days * 86400000);
    d.setUTCHours(hourUtc, min, 0, 0);
    return d.toISOString().slice(0, 19) + 'Z';
  };
  const insWorkshop = db.prepare(
    `INSERT INTO workshops (title, description, instructor_id, location_id, starts_at, ends_at, sessions_notes, capacity, price_cents, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
  );
  const wsHandstand = insWorkshop.run(
    'Handstand Intensive',
    'Three-hour deep dive into wrist prep, chest-to-wall alignment, and safe bailouts.',
    carlos,
    centralLoc,
    futureIso(10, 6, 0),
    futureIso(10, 9, 0),
    'Bring grip socks if preferred. Open to confident beginners and intermediates.',
    12,
    68000,
  ).lastInsertRowid;
  const wsSound = insWorkshop.run(
    'Sunday Sound Bath',
    'Guided restorative breathwork followed by live crystal singing bowls.',
    mei,
    wanChaiLoc,
    futureIso(14, 11, 0),
    futureIso(14, 12, 30),
    'Mats, bolsters, and eye pillows provided.',
    18,
    38000,
  ).lastInsertRowid;
  const insWsReg = db.prepare(
    `INSERT INTO workshop_registrations (workshop_id, client_id, status, payment_status, amount_cents)
     VALUES (?, ?, 'registered', ?, ?)`
  );
  insWsReg.run(wsHandstand, alice, 'paid', 68000);
  insWsReg.run(wsHandstand, carmen, 'paid', 68000);
  insWsReg.run(wsSound, ben, 'pending', 38000);

  const in6months = new Date(Date.now() + 182 * 86400000).toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO passes (client_id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source)
     VALUES (?, '10 Class Pack', 10, 7, ?, 150000, 'manual')`
  ).run(alice, in6months);
  db.prepare(
    `INSERT INTO passes (client_id, name, credits_total, credits_remaining, expires_on, price_paid_cents, source)
     VALUES (?, '5 Class Pack', 5, 1, ?, 80000, 'manual')`
  ).run(ben, in6months);
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO memberships (client_id, plan_name, status, started_on, unlimited, cycle_started_on)
     VALUES (?, 'Unlimited Monthly', 'active', ?, 1, ?)`
  ).run(carmen, today, today);
  db.prepare(
    `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status)
     VALUES (?, 150000, 'HKD', 'cash', '10 Class Pack', 'pack', 'paid')`
  ).run(alice);
  db.prepare(
    `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status)
     VALUES (?, 80000, 'HKD', 'fps', '5 Class Pack', 'pack', 'paid')`
  ).run(ben);
  db.prepare(
    `INSERT INTO payments (client_id, amount_cents, currency, method, reference, what, status)
     VALUES (?, 128000, 'HKD', 'cash', 'Unlimited Monthly', 'membership', 'paid')`
  ).run(carmen);

  // --- historical attended classes for payout & retention reports --------
  const insPastInst = db.prepare(
    "INSERT INTO class_instances (class_type_id, instructor_id, starts_at, duration_min, capacity, status, spot_layout_id, location_id) VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?)"
  );
  const insAttended = db.prepare(
    "INSERT INTO bookings (class_instance_id, client_id, status, paid_with, spot_label, created_at) VALUES (?, ?, 'attended', 'pack', ?, ?)"
  );
  const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 19) + 'Z';
  // Current-month past classes (last 24h / clamped to current month) for instructor payout report
  const tz = 'Asia/Hong_Kong';
  const nowDate = new Date();
  const [ly, lm] = localDateStr(tz, nowDate).split('-').map(Number);
  const localMonthStartMs = zonedToUtc(tz, ly, lm, 1, 0, 0).getTime();
  const utcMonthStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1, 0, 0, 0);
  const startOfMonthMs = Math.max(
    localMonthStartMs,
    utcMonthStartMs <= nowDate.getTime() ? utcMonthStartMs : localMonthStartMs,
  );
  const yesterdayMs = Math.min(
    nowDate.getTime() - 1000,
    Math.max(startOfMonthMs, nowDate.getTime() - 26 * 3600000),
  );
  const yesterdayIso = new Date(yesterdayMs).toISOString().slice(0, 19) + 'Z';
  const pastVinyasa = insPastInst.run(vinyasa, mei, yesterdayIso, 60, 14, null, centralLoc).lastInsertRowid;
  insAttended.run(pastVinyasa, alice, null, yesterdayIso);
  insAttended.run(pastVinyasa, carmen, null, yesterdayIso);

  const pastReformer = insPastInst.run(reformer, priya, yesterdayIso, 55, 10, reformerLayoutId, centralLoc).lastInsertRowid;
  insAttended.run(pastReformer, alice, 'R1', yesterdayIso);
  insAttended.run(pastReformer, ben, 'R2', yesterdayIso);

  // Older attended classes (>21 days ago) for Dev Patel -> Retention Watch at-risk regular
  const older1 = daysAgo(35);
  const older2 = daysAgo(28);
  const oldInst1 = insPastInst.run(vinyasa, mei, older1, 60, 14, null, wanChaiLoc).lastInsertRowid;
  const oldInst2 = insPastInst.run(pilates, priya, older2, 55, 10, null, wanChaiLoc).lastInsertRowid;
  insAttended.run(oldInst1, dev, null, older1);
  insAttended.run(oldInst2, dev, null, older2);

  // --- Wave 3: 1:1 appointments & instructor availability ---------------
  const insApptType = db.prepare(
    'INSERT INTO appointment_types (name, description, duration_min, price_cents, buffer_min, color, active) VALUES (?, ?, ?, ?, ?, ?, 1)'
  );
  const privReformer = insApptType.run(
    'Private Reformer 1:1',
    'Personalized 60-minute reformer assessment and tailored programming.',
    60,
    95000,
    15,
    '#2d6a4f',
  ).lastInsertRowid;
  insApptType.run(
    'Sports Mobility Assessment',
    '45-minute joint mobility screen and recovery plan.',
    45,
    65000,
    15,
    '#e07a5f',
  );
  const insAvail = db.prepare(
    'INSERT INTO instructor_availability (instructor_id, location_id, weekday, start_time, end_time, active) VALUES (?, ?, ?, ?, ?, 1)'
  );
  // Priya Mon/Wed/Fri mornings at Central Flagship; Carlos Tue/Thu afternoons at Wan Chai Loft
  insAvail.run(priya, centralLoc, 1, '09:00', '12:00');
  insAvail.run(priya, centralLoc, 3, '09:00', '12:00');
  insAvail.run(priya, centralLoc, 5, '09:00', '12:00');
  insAvail.run(carlos, wanChaiLoc, 2, '14:00', '17:00');
  insAvail.run(carlos, wanChaiLoc, 4, '14:00', '17:00');
  const apptStart = futureIso(3, 2, 0);
  const apptEnd = futureIso(3, 3, 0);
  db.prepare(
    `INSERT INTO appointments (appointment_type_id, instructor_id, location_id, client_id, starts_at, ends_at, status, payment_status, amount_cents, notes)
     VALUES (?, ?, ?, ?, ?, ?, 'booked', 'paid', 95000, 'Focus on shoulder stability')`
  ).run(privReformer, priya, centralLoc, alice, apptStart, apptEnd);

  // --- Wave 3: retail POS products & historical sales -------------------
  const insRetail = db.prepare(
    'INSERT INTO retail_products (sku, name, category, price_cents, stock_qty, low_stock_threshold, active) VALUES (?, ?, ?, ?, ?, ?, 1)'
  );
  const prodSocks = insRetail.run('GRIP-SOCKS-M', 'Grip Socks (M)', 'Apparel', 14000, 12, 3).lastInsertRowid;
  const prodMat = insRetail.run('CORK-MAT', 'Cork Yoga Mat', 'Equipment', 58000, 6, 3).lastInsertRowid;
  insRetail.run('STUDIO-TOTE', 'Canvas Studio Tote', 'Bags', 22000, 2, 3); // low stock alert!
  const prodWater = insRetail.run('ELECTRO-500', 'Electrolyte Water 500ml', 'Drinks', 3500, 24, 5).lastInsertRowid;
  insRetail.run('BAND-SET', 'Resistance Band Set', 'Equipment', 19000, 8, 3);

  const insSale = db.prepare(
    "INSERT INTO retail_sales (client_id, total_cents, currency, method, staff_email, notes, status, created_at) VALUES (?, ?, 'HKD', ?, 'owner@example.com', ?, 'paid', ?)"
  );
  const insSaleItem = db.prepare(
    'INSERT INTO retail_sale_items (sale_id, product_id, product_name, qty, unit_price_cents, line_total_cents) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const sale1Time = daysAgo(2);
  const sale1 = insSale.run(alice, 72000, 'card', 'Starter bundle', sale1Time).lastInsertRowid;
  insSaleItem.run(sale1, prodSocks, 'Grip Socks (M)', 1, 14000, 14000);
  insSaleItem.run(sale1, prodMat, 'Cork Yoga Mat', 1, 58000, 58000);

  const sale2Time = daysAgo(1);
  const sale2 = insSale.run(ben, 7000, 'cash', 'Post-class hydration', sale2Time).lastInsertRowid;
  insSaleItem.run(sale2, prodWater, 'Electrolyte Water 500ml', 2, 3500, 7000);

  // --- Wave 3: broadcast campaigns & client intake safety profiles ------
  db.prepare(
    `INSERT INTO campaigns (subject, body_markdown, sms_text, channel, segment, segment_value, recipient_count, sent_count, status, created_by, sent_at)
     VALUES ('December Studio Newsletter', 'Hi {{first_name}}, winter workshops and 1:1 reformer spots are now open at **{{studio_name}}**.', '', 'email', 'all', '', 4, 4, 'sent', 'owner@example.com', ?)`
  ).run(daysAgo(4));

  const insIntake = db.prepare(
    `INSERT INTO client_intake (client_id, emergency_contact_name, emergency_contact_phone, injuries_notes, experience_level, goals, prenatal_postnatal)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );
  insIntake.run(alice, 'David Chan', '+852 9888 1234', '', 'intermediate', 'Build core stability and handstand balance', 0);
  insIntake.run(carmen, 'Marcus Ho', '+852 9777 5678', '', 'intermediate', 'Maintain pelvic floor strength through second trimester', 1);
  insIntake.run(dev, '', '', 'Left knee meniscus recovery - avoid deep weighted flexion', 'beginner', 'Gentle mobility and low-impact flow', 0);
})();

// Materialize the schedule, then drop two demo bookings on the nearest classes.
const created = generateInstances(db);
const meiUser = db.prepare('SELECT id FROM users WHERE email = ?').get('mei@example.com');
const meiId = db.prepare("SELECT id FROM instructors WHERE name = 'Mei Ling'").get().id;
const meiUpcomingList = db.prepare(
  "SELECT id FROM class_instances WHERE instructor_id = ? AND status = 'scheduled' AND starts_at > ? ORDER BY starts_at"
).all(meiId, new Date().toISOString());
if (meiUser) {
  const insAssign = db.prepare(
    'INSERT OR IGNORE INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)'
  );
  for (const row of meiUpcomingList) insAssign.run(meiUser.id, row.id);
}
const meiUpcoming = meiUpcomingList[0];
if (meiUpcoming) {
  db.prepare(
    "INSERT INTO sub_requests (class_instance_id, requested_by_instructor_id, note, status) VALUES (?, ?, 'Out of town for teacher training', 'open')"
  ).run(meiUpcoming.id, meiId);
}
const upcoming = db.prepare(
  "SELECT id, spot_layout_id FROM class_instances WHERE status = 'scheduled' AND starts_at > ? ORDER BY starts_at LIMIT 3"
).all(new Date().toISOString());
const aliceId = db.prepare('SELECT id FROM clients WHERE email = ?').get('alice.chan@example.com').id;
const carmenId = db.prepare('SELECT id FROM clients WHERE email = ?').get('carmen.ho@example.com').id;
let bookings = 0;
for (const inst of upcoming) {
  try {
    book(db, aliceId, inst.id, inst.spot_layout_id ? { spotLabel: 'R1' } : {}); bookings++;
    book(db, carmenId, inst.id, inst.spot_layout_id ? { spotLabel: 'R3' } : {}); bookings++;
  } catch { /* capacity or duplicate: fine for a seed */ }
}

console.log(`Seeded demo studio "Harbour Movement Studio":
  2 locations (Central Flagship, Wan Chai Loft), 3 instructors (with pay rates)
  1 spot layout (Reformer 2x5), 5 class types, 11 weekly rules -> ${created} class instances
  2 workshops (Handstand Intensive, Sunday Sound Bath), 1 active gift card (GC-DEMO-2026-YOGA)
  2 appointment types (1 booked 1:1 session), 5 retail POS SKUs (1 low stock, 2 sales)
  1 sent broadcast campaign, 1 open sub request, 3 client health intake profiles
  4 pack products (incl. Intro Pack), 2 membership plans, 1 promo code (WELCOME15)
  4 clients (with tags, referral REF-DEMO01, 2 passes, 1 unlimited membership), ${bookings} upcoming bookings

Admin login: ${OWNER_EMAIL} / ${OWNER_PASSWORD}
Instructor login: mei@example.com / ${OWNER_PASSWORD}
Start the app: npm start -> http://localhost:3000`);
db.close();
