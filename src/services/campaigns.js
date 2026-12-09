import { getSetting, audit } from '../db/index.js';
import { makeMagicToken } from './auth.js';
import { atRiskClients } from './analytics.js';
import { parseTags } from './growth.js';
import { normalizePhone } from './sms.js';
import { isEmail } from '../lib/email.js';
import { escapeHtml, renderSafeMarkdown, withBrandedHtml } from '../lib/branding.js';
import { localDateStr, resolveNow } from '../lib/time.js';

export const CAMPAIGN_SEGMENTS = [
  'all',
  'active_members',
  'at_risk',
  'low_credits',
  'tag',
  'no_waiver',
];

export const CAMPAIGN_CHANNELS = ['email', 'sms', 'both'];

const MILESTONES = [100, 50, 25, 10];
const BODY_MARKER = '__CAMPAIGN_MARKDOWN_BODY__';

export class CampaignError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function firstNameOf(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return parts[0] || 'there';
}

/**
 * Replace personalization tokens ({{first_name}}, {{studio_name}}, {{promo_code}})
 * inside a template string.
 */
export function personalizeTemplate(template, { firstName = 'there', studioName = 'Studio OS', promoCode = '' } = {}) {
  return String(template ?? '')
    .replace(/\{\{\s*first_name\s*\}\}/gi, () => String(firstName || 'there'))
    .replace(/\{\{\s*studio_name\s*\}\}/gi, () => String(studioName || 'Studio OS'))
    .replace(/\{\{\s*promo_code\s*\}\}/gi, () => String(promoCode || ''));
}

function stripMarkdownLinks(input) {
  let out = '';
  let i = 0;
  while (i < input.length) {
    const open = input.indexOf('[', i);
    if (open === -1) {
      out += input.slice(i);
      break;
    }
    const isImg = open > i && input[open - 1] === '!';
    const close = input.indexOf(']', open + 1);
    const parenEnd = (close !== -1 && input[close + 1] === '(') ? input.indexOf(')', close + 2) : -1;
    const validSpan = parenEnd !== -1 && (isImg || close > open + 1);
    if (!validSpan) {
      out += input.slice(i, open + 1);
      i = open + 1;
      continue;
    }
    out += input.slice(i, isImg ? open - 1 : open);
    const label = input.slice(open + 1, close);
    const url = input.slice(close + 2, parenEnd);
    out += isImg ? label : `${label} (${url})`;
    i = parenEnd + 1;
  }
  return out;
}

