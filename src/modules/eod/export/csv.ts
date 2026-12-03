/**
 * RFC 4180 CSV for GM exports.
 *
 * - CRLF line endings; a UTF-8 byte-order mark so Excel reads accented names correctly.
 * - Numbers are written unquoted. Missing numbers are empty cells, never 0.
 * - Text is always quoted, with embedded quotes doubled.
 * - Text that a spreadsheet could read as a formula (leading = + - @, tab or CR) gets a leading
 *   apostrophe, so "=HYPERLINK(...)" in a submitted field is shown as text, not executed.
 */

export type CsvCell = string | number | boolean | null | undefined;

const UTF8_BOM = '\uFEFF';
const FORMULA_LEAD = /^[=+\-@\t\r]/;

export function escapeText(text: string): string {
  const guarded = FORMULA_LEAD.test(text) ? `'${text}` : text;
  return `"${guarded.replace(/"/g, '""')}"`;
}

export function formatCsvCell(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return escapeText(value);
}

export function toCsv(headers: string[], rows: CsvCell[][]): string {
  const lines = [headers.map((h) => escapeText(h)).join(',')];
  for (const row of rows) {
    if (row.length !== headers.length) {
      throw new Error(`CSV row has ${row.length} cells but there are ${headers.length} headers`);
    }
    lines.push(row.map(formatCsvCell).join(','));
  }
  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}
