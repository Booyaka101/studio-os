import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import { getSetting, audit } from '../db/index.js';
import { markAttendance, BookingError } from '../services/booking.js';
import { parseTags } from '../services/growth.js';
import { getIntakeAlertsForClients } from '../services/operations.js';
import { localDateStr, zonedToUtc, addDays, resolveNow } from '../lib/time.js';

export default function adminKioskRoutes(services) {
  const { db } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  r.get('/', (req, res) => {
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const nowDate = resolveNow(services.now);
    const today = localDateStr(tz, nowDate);
    const [y, m, d] = today.split('-').map(Number);
    const nextDay = addDays(today, 1);
    const [ny, nm, nd] = nextDay.split('-').map(Number);
    const dayStart = zonedToUtc(tz, y, m, d, 0, 0).toISOString();
    const dayEnd = zonedToUtc(tz, ny, nm, nd, 0, 0).toISOString();

    const todayClasses = db.prepare(
      `SELECT ci.*, ct.name AS class_name, ct.color, i.name AS instructor_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
                 AND b.status IN ('booked','attended','no_show')) AS booked_count,
              (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
                 AND b.status = 'attended') AS attended_count
       FROM class_instances ci
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       WHERE ci.starts_at >= ? AND ci.starts_at < ? AND ci.status = 'scheduled'
       ORDER BY ci.starts_at`
    ).all(dayStart, dayEnd);

    res.render('admin/kiosk', {
      title: 'Check-In Kiosk',
      adminNav: false,
      inst: null,
      todayClasses,
      roster: [],
      parseTags,
      intakeAlerts: {},
    });
  });

  r.get('/:id', (req, res) => {
    const inst = db.prepare(
      `SELECT ci.*, ct.name AS class_name, ct.color, i.name AS instructor_name
       FROM class_instances ci
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN instructors i ON i.id = ci.instructor_id
       WHERE ci.id = ?`
    ).get(req.params.id);
    if (!inst) {
      return res.status(404).render('error', { title: 'Not found', message: 'Class not found.' });
    }

    const roster = db.prepare(
      `SELECT b.*, c.name AS client_name, c.tags
       FROM bookings b
       JOIN clients c ON c.id = b.client_id
       WHERE b.class_instance_id = ? AND b.status IN ('booked','attended','no_show')
       ORDER BY c.name COLLATE NOCASE, b.created_at`
    ).all(inst.id);
    const intakeAlerts = getIntakeAlertsForClients(db, roster.map((b) => b.client_id));

    res.render('admin/kiosk', {
      title: `Kiosk - ${inst.class_name}`,
      adminNav: false,
      inst,
      todayClasses: [],
      roster,
      parseTags,
      intakeAlerts,
    });
  });

  r.post('/:id/checkin/:bookingId', (req, res) => {
    const instanceId = Number(req.params.id);
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.bookingId);
    if (!booking || booking.class_instance_id !== instanceId) {
      return res.status(404).render('error', { title: 'Not found', message: 'Booking not found in this class.' });
    }

    const nextStatus = booking.status === 'attended' ? 'booked' : 'attended';
    try {
      markAttendance(db, booking.id, nextStatus);
      audit(db, who(req), 'kiosk_checkin', `booking:${booking.id} ${nextStatus}`);
    } catch (err) {
      if (!(err instanceof BookingError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect(`/admin/kiosk/${instanceId}`);
  });

  return r;
}