function plainTextFromMarkdown(md) {
  return stripMarkdownLinks(String(md || ''))
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*`~]/g, '')
    .replace(/(^|\s)_([^_]+)_(\s|$)/g, '$1$2$3')
    .trim();
}

function renderBrandedMarkdownEmail(db, {
  client,
  subject,
  bodyMarkdown,
  promoCode = '',
  baseUrl = '',
  nowMs = Date.now(),
  ctaLabel = 'Manage bookings',
}) {
  const studioName = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';
  const firstName = firstNameOf(client.name);
  const cleanBase = baseUrl ? String(baseUrl).replace(/\/$/, '') : '';
  const magicUrl = cleanBase ? `${cleanBase}/me?token=${makeMagicToken(db, client.id, { now: nowMs })}` : '';

  const personalizedSubject = personalizeTemplate(subject, { firstName, studioName, promoCode });
  const plainBody = personalizeTemplate(plainTextFromMarkdown(bodyMarkdown), { firstName, studioName, promoCode });
  const text = `${plainBody}${magicUrl ? `\n\n${ctaLabel}: ${magicUrl}` : ''}\n\n${studioName}`;

  const renderedMdHtml = renderSafeMarkdown(bodyMarkdown);
  const bodyHtml = personalizeTemplate(renderedMdHtml, {
    firstName: escapeHtml(firstName),
    studioName: escapeHtml(studioName),
    promoCode: escapeHtml(promoCode),
  });

  const branded = withBrandedHtml(
    db,
    { subject: personalizedSubject, text: BODY_MARKER },
    { ctaUrl: magicUrl, ctaLabel: magicUrl ? ctaLabel : '' },
  );
  const html = branded.html.replace(
    new RegExp(`<p[^>]*>${BODY_MARKER}</p>`),
    () => bodyHtml,
  );

  return { subject: personalizedSubject, text, html };
}

async function trySendEmail(mailer, payload) {
  if (!mailer || typeof mailer.send !== 'function') return false;
  try {
    const ok = await mailer.send(payload);
    return ok !== false;
  } catch (err) {
    console.error('[campaigns] mailer failed:', err.message);
    return false;
  }
}

async function trySendSms(sms, payload) {
  const sendFn = sms && (typeof sms.send === 'function'
    ? sms.send.bind(sms)
    : (typeof sms.sendSms === 'function' ? sms.sendSms.bind(sms) : null));
  if (!sendFn) return false;
  try {
    const ok = await sendFn(payload);
    return ok !== false;
  } catch (err) {
    console.error('[campaigns] sms failed:', err.message);
    return false;
  }
}

/**
 * Resolve clients belonging to a named marketing segment.
 */
export function resolveSegmentRecipients(db, segment, segmentValue = '', { now } = {}) {
  const seg = String(segment || '').trim();
  const val = String(segmentValue || '').trim();
  const nowDate = resolveNow(now);
  const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const today = localDateStr(tz, nowDate);

  if (seg === 'all') {
    return db.prepare(
      `SELECT id, name, email, phone, tags, waiver_signed_at, email_reminders, sms_reminders
       FROM clients ORDER BY id`
    ).all();
  }

  if (seg === 'active_members') {
    return db.prepare(
      `SELECT c.id, c.name, c.email, c.phone, c.tags, c.waiver_signed_at, c.email_reminders, c.sms_reminders
       FROM clients c
       WHERE EXISTS (
         SELECT 1 FROM memberships m
         WHERE m.client_id = c.id AND m.status = 'active'
       )
       OR EXISTS (
         SELECT 1 FROM passes p
         WHERE p.client_id = c.id
           AND p.credits_remaining > 0
           AND (p.expires_on IS NULL OR p.expires_on >= ?)
       )
       ORDER BY c.id`
    ).all(today);
  }

  if (seg === 'at_risk') {
    const parsedDays = Number(val);
    const defaultDays = Math.max(1, Math.floor(Number(getSetting(db, 'auto_winback_days', '21')) || 21));
    const inactiveDays = Number.isFinite(parsedDays) && parsedDays > 0 ? Math.floor(parsedDays) : defaultDays;
    const riskRows = atRiskClients(db, {
      tz,
      nowIso: nowDate.toISOString(),
      inactiveDays,
      lookbackDays: Math.max(90, inactiveDays + 60),
      limit: 10000,
    });
    if (!riskRows.length) return [];
    const byId = new Map();
    const all = db.prepare(
      `SELECT id, name, email, phone, tags, waiver_signed_at, email_reminders, sms_reminders
       FROM clients`
    ).all();
    for (const c of all) byId.set(c.id, c);
    return riskRows.map((r) => byId.get(r.id)).filter(Boolean);
  }

  if (seg === 'low_credits') {
    return db.prepare(
      `SELECT c.id, c.name, c.email, c.phone, c.tags, c.waiver_signed_at, c.email_reminders, c.sms_reminders
       FROM clients c
       WHERE EXISTS (
         SELECT 1 FROM passes p
         WHERE p.client_id = c.id
           AND p.credits_remaining BETWEEN 1 AND 2
           AND (p.expires_on IS NULL OR p.expires_on >= ?)
       )
       ORDER BY c.id`
    ).all(today);
  }

  if (seg === 'tag') {
    if (!val) return [];
    const needle = val.toLowerCase();
    const candidates = db.prepare(
      `SELECT id, name, email, phone, tags, waiver_signed_at, email_reminders, sms_reminders
       FROM clients
       WHERE tags != ''
       ORDER BY id`
    ).all();
    return candidates.filter((c) => parseTags(c.tags).some((t) => t.toLowerCase() === needle));
  }

  if (seg === 'no_waiver') {
    return db.prepare(
      `SELECT id, name, email, phone, tags, waiver_signed_at, email_reminders, sms_reminders
       FROM clients
       WHERE waiver_signed_at IS NULL OR waiver_signed_at = ''
       ORDER BY id`
    ).all();
  }

  return [];
}

/**
 * Filter a resolved segment list down to clients reachable via the requested channel,
 * enforcing email_reminders and sms_reminders opt-ins plus phone validity.
 */
export function filterReachableRecipients(clients, channel = 'email') {
  return clients.filter((c) => {
    const canEmail = c.email_reminders === 1 && isEmail(c.email);
    const canSms = c.sms_reminders === 1 && Boolean(normalizePhone(c.phone));
    if (channel === 'email') return canEmail;
    if (channel === 'sms') return canSms;
    if (channel === 'both') return canEmail || canSms;
    return false;
  });
}

/**
 * Create a campaign record, send personalized email/SMS messages respecting opt-ins,
 * deduplicate per (campaign_id, client_id) via campaign_recipients, and audit.
 */
export async function createAndSendCampaign(db, {
  mailer,
  sms,
  baseUrl = '',
  subject = '',
  bodyMarkdown = '',
  smsText = '',
  channel = 'email',
  segment = 'all',
  segmentValue = '',
  staffEmail = '',
  promoCode = '',
  campaignId = null,
  now,
} = {}) {
  const cleanChannel = String(channel || 'email').trim();
  if (!CAMPAIGN_CHANNELS.includes(cleanChannel)) {
    throw new CampaignError('invalid_channel', 'Invalid campaign channel.');
  }
  const cleanSegment = String(segment || '').trim();
  if (!CAMPAIGN_SEGMENTS.includes(cleanSegment)) {
    throw new CampaignError('invalid_segment', 'Invalid campaign segment.');
  }
  const cleanSegmentVal = String(segmentValue || '').trim();
  if (cleanSegment === 'tag' && !cleanSegmentVal) {
    throw new CampaignError('missing_tag', 'Please enter a tag name for the tag segment.');
  }

  const rawSubject = String(subject || '').trim();
  const rawBody = String(bodyMarkdown || '').trim();
  const rawSms = String(smsText || '').trim();
  const effectiveSmsTemplate = rawSms || plainTextFromMarkdown(rawBody);
  const effectiveSubject = rawSubject || (cleanChannel === 'sms' ? effectiveSmsTemplate.slice(0, 60) : '');

  if (cleanChannel !== 'sms' && (!effectiveSubject || !rawBody)) {
    throw new CampaignError('missing_content', 'Subject and message body are required for email campaigns.');
  }
  if (cleanChannel === 'sms' && !effectiveSmsTemplate) {
    throw new CampaignError('missing_sms', 'SMS text is required for SMS campaigns.');
  }

  const nowDate = resolveNow(now);
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const studioName = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';

  const recipients = resolveSegmentRecipients(db, cleanSegment, cleanSegmentVal, { now: nowDate });

  let id = campaignId ? Number(campaignId) : null;
  if (!id) {
    const info = db.prepare(
      `INSERT INTO campaigns
         (subject, body_markdown, sms_text, channel, segment, segment_value, recipient_count, sent_count, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'draft', ?, ?)`
    ).run(
      effectiveSubject,
      rawBody || effectiveSmsTemplate,
      rawSms,
      cleanChannel,
      cleanSegment,
      cleanSegmentVal,
      recipients.length,
      staffEmail || '',
      nowIso,
    );
    id = info.lastInsertRowid;
  }

  const alreadySent = db.prepare(
    'SELECT 1 FROM campaign_recipients WHERE campaign_id = ? AND client_id = ?'
  );
  const insertRecipient = db.prepare(
    `INSERT OR IGNORE INTO campaign_recipients (campaign_id, client_id, channel, sent_at)
     VALUES (?, ?, ?, ?)`
  );

  let sentCount = 0;
  for (const client of recipients) {
    if (alreadySent.get(id, client.id)) continue;

    const wantsEmail = (cleanChannel === 'email' || cleanChannel === 'both')
      && mailer && client.email_reminders === 1 && isEmail(client.email);
    const phone = normalizePhone(client.phone);
    const wantsSms = (cleanChannel === 'sms' || cleanChannel === 'both')
      && sms && client.sms_reminders === 1 && Boolean(phone);

    let emailOk = false;
    if (wantsEmail) {
      const msg = renderBrandedMarkdownEmail(db, {
        client,
        subject: effectiveSubject,
        bodyMarkdown: rawBody,
        promoCode,
        baseUrl,
        nowMs,
        ctaLabel: 'Book your next class',
      });
      emailOk = await trySendEmail(mailer, {
        to: client.email,
        ...msg,
      });
    }

    let smsOk = false;
    if (wantsSms) {
      const personalizedSms = personalizeTemplate(effectiveSmsTemplate, {
        firstName: firstNameOf(client.name),
        studioName,
        promoCode,
      });
      if (personalizedSms.trim()) {
        smsOk = await trySendSms(sms, {
          to: phone,
          body: personalizedSms,
          clientId: client.id,
          kind: 'campaign',
        });
      }
    }

    if (emailOk || smsOk) {
      const recordedChannel = (emailOk && smsOk) ? 'both' : (emailOk ? 'email' : 'sms');
      const r = insertRecipient.run(id, client.id, recordedChannel, nowIso);
      if (r.changes === 1) sentCount += 1;
    }
  }

  const totalSentForCampaign = db.prepare(
    'SELECT COUNT(*) c FROM campaign_recipients WHERE campaign_id = ?'
  ).get(id).c;

  db.prepare(
    `UPDATE campaigns
     SET status = 'sent', sent_count = ?, sent_at = COALESCE(sent_at, ?)
     WHERE id = ?`
  ).run(totalSentForCampaign, nowIso, id);

  audit(
    db,
    staffEmail || 'staff',
    'campaign_send',
    `campaign:${id} channel:${cleanChannel} segment:${cleanSegment} sent:${sentCount}`,
  );

  const campaign = db.prepare('SELECT * FROM campaigns WHERE id = ?').get(id);
  return {
    campaign,
    campaignId: id,
    recipientCount: recipients.length,
    sentCount,
  };
}

/**
 * Run idempotent lifecycle automations: welcome (48h first visit), winback (at-risk 60d cycle),
 * and milestone celebrations (10, 25, 50, 100 attended classes).
 */
export async function runLifecycleAutomations(db, { mailer, sms, baseUrl = '', now } = {}) {
  if (!mailer && !sms) return { welcome: 0, winback: 0, milestone: 0, total: 0 };

  const nowDate = resolveNow(now);
  const nowMs = nowDate.getTime();
  const nowIso = nowDate.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const tz = getSetting(db, 'timezone', 'Asia/Hong_Kong');
  const studioName = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';

  const insertRun = db.prepare(
    'INSERT OR IGNORE INTO automation_runs (kind, client_id, trigger_key, sent_at) VALUES (?, ?, ?, ?)'
  );
  const hasRun = db.prepare(
    'SELECT 1 FROM automation_runs WHERE kind = ? AND client_id = ? AND trigger_key = ?'
  );

  async function deliverLifecycle(client, { subject, bodyMarkdown, smsBody, promoCode = '', ctaLabel, smsKind }) {
    let emailOk = false;
    if (mailer && client.email_reminders === 1 && isEmail(client.email)) {
      const msg = renderBrandedMarkdownEmail(db, {
        client,
        subject,
        bodyMarkdown,
        promoCode,
        baseUrl,
        nowMs,
        ctaLabel,
      });
      emailOk = await trySendEmail(mailer, {
        to: client.email,
        ...msg,
      });
    }

    let smsOk = false;
    const phone = normalizePhone(client.phone);
    if (sms && client.sms_reminders === 1 && phone && smsBody) {
      const text = personalizeTemplate(smsBody, {
        firstName: firstNameOf(client.name),
        studioName,
        promoCode,
      });
      smsOk = await trySendSms(sms, {
        to: phone,
        body: text,
        clientId: client.id,
        kind: smsKind,
      });
    }

    return emailOk || smsOk;
  }

  let welcome = 0;
  if (getSetting(db, 'auto_welcome_enabled', '1') === '1') {
    const cutoff48h = nowMs - 48 * 3600000;
    const firstVisits = db.prepare(
      `SELECT c.id, c.name, c.email, c.phone, c.email_reminders, c.sms_reminders,
              MIN(ci.starts_at) AS first_attended_at
       FROM bookings b
       JOIN class_instances ci ON ci.id = b.class_instance_id
       JOIN clients c ON c.id = b.client_id
       WHERE b.status = 'attended'
         AND ci.status = 'scheduled'
       GROUP BY c.id
       ORDER BY c.id`
    ).all();

    for (const client of firstVisits) {
      const firstMs = Date.parse(client.first_attended_at);
      if (!Number.isFinite(firstMs) || firstMs < cutoff48h || firstMs > nowMs) continue;
      if (hasRun.get('welcome', client.id, 'first_visit')) continue;

      const sent = await deliverLifecycle(client, {
        subject: 'Welcome to {{studio_name}}, {{first_name}}!',
        bodyMarkdown: [
          'Hi {{first_name}},',
          '',
          'Thank you for joining your first class at **{{studio_name}}**! We loved having you in the studio.',
          '',
          'Book your next session anytime from your member portal below.',
        ].join('\n'),
        smsBody: 'Hi {{first_name}}, welcome to {{studio_name}}! Thanks for joining your first class with us.',
        ctaLabel: 'Book your next class',
        smsKind: 'automation_welcome',
      });
      if (sent) {
        const r = insertRun.run('welcome', client.id, 'first_visit', nowIso);
        if (r.changes === 1) welcome += 1;
      }
    }
  }

  let winback = 0;
  if (getSetting(db, 'auto_winback_enabled', '1') === '1') {
    const winbackDays = Math.max(1, Math.floor(Number(getSetting(db, 'auto_winback_days', '21')) || 21));
    const promoCode = String(getSetting(db, 'auto_winback_promo', '') || '').trim();
    const monthKey = localDateStr(tz, nowDate).slice(0, 7);
    const triggerKey = `winback-${monthKey}`;

    const riskClients = atRiskClients(db, {
      tz,
      nowIso,
      inactiveDays: winbackDays,
      lookbackDays: Math.max(90, winbackDays + 60),
      limit: 10000,
    });

    const getClient = db.prepare(
      'SELECT id, name, email, phone, email_reminders, sms_reminders FROM clients WHERE id = ?'
    );
    const lastWinback = db.prepare(
      "SELECT trigger_key, sent_at FROM automation_runs WHERE kind = 'winback' AND client_id = ? ORDER BY sent_at DESC, id DESC LIMIT 1"
    );

    for (const risk of riskClients) {
      const client = getClient.get(risk.id);
      if (!client) continue;
      const prev = lastWinback.get(client.id);
      if (prev) {
        if (prev.trigger_key === triggerKey) continue;
        const prevMs = Date.parse(prev.sent_at);
        if (Number.isFinite(prevMs) && nowMs - prevMs < 60 * 86400000) continue;
      }

      const promoLine = promoCode
        ? '\n\nUse promo code **{{promo_code}}** on your next pass or drop-in.'
        : '';
      const smsPromo = promoCode ? ' Use code {{promo_code}} on your next booking.' : '';

      const sent = await deliverLifecycle(client, {
        subject: 'We miss you at {{studio_name}}, {{first_name}}',
        bodyMarkdown: [
          'Hi {{first_name}},',
          '',
          'It has been a little while since your last visit to **{{studio_name}}**.',
          `Your mat is waiting whenever you are ready to step back in.${promoLine}`,
        ].join('\n'),
        smsBody: `Hi {{first_name}}, we miss you at {{studio_name}}!${smsPromo}`,
        promoCode,
        ctaLabel: 'See upcoming classes',
        smsKind: 'automation_winback',
      });
      if (sent) {
        const r = insertRun.run('winback', client.id, triggerKey, nowIso);
        if (r.changes === 1) winback += 1;
      }
    }
  }

  let milestone = 0;
  if (getSetting(db, 'auto_milestone_enabled', '1') === '1') {
    const counts = db.prepare(
      `SELECT c.id, c.name, c.email, c.phone, c.email_reminders, c.sms_reminders,
              COUNT(*) AS attended_count
       FROM bookings b
       JOIN clients c ON c.id = b.client_id
       WHERE b.status = 'attended'
       GROUP BY c.id
       HAVING COUNT(*) >= 10
       ORDER BY c.id`
    ).all();

    for (const client of counts) {
      const hit = MILESTONES.find((m) => client.attended_count >= m);
      if (!hit) continue;
      const triggerKey = `milestone-${hit}`;
      if (hasRun.get('milestone', client.id, triggerKey)) continue;

      const sent = await deliverLifecycle(client, {
        subject: `Happy ${hit} classes at {{studio_name}}, {{first_name}}!`,
        bodyMarkdown: [
          'Hi {{first_name}},',
          '',
          `Congratulations on reaching **${hit} classes** at **{{studio_name}}**!`,
          '',
          'Thank you for moving with our community and bringing your energy to the studio.',
        ].join('\n'),
        smsBody: `Congrats {{first_name}} on hitting ${hit} classes at {{studio_name}}! Thank you for being part of our community.`,
        ctaLabel: 'View your bookings',
        smsKind: 'automation_milestone',
      });
      if (sent) {
        const r = insertRun.run('milestone', client.id, triggerKey, nowIso);
        if (r.changes === 1) milestone += 1;
      }
    }
  }

  const total = welcome + winback + milestone;
  if (total > 0) {
    audit(db, 'system', 'automations_sent', `welcome:${welcome} winback:${winback} milestone:${milestone}`);
  }

  return { welcome, winback, milestone, total };
}
