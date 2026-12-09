import { Router } from 'express';
import { upcomingInstances } from '../services/schedule.js';

export default function embedRoutes(services) {
  const { db } = services;
  const r = Router();

  // Allow embedding on any studio website via iframe.
  r.use((req, res, next) => {
    res.setHeader('Content-Security-Policy', 'frame-ancestors *');
    res.removeHeader('X-Frame-Options');
    next();
  });

  r.get('/schedule', (req, res) => {
    const classTypeId = Number(req.query.type) || null;
    const instructorId = Number(req.query.instructor) || null;
    const instances = upcomingInstances(db, { days: 14, classTypeId, instructorId });
    const types = db.prepare('SELECT * FROM class_types WHERE active = 1 ORDER BY name').all();
    const instructors = db.prepare('SELECT * FROM instructors WHERE active = 1 ORDER BY name').all();
    res.render('public/embed_schedule', {
      title: 'Schedule',
      instances,
      types,
      instructors,
      filterType: classTypeId,
      filterInstructor: instructorId,
      baseUrl: services.baseUrl(req),
    });
  });

  r.get('/buy', (req, res) => {
    const packs = db.prepare('SELECT * FROM pack_products WHERE active = 1 ORDER BY price_cents').all();
    const plans = db.prepare('SELECT * FROM membership_plans WHERE active = 1 ORDER BY price_cents').all();
    res.render('public/embed_buy', {
      title: 'Passes & Memberships',
      packs,
      plans,
      baseUrl: services.baseUrl(req),
    });
  });

  return r;
}
