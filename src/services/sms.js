// SMS delivery via Twilio REST API (native fetch) when configured;
// otherwise writes sms_*.txt to data/outbox/ so flows stay testable offline.
import fs from 'node:fs';
import path from 'node:path';

/**
 * Normalize a phone number to E.164 (+<country><number>, 7..15 digits).
 * Trims spaces, dashes, and parentheses; returns '' if invalid.
 */
export function normalizePhone(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).trim().replace(/[\s\-()]/g, '');
  if (!cleaned) return '';
  if (/^\+[1-9]\d{6,14}$/.test(cleaned)) return cleaned;
  if (/^[1-9]\d{6,14}$/.test(cleaned)) return `+${cleaned}`;
  return '';
}

/**
 * Create an SMS service backed by Twilio or local outbox files.
 * Options: { db, env?, fetchImpl?, outboxDir? }
 */
export function createSmsService({ db, env = process.env, fetchImpl = fetch, outboxDir } = {}) {
  const sid = String(env.TWILIO_ACCOUNT_SID || '').trim();
  const token = String(env.TWILIO_AUTH_TOKEN || '').trim();
  const fromRaw = String(env.TWILIO_FROM_NUMBER || '').trim();
  const twilioConfigured = Boolean(sid && token && fromRaw);
  const outbox = outboxDir || path.join(process.cwd(), 'data', 'outbox');
  let seq = 0;

  function logSms({ clientId = null, toPhone, body, kind, status, providerSid = '' }) {
    if (!db) return;
    db.prepare(
      `INSERT INTO sms_log (client_id, to_phone, body, kind, status, provider_sid)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(clientId ?? null, toPhone, body, String(kind || 'general'), status, providerSid);
  }

  return {
    twilioConfigured,
    /** Fire-and-forget safe: never throws, returns true on delivery/outbox write, false otherwise. */
    async send({ to, body, clientId = null, kind = 'general' } = {}) {
      const toPhone = normalizePhone(to);
      if (!toPhone) return false;
      const text = String(body ?? '').trim();
      if (!text) return false;

      try {
        if (twilioConfigured) {
          const fromPhone = normalizePhone(fromRaw) || fromRaw;
          const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
          const auth = Buffer.from(`${sid}:${token}`).toString('base64');
          const form = new URLSearchParams({ To: toPhone, From: fromPhone, Body: text }).toString();

          let res;
          let data = null;
          try {
            res = await fetchImpl(url, {
              method: 'POST',
              headers: {
                Authorization: `Basic ${auth}`,
                'Content-Type': 'application/x-www-form-urlencoded',
              },
              body: form,
            });
            try {
              data = await res.json();
            } catch {
              data = null;
            }
          } catch (err) {
            console.error('[sms] Twilio request failed:', err.message);
            logSms({ clientId, toPhone, body: text, kind, status: 'failed', providerSid: '' });
            return false;
          }

          const providerSid = data && data.sid ? String(data.sid) : '';
          if (res && res.ok) {
            logSms({ clientId, toPhone, body: text, kind, status: 'sent', providerSid });
            return true;
          }
          console.error('[sms] Twilio returned non-OK status:', res ? res.status : 'unknown');
          logSms({ clientId, toPhone, body: text, kind, status: 'failed', providerSid });
          return false;
        }

        fs.mkdirSync(outbox, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const counter = String(++seq).padStart(4, '0');
        const filename = `sms_${stamp}_${counter}.txt`;
        const content = [
          `To: ${toPhone}`,
          `Kind: ${kind}`,
          `Date: ${new Date().toISOString()}`,
          '',
          text,
          '',
        ].join('\n');
        fs.writeFileSync(path.join(outbox, filename), content);
        logSms({ clientId, toPhone, body: text, kind, status: 'outbox', providerSid: '' });
        return true;
      } catch (err) {
        console.error('[sms] send failed:', err.message);
        return false;
      }
    },
  };
}

export const smsTemplates = {
  classReminder({ studio, className, when }) {
    const s = studio || 'Studio OS';
    return `${s}: Reminder - you're booked for ${className} on ${when}. See you there!`;
  },
  waitlistPromotion({ studio, className, when }) {
    const s = studio || 'Studio OS';
    return `${s}: Good news! A spot opened up and you're now booked for ${className} on ${when}.`;
  },
  classCancelled({ studio, className, when }) {
    const s = studio || 'Studio OS';
    return `${s}: ${className} on ${when} has been cancelled. Any credit used has been returned.`;
  },
};
