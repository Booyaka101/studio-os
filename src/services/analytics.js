import { getSetting } from '../db/index.js';
import { localDateStr, zonedToUtc, resolveNow } from '../lib/time.js';

function isoFloor(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function emptyPayoutTotals() {
  return {
    classes_taught: 0,
    attended_count: 0,
    booked_count: 0,
    no_show_count: 0,
    base_pay_cents: 0,
    attendee_pay_cents: 0,
    total_pay_cents: 0,
  };
}

/**
 * Compute per-instructor teaching counts and payout totals for a studio-local YYYY-MM month.
 */
export function instructorPayoutReport(db, { month, tz, nowIso } = {}) {
  const timezone = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const nowDate = resolveNow(nowIso);
  const nowMs = nowDate.getTime();
  const targetMonth = (typeof month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(month))
    ? month
    : localDateStr(timezone, nowDate).slice(0, 7);

  const [year, mon] = targetMonth.split('-').map(Number);
  const monthStartMs = zonedToUtc(timezone, year, mon, 1, 0, 0).getTime();
  const nextYear = mon === 12 ? year + 1 : year;
  const nextMon = mon === 12 ? 1 : mon + 1;
  const nextMonthStartMs = zonedToUtc(timezone, nextYear, nextMon, 1, 0, 0).getTime();

  const totals = emptyPayoutTotals();
  if (monthStartMs > nowMs) {
    return { month: targetMonth, rows: [], totals };
  }

  // Pad SQL text bounds by 2s so .000Z vs Z lexical ordering never drops boundary rows,
  // then enforce exact millisecond and local-month checks in JS.
  const effectiveEndMs = Math.min(nowMs, nextMonthStartMs);
  const sqlMin = isoFloor(monthStartMs - 2000);
  const sqlMax = isoFloor(effectiveEndMs + 2000);

  const instances = db.prepare(
    `SELECT ci.id, ci.instructor_id, ci.starts_at,
            i.name AS instructor_name, i.pay_per_class_cents, i.pay_per_attendee_cents,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id AND b.status = 'attended') AS attended_count,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id AND b.status = 'booked') AS booked_count,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id AND b.status = 'no_show') AS no_show_count
     FROM class_instances ci
     JOIN instructors i ON i.id = ci.instructor_id
     WHERE ci.status = 'scheduled'
       AND ci.starts_at >= ?
       AND ci.starts_at <= ?`
  ).all(sqlMin, sqlMax);

  const byInstructor = new Map();
  for (const inst of instances) {
    const startMs = Date.parse(inst.starts_at);
    if (!Number.isFinite(startMs) || startMs > nowMs) continue;
    if (localDateStr(timezone, inst.starts_at).slice(0, 7) !== targetMonth) continue;

    let entry = byInstructor.get(inst.instructor_id);
    if (!entry) {
      entry = {
        instructor_id: inst.instructor_id,
        instructor_name: inst.instructor_name,
        pay_per_class_cents: inst.pay_per_class_cents || 0,
        pay_per_attendee_cents: inst.pay_per_attendee_cents || 0,
        classes_taught: 0,
        attended_count: 0,
        booked_count: 0,
        no_show_count: 0,
        base_pay_cents: 0,
        attendee_pay_cents: 0,
        total_pay_cents: 0,
      };
      byInstructor.set(inst.instructor_id, entry);
    }
    entry.classes_taught += 1;
    entry.attended_count += inst.attended_count;
    entry.booked_count += inst.booked_count;
    entry.no_show_count += inst.no_show_count;
  }

  const rows = [];
  for (const entry of byInstructor.values()) {
    entry.base_pay_cents = entry.classes_taught * entry.pay_per_class_cents;
    entry.attendee_pay_cents = entry.attended_count * entry.pay_per_attendee_cents;
    entry.total_pay_cents = entry.base_pay_cents + entry.attendee_pay_cents;

    totals.classes_taught += entry.classes_taught;
    totals.attended_count += entry.attended_count;
    totals.booked_count += entry.booked_count;
    totals.no_show_count += entry.no_show_count;
    totals.base_pay_cents += entry.base_pay_cents;
    totals.attendee_pay_cents += entry.attendee_pay_cents;
    totals.total_pay_cents += entry.total_pay_cents;
    rows.push(entry);
  }

  rows.sort((a, b) => (
    b.total_pay_cents - a.total_pay_cents
    || b.classes_taught - a.classes_taught
    || a.instructor_name.localeCompare(b.instructor_name)
  ));

  return { month: targetMonth, rows, totals };
}

/**
 * Find regular clients (>= 2 attended classes in lookbackDays) with no upcoming
 * booked/waitlisted class and last attendance older than inactiveDays.
 */
export function atRiskClients(db, { tz, nowIso, inactiveDays = 21, lookbackDays = 90, limit = 20 } = {}) {
  // Accept tz for signature consistency; retention windows are measured in elapsed UTC days.
  void tz;
  const nowDate = resolveNow(nowIso);
  const nowMs = nowDate.getTime();
  const lookbackCutoffMs = nowMs - lookbackDays * 86400000;
  const inactiveCutoffMs = nowMs - inactiveDays * 86400000;

  const sqlLookbackMin = isoFloor(lookbackCutoffMs - 2000);
  const sqlNowMin = isoFloor(nowMs - 2000);
  const sqlNowMax = isoFloor(nowMs + 2000);

  const attendedRows = db.prepare(
    `SELECT c.id, c.name, c.email, c.phone, ci.starts_at
     FROM bookings b
     JOIN clients c ON c.id = b.client_id
     JOIN class_instances ci ON ci.id = b.class_instance_id
     WHERE b.status = 'attended'
       AND ci.status = 'scheduled'
       AND ci.starts_at >= ?
       AND ci.starts_at <= ?
     ORDER BY c.id, ci.starts_at DESC`
  ).all(sqlLookbackMin, sqlNowMax);

  const upcomingClientIds = new Set(
    db.prepare(
      `SELECT b.client_id, ci.starts_at
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       WHERE b.status IN ('booked', 'waitlist')
         AND ci.status = 'scheduled'
         AND ci.starts_at >= ?`
    ).all(sqlNowMin)
      .filter((r) => Date.parse(r.starts_at) >= nowMs)
      .map((r) => r.client_id)
  );

  const grouped = new Map();
  for (const row of attendedRows) {
    const startMs = Date.parse(row.starts_at);
    if (!Number.isFinite(startMs) || startMs < lookbackCutoffMs || startMs > nowMs) continue;

    let entry = grouped.get(row.id);
    if (!entry) {
      entry = {
        id: row.id,
        client_id: row.id,
        name: row.name,
        client_name: row.name,
        email: row.email,
        phone: row.phone,
        attended_count: 0,
        lastMs: -Infinity,
        last_attended_at: null,
      };
      grouped.set(row.id, entry);
    }
    entry.attended_count += 1;
    if (startMs > entry.lastMs) {
      entry.lastMs = startMs;
      entry.last_attended_at = row.starts_at;
    }
  }

  const out = [];
  for (const entry of grouped.values()) {
    if (entry.attended_count < 2) continue;
    if (upcomingClientIds.has(entry.id)) continue;
    if (!(entry.lastMs < inactiveCutoffMs)) continue;
    out.push({
      id: entry.id,
      client_id: entry.client_id,
      name: entry.name,
      client_name: entry.client_name,
      email: entry.email,
      phone: entry.phone,
      attended_count: entry.attended_count,
      last_attended_at: entry.last_attended_at,
    });
  }

  out.sort((a, b) => Date.parse(b.last_attended_at) - Date.parse(a.last_attended_at) || a.id - b.id);
  return out.slice(0, limit);
}

/**
 * Find non-expired active passes with 1..maxCredits remaining.
 */
export function lowCreditPasses(db, { tz, nowIso, maxCredits = 1, limit = 20 } = {}) {
  const timezone = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const nowDate = resolveNow(nowIso);
  const today = localDateStr(timezone, nowDate);

  return db.prepare(
    `SELECT p.*, c.name AS client_name, c.email AS client_email
     FROM passes p
     JOIN clients c ON c.id = p.client_id
     WHERE p.credits_remaining BETWEEN 1 AND ?
       AND (p.expires_on IS NULL OR p.expires_on >= ?)
     ORDER BY p.credits_remaining ASC, (p.expires_on IS NULL) ASC, p.expires_on ASC, p.id ASC
     LIMIT ?`
  ).all(maxCredits, today, limit);
}

/**
 * Safely check whether a SQLite table exists (e.g. optional Wave 3 modules).
 */
export function tableExists(db, table) {
  if (!table || typeof table !== 'string') return false;
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)
  );
}

