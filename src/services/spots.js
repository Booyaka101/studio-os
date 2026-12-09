// Visual spot-map layout helpers (Reformer, Bike, Mat, etc.).

/**
 * Build a default row-major grid of active spots.
 * Rows and cols are 1-based so they map directly to CSS grid placement.
 */
export function buildDefaultSpots(rows, cols, prefix = 'Spot') {
  const rCount = Math.max(1, Math.min(20, Math.floor(Number(rows) || 1)));
  const cCount = Math.max(1, Math.min(20, Math.floor(Number(cols) || 1)));
  const cleanPrefix = String(prefix ?? 'Spot').trim() || 'Spot';
  const cells = [];
  let num = 1;
  for (let row = 1; row <= rCount; row++) {
    for (let col = 1; col <= cCount; col++) {
      cells.push({ row, col, label: `${cleanPrefix} ${num}`, active: true });
      num++;
    }
  }
  return cells;
}

/**
 * Normalize a spot_layouts row's spots_json into a complete row-major cell list
 * [{ row, col, label, active }].
 */
export function parseSpots(layout) {
  if (!layout) return [];
  const rows = Math.floor(Number(layout.rows) || 0);
  const cols = Math.floor(Number(layout.cols) || 0);
  if (rows < 1 || rows > 20 || cols < 1 || cols > 20) return [];

  let raw = [];
  if (Array.isArray(layout.spots_json)) {
    raw = layout.spots_json;
  } else if (typeof layout.spots_json === 'string' && layout.spots_json.trim()) {
    try {
      const parsed = JSON.parse(layout.spots_json);
      if (Array.isArray(parsed)) raw = parsed;
    } catch {
      raw = [];
    }
  }

  // Tolerate 0-based coordinates if any external caller stored them.
  const zeroBased = raw.some((c) => c && (Number(c.row) === 0 || Number(c.col) === 0));
  const offset = zeroBased ? 1 : 0;
  const byPos = new Map();
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue;
    const r = Math.floor(Number(c.row)) + offset;
    const col = Math.floor(Number(c.col)) + offset;
    if (r >= 1 && r <= rows && col >= 1 && col <= cols) {
      byPos.set(`${r}:${col}`, c);
    }
  }

  const cells = [];
  let idx = 1;
  for (let row = 1; row <= rows; row++) {
    for (let col = 1; col <= cols; col++) {
      const found = byPos.get(`${row}:${col}`);
      const active = found ? Boolean(found.active) : true;
      const rawLabel = found && found.label !== undefined && found.label !== null
        ? String(found.label).trim()
        : '';
      const label = active ? (rawLabel || `Spot ${idx}`) : rawLabel;
      cells.push({ row, col, label, active });
      idx++;
    }
  }
  return cells;
}

/**
 * Return the spot map for a class instance, or null if the class has no spot layout.
 * @returns {{ layout: object, cells: Array, availableLabels: string[] } | null}
 */
export function getInstanceSpotMap(db, instanceId) {
  const inst = db.prepare(
    'SELECT id, spot_layout_id FROM class_instances WHERE id = ?'
  ).get(instanceId);
  if (!inst || !inst.spot_layout_id) return null;

  const layout = db.prepare('SELECT * FROM spot_layouts WHERE id = ?').get(inst.spot_layout_id);
  if (!layout) return null;

  const takenRows = db.prepare(
    `SELECT id, spot_label FROM bookings
     WHERE class_instance_id = ? AND status IN ('booked','attended','no_show') AND spot_label IS NOT NULL`
  ).all(instanceId);
  const takenMap = new Map(takenRows.map((r) => [r.spot_label, r.id]));

  const cells = parseSpots(layout).map((cell) => {
    const bookingId = cell.active ? takenMap.get(cell.label) : undefined;
    const taken = Boolean(bookingId);
    return bookingId ? { ...cell, taken, bookingId } : { ...cell, taken };
  });
  const availableLabels = cells.filter((c) => c.active && !c.taken).map((c) => c.label);
  return { layout, cells, availableLabels };
}

/**
 * Return the first active, untaken spot label in row-major order, or null.
 */
export function firstAvailableSpot(db, instanceId) {
  const map = getInstanceSpotMap(db, instanceId);
  if (!map) return null;
  return map.availableLabels[0] ?? null;
}
