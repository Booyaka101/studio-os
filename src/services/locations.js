// Multi-location / multi-studio management helpers.

export class LocationError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function validateTimezone(raw) {
  const tz = String(raw ?? '').trim();
  if (!tz) return '';
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return tz;
  } catch {
    throw new LocationError('invalid_timezone', 'Invalid timezone.');
  }
}

function normalizeLocationInput({ name, address, timezone }, existing = null) {
  const cleanName = name !== undefined
    ? String(name ?? '').trim().slice(0, 120)
    : (existing ? existing.name : '');
  if (!cleanName) {
    throw new LocationError('invalid_name', 'Location name is required.');
  }
  const cleanAddress = address !== undefined
    ? String(address ?? '').trim().slice(0, 300)
    : (existing ? existing.address : '');
  const cleanTz = timezone !== undefined
    ? validateTimezone(timezone)
    : (existing ? existing.timezone : '');
  return { name: cleanName, address: cleanAddress, timezone: cleanTz };
}

/** List locations ordered by active status and name. */
export function listLocations(db, { activeOnly = false } = {}) {
  const where = activeOnly ? 'WHERE active = 1' : '';
  return db.prepare(
    `SELECT * FROM locations ${where} ORDER BY active DESC, name, id`
  ).all();
}

/** Fetch a single location by id, or null if not found. */
export function getLocation(db, id) {
  const numId = Number(id);
  if (!Number.isInteger(numId) || numId <= 0) return null;
  return db.prepare('SELECT * FROM locations WHERE id = ?').get(numId) || null;
}

/** Create a new studio location. */
export function createLocation(db, { name, address = '', timezone = '', active = 1 } = {}) {
  const clean = normalizeLocationInput({ name, address, timezone });
  const activeFlag = active ? 1 : 0;
  const info = db.prepare(
    'INSERT INTO locations (name, address, timezone, active) VALUES (?, ?, ?, ?)'
  ).run(clean.name, clean.address, clean.timezone, activeFlag);
  return getLocation(db, info.lastInsertRowid);
}

/** Update an existing location. Returns updated row, or null if not found. */
export function updateLocation(db, id, { name, address, timezone, active } = {}) {
  const existing = getLocation(db, id);
  if (!existing) return null;
  const clean = normalizeLocationInput({ name, address, timezone }, existing);
  const activeFlag = active !== undefined ? (active ? 1 : 0) : existing.active;
  db.prepare(
    'UPDATE locations SET name = ?, address = ?, timezone = ?, active = ? WHERE id = ?'
  ).run(clean.name, clean.address, clean.timezone, activeFlag, existing.id);
  return getLocation(db, existing.id);
}

/** Toggle active status on a location. Returns updated row, or null if not found. */
export function toggleLocation(db, id) {
  const existing = getLocation(db, id);
  if (!existing) return null;
  db.prepare('UPDATE locations SET active = 1 - active WHERE id = ?').run(existing.id);
  return getLocation(db, existing.id);
}
