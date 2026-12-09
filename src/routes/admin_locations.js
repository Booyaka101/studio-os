import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import { audit } from '../db/index.js';
import {
  listLocations,
  createLocation,
  updateLocation,
  toggleLocation,
  LocationError,
} from '../services/locations.js';

export default function adminLocationsRoutes({ db }) {
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  r.get('/', (req, res) => {
    const locations = listLocations(db);
    res.render('admin/locations', { title: 'Locations', locations });
  });

  r.post('/', (req, res) => {
    try {
      const loc = createLocation(db, {
        name: req.body.name,
        address: req.body.address,
        timezone: req.body.timezone,
      });
      audit(db, who(req), 'location_create', `location:${loc.id} ${loc.name}`);
      req.session.flash = `Location "${loc.name}" created.`;
    } catch (err) {
      if (!(err instanceof LocationError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/admin/locations');
  });

  r.post('/:id', (req, res) => {
    const id = Number(req.params.id);
    try {
      if (req.body.action === 'toggle') {
        const updated = toggleLocation(db, id);
        if (!updated) {
          req.session.flash = 'Location not found.';
          return res.redirect('/admin/locations');
        }
        audit(db, who(req), 'location_toggle', `location:${updated.id}`);
        req.session.flash = updated.active
          ? `Location "${updated.name}" reactivated.`
          : `Location "${updated.name}" deactivated.`;
        return res.redirect('/admin/locations');
      }

      const updated = updateLocation(db, id, {
        name: req.body.name,
        address: req.body.address,
        timezone: req.body.timezone,
      });
      if (!updated) {
        req.session.flash = 'Location not found.';
        return res.redirect('/admin/locations');
      }
      audit(db, who(req), 'location_update', `location:${updated.id}`);
      req.session.flash = `Location "${updated.name}" updated.`;
    } catch (err) {
      if (!(err instanceof LocationError)) throw err;
      req.session.flash = err.message;
    }
    res.redirect('/admin/locations');
  });

  return r;
}
