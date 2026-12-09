// Instructor substitute request board and digital client intake / safety profiles.
import { audit } from '../db/index.js';

export class OperationsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function nowIsoUtc(now = new Date()) {
  const ms = now instanceof Date
    ? now.getTime()
    : (typeof now === 'number' ? now : Date.parse(now || new Date().toISOString()));
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function toPosInt(val) {
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const SUB_SELECT = `
  SELECT sr.*,
         ci.starts_at, ci.duration_min, ci.capacity, ci.status AS instance_status,
         ci.instructor_id AS current_instructor_id,
         ct.name AS class_name, ct.color,
         l.name AS location_name,
         req_i.name AS requested_by_name,
         claim_i.name AS claimed_by_name,
         (SELECT COUNT(*) FROM bookings b WHERE b.class_instance_id = ci.id
            AND b.status IN ('booked','attended','no_show')) AS booked_count
  FROM sub_requests sr
  JOIN class_instances ci ON ci.id = sr.class_instance_id
  JOIN class_types ct ON ct.id = ci.class_type_id
  LEFT JOIN locations l ON l.id = ci.location_id
  JOIN instructors req_i ON req_i.id = sr.requested_by_instructor_id
  LEFT JOIN instructors claim_i ON claim_i.id = sr.claimed_by_instructor_id
`;

function getSubRequestById(db, id) {
  return db.prepare(`${SUB_SELECT} WHERE sr.id = ?`).get(id) || null;
}

/**
 * Resolve the instructors row matching a logged-in instructor user account.
 * Optionally creates a matching instructors row when none exists yet.
 */
export function resolveInstructorForUser(db, user, { createIfMissing = false } = {}) {
  if (!user) return null;
  const trimmedName = String(user.name || '').trim();
  if (trimmedName) {
    const match = db.prepare(
      'SELECT * FROM instructors WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) ORDER BY active DESC, id LIMIT 1'
    ).get(trimmedName);
    if (match) return match;
  }
  if (!createIfMissing) return null;
  const fallbackName = trimmedName || String(user.email || 'Instructor').trim();
  const info = db.prepare(
    "INSERT INTO instructors (name, bio, active) VALUES (?, '', 1)"
  ).run(fallbackName);
  return db.prepare('SELECT * FROM instructors WHERE id = ?').get(info.lastInsertRowid);
}

/**
 * Create an open substitute request for a future scheduled class belonging to instructorId.
 * Enforces at most one open request per class instance.
 */
export function requestSub(db, { classInstanceId, instructorId, note = '', now = new Date() } = {}) {
  const ciId = toPosInt(classInstanceId);
  const instrId = toPosInt(instructorId);
  if (!ciId) throw new OperationsError('invalid_class', 'Class instance is required.');
  if (!instrId) throw new OperationsError('invalid_instructor', 'Instructor is required.');

  const instr = db.prepare('SELECT id FROM instructors WHERE id = ?').get(instrId);
  if (!instr) throw new OperationsError('invalid_instructor', 'Instructor not found.');

  const inst = db.prepare('SELECT * FROM class_instances WHERE id = ?').get(ciId);
  if (!inst) throw new OperationsError('not_found', 'Class not found.');
  if (inst.status !== 'scheduled') {
    throw new OperationsError('not_scheduled', 'Only scheduled classes can be posted for a sub.');
  }
  const nowMs = now instanceof Date
    ? now.getTime()
    : (typeof now === 'number' ? now : Date.parse(now || new Date().toISOString()));
  if (Date.parse(inst.starts_at) <= nowMs) {
    throw new OperationsError('past_class', 'Cannot request a sub for a past or started class.');
  }
  if (inst.instructor_id !== instrId) {
    throw new OperationsError('not_assigned', 'You can only request a sub for your own assigned class.');
  }

  const existing = db.prepare(
    "SELECT id FROM sub_requests WHERE class_instance_id = ? AND status = 'open'"
  ).get(ciId);
  if (existing) {
    throw new OperationsError('duplicate_open', 'An open sub request already exists for this class.');
  }

  const cleanNote = String(note ?? '').trim().slice(0, 500);
  try {
    const info = db.prepare(
      `INSERT INTO sub_requests (class_instance_id, requested_by_instructor_id, note, status)
       VALUES (?, ?, ?, 'open')`
    ).run(ciId, instrId, cleanNote);
    return getSubRequestById(db, info.lastInsertRowid);
  } catch (err) {
    if (err && err.code && err.code.startsWith('SQLITE_CONSTRAINT')) {
      throw new OperationsError('duplicate_open', 'An open sub request already exists for this class.');
    }
    throw err;
  }
}

/**
 * List substitute requests joined with class instance, class type, location,
 * and requesting/claiming instructor details.
 */
export function listSubRequests(db, { status = 'open', limit = 100 } = {}) {
  const params = [];
  let where = '';
  if (Array.isArray(status)) {
    const clean = status.filter((s) => ['open', 'claimed', 'cancelled'].includes(s));
    if (!clean.length) return [];
    where = `WHERE sr.status IN (${clean.map(() => '?').join(', ')})`;
    params.push(...clean);
  } else if (status && status !== 'all') {
    where = 'WHERE sr.status = ?';
    params.push(status);
  }
  const order = status === 'open'
    ? 'ORDER BY ci.starts_at ASC, sr.id ASC'
    : 'ORDER BY COALESCE(sr.resolved_at, sr.created_at) DESC, sr.id DESC';
  const lim = toPosInt(limit) || 100;
  params.push(lim);
  return db.prepare(`${SUB_SELECT} ${where} ${order} LIMIT ?`).all(...params);
}

export function syncPortalAssignments(db, classInstanceId, prevInstructorId, newInstructorName) {
  if (prevInstructorId) {
    const prevInstr = db.prepare('SELECT name FROM instructors WHERE id = ?').get(prevInstructorId);
    if (prevInstr && prevInstr.name.trim()) {
      const prevUsers = db.prepare(
        "SELECT id FROM users WHERE role = 'instructor' AND LOWER(TRIM(name)) = LOWER(TRIM(?))"
      ).all(prevInstr.name);
      const del = db.prepare(
        'DELETE FROM instructor_class_assignments WHERE instructor_id = ? AND class_id = ?'
      );
      for (const u of prevUsers) del.run(u.id, classInstanceId);
    }
  }
  if (newInstructorName && newInstructorName.trim()) {
    const nextUsers = db.prepare(
      "SELECT id FROM users WHERE role = 'instructor' AND LOWER(TRIM(name)) = LOWER(TRIM(?))"
    ).all(newInstructorName);
    const ins = db.prepare(
      'INSERT OR IGNORE INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)'
    );
    for (const u of nextUsers) ins.run(u.id, classInstanceId);
  }
}

/**
 * Atomically claim an open sub request, reassigning class_instances.instructor_id
 * and writing an audit log entry.
 */
export function claimSub(db, {
  subRequestId,
  claimedByInstructorId,
  actorEmail = '',
  claimerUserId = null,
  now = new Date(),
} = {}) {
  const srId = toPosInt(subRequestId);
  const claimerId = toPosInt(claimedByInstructorId);
  if (!srId) throw new OperationsError('not_found', 'Sub request not found.');
  if (!claimerId) throw new OperationsError('invalid_instructor', 'Instructor is required.');

  const resolvedNowIso = nowIsoUtc(now);
  const nowMs = Date.parse(resolvedNowIso);

  return db.transaction(() => {
    const claimer = db.prepare('SELECT id, name, active FROM instructors WHERE id = ?').get(claimerId);
    if (!claimer) throw new OperationsError('invalid_instructor', 'Claiming instructor not found.');
    if (claimer.active !== 1) {
      throw new OperationsError('inactive_instructor', 'Inactive instructors cannot claim sub requests.');
    }

    const sr = db.prepare('SELECT * FROM sub_requests WHERE id = ?').get(srId);
    if (!sr) throw new OperationsError('not_found', 'Sub request not found.');
    if (sr.status !== 'open') {
      throw new OperationsError('not_open', 'This sub request is no longer open.');
    }
    if (claimer.id === sr.requested_by_instructor_id) {
      throw new OperationsError('self_claim', 'You cannot claim your own sub request.');
    }

    const ci = db.prepare('SELECT * FROM class_instances WHERE id = ?').get(sr.class_instance_id);
    if (!ci || ci.status !== 'scheduled') {
      throw new OperationsError('not_scheduled', 'This class is no longer scheduled.');
    }
    const startMs = Date.parse(ci.starts_at);
    if (!Number.isFinite(startMs) || startMs <= nowMs) {
      throw new OperationsError('past_class', 'Cannot claim a sub for a past or started class.');
    }

    const resolvedAt = nowIsoUtc();
    const upd = db.prepare(
      `UPDATE sub_requests
       SET status = 'claimed', claimed_by_instructor_id = ?, resolved_at = ?
       WHERE id = ? AND status = 'open'`
    ).run(claimer.id, resolvedAt, sr.id);
    if (upd.changes !== 1) {
      throw new OperationsError('not_open', 'This sub request is no longer open.');
    }

    db.prepare('UPDATE class_instances SET instructor_id = ? WHERE id = ?')
      .run(claimer.id, sr.class_instance_id);

    syncPortalAssignments(db, sr.class_instance_id, sr.requested_by_instructor_id, claimer.name);
    const uid = toPosInt(claimerUserId);
    if (uid) {
      db.prepare(
        'INSERT OR IGNORE INTO instructor_class_assignments (instructor_id, class_id) VALUES (?, ?)'
      ).run(uid, sr.class_instance_id);
    }
    audit(
      db,
      actorEmail || 'system',
      'sub_claimed',
      `sub:${sr.id} instance:${sr.class_instance_id} instructor:${claimer.id}`
    );
    return getSubRequestById(db, sr.id);
  })();
}

/**
 * Cancel an open sub request.
 */
export function cancelSubRequest(db, { subRequestId, actorEmail = '', requestedByInstructorId = null } = {}) {
  const srId = toPosInt(subRequestId);
  if (!srId) throw new OperationsError('not_found', 'Sub request not found.');

  const sr = db.prepare('SELECT * FROM sub_requests WHERE id = ?').get(srId);
  if (!sr) throw new OperationsError('not_found', 'Sub request not found.');
  if (requestedByInstructorId != null && sr.requested_by_instructor_id !== Number(requestedByInstructorId)) {
    throw new OperationsError('forbidden', 'You can only cancel your own sub request.');
  }
  if (sr.status !== 'open') {
    throw new OperationsError('not_open', 'Only open sub requests can be cancelled.');
  }

  const resolvedAt = nowIsoUtc();
  const upd = db.prepare(
    "UPDATE sub_requests SET status = 'cancelled', resolved_at = ? WHERE id = ? AND status = 'open'"
  ).run(resolvedAt, sr.id);
  if (upd.changes !== 1) {
    throw new OperationsError('not_open', 'Only open sub requests can be cancelled.');
  }
  audit(db, actorEmail || 'system', 'sub_cancelled', `sub:${sr.id} instance:${sr.class_instance_id}`);
  return getSubRequestById(db, sr.id);
}

/**
 * Fetch a client's intake / safety profile, returning an empty default object
 * if no intake row has been saved yet.
 */
export function getClientIntake(db, clientId) {
  const id = toPosInt(clientId);
  if (!id) return null;
  const row = db.prepare('SELECT * FROM client_intake WHERE client_id = ?').get(id);
  if (!row) {
    return {
      client_id: id,
      emergency_contact_name: '',
      emergency_contact_phone: '',
      injuries_notes: '',
      experience_level: '',
      goals: '',
      prenatal_postnatal: 0,
      updated_at: null,
    };
  }
  return {
    ...row,
    prenatal_postnatal: Number(row.prenatal_postnatal) ? 1 : 0,
  };
}

function parseBoolFlag(raw) {
  if (Array.isArray(raw)) return raw.some(parseBoolFlag) ? 1 : 0;
  if (raw === 1 || raw === true) return 1;
  const s = String(raw ?? '').trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'on' || s === 'yes' ? 1 : 0;
}

/**
 * Insert or update a client's intake and safety profile.
 */
export function upsertClientIntake(db, clientId, data = {}) {
  const id = toPosInt(clientId);
  if (!id) throw new OperationsError('client_not_found', 'Client not found.');
  const client = db.prepare('SELECT id FROM clients WHERE id = ?').get(id);
  if (!client) throw new OperationsError('client_not_found', 'Client not found.');

  const ecName = String(data.emergency_contact_name ?? data.emergencyContactName ?? '').trim().slice(0, 120);
  const ecPhone = String(data.emergency_contact_phone ?? data.emergencyContactPhone ?? '').trim().slice(0, 60);
  const injuries = String(data.injuries_notes ?? data.injuriesNotes ?? '').trim().slice(0, 1000);
  const level = String(data.experience_level ?? data.experienceLevel ?? '').trim().slice(0, 80);
  const goals = String(data.goals ?? '').trim().slice(0, 500);
  const prenatal = parseBoolFlag(data.prenatal_postnatal ?? data.prenatalPostnatal);
  const updatedAt = nowIsoUtc();

  db.prepare(
    `INSERT INTO client_intake (
       client_id, emergency_contact_name, emergency_contact_phone,
       injuries_notes, experience_level, goals, prenatal_postnatal, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(client_id) DO UPDATE SET
       emergency_contact_name = excluded.emergency_contact_name,
       emergency_contact_phone = excluded.emergency_contact_phone,
       injuries_notes = excluded.injuries_notes,
       experience_level = excluded.experience_level,
       goals = excluded.goals,
       prenatal_postnatal = excluded.prenatal_postnatal,
       updated_at = excluded.updated_at`
  ).run(id, ecName, ecPhone, injuries, level, goals, prenatal, updatedAt);

  return getClientIntake(db, id);
}

/**
 * Return an object keyed by client_id with { hasInjury, injuriesNotes, prenatal }
 * for any roster clients that have injury notes or prenatal/postnatal flags.
 */
export function getIntakeAlertsForClients(db, clientIds = []) {
  const ids = [...new Set((clientIds || []).map(toPosInt).filter(Boolean))];
  if (!ids.length) return {};
  const placeholders = ids.map(() => '?').join(', ');
  const rows = db.prepare(
    `SELECT client_id, injuries_notes, prenatal_postnatal
     FROM client_intake
     WHERE client_id IN (${placeholders})`
  ).all(...ids);

  const alerts = {};
  for (const row of rows) {
    const injuriesNotes = String(row.injuries_notes || '').trim();
    const hasInjury = injuriesNotes.length > 0;
    const prenatal = Boolean(row.prenatal_postnatal);
    if (hasInjury || prenatal) {
      alerts[row.client_id] = { hasInjury, injuriesNotes, prenatal };
    }
  }
  return alerts;
}
