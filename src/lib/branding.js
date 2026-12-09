// Studio branding sanitization, safe Markdown, and branded HTML email rendering helpers.
import { marked } from 'marked';
import { getSetting } from '../db/index.js';

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DANGEROUS_TAG_PAIR_RE = /<(script|style|iframe|object|embed|svg|math)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const DANGEROUS_TAG_SINGLE_RE = /<\/?(script|style|iframe|object|embed|svg|math)\b[^>]*>/gi;
const EVENT_HANDLER_ATTR_RE = /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const URL_ATTR_RE = /\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

const NAMED_ENTITIES = {
  colon: ':',
  tab: '\t',
  newline: '\n',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decodeHtmlEntities(str) {
  return String(str ?? '')
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&([a-z]+);/gi, (m, name) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

function isSafeMarkdownUrl(rawUrl, attrName) {
  const decoded = decodeHtmlEntities(rawUrl);
  // Strip control characters and whitespace that browsers ignore when parsing URL schemes.
  const compact = decoded.replace(/[\u0000-\u0020\u007f]+/g, '');
  if (!compact) return false;
  if (attrName === 'href' && (compact.startsWith('#') || compact.startsWith('?'))) return true;
  if (compact.startsWith('/') && !compact.startsWith('//') && !compact.startsWith('/\\')) return true;
  const schemeMatch = compact.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (attrName === 'src') return scheme === 'http' || scheme === 'https';
    return scheme === 'http' || scheme === 'https' || scheme === 'mailto' || scheme === 'tel';
  }
  return !compact.startsWith('//');
}

/**
 * Validate a 6-digit hex color (#rrggbb). Returns lowercase hex or fallback.
 */
export function sanitizeBrandColor(hex, fallback = '#4f7cac') {
  const val = String(hex ?? '').trim();
  if (HEX_COLOR_RE.test(val)) return val.toLowerCase();
  const fb = String(fallback ?? '').trim();
  return HEX_COLOR_RE.test(fb) ? fb.toLowerCase() : '#4f7cac';
}

/**
 * Validate an external HTTP/HTTPS URL. Allows empty string or http:/https: URLs only;
 * rejects javascript:, data:, vbscript:, relative paths, or malformed URLs.
 */
export function sanitizeHttpUrl(url) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * Escape HTML special characters so untrusted text is safe inside HTML nodes and attributes.
 */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatEmailParagraphs(text) {
  const blocks = String(text ?? '')
    .split(/\r?\n\s*\r?\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (!blocks.length) return '<p style="margin:0 0 16px 0;"></p>';
  return blocks
    .map((block) => {
      const inner = escapeHtml(block).replace(/\r?\n/g, '<br>');
      return `<p style="margin:0 0 16px 0;color:#1f2937;font-size:15px;line-height:1.6;">${inner}</p>`;
    })
    .join('\n');
}

/**
 * Render a clean responsive table-based HTML email with brand header, body paragraphs,
 * optional CTA button, and studio address footer.
 */
export function renderBrandedEmailHtml({
  studio = 'Studio OS',
  brandColor = '#4f7cac',
  tagline = '',
  address = '',
  subject = '',
  text = '',
  ctaUrl = '',
  ctaLabel = 'View details',
} = {}) {
  const safeColor = sanitizeBrandColor(brandColor);
  const safeStudio = escapeHtml(studio || 'Studio OS');
  const safeTagline = tagline ? escapeHtml(String(tagline).trim()) : '';
  const safeAddress = address ? escapeHtml(String(address).trim()) : '';
  const safeSubject = escapeHtml(subject || '');
  const safeCtaUrl = sanitizeHttpUrl(ctaUrl);
  const safeCtaLabel = escapeHtml(ctaLabel || 'View details');

  const taglineRow = safeTagline
    ? `<div style="margin-top:4px;font-size:13px;color:rgba(255,255,255,0.9);font-weight:400;">${safeTagline}</div>`
    : '';

  const ctaBlock = safeCtaUrl
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 8px 0;">
        <tr>
          <td align="center" bgcolor="${safeColor}" style="border-radius:6px;background-color:${safeColor};">
            <a href="${escapeHtml(safeCtaUrl)}" target="_blank" rel="noopener" style="display:inline-block;padding:12px 22px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">${safeCtaLabel}</a>
          </td>
        </tr>
      </table>`
    : '';

  const addressLine = safeAddress
    ? `<div style="margin-top:4px;color:#6b7280;font-size:12px;">${safeAddress}</div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeSubject}</title>
</head>
<body style="margin:0;padding:0;background-color:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f3f4f6;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr>
            <td bgcolor="${safeColor}" style="background-color:${safeColor};padding:20px 24px;color:#ffffff;">
              <div style="font-size:20px;font-weight:700;letter-spacing:-0.01em;color:#ffffff;">${safeStudio}</div>
              ${taglineRow}
            </td>
          </tr>
          <tr>
            <td style="padding:24px 24px 16px 24px;background-color:#ffffff;">
              ${formatEmailParagraphs(text)}
              ${ctaBlock}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 24px;background-color:#f9fafb;border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px;line-height:1.5;">
              <strong style="color:#4b5563;">${safeStudio}</strong>
              ${addressLine}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * Render Markdown safely to HTML: blocks raw HTML tags / inline event handlers
 * and neutralizes javascript:, data:, vbscript:, and unknown URL schemes.
 */
export function renderSafeMarkdown(md, markedParse) {
  const raw = String(md ?? '');
  if (!raw.trim()) return '';

  let rendered;
  if (typeof markedParse === 'function') {
    rendered = markedParse(raw.replace(/</g, '&lt;'));
  } else {
    const renderer = new marked.Renderer();
    renderer.html = ({ text }) => escapeHtml(text);
    rendered = marked.parse(raw, { renderer });
  }

  return String(rendered ?? '')
    .replace(DANGEROUS_TAG_PAIR_RE, '')
    .replace(DANGEROUS_TAG_SINGLE_RE, '')
    .replace(/<[^>]+>/g, (tag) =>
      tag
        .replace(EVENT_HANDLER_ATTR_RE, '')
        .replace(URL_ATTR_RE, (full, attr, qDouble, qSingle, unquoted) => {
          const val = qDouble ?? qSingle ?? unquoted ?? '';
          const lowerAttr = attr.toLowerCase();
          if (isSafeMarkdownUrl(val, lowerAttr)) return full;
          return lowerAttr === 'href' ? `${attr}="#"` : `${attr}=""`;
        })
    );
}

export const buildBrandedEmailHtml = renderBrandedEmailHtml;

/**
 * Attach branded HTML rendering to a plain-text email template { subject, text }.
 */
export function withBrandedHtml(db, tpl, { ctaUrl = '', ctaLabel = '' } = {}) {
  const studio = getSetting(db, 'studio_name', 'Studio OS') || 'Studio OS';
  const brandColor = sanitizeBrandColor(getSetting(db, 'brand_color', '#4f7cac'));
  const tagline = getSetting(db, 'studio_tagline', '');
  const address = getSetting(db, 'studio_address', '');
  const html = renderBrandedEmailHtml({
    studio,
    brandColor,
    tagline,
    address,
    subject: tpl.subject,
    text: tpl.text,
    ctaUrl,
    ctaLabel,
  });
  return { ...tpl, html };
}
