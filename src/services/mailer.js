// Email delivery. SMTP via nodemailer when configured; otherwise every message
// is written to data/outbox/*.eml so flows stay fully testable offline.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function normalizeIcs(ics) {
  if (!ics) return null;
  const content = typeof ics === 'string' ? ics : ics.content;
  if (!content) return null;
  const methodMatch = content.match(/^METHOD:([A-Z]+)/m);
  const method = (typeof ics === 'object' && ics.method) || (methodMatch && methodMatch[1]) || 'REQUEST';
  const filename = (typeof ics === 'object' && ics.filename)
    || (method === 'CANCEL' ? 'cancel.ics' : 'invite.ics');
  return { content, method, filename };
}

export function createMailer({ env = process.env, outboxDir } = {}) {
  const smtpConfigured = Boolean(env.SMTP_HOST);
  const outbox = outboxDir || path.join(process.cwd(), 'data', 'outbox');
  let transportPromise = null;
  let seq = 0;

  async function getTransport() {
    if (!transportPromise) {
      const nodemailer = (await import('nodemailer')).default;
      transportPromise = Promise.resolve(nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: Number(env.SMTP_PORT || 587),
        secure: Number(env.SMTP_PORT) === 465,
        auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      }));
    }
    return transportPromise;
  }

  return {
    smtpConfigured,
    /** Fire-and-forget safe: never throws, logs failures. */
    async send({ to, subject, text, html, ics }) {
      const from = env.SMTP_FROM || 'studio-os@localhost';
      const cal = normalizeIcs(ics);
      try {
        if (smtpConfigured) {
          const t = await getTransport();
          const mail = { from, to, subject, text };
          if (html) mail.html = html;
          if (cal) {
            mail.icalEvent = {
              filename: cal.filename,
              method: cal.method,
              content: cal.content,
            };
          }
          await t.sendMail(mail);
        } else {
          fs.mkdirSync(outbox, { recursive: true });
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const safeTo = String(to).replace(/[^a-z0-9@._-]/gi, '_');
          const cleanHdr = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').trim();
          const crlf = (v) => String(v ?? '').replace(/\r?\n/g, '\r\n');
          const headers = [
            `From: ${cleanHdr(from)}`, `To: ${cleanHdr(to)}`, `Subject: ${cleanHdr(subject)}`,
            `Date: ${new Date().toUTCString()}`, 'MIME-Version: 1.0',
          ];
          const textLines = [
            'Content-Type: text/plain; charset=utf-8',
            'Content-Transfer-Encoding: 8bit',
            '',
            crlf(text),
          ];
          const altLines = (altBoundary) => [
            `--${altBoundary}`,
            ...textLines,
            `--${altBoundary}`,
            'Content-Type: text/html; charset=utf-8',
            'Content-Transfer-Encoding: 8bit',
            '',
            crlf(html),
            `--${altBoundary}--`,
          ];
          let eml;
          if (cal && html) {
            const mixedBoundary = `----studio-os-mix-${crypto.randomBytes(12).toString('hex')}`;
            const altBoundary = `----studio-os-alt-${crypto.randomBytes(12).toString('hex')}`;
            eml = [
              ...headers,
              `Content-Type: multipart/mixed; boundary="${mixedBoundary}"`,
              '',
              `--${mixedBoundary}`,
              `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
              '',
              ...altLines(altBoundary),
              `--${mixedBoundary}`,
              `Content-Type: text/calendar; method=${cal.method}; charset=utf-8`,
              `Content-Disposition: attachment; filename="${cal.filename}"`,
              'Content-Transfer-Encoding: 8bit',
              '',
              cal.content.replace(/\r\n$/, ''),
              `--${mixedBoundary}--`,
              '',
            ].join('\r\n');
          } else if (cal) {
            const boundary = `----studio-os-${crypto.randomBytes(12).toString('hex')}`;
            eml = [
              ...headers,
              `Content-Type: multipart/mixed; boundary="${boundary}"`,
              '',
              `--${boundary}`,
              ...textLines,
              `--${boundary}`,
              `Content-Type: text/calendar; method=${cal.method}; charset=utf-8`,
              `Content-Disposition: attachment; filename="${cal.filename}"`,
              'Content-Transfer-Encoding: 8bit',
              '',
              cal.content.replace(/\r\n$/, ''),
              `--${boundary}--`,
              '',
            ].join('\r\n');
          } else if (html) {
            const altBoundary = `----studio-os-alt-${crypto.randomBytes(12).toString('hex')}`;
            eml = [
              ...headers,
              `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
              '',
              ...altLines(altBoundary),
              '',
            ].join('\r\n');
          } else {
            eml = [
              ...headers,
              'Content-Type: text/plain; charset=utf-8', '', text,
            ].join('\r\n');
          }
          const counter = String(++seq).padStart(4, '0');
          fs.writeFileSync(path.join(outbox, `${stamp}_${counter}_${safeTo}.eml`), eml);
        }
        return true;
      } catch (err) {
        console.error('[mailer] send failed:', err.message);
        return false;
      }
    },
  };
}

