import { Router } from 'express';
import { requireInstructor } from '../services/auth.js';
import { getSetting, audit } from '../db/index.js';
import { markAttendance, BookingError } from '../services/booking.js';
import { parseTags } from '../services/growth.js';
import {
  requestSub,
  listSubRequests,
  claimSub,
  cancelSubRequest,
  getIntakeAlertsForClients,
  resolveInstructorForUser,
  OperationsError,
} from '../services/operations.js';
import { localDateStr, zonedToUtc, resolveNow } from '../lib/time.js';

export default function instructorRoutes(services) {
  const { db } = services;
  const r = Router();
  r.use(requireInstructor);

  const isAssigned = (userId, classId, instructorId = null) => {
    if (db.prepare(
      'SELECT 1 FROM instructor_class_assignments WHERE instructor_id = ? AND class_id = ?'
    ).get(userId, classId)) {
      return true;
    }
    if (!instructorId) return false;
    return !!db.prepare(
      'SELECT 1 FROM class_instances WHERE id = ? AND instructor_id = ?'
    ).get(classId, instructorId);
  };

  // From studio-local midnight today, so a class stays visible for check-in
  // while it is running, not just before it starts.
  const todayStartUtc = () => {
    const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
    const [y, m, d] = localDateStr(tz, resolveNow(services.now)).split('-').map(Number);
    return zonedToUtc(tz, y, m, d, 0, 0).toISOString();
  };

  // ---------------------------------------------------------------- schedule
  r.get('/schedule', (req, res) => {
    const myInstructor = resolveInstructorForUser(db, res.locals.user);
    const nowDate = resolveNow(services.now);
    const nowIso = nowDate.toISOString();
    const nowMs = nowDate.getTime();

    const params = [req.session.userId, todayStartUtc()];
    let ownerFilter = 'ica.instructor_id IS NOT NULL';
    if (myInstructor) {
      ownerFilter = '(ica.instructor_id IS NOT NULL OR ci.instructor_id = ?)';
      params.push(myInstructor.id);
    }

    const classes = db.prepare(
      `SELECT ci.*, ct.name AS class_name, ct.color, l.name AS location_name,
              (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
                 AND b.status IN ('booked','attended','no_show')) AS booked_count
       FROM class_instances ci
       JOIN class_types ct ON ct.id = ci.class_type_id
       LEFT JOIN locations l ON l.id = ci.location_id
       LEFT JOIN instructor_class_assignments ica
         ON ica.class_id = ci.id AND ica.instructor_id = ?
       WHERE ci.starts_at >= ? AND ${ownerFilter}
       ORDER BY ci.starts_at`
    ).all(...params);

    const openSubs = listSubRequests(db, { status: 'open', limit: 100 });
    const myClassIds = new Set(classes.map((c) => c.id));
    const myOpenSubByInstance = new Map();
    const peerOpenSubs = [];

    for (const sr of openSubs) {
      if (myClassIds.has(sr.class_instance_id) || (myInstructor && sr.requested_by_instructor_id === myInstructor.id)) {
        myOpenSubByInstance.set(sr.class_instance_id, sr);
      } else if (sr.instance_status === 'scheduled' && Date.parse(sr.starts_at) > nowMs) {
        peerOpenSubs.push(sr);
      }
    }

    res.render('instructor/schedule', {
      title: 'My schedule',
      classes,
      myOpenSubByInstance,
      peerOpenSubs,
      nowIso,
    });
  });

  // ----------------------------------------------------------- sub board
  r.post('/classes/:id/sub', (req, res) => {
    const classId = Number(req.params.id);
    const myInstructor = resolveInstructorForUser(db, res.locals.user, { createIfMissing: true });
    if (!isAssigned(req.session.userId, classId, myInstructor.id)) {
      return res.status(403).render('error', {
        title: 'Forbidden', message: 'You are not assigned to this class.',
      });
    }
    try {
      db.transaction(() => {
        const inst = db.prepare('SELECT id, instructor_id FROM class_instances WHERE id = ?').get(classId);
        if (inst && inst.instructor_id == null) {
          db.prepare('UPDATE class_instances SET instructor_id = ? WHERE id = ?').run(myInstructor.id, classId);
        }
        requestSub(db, {
          classInstanceId: classId,
          instructorId: myInstructor.id,
          note: req.body.note,
          now: resolveNow(services.now),
        });
      })();
      audit(db, res.locals.user.email, 'sub_requested', `instance:${classId}`);
      req.session.flash = 'Sub request posted.';
    } catch (err) {
      if (!(err instanceof OperationsError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/instructor/schedule');
  });

  r.post('/subs/:id/cancel', (req, res) => {
    const myInstructor = resolveInstructorForUser(db, res.locals.user);
    if (!myInstructor) {
      req.session.flash = 'No instructor profile linked to your account.';
      return res.redirect('/instructor/schedule');
    }
    try {
      cancelSubRequest(db, {
        subRequestId: Number(req.params.id),
        actorEmail: res.locals.user.email,
        requestedByInstructorId: myInstructor.id,
      });
      req.session.flash = 'Sub request cancelled.';
    } catch (err) {
      if (!(err instanceof OperationsError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/instructor/schedule');
  });

  r.post('/subs/:id/claim', (req, res) => {
    const myInstructor = resolveInstructorForUser(db, res.locals.user, { createIfMissing: true });
    try {
      const existing = db.prepare('SELECT * FROM sub_requests WHERE id = ?').get(Number(req.params.id));
      if (existing && existing.requested_by_instructor_id === myInstructor.id) {
        throw new OperationsError('self_claim', 'You cannot claim your own sub request.');
      }
      const claimed = claimSub(db, {
        subRequestId: Number(req.params.id),
        claimedByInstructorId: myInstructor.id,
        actorEmail: res.locals.user.email,
      });
      db.prepare(
        'INSERT OR IGNORE INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)'
      ).run(req.session.userId, claimed.class_instance_id);
      req.session.flash = 'Class claimed and added to your schedule.';
    } catch (err) {
      if (!(err instanceof OperationsError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/instructor/schedule');
  });

  // ------------------------------------------------------------------ roster
  r.get('/classes/:id/roster', (req, res) => {
    const myInstructor = resolveInstructorForUser(db, res.locals.user);
    if (!isAssigned(req.session.userId, Number(req.params.id), myInstructor ? myInstructor.id : null)) {
      return res.status(403).render('error', {
        title: 'Forbidden', message: 'You are not assigned to this class.',
      });
    }
    const inst = db.prepare(
      `SELECT ci.*, ct.name AS class_name FROM class_instances ci
       JOIN class_types ct ON ct.id = ci.class_type_id WHERE ci.id = ?`
    ).get(req.params.id);
    if (!inst) return res.status(404).render('error', { title: 'Not found', message: 'Class not found.' });
    const roster = db.prepare(
      `SELECT b.*, c.name AS client_name, c.tags FROM bookings b JOIN clients c ON c.id = b.client_id
       WHERE b.class_instance_id = ? AND b.status IN ('booked','attended','no_show','cancelled')
       ORDER BY b.status = 'cancelled', b.created_at`
    ).all(inst.id);
    const intakeAlerts = getIntakeAlertsForClients(db, roster.map((b) => b.client_id));
    res.render('instructor/roster', {
      title: `Roster - ${inst.class_name}`, inst, roster, parseTags, intakeAlerts,
    });
  });

  // ----------------------------------------------------------------- check-in
  r.post('/classes/:id/checkin/:booking_id', (req, res) => {
    const classId = Number(req.params.id);
    const myInstructor = resolveInstructorForUser(db, res.locals.user);
    if (!isAssigned(req.session.userId, classId, myInstructor ? myInstructor.id : null)) {
      return res.status(403).render('error', {
        title: 'Forbidden', message: 'You are not assigned to this class.',
      });
    }
    const booking = db.prepare('SELECT * FROM bookings WHERE id = ?').get(req.params.booking_id);
    if (!booking || booking.class_instance_id !== classId) {
      return res.status(404).render('error', { title: 'Not found', message: 'Booking not found in this class.' });
    }
    try {
      markAttendance(db, booking.id, 'attended');
      audit(db, res.locals.user.email, 'booking_attended', `booking:${booking.id}`);
    } catch (err) {
      if (!(err instanceof BookingError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect(`/instructor/classes/${classId}/roster`);
  });

  return r;
}
