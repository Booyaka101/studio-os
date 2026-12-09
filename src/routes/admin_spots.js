import { Router } from 'express';
import { requireAdmin } from '../services/auth.js';
import { audit } from '../db/index.js';
import { buildDefaultSpots, parseSpots } from '../services/spots.js';
import { listLocations, getLocation } from '../services/locations.js';

export default function adminSpotsRoutes(services) {
  const { db } = services;
  const r = Router();
  r.use(requireAdmin);

  const who = (req) => (req.session.userId
    ? (db.prepare('SELECT email FROM users WHERE id = ?').get(req.session.userId) || {}).email || 'staff'
    : 'staff');

  const parseLocationId = (raw) => {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return { ok: true, locationId: null };
    }
    const lid = Number(raw);
    if (!Number.isInteger(lid) || !getLocation(db, lid)) {
      return { ok: false, locationId: null };
    }
    return { ok: true, locationId: lid };
  };

  r.get('/', (req, res) => {
    const rows = db.prepare(
      `SELECT sl.*, l.name AS location_name
       FROM spot_layouts sl
       LEFT JOIN locations l ON l.id = sl.location_id
       ORDER BY sl.active DESC, sl.name, sl.id`
    ).all();
    const layouts = rows.map((l) => {
      const cells = parseSpots(l);
      return {
        ...l,
        cells,
        activeCount: cells.filter((c) => c.active).length,
      };
    });
    const locations = listLocations(db);
    res.render('admin/spots', { title: 'Spot layouts', layouts, locations });
  });

  r.post('/', (req, res) => {
    const b = req.body;
    const name = String(b.name || '').trim();
    const rows = Number(b.rows);
    const cols = Number(b.cols);
    const prefix = String(b.prefix || 'Spot').trim() || 'Spot';

    if (!name) {
      req.session.flash = 'Layout name is required.';
      return res.redirect('/admin/spots');
    }
    if (!Number.isInteger(rows) || rows < 1 || rows > 20 || !Number.isInteger(cols) || cols < 1 || cols > 20) {
      req.session.flash = 'Rows and columns must be whole numbers between 1 and 20.';
      return res.redirect('/admin/spots');
    }
    const loc = parseLocationId(b.location_id);
    if (!loc.ok) {
      req.session.flash = 'Selected location not found.';
      return res.redirect('/admin/spots');
    }

    const cells = buildDefaultSpots(rows, cols, prefix);
    const info = db.prepare(
      'INSERT INTO spot_layouts (name, rows, cols, spots_json, location_id) VALUES (?, ?, ?, ?, ?)'
    ).run(name, rows, cols, JSON.stringify(cells), loc.locationId);
    audit(db, who(req), 'spot_layout_create', `spot_layout:${info.lastInsertRowid} ${name}`);
    req.session.flash = `Spot layout "${name}" created.`;
    res.redirect('/admin/spots');
  });

  r.post('/:id', (req, res) => {
    const existing = db.prepare('SELECT * FROM spot_layouts WHERE id = ?').get(req.params.id);
    if (!existing) {
      return res.status(404).render('error', { title: 'Not found', message: 'Spot layout not found.' });
    }

    const b = req.body;
    if (b.action === 'toggle') {
      db.prepare('UPDATE spot_layouts SET active = 1 - active WHERE id = ?').run(existing.id);
      audit(db, who(req), 'spot_layout_toggle', `spot_layout:${existing.id}`);
      req.session.flash = existing.active ? 'Spot layout deactivated.' : 'Spot layout reactivated.';
      return res.redirect('/admin/spots');
    }

    const name = String(b.name || '').trim();
    const rows = Number(b.rows);
    const cols = Number(b.cols);
    const prefix = String(b.prefix || 'Spot').trim() || 'Spot';

    if (!name) {
      req.session.flash = 'Layout name is required.';
      return res.redirect('/admin/spots');
    }
    if (!Number.isInteger(rows) || rows < 1 || rows > 20 || !Number.isInteger(cols) || cols < 1 || cols > 20) {
      req.session.flash = 'Rows and columns must be whole numbers between 1 and 20.';
      return res.redirect('/admin/spots');
    }
    const loc = parseLocationId(b.location_id);
    if (!loc.ok) {
      req.session.flash = 'Selected location not found.';
      return res.redirect('/admin/spots');
    }

    let cells;
    if (b.action === 'regenerate') {
      cells = buildDefaultSpots(rows, cols, prefix);
    } else if (typeof b.spots_json === 'string' && b.spots_json.trim()) {
      cells = parseSpots({ rows, cols, spots_json: b.spots_json });
    } else {
      const existingByPos = new Map(
        parseSpots(existing).map((c) => [`${c.row}:${c.col}`, c])
      );
      cells = [];
      let idx = 1;
      for (let row = 1; row <= rows; row++) {
        for (let col = 1; col <= cols; col++) {
          const labelKey = `label_${row}_${col}`;
          const activeKey = `active_${row}_${col}`;
          if (Object.prototype.hasOwnProperty.call(b, labelKey)) {
            const active = b[activeKey] === '1' || b[activeKey] === 'on';
            const label = String(b[labelKey] || '').trim();
            cells.push({ row, col, label, active });
          } else if (existingByPos.has(`${row}:${col}`)) {
            cells.push(existingByPos.get(`${row}:${col}`));
          } else {
            cells.push({ row, col, label: `${prefix} ${idx}`, active: true });
          }
          idx++;
        }
      }
    }

    const seen = new Set();
    for (const cell of cells) {
      if (!cell.active) continue;
      if (!cell.label) {
        req.session.flash = 'Every active spot must have a label.';
        return res.redirect('/admin/spots');
      }
      if (seen.has(cell.label)) {
        req.session.flash = `Duplicate active spot label "${cell.label}". Labels must be unique.`;
        return res.redirect('/admin/spots');
      }
      seen.add(cell.label);
    }

    db.prepare(
      'UPDATE spot_layouts SET name = ?, rows = ?, cols = ?, spots_json = ?, location_id = ? WHERE id = ?'
    ).run(name, rows, cols, JSON.stringify(cells), loc.locationId, existing.id);
    audit(db, who(req), 'spot_layout_update', `spot_layout:${existing.id}`);
    req.session.flash = b.action === 'regenerate' ? 'Spot grid reset with prefix.' : 'Spot layout updated.';
    res.redirect('/admin/spots');
  });

  return r;
}
