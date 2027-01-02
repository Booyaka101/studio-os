// Zero-dependency inline SVG chart builders. All text and attributes are escaped.
import { escapeHtml } from './branding.js';

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function fmt2(n) {
  return Number(n).toFixed(2).replace(/\.00$/, '');
}

function emptySvg(width, height, label, message) {
  const w = Math.max(120, Math.round(num(width, 560)));
  const h = Math.max(60, Math.round(num(height, 110)));
  const safeLabel = escapeHtml(label || 'Chart');
  const safeMsg = escapeHtml(message || 'No data yet');
  const baselineY = h - 22;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="${safeLabel}" class="svg-chart svg-chart-empty" style="display:block;max-width:100%;">`
    + `<title>${safeLabel}</title>`
    + `<line x1="16" y1="${baselineY}" x2="${w - 16}" y2="${baselineY}" stroke="var(--border-strong, rgba(15,15,20,0.16))" stroke-width="1" stroke-dasharray="4 4"/>`
    + `<text x="${w / 2}" y="${Math.round(h / 2)}" text-anchor="middle" fill="var(--ink-3, #71717a)" font-size="12" font-family="system-ui,-apple-system,sans-serif">${safeMsg}</text>`
    + `</svg>`;
}

/**
 * Build a smooth sparkline SVG with translucent area fill, baseline, and per-point tooltips.
 */
export function buildSparklineSvg(points, {
  width = 560,
  height = 110,
  label = 'Trend',
  formatValue,
} = {}) {
  const w = Math.max(200, Math.round(num(width, 560)));
  const h = Math.max(70, Math.round(num(height, 110)));
  const safeLabel = escapeHtml(label);
  const items = Array.isArray(points) ? points : [];

  const values = items.map((p) => {
    if (typeof p === 'number') return Math.max(0, num(p, 0));
    return Math.max(0, num(p?.value ?? p?.amountCents ?? 0, 0));
  });
  const maxVal = values.length ? Math.max(...values) : 0;

  if (!items.length || maxVal <= 0) {
    return emptySvg(w, h, label, 'No revenue recorded in this period');
  }

  const fmt = typeof formatValue === 'function' ? formatValue : (v) => String(v);
  const padX = 16;
  const padTop = 14;
  const padBottom = 24;
  const plotW = w - padX * 2;
  const plotH = Math.max(16, h - padTop - padBottom);
  const baseY = padTop + plotH;

  const coords = items.map((p, idx) => {
    const x = items.length === 1
      ? padX + plotW / 2
      : padX + (idx / (items.length - 1)) * plotW;
    const val = values[idx];
    const y = baseY - (val / maxVal) * plotH;
    const ptLabel = typeof p === 'object' && p !== null
      ? (p.label || p.day || `#${idx + 1}`)
      : `#${idx + 1}`;
    return { x, y, val, ptLabel: String(ptLabel) };
  });

  // Smooth cubic bezier segments clamped to [padTop, baseY] so curves never dip below baseline.
  let linePath;
  if (coords.length === 1) {
    linePath = `M ${fmt2(padX)} ${fmt2(coords[0].y)} L ${fmt2(w - padX)} ${fmt2(coords[0].y)}`;
  } else {
    const segs = [`M ${fmt2(coords[0].x)} ${fmt2(coords[0].y)}`];
    for (let i = 0; i < coords.length - 1; i++) {
      const p0 = coords[Math.max(0, i - 1)];
      const p1 = coords[i];
      const p2 = coords[i + 1];
      const p3 = coords[Math.min(coords.length - 1, i + 2)];
      const cx1 = p1.x + (p2.x - p0.x) / 6;
      const cy1 = Math.max(padTop, Math.min(baseY, p1.y + (p2.y - p0.y) / 6));
      const cx2 = p2.x - (p3.x - p1.x) / 6;
      const cy2 = Math.max(padTop, Math.min(baseY, p2.y - (p3.y - p1.y) / 6));
      segs.push(`C ${fmt2(cx1)} ${fmt2(cy1)}, ${fmt2(cx2)} ${fmt2(cy2)}, ${fmt2(p2.x)} ${fmt2(p2.y)}`);
    }
    linePath = segs.join(' ');
  }

  const firstX = coords.length === 1 ? padX : coords[0].x;
  const lastX = coords.length === 1 ? w - padX : coords[coords.length - 1].x;
  const areaPath = `${linePath} L ${fmt2(lastX)} ${fmt2(baseY)} L ${fmt2(firstX)} ${fmt2(baseY)} Z`;

  const dots = coords.map((c) => {
    const tip = escapeHtml(`${c.ptLabel}: ${fmt(c.val)}`);
    return `<circle cx="${fmt2(c.x)}" cy="${fmt2(c.y)}" r="3.5" fill="var(--brand-color, #d94e2a)" stroke="var(--surface-2, #ffffff)" stroke-width="1.5"><title>${tip}</title></circle>`;
  }).join('');

  const tickIndices = coords.length <= 2
    ? coords.map((_, i) => i)
    : [0, Math.floor((coords.length - 1) / 2), coords.length - 1];
  const uniqueTicks = [...new Set(tickIndices)];
  const xLabels = uniqueTicks.map((idx, pos) => {
    const c = coords[idx];
    const anchor = pos === 0 && coords.length > 1 ? 'start'
      : (pos === uniqueTicks.length - 1 && coords.length > 1 ? 'end' : 'middle');
    return `<text x="${fmt2(c.x)}" y="${h - 6}" text-anchor="${anchor}" fill="var(--ink-3, #71717a)" font-size="10" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace">${escapeHtml(c.ptLabel)}</text>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="${safeLabel}" class="svg-chart svg-sparkline" style="display:block;max-width:100%;">`
    + `<title>${safeLabel}</title>`
    + `<line x1="${padX}" y1="${baseY}" x2="${w - padX}" y2="${baseY}" stroke="var(--border-strong, rgba(15,15,20,0.16))" stroke-width="1"/>`
    + `<path d="${areaPath}" fill="var(--brand-color, #d94e2a)" fill-opacity="0.14"/>`
    + `<path d="${linePath}" fill="none" stroke="var(--brand-color, #d94e2a)" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/>`
    + dots
    + xLabels
    + `</svg>`;
}

/**
 * Build a labeled vertical bar chart SVG with axis baseline and per-bar tooltips.
 */
export function buildBarChartSvg(bars, {
  width = 640,
  height = 190,
  formatValue,
  label = 'Monthly revenue',
} = {}) {
  const w = Math.max(240, Math.round(num(width, 640)));
  const h = Math.max(100, Math.round(num(height, 190)));
  const safeLabel = escapeHtml(label);
  const items = Array.isArray(bars) ? bars : [];
  const values = items.map((b) => Math.max(0, num(b?.value ?? b?.totalCents ?? b?.amountCents ?? 0, 0)));
  const maxVal = values.length ? Math.max(...values) : 0;

  if (!items.length || maxVal <= 0) {
    return emptySvg(w, h, label, 'No monthly revenue recorded yet');
  }

  const fmt = typeof formatValue === 'function' ? formatValue : (v) => String(v);
  const padX = 20;
  const padTop = 22;
  const padBottom = 28;
  const plotW = w - padX * 2;
  const plotH = Math.max(24, h - padTop - padBottom);
  const baseY = padTop + plotH;

  const midY = padTop + plotH / 2;
  const slotW = plotW / items.length;
  const barW = Math.max(12, Math.min(54, slotW * 0.56));

  const barNodes = items.map((b, idx) => {
    const val = values[idx];
    const barH = val > 0 ? Math.max(3, (val / maxVal) * plotH) : 0;
    const x = padX + idx * slotW + (slotW - barW) / 2;
    const y = baseY - barH;
    const barLabel = String(b?.label ?? b?.month ?? `#${idx + 1}`);
    const formattedVal = fmt(val);
    const tip = escapeHtml(`${barLabel}: ${formattedVal}`);
    const valText = items.length <= 12 && val > 0
      ? `<text x="${fmt2(x + barW / 2)}" y="${fmt2(Math.max(12, y - 5))}" text-anchor="middle" fill="var(--ink-2, #52525b)" font-size="10" font-weight="600" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace">${escapeHtml(formattedVal)}</text>`
      : '';
    return `<g>`
      + `<rect x="${fmt2(x)}" y="${fmt2(y)}" width="${fmt2(barW)}" height="${fmt2(barH)}" rx="4" fill="var(--brand-color, #d94e2a)"><title>${tip}</title></rect>`
      + valText
      + `<text x="${fmt2(x + barW / 2)}" y="${h - 8}" text-anchor="middle" fill="var(--ink-3, #71717a)" font-size="11" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace">${escapeHtml(barLabel)}</text>`
      + `</g>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="${safeLabel}" class="svg-chart svg-bar-chart" style="display:block;max-width:100%;">`
    + `<title>${safeLabel}</title>`
    + `<line x1="${padX}" y1="${fmt2(midY)}" x2="${w - padX}" y2="${fmt2(midY)}" stroke="var(--border, rgba(15,15,20,0.08))" stroke-width="1" stroke-dasharray="3 3"/>`
    + `<line x1="${padX}" y1="${baseY}" x2="${w - padX}" y2="${baseY}" stroke="var(--border-strong, rgba(15,15,20,0.16))" stroke-width="1"/>`
    + barNodes
    + `</svg>`;
}

function pctColor(pct) {
  if (pct >= 80) return 'var(--forest, #15803d)';
  if (pct >= 45) return 'var(--brand-color, #d94e2a)';
  if (pct > 0) return 'var(--ochre, #b45309)';
  return 'var(--switch-off, #d4d4d8)';
}

/**
 * Build horizontal percentage fill-rate bars with color coding and tooltips.
 */
export function buildHorizontalBarsSvg(items, {
  width = 560,
  barHeight = 28,
  label = 'Class utilization',
} = {}) {
  const w = Math.max(240, Math.round(num(width, 560)));
  const rowH = Math.max(20, Math.round(num(barHeight, 28)));
  const rows = Array.isArray(items) ? items : [];
  const safeLabel = escapeHtml(label);

  if (!rows.length) {
    return emptySvg(w, 90, label, 'No scheduled classes in this window');
  }

  const gap = 10;
  const padY = 10;
  const labelColW = Math.min(180, Math.round(w * 0.34));
  const pctColW = 48;
  const trackX = labelColW + 10;
  const trackW = Math.max(60, w - trackX - pctColW - 10);
  const trackH = Math.max(10, Math.min(18, rowH - 10));
  const totalH = padY * 2 + rows.length * rowH + Math.max(0, rows.length - 1) * gap;

  const rowNodes = rows.map((item, idx) => {
    const rawName = String(item?.className ?? item?.class_name ?? item?.label ?? `Class ${idx + 1}`);
    const shortName = rawName.length > 24 ? `${rawName.slice(0, 22)}..` : rawName;
    const rawPct = Math.round(num(item?.pct ?? 0, 0));
    const clampedPct = Math.max(0, Math.min(100, rawPct));
    const fillW = clampedPct > 0 ? Math.max(4, (clampedPct / 100) * trackW) : 0;
    const y = padY + idx * (rowH + gap);
    const trackY = y + (rowH - trackH) / 2;
    const textY = y + rowH / 2 + 4;
    const color = pctColor(clampedPct);
    const hasCounts = item?.booked !== undefined && item?.capacity !== undefined;
    const tipText = hasCounts
      ? `${rawName}: ${rawPct}% (${num(item.booked, 0)}/${num(item.capacity, 0)} spots)`
      : `${rawName}: ${rawPct}%`;
    const tip = escapeHtml(tipText);

    return `<g>`
      + `<title>${tip}</title>`
      + `<text x="4" y="${fmt2(textY)}" fill="var(--ink, #111113)" font-size="12" font-weight="500" font-family="system-ui,-apple-system,sans-serif">${escapeHtml(shortName)}</text>`
      + `<rect x="${trackX}" y="${fmt2(trackY)}" width="${trackW}" height="${trackH}" rx="5" fill="var(--surface-subtle, #f1f1f3)"/>`
      + (fillW > 0
        ? `<rect x="${trackX}" y="${fmt2(trackY)}" width="${fmt2(fillW)}" height="${trackH}" rx="5" fill="${color}"/>`
        : '')
      + `<text x="${w - 4}" y="${fmt2(textY)}" text-anchor="end" fill="var(--ink-2, #52525b)" font-size="12" font-weight="600" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace">${rawPct}%</text>`
      + `</g>`;
  }).join('');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${totalH}" width="100%" height="${totalH}" role="img" aria-label="${safeLabel}" class="svg-chart svg-horizontal-bars" style="display:block;max-width:100%;">`
    + `<title>${safeLabel}</title>`
    + rowNodes
    + `</svg>`;
}
