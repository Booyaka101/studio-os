// RFC 5545 iCalendar generator for booking invites, cancellations, and feeds.

const PRODID = '-//Studio OS//NONSGML v0.8.0//EN';

export function hostnameFromUrl(baseUrl) {
  if (!baseUrl) return 'studio-os.local';
  try {
    return new URL(baseUrl).hostname || 'studio-os.local';
  } catch {
    return 'studio-os.local';
  }
}

/** Format a Date or ISO timestamp as RFC 5545 UTC: YYYYMMDDTHHMMSSZ. */
export function formatIcsUtc(dateOrIso) {
  const dt = dateOrIso instanceof Date ? dateOrIso : new Date(dateOrIso);
  return dt.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/** Escape text values per RFC 5545 Section 3.3.11 and strip disallowed control chars. */
export function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

/** Strip CR/LF, quotes, and control chars from parameter values so they stay valid RFC 5545. */
function cleanParam(value) {
  return String(value ?? '').replace(/[\x00-\x1F\x7F"]+/g, ' ').trim();
}

/** Map a joined booking + class_instance query row into an instance shape for ICS builders. */
export function instanceFromBookingRow(row) {
  return {
    id: row.class_instance_id,
    starts_at: row.starts_at,
    duration_min: row.duration_min,
    class_name: row.class_name,
    instructor_name: row.instructor_name,
    notes: row.notes,
    status: row.instance_status || 'scheduled',
    location_name: row.location_name || null,
    location_address: row.location_address || null,
  };
}

/**
 * Fold a single iCalendar content line to <= 75 UTF-8 octets per RFC 5545
 * Section 3.1, splitting only on Unicode code-point boundaries.
 */
export function foldIcsLine(line) {
  const clean = String(line).replace(/\r\n|\r|\n/g, '');
  if (Buffer.byteLength(clean, 'utf8') <= 75) return clean;
  const out = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of clean) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (currentBytes + chBytes > 75) {
      out.push(current);
      current = ` ${ch}`;
      currentBytes = 1 + chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) out.push(current);
  return out.join('\r\n');
}

export function bookingUid({ instanceId, clientId, hostname = 'studio-os.local' }) {
  return `studio-os-booking-${instanceId}-${clientId}@${hostname}`;
}

/**
 * Deterministic SEQUENCE so calendar clients accept updates after waitlist
 * promotion, cancellation, or rebooking. Cancelled events add +1 so a cancel
 * within the same second as booking still outranks the original invite.
 */
export function bookingSequence(booking, { cancelled = false, now } = {}) {
  const ts = cancelled
    ? (booking?.cancelled_at || now || booking?.created_at || new Date())
    : (booking?.created_at || now || new Date());
  const ms = (ts instanceof Date ? ts : new Date(ts)).getTime();
  const base = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  return cancelled ? base + 1 : base;
}

function buildVEventLines({
  booking,
  instance,
  client,
  studio = 'Studio OS',
  hostname = 'studio-os.local',
  method = 'REQUEST',
  organizerEmail = 'studio-os@localhost',
  now,
}) {
  const cancelled = method === 'CANCEL'
    || booking?.status === 'cancelled'
    || instance?.status === 'cancelled';
  const startMs = new Date(instance.starts_at).getTime();
  const durationMin = Number(instance.duration_min) > 0 ? Number(instance.duration_min) : 60;
  const endDate = new Date(startMs + durationMin * 60000);
  const stamp = formatIcsUtc(now || new Date());
  const seq = bookingSequence(booking, { cancelled, now });

  const descParts = [studio];
  if (instance.instructor_name) descParts.push(`Instructor: ${instance.instructor_name}`);
  if (instance.notes) descParts.push(instance.notes);

  const locName = String(instance?.location_name || '').trim();
  const locAddress = String(instance?.location_address || '').trim();
  const locationValue = (locName && locAddress)
    ? `${locName}, ${locAddress}`
    : (locName || locAddress || studio);

  const lines = [
    'BEGIN:VEVENT',
    `UID:${bookingUid({ instanceId: instance.id, clientId: client.id, hostname })}`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${formatIcsUtc(instance.starts_at)}`,
    `DTEND:${formatIcsUtc(endDate)}`,
    `SEQUENCE:${seq}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    `SUMMARY:${escapeIcsText(instance.class_name)}`,
    `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
    `LOCATION:${escapeIcsText(locationValue)}`,
  ];

  if (organizerEmail) {
    lines.push(`ORGANIZER;CN="${escapeIcsText(cleanParam(studio))}":mailto:${cleanParam(organizerEmail)}`);
  }
  if (client?.email) {
    const partstat = cancelled ? 'DECLINED' : 'ACCEPTED';
    lines.push(`ATTENDEE;CN="${escapeIcsText(cleanParam(client.name || client.email))}";PARTSTAT=${partstat}:mailto:${cleanParam(client.email)}`);
  }
  lines.push('END:VEVENT');
  return lines;
}

export function renderCalendar({ method = 'REQUEST', calName, events }) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${PRODID}`,
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
  ];
  if (calName) lines.push(`X-WR-CALNAME:${escapeIcsText(calName)}`);
  for (const eventLines of events) lines.push(...eventLines);
  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

export function buildBookingIcs({
  booking,
  instance,
  client,
  studio = 'Studio OS',
  baseUrl,
  method = 'REQUEST',
  organizerEmail,
  now,
}) {
  const hostname = hostnameFromUrl(baseUrl);
  const content = renderCalendar({
    method,
    events: [buildVEventLines({ booking, instance, client, studio, hostname, method, organizerEmail, now })],
  });
  return {
    method,
    filename: method === 'CANCEL' ? `cancel-${booking.id}.ics` : `booking-${booking.id}.ics`,
    content,
  };
}

export function buildCalendarFeedIcs({
  rows,
  client,
  studio = 'Studio OS',
  baseUrl,
  organizerEmail,
  now,
}) {
  const hostname = hostnameFromUrl(baseUrl);
  const events = rows.map((row) => buildVEventLines({
    booking: row,
    instance: instanceFromBookingRow(row),
    client,
    studio,
    hostname,
    method: 'REQUEST',
    organizerEmail,
    now,
  }));
  return renderCalendar({
    method: 'REQUEST',
    calName: `${studio} - ${client.name || client.email}`,
    events,
  });
}

export function buildWorkshopIcs({
  workshop,
  registration = null,
  client = null,
  studio = 'Studio OS',
  baseUrl,
  method = 'REQUEST',
  organizerEmail = 'studio-os@localhost',
  now,
}) {
  const hostname = hostnameFromUrl(baseUrl);
  const cancelled = method === 'CANCEL' || registration?.status === 'cancelled';
  const stamp = formatIcsUtc(now || new Date());
  const seq = bookingSequence(registration, { cancelled, now });
  const uidOwner = client?.id || registration?.client_id || 'public';
  const descParts = [studio];
  if (workshop.instructor_name) descParts.push(`Instructor: ${workshop.instructor_name}`);
  if (workshop.description) descParts.push(workshop.description);
  if (workshop.sessions_notes) descParts.push(workshop.sessions_notes);

  const lines = [
    'BEGIN:VEVENT',
    `UID:studio-os-workshop-${workshop.id}-${uidOwner}@${hostname}`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${formatIcsUtc(workshop.starts_at)}`,
    `DTEND:${formatIcsUtc(workshop.ends_at)}`,
    `SEQUENCE:${seq}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    `SUMMARY:${escapeIcsText(workshop.title)}`,
    `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
    `LOCATION:${escapeIcsText(studio)}`,
  ];
  if (organizerEmail) {
    lines.push(`ORGANIZER;CN="${escapeIcsText(cleanParam(studio))}":mailto:${cleanParam(organizerEmail)}`);
  }
  if (client?.email) {
    const partstat = cancelled ? 'DECLINED' : 'ACCEPTED';
    lines.push(`ATTENDEE;CN="${escapeIcsText(cleanParam(client.name || client.email))}";PARTSTAT=${partstat}:mailto:${cleanParam(client.email)}`);
  }
  lines.push('END:VEVENT');

  return {
    method,
    filename: cancelled ? `workshop-${workshop.id}-cancel.ics` : `workshop-${workshop.id}.ics`,
    content: renderCalendar({ method, events: [lines] }),
  };
}

export function buildAppointmentIcs({
  appointment,
  client = null,
  studio = 'Studio OS',
  baseUrl,
  method = 'REQUEST',
  organizerEmail = 'studio-os@localhost',
  now,
}) {
  const hostname = hostnameFromUrl(baseUrl);
  const cancelled = method === 'CANCEL' || appointment?.status === 'cancelled';
  const stamp = formatIcsUtc(now || new Date());
  const seq = bookingSequence(appointment, { cancelled, now });
  const uidOwner = client?.id || appointment?.client_id || 'public';

  const descParts = [studio];
  if (appointment.instructor_name) descParts.push(`Instructor: ${appointment.instructor_name}`);
  if (appointment.type_description) descParts.push(appointment.type_description);
  if (appointment.notes) descParts.push(appointment.notes);

  const locName = String(appointment?.location_name || '').trim();
  const locAddress = String(appointment?.location_address || '').trim();
  const locationValue = (locName && locAddress)
    ? `${locName}, ${locAddress}`
    : (locName || locAddress || studio);

  const title = appointment.type_name || appointment.title || 'Private Session';

  const lines = [
    'BEGIN:VEVENT',
    `UID:studio-os-appointment-${appointment.id}-${uidOwner}@${hostname}`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${formatIcsUtc(appointment.starts_at)}`,
    `DTEND:${formatIcsUtc(appointment.ends_at)}`,
    `SEQUENCE:${seq}`,
    `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`,
    `SUMMARY:${escapeIcsText(title)}`,
    `DESCRIPTION:${escapeIcsText(descParts.join('\n'))}`,
    `LOCATION:${escapeIcsText(locationValue)}`,
  ];
  if (organizerEmail) {
    lines.push(`ORGANIZER;CN="${escapeIcsText(cleanParam(studio))}":mailto:${cleanParam(organizerEmail)}`);
  }
  if (client?.email) {
    const partstat = cancelled ? 'DECLINED' : 'ACCEPTED';
    lines.push(`ATTENDEE;CN="${escapeIcsText(cleanParam(client.name || client.email))}";PARTSTAT=${partstat}:mailto:${cleanParam(client.email)}`);
  }
  lines.push('END:VEVENT');

  return {
    method,
    filename: cancelled ? `appointment-${appointment.id}-cancel.ics` : `appointment-${appointment.id}.ics`,
    content: renderCalendar({ method, events: [lines] }),
  };
}