function columnExists(db, table, column) {
  if (!tableExists(db, table)) return false;
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function parseTsMs(ts) {
  if (!ts) return NaN;
  const s = String(ts).trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)
    ? `${s.replace(' ', 'T')}Z`
    : s;
  return Date.parse(normalized);
}

function addDaysStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function formatDayLabel(dateStr) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${dateStr}T12:00:00Z`));
}

function collectPaidRevenueRows(db, {
  sqlMin = null,
  sqlMax = null,
  includeFees = false,
  includeGiftCards = false,
} = {}) {
  const rows = [];
  const hasRange = sqlMin !== null && sqlMax !== null;

  const pushQuery = (stream, sql, params = []) => {
    for (const r of db.prepare(sql).all(...params)) {
      rows.push({ stream, ts: r.ts, amountCents: r.amount_cents || 0 });
    }
  };

  const hasGiftApplied = columnExists(db, 'retail_sales', 'gift_card_applied_cents');
  const retailNetExpr = includeGiftCards && hasGiftApplied
    ? 'MAX(0, total_cents - COALESCE(gift_card_applied_cents, 0))'
    : 'total_cents';

  if (hasRange) {
    pushQuery(
      'classes',
      `SELECT created_at AS ts, amount_cents FROM payments
       WHERE status = 'paid' AND created_at >= ? AND created_at <= ?`,
      [sqlMin, sqlMax]
    );
    pushQuery(
      'workshops',
      `SELECT created_at AS ts, amount_cents FROM workshop_registrations
       WHERE payment_status = 'paid' AND created_at >= ? AND created_at <= ?`,
      [sqlMin, sqlMax]
    );
    if (tableExists(db, 'appointments')) {
      pushQuery(
        'appointments',
        `SELECT created_at AS ts, amount_cents FROM appointments
         WHERE payment_status = 'paid' AND created_at >= ? AND created_at <= ?`,
        [sqlMin, sqlMax]
      );
    }
    if (tableExists(db, 'retail_sales')) {
      pushQuery(
        'retail',
        `SELECT created_at AS ts, ${retailNetExpr} AS amount_cents FROM retail_sales
         WHERE status = 'paid' AND created_at >= ? AND created_at <= ?`,
        [sqlMin, sqlMax]
      );
    }
    if (includeFees) {
      pushQuery(
        'fees',
        `SELECT COALESCE(resolved_at, created_at) AS ts, amount_cents FROM fee_charges
         WHERE status = 'paid' AND COALESCE(resolved_at, created_at) >= ? AND COALESCE(resolved_at, created_at) <= ?`,
        [sqlMin, sqlMax]
      );
    }
  } else {
    pushQuery('classes', "SELECT created_at AS ts, amount_cents FROM payments WHERE status = 'paid'");
    pushQuery(
      'workshops',
      "SELECT created_at AS ts, amount_cents FROM workshop_registrations WHERE payment_status = 'paid'"
    );
    if (tableExists(db, 'appointments')) {
      pushQuery(
        'appointments',
        "SELECT created_at AS ts, amount_cents FROM appointments WHERE payment_status = 'paid'"
      );
    }
    if (tableExists(db, 'retail_sales')) {
      pushQuery(
        'retail',
        `SELECT created_at AS ts, ${retailNetExpr} AS amount_cents FROM retail_sales WHERE status = 'paid'`
      );
    }
    if (includeGiftCards) {
      pushQuery(
        'giftCards',
        "SELECT created_at AS ts, initial_cents AS amount_cents FROM gift_cards WHERE status IN ('active', 'redeemed')"
      );
    }
    if (includeFees) {
      pushQuery(
        'fees',
        "SELECT COALESCE(resolved_at, created_at) AS ts, amount_cents FROM fee_charges WHERE status = 'paid'"
      );
    }
  }

  return rows;
}

/**
 * Compute executive KPIs for the studio command center.
 * Gracefully handles optional Wave 3 tables (appointments, retail_sales, retail_products, sub_requests).
 */
export function studioKpis(db, { nowIso, tz } = {}) {
  const timezone = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const nowDate = resolveNow(nowIso);
  const nowMs = nowDate.getTime();
  const todayLocal = localDateStr(timezone, nowDate);
  const [ty, tm, td] = todayLocal.split('-').map(Number);

  const weekStartMs = nowMs - 7 * 86400000;
  const prevWeekStartMs = nowMs - 14 * 86400000;
  const monthStartMs = zonedToUtc(timezone, ty, tm, 1, 0, 0).getTime();
  const earliestMs = Math.min(prevWeekStartMs, monthStartMs);

  const paidRows = collectPaidRevenueRows(db, {
    sqlMin: isoFloor(earliestMs - 2000),
    sqlMax: isoFloor(nowMs + 2000),
    includeFees: true,
  });

  let weekRevenueCents = 0;
  let prevWeekRevenueCents = 0;
  let monthRevenueCents = 0;

  for (const r of paidRows) {
    const ms = parseTsMs(r.ts);
    if (!Number.isFinite(ms) || ms > nowMs) continue;
    if (ms >= weekStartMs) weekRevenueCents += r.amountCents;
    else if (ms >= prevWeekStartMs) prevWeekRevenueCents += r.amountCents;
    if (ms >= monthStartMs) monthRevenueCents += r.amountCents;
  }

  let weekDeltaPct = 0;
  if (prevWeekRevenueCents > 0) {
    weekDeltaPct = Math.round(((weekRevenueCents - prevWeekRevenueCents) / prevWeekRevenueCents) * 100);
  } else if (weekRevenueCents > 0) {
    weekDeltaPct = 100;
  }

  const dayStartMs = zonedToUtc(timezone, ty, tm, td, 0, 0).getTime();
  const nextDayLocal = addDaysStr(todayLocal, 1);
  const [ny, nm, nd] = nextDayLocal.split('-').map(Number);
  const dayEndMs = zonedToUtc(timezone, ny, nm, nd, 0, 0).getTime();

  const todayInstances = db.prepare(
    `SELECT ci.id, ci.starts_at, ci.capacity,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
               AND b.status IN ('booked', 'attended', 'no_show')) AS booked_count
     FROM class_instances ci
     WHERE ci.status = 'scheduled' AND ci.starts_at >= ? AND ci.starts_at <= ?`
  ).all(isoFloor(dayStartMs - 2000), isoFloor(dayEndMs + 2000));

  let todayBookedCount = 0;
  let todayCapacityTotal = 0;
  for (const inst of todayInstances) {
    const startMs = parseTsMs(inst.starts_at);
    if (!Number.isFinite(startMs) || startMs < dayStartMs || startMs >= dayEndMs) continue;
    todayBookedCount += inst.booked_count || 0;
    todayCapacityTotal += inst.capacity || 0;
  }
  const todayOccupancyPct = todayCapacityTotal > 0
    ? Math.round((todayBookedCount / todayCapacityTotal) * 100)
    : 0;

  const activeMembersCount = db.prepare(
    "SELECT COUNT(DISTINCT client_id) AS c FROM memberships WHERE status = 'active'"
  ).get().c;
  const activePassesCount = db.prepare(
    `SELECT COUNT(*) AS c FROM passes
     WHERE credits_remaining > 0 AND (expires_on IS NULL OR expires_on >= ?)`
  ).get(todayLocal).c;

  const pendingPaymentsCount = db.prepare(
    "SELECT COUNT(*) AS c FROM payments WHERE status = 'pending'"
  ).get().c;
  const pendingFeesCount = db.prepare(
    "SELECT COUNT(*) AS c FROM fee_charges WHERE status = 'pending'"
  ).get().c;
  const openSubsCount = tableExists(db, 'sub_requests')
    ? db.prepare("SELECT COUNT(*) AS c FROM sub_requests WHERE status = 'open'").get().c
    : 0;
  const lowStockCount = tableExists(db, 'retail_products')
    ? db.prepare('SELECT COUNT(*) AS c FROM retail_products WHERE active = 1 AND stock_qty <= low_stock_threshold').get().c
    : 0;

  const pendingActionsCount = pendingPaymentsCount + pendingFeesCount + openSubsCount + lowStockCount;

  return {
    weekRevenueCents,
    prevWeekRevenueCents,
    weekDeltaPct,
    monthRevenueCents,
    todayBookedCount,
    todayCapacityTotal,
    todayOccupancyPct,
    activeMembersCount,
    activePassesCount,
    pendingActionsCount,
    lowStockCount,
  };
}

/**
 * Compute daily paid revenue buckets over the past `days` studio-local days.
 */
export function revenueTrendDaily(db, { days = 14, nowIso, tz } = {}) {
  const timezone = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const safeDays = Math.max(1, Math.min(90, Math.floor(Number(days) || 14)));
  const nowDate = resolveNow(nowIso);
  const todayLocal = localDateStr(timezone, nowDate);
  const startDay = addDaysStr(todayLocal, -(safeDays - 1));

  const buckets = [];
  const byDay = new Map();
  for (let i = 0; i < safeDays; i++) {
    const day = addDaysStr(startDay, i);
    const entry = { day, label: formatDayLabel(day), amountCents: 0 };
    buckets.push(entry);
    byDay.set(day, entry);
  }

  const [sy, sm, sd] = startDay.split('-').map(Number);
  const nextDayLocal = addDaysStr(todayLocal, 1);
  const [ny, nm, nd] = nextDayLocal.split('-').map(Number);
  const startMs = zonedToUtc(timezone, sy, sm, sd, 0, 0).getTime();
  const endMs = zonedToUtc(timezone, ny, nm, nd, 0, 0).getTime();

  const rows = collectPaidRevenueRows(db, {
    sqlMin: isoFloor(startMs - 2000),
    sqlMax: isoFloor(endMs + 2000),
    includeFees: false,
  });

  for (const r of rows) {
    const ms = parseTsMs(r.ts);
    if (!Number.isFinite(ms)) continue;
    const localDay = localDateStr(timezone, new Date(ms));
    const bucket = byDay.get(localDay);
    if (bucket) bucket.amountCents += r.amountCents;
  }

  return buckets;
}

/**
 * Aggregate monthly revenue across all studio streams (newest months first, up to `months`).
 */
export function consolidatedRevenueBreakdown(db, { months = 6, tz, nowIso } = {}) {
  const timezone = tz || getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const limitMonths = Math.max(1, Math.min(36, Math.floor(Number(months) || 6)));
  const maxMonth = nowIso ? localDateStr(timezone, resolveNow(nowIso)).slice(0, 7) : null;

  const rows = collectPaidRevenueRows(db, {
    includeFees: true,
    includeGiftCards: true,
  });

  const byMonth = new Map();
  for (const r of rows) {
    const ms = parseTsMs(r.ts);
    if (!Number.isFinite(ms)) continue;
    const month = localDateStr(timezone, new Date(ms)).slice(0, 7);
    if (maxMonth && month > maxMonth) continue;

    let entry = byMonth.get(month);
    if (!entry) {
      entry = {
        month,
        classesCents: 0,
        workshopsCents: 0,
        appointmentsCents: 0,
        retailCents: 0,
        giftCardsCents: 0,
        feesCents: 0,
        totalCents: 0,
      };
      byMonth.set(month, entry);
    }

    if (r.stream === 'classes') entry.classesCents += r.amountCents;
    else if (r.stream === 'workshops') entry.workshopsCents += r.amountCents;
    else if (r.stream === 'appointments') entry.appointmentsCents += r.amountCents;
    else if (r.stream === 'retail') entry.retailCents += r.amountCents;
    else if (r.stream === 'giftCards') entry.giftCardsCents += r.amountCents;
    else if (r.stream === 'fees') entry.feesCents += r.amountCents;

    entry.totalCents += r.amountCents;
  }

  return [...byMonth.values()]
    .sort((a, b) => b.month.localeCompare(a.month))
    .slice(0, limitMonths);
}

/**
 * Compute fill rate per class type across scheduled instances within +/- `days`.
 */
export function classUtilizationReport(db, { days = 30, nowIso } = {}) {
  const safeDays = Math.max(1, Math.min(365, Math.floor(Number(days) || 30)));
  const nowMs = resolveNow(nowIso).getTime();
  const minMs = nowMs - safeDays * 86400000;
  const maxMs = nowMs + safeDays * 86400000;

  const instances = db.prepare(
    `SELECT ci.id, ci.class_type_id, ci.starts_at, ci.capacity, ct.name AS class_name,
            (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
               AND b.status IN ('booked', 'attended')) AS booked_count
     FROM class_instances ci
     JOIN class_types ct ON ct.id = ci.class_type_id
     WHERE ci.status = 'scheduled' AND ci.starts_at >= ? AND ci.starts_at <= ?`
  ).all(isoFloor(minMs - 2000), isoFloor(maxMs + 2000));

  const byType = new Map();
  for (const inst of instances) {
    const startMs = parseTsMs(inst.starts_at);
    if (!Number.isFinite(startMs) || startMs < minMs || startMs > maxMs) continue;

    let entry = byType.get(inst.class_type_id);
    if (!entry) {
      entry = {
        classTypeId: inst.class_type_id,
        className: inst.class_name,
        classesCount: 0,
        bookedCount: 0,
        capacityTotal: 0,
        pct: 0,
      };
      byType.set(inst.class_type_id, entry);
    }
    entry.classesCount += 1;
    entry.bookedCount += inst.booked_count || 0;
    entry.capacityTotal += inst.capacity || 0;
  }

  const out = [];
  for (const entry of byType.values()) {
    entry.pct = entry.capacityTotal > 0
      ? Math.round((entry.bookedCount / entry.capacityTotal) * 100)
      : 0;
    out.push(entry);
  }

  return out.sort((a, b) => (
    b.pct - a.pct
    || b.capacityTotal - a.capacityTotal
    || a.className.localeCompare(b.className)
  ));
}

/**
 * Build a reverse-chronological Client 360 timeline and lifetime attendance/spend summary.
 */
export function clientTimeline(db, clientId, { limit = 40 } = {}) {
  const id = Number(clientId);
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 40)));
  if (!Number.isInteger(id) || id <= 0) {
    return { events: [], totalAttended: 0, lifetimeSpendCents: 0, firstVisitAt: null };
  }

  const events = [];
  let totalAttended = 0;
  let lifetimeSpendCents = 0;
  let firstVisitMs = Infinity;
  let firstVisitAt = null;

  const bookings = db.prepare(
    `SELECT b.id, b.class_instance_id, b.status, b.paid_with, ci.starts_at, ct.name AS class_name
     FROM bookings b
     JOIN class_instances ci ON ci.id = b.class_instance_id
     JOIN class_types ct ON ct.id = ci.class_type_id
     WHERE b.client_id = ?`
  ).all(id);

  for (const b of bookings) {
    if (b.status === 'attended') {
      totalAttended += 1;
      const ms = parseTsMs(b.starts_at);
      if (Number.isFinite(ms) && ms < firstVisitMs) {
        firstVisitMs = ms;
        firstVisitAt = b.starts_at;
      }
    }
    events.push({
      kind: 'booking',
      at: b.starts_at,
      title: b.class_name,
      detail: `${b.status} (${String(b.paid_with || '').replace(/_/g, ' ')})`,
      status: b.status,
      amountCents: null,
      href: `/admin/instances/${b.class_instance_id}`,
    });
  }

  const payments = db.prepare(
    'SELECT id, amount_cents, method, reference, what, status, created_at FROM payments WHERE client_id = ?'
  ).all(id);
  for (const p of payments) {
    if (p.status === 'paid') lifetimeSpendCents += p.amount_cents || 0;
    events.push({
      kind: 'payment',
      at: p.created_at,
      title: `Payment (${String(p.what || '').replace(/_/g, ' ')})`,
      detail: `${p.method}${p.reference ? ` - ${p.reference}` : ''} (${p.status})`,
      status: p.status,
      amountCents: p.amount_cents,
      href: null,
    });
  }

  const workshops = db.prepare(
    `SELECT wr.workshop_id, wr.status, wr.payment_status, wr.amount_cents, wr.created_at, w.title
     FROM workshop_registrations wr
     JOIN workshops w ON w.id = wr.workshop_id
     WHERE wr.client_id = ?`
  ).all(id);
  for (const w of workshops) {
    if (w.payment_status === 'paid') {
      lifetimeSpendCents += w.amount_cents || 0;
    }
    events.push({
      kind: 'workshop',
      at: w.created_at,
      title: w.title,
      detail: `${w.status} (${w.payment_status})`,
      status: w.status,
      amountCents: w.amount_cents > 0 ? w.amount_cents : null,
      href: `/admin/workshops/${w.workshop_id}`,
    });
  }

  if (tableExists(db, 'appointments')) {
    const appts = db.prepare(
      `SELECT a.starts_at, a.status, a.payment_status, a.amount_cents,
              at.name AS type_name, i.name AS instructor_name
       FROM appointments a
       LEFT JOIN appointment_types at ON at.id = a.appointment_type_id
       LEFT JOIN instructors i ON i.id = a.instructor_id
       WHERE a.client_id = ?`
    ).all(id);
    for (const a of appts) {
      if (a.payment_status === 'paid') {
        lifetimeSpendCents += a.amount_cents || 0;
      }
      events.push({
        kind: 'appointment',
        at: a.starts_at,
        title: a.type_name || '1:1 Session',
        detail: `${a.status}${a.instructor_name ? ` with ${a.instructor_name}` : ''} (${a.payment_status})`,
        status: a.status,
        amountCents: a.amount_cents > 0 ? a.amount_cents : null,
        href: '/admin/appointments',
      });
    }
  }

  if (tableExists(db, 'retail_sales')) {
    const sales = db.prepare(
      'SELECT id, total_cents, method, status, created_at FROM retail_sales WHERE client_id = ?'
    ).all(id);
    for (const s of sales) {
      if (s.status === 'paid') lifetimeSpendCents += s.total_cents || 0;
      events.push({
        kind: 'retail',
        at: s.created_at,
        title: `Retail POS #${s.id}`,
        detail: `${s.method} (${s.status})`,
        status: s.status,
        amountCents: s.total_cents,
        href: `/admin/pos/sales/${s.id}`,
      });
    }
  }

  const fees = db.prepare(
    `SELECT f.kind, f.amount_cents, f.status, f.method, f.created_at, f.resolved_at, ct.name AS class_name
     FROM fee_charges f
     LEFT JOIN bookings b ON b.id = f.booking_id
     LEFT JOIN class_instances ci ON ci.id = b.class_instance_id
     LEFT JOIN class_types ct ON ct.id = ci.class_type_id
     WHERE f.client_id = ?`
  ).all(id);
  for (const f of fees) {
    if (f.status === 'paid') lifetimeSpendCents += f.amount_cents || 0;
    events.push({
      kind: 'fee',
      at: f.resolved_at || f.created_at,
      title: f.kind === 'no_show' ? 'No-show fee' : 'Late-cancel fee',
      detail: `${f.class_name ? `${f.class_name} - ` : ''}${f.status}${f.method ? ` (${f.method})` : ''}`,
      status: f.status,
      amountCents: f.amount_cents,
      href: null,
    });
  }

  const referrals = db.prepare(
    `SELECT r.referrer_client_id, r.referred_client_id, r.reward_credits, r.status, r.created_at, r.rewarded_at,
            c1.name AS referrer_name, c2.name AS referred_name
     FROM referrals r
     LEFT JOIN clients c1 ON c1.id = r.referrer_client_id
     LEFT JOIN clients c2 ON c2.id = r.referred_client_id
     WHERE r.referrer_client_id = ? OR r.referred_client_id = ?`
  ).all(id, id);
  for (const r of referrals) {
    const isReferrer = r.referrer_client_id === id;
    events.push({
      kind: 'referral',
      at: r.rewarded_at || r.created_at,
      title: isReferrer ? `Referred ${r.referred_name || 'client'}` : `Referred by ${r.referrer_name || 'client'}`,
      detail: isReferrer
        ? `${r.status} (+${r.reward_credits} credit${r.reward_credits === 1 ? '' : 's'})`
        : r.status,
      status: r.status,
      amountCents: null,
      href: isReferrer
        ? (r.referred_client_id ? `/admin/clients/${r.referred_client_id}` : null)
        : (r.referrer_client_id ? `/admin/clients/${r.referrer_client_id}` : null),
    });
  }

  events.sort((a, b) => {
    const diff = parseTsMs(b.at) - parseTsMs(a.at);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    return String(b.at || '').localeCompare(String(a.at || ''));
  });

  return {
    events: events.slice(0, safeLimit),
    totalAttended,
    lifetimeSpendCents,
    firstVisitAt,
  };
}
