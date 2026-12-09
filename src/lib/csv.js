// RFC-4180 CSV helpers with spreadsheet formula-injection neutralization.

const FORMULA_PREFIX_RE = /^[\s\uFEFF]*[=+\-@\t\r]/;

/**
 * Neutralize spreadsheet formula triggers (=, +, -, @, tab, CR, with optional leading
 * whitespace or UTF-8 BOM) and format as an RFC-4180 quoted CSV cell.
 */
export function csvCell(value) {
  let str = String(value ?? '');
  if (FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Serialize headers and rows (arrays of values or objects keyed by header) to RFC-4180 CSV.
 */
export function toCsv(headers, rows = []) {
  if (!Array.isArray(headers) || headers.length === 0) return '';
  const lines = [headers.map((h) => csvCell(h)).join(',')];
  for (const row of rows) {
    if (Array.isArray(row)) {
      lines.push(row.map((v) => csvCell(v)).join(','));
    } else if (row && typeof row === 'object') {
      lines.push(headers.map((h) => csvCell(row[h])).join(','));
    }
  }
  return lines.join('\r\n');
}
