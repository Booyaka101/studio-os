import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import {
  listSubRequests,
  claimSub,
  cancelSubRequest,
  OperationsError,
} from '../services/operations.js';

export default function adminSubsRoutes(services) {
  const { db } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  r.get('/', (req, res) => {
    const openRequests = listSubRequests(db, { status: 'open', limit: 100 });
    const history = listSubRequests(db, { status: ['claimed', 'cancelled'], limit: 50 });
    const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 ORDER BY name').all();
    res.render('admin/subs', {
      title: 'Substitute Requests',
      openRequests,
      history,
      instructors,
    });
  });

  r.post('/:id/assign', (req, res) => {
    const instructorId = Number(req.body.instructor_id);
    if (!Number.isInteger(instructorId) || instructorId <= 0) {
      req.session.flash = 'Please select an instructor to assign.';
      return res.redirect('/admin/subs');
    }
    try {
      claimSub(db, {
        subRequestId: Number(req.params.id),
        claimedByInstructorId: instructorId,
        actorEmail: who(req),
      });
      req.session.flash = 'Sub assigned and class instructor updated.';
    } catch (err) {
      if (!(err instanceof OperationsError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/admin/subs');
  });

  r.post('/:id/cancel', (req, res) => {
    try {
      cancelSubRequest(db, {
        subRequestId: Number(req.params.id),
        actorEmail: who(req),
      });
      req.session.flash = 'Sub request cancelled.';
    } catch (err) {
      if (!(err instanceof OperationsError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/admin/subs');
  });

  return r;
}