// --- templates (plain text, keep it simple and readable) -------------------

export const emails = {
  bookingConfirmRequired({ studio, label, when, confirmUrl }) {
    const timeLine = when ? ` on ${when}` : '';
    return {
      subject: `Confirm your booking: ${label}${when ? ` - ${when}` : ''}`,
      text: `Hi,\n\nPlease confirm your request for ${label}${timeLine} at ${studio}:\n${confirmUrl}\n\nThis link expires in 30 minutes. No spot has been reserved and no credits have been used yet. If you didn't request this, you can safely ignore this email.\n\n${studio}`,
    };
  },
  bookingConfirmation({ studio, clientName, className, when, paidWith, magicUrl }) {
    return {
      subject: `Booked: ${className} — ${when}`,
      text: `Hi ${clientName},\n\nYou're booked for ${className} on ${when} at ${studio}.\nPayment: ${paidWith}.\n\nManage your bookings: ${magicUrl}\n\nSee you there!\n${studio}`,
    };
  },
  waitlisted({ studio, clientName, className, when, magicUrl }) {
    return {
      subject: `Waitlisted: ${className} — ${when}`,
      text: `Hi ${clientName},\n\nThe ${className} class on ${when} is full — you're on the waitlist. We'll email you if a spot opens.\n\nManage your bookings: ${magicUrl}\n\n${studio}`,
    };
  },
  cancellation({ studio, clientName, className, when, refunded }) {
    return {
      subject: `Cancelled: ${className} — ${when}`,
      text: `Hi ${clientName},\n\nYour booking for ${className} on ${when} was cancelled.${refunded ? ' Your credit has been returned.' : ''}\n\n${studio}`,
    };
  },
  waitlistPromotion({ studio, clientName, className, when, magicUrl }) {
    return {
      subject: `You're in! ${className} — ${when}`,
      text: `Hi ${clientName},\n\nA spot opened up: you're now booked for ${className} on ${when}.\n\nCan't make it? Cancel here: ${magicUrl}\n\n${studio}`,
    };
  },
  classCancelled({ studio, clientName, className, when }) {
    return {
      subject: `Class cancelled: ${className} — ${when}`,
      text: `Hi ${clientName},\n\nSorry — ${className} on ${when} has been cancelled by the studio. Any credit used has been returned.\n\n${studio}`,
    };
  },
  magicLink({ studio, clientName, magicUrl }) {
    return {
      subject: `${studio}: your booking management link`,
      text: `Hi ${clientName},\n\nUse this link to view and manage your bookings:\n${magicUrl}\n\nThe link is valid for 7 days.\n\n${studio}`,
    };
  },
  classReminder({ studio, clientName, className, when, magicUrl }) {
    const manage = magicUrl ? `\n\nManage your bookings: ${magicUrl}` : '';
    return {
      subject: `Reminder: ${className} - ${when}`,
      text: `Hi ${clientName},\n\nReminder: you're booked for ${className} on ${when} at ${studio}.${manage}\n\nSee you soon!\n${studio}`,
    };
  },
  passExpiring({ studio, clientName, passName, creditsRemaining, expiresOn, magicUrl }) {
    const manage = magicUrl ? `\n\nView your passes and book a class: ${magicUrl}` : '';
    return {
      subject: `Expiring soon: ${passName} (${expiresOn})`,
      text: `Hi ${clientName},\n\nYour ${passName} at ${studio} has ${creditsRemaining} credit${creditsRemaining === 1 ? '' : 's'} remaining and expires on ${expiresOn}.${manage}\n\n${studio}`,
    };
  },
  workshopConfirmation({ studio, clientName, workshopTitle, when, paymentNote, magicUrl }) {
    const manage = magicUrl ? `\n\nManage your account: ${magicUrl}` : '';
    return {
      subject: `Workshop registered: ${workshopTitle} - ${when}`,
      text: `Hi ${clientName},\n\nYou're registered for ${workshopTitle} (${when}) at ${studio}.\nPayment: ${paymentNote}.${manage}\n\nSee you there!\n${studio}`,
    };
  },
  workshopWaitlisted({ studio, clientName, workshopTitle, when, magicUrl }) {
    const manage = magicUrl ? `\n\nManage your account: ${magicUrl}` : '';
    return {
      subject: `Workshop waitlist: ${workshopTitle} - ${when}`,
      text: `Hi ${clientName},\n\n${workshopTitle} (${when}) is currently full, so you are on the waitlist. We will email you if a spot opens up.${manage}\n\n${studio}`,
    };
  },
  workshopWaitlistPromotion({ studio, clientName, workshopTitle, when, magicUrl }) {
    const manage = magicUrl ? `\n\nManage your account: ${magicUrl}` : '';
    return {
      subject: `Workshop spot opened: ${workshopTitle} - ${when}`,
      text: `Hi ${clientName},\n\nA spot opened up: you are now registered for ${workshopTitle} (${when}) at ${studio}.${manage}\n\n${studio}`,
    };
  },
  workshopCancellation({ studio, clientName, workshopTitle, when }) {
    return {
      subject: `Workshop registration cancelled: ${workshopTitle} - ${when}`,
      text: `Hi ${clientName},\n\nYour registration for ${workshopTitle} (${when}) at ${studio} has been cancelled.\n\n${studio}`,
    };
  },
  giftCardReceived({ studio, recipientName, purchaserEmail, code, amountFormatted, message, buyUrl }) {
    const greeting = recipientName ? `Hi ${recipientName},` : 'Hi there,';
    const fromLine = purchaserEmail ? ` from ${purchaserEmail}` : '';
    const msgBlock = message ? `\n\nPersonal message:\n${message}` : '';
    const useBlock = buyUrl ? `\n\nRedeem your gift card on class passes here: ${buyUrl}` : '';
    return {
      subject: `You received a ${amountFormatted} gift card for ${studio}`,
      text: `${greeting}\n\nYou've received a ${amountFormatted} digital gift card${fromLine} for ${studio}!${msgBlock}\n\nGift card code: ${code}${useBlock}\n\n${studio}`,
    };
  },
  appointmentConfirmation({ studio, clientName, typeName, instructorName, when, locationName, paymentNote, magicUrl }) {
    const withInst = instructorName ? ` with ${instructorName}` : '';
    const atLoc = locationName ? ` (${locationName})` : '';
    const manage = magicUrl ? `\n\nManage your account: ${magicUrl}` : '';
    return {
      subject: `Private session booked: ${typeName} - ${when}`,
      text: `Hi ${clientName},\n\nYour private session ${typeName}${withInst} is booked for ${when} at ${studio}${atLoc}.\nPayment: ${paymentNote}.${manage}\n\nSee you there!\n${studio}`,
    };
  },
  appointmentCancelled({ studio, clientName, typeName, instructorName, when }) {
    const withInst = instructorName ? ` with ${instructorName}` : '';
    return {
      subject: `Private session cancelled: ${typeName} - ${when}`,
      text: `Hi ${clientName},\n\nYour private session ${typeName}${withInst} on ${when} at ${studio} has been cancelled.\n\n${studio}`,
    };
  },
};
