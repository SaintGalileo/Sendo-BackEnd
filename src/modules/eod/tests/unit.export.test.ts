import PDFDocument from 'pdfkit';
import { describe, expect, it } from 'vitest';

import { formatCsvCell, toCsv } from '../export/csv';
import { renderPdf, wrapLines } from '../export/pdf';
import type { ExportTable } from '../export/dataset';
import { parseMemberSpec } from '../../../scripts/seed_team_members';

describe('CSV (RFC 4180)', () => {
  it('starts with a UTF-8 byte-order mark and uses CRLF line endings', () => {
    const csv = toCsv(['A'], [['x']]);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toBe('\uFEFF"A"\r\n"x"\r\n');
  });

  it('writes numbers unquoted and missing numbers as empty cells, never 0', () => {
    expect(formatCsvCell(0)).toBe('0');
    expect(formatCsvCell(12)).toBe('12');
    expect(formatCsvCell(null)).toBe('');
    expect(formatCsvCell(undefined)).toBe('');
    expect(formatCsvCell(Number.NaN)).toBe('');
  });

  it('quotes text and doubles embedded quotes, commas and line breaks stay inside the cell', () => {
    expect(formatCsvCell('He said "hi", then\nleft')).toBe('"He said ""hi"", then\nleft"');
  });

  it('neutralises spreadsheet formulas by prefixing an apostrophe', () => {
    expect(formatCsvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"');
    expect(formatCsvCell('+1-555')).toBe('"\'+1-555"');
    expect(formatCsvCell('-2+3')).toBe('"\'-2+3"');
    expect(formatCsvCell('@SUM(A1)')).toBe('"\'@SUM(A1)"');
    expect(formatCsvCell('\tcmd')).toBe('"\'\tcmd"');
    expect(formatCsvCell('\rcmd')).toBe('"\'\rcmd"');
  });

  it('leaves ordinary text alone, including accented names', () => {
    expect(formatCsvCell('Enwọñọ Ntuk')).toBe('"Enwọñọ Ntuk"');
  });

  it('refuses a row whose width does not match the headers', () => {
    expect(() => toCsv(['A', 'B'], [['only one']])).toThrow(/cells/);
  });
});

describe('PDF text wrapping', () => {
  it('breaks a long token across lines instead of letting it run past the cell', () => {
    const doc = new PDFDocument();
    const token = 'https://www.instagram.com/p/' + 'abcdefghij'.repeat(12);
    const width = 60;
    const lines = wrapLines(doc, token, width);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(doc.widthOfString(line)).toBeLessThanOrEqual(width + 0.001);
    }
    expect(lines.join('')).toBe(token);
    doc.end();
  });

  it('keeps words whole when they fit and respects paragraph breaks', () => {
    const doc = new PDFDocument();
    const lines = wrapLines(doc, 'short words here\n\nsecond paragraph', 1000);
    expect(lines).toEqual(['short words here', '', 'second paragraph']);
    doc.end();
  });
});

describe('PDF rendering', () => {
  const table: ExportTable = {
    dataset: 'daily',
    title: 'EOD Pulse: daily',
    subtitle: '2026-11-30 to 2026-12-03 (West African Time)',
    headers: ['Date', 'Name', 'Merchants contacted', 'Issues faced'],
    widths: [10, 12, 8, 20],
    rows: Array.from({ length: 220 }, (_, i) => [
      '2026-12-03',
      'Enwọñọ Ntuk',
      i % 3 === 0 ? null : i,
      'https://example.com/' + 'x'.repeat(120),
    ]),
  };

  it('produces a multi-page PDF with a valid header and page footers', async () => {
    const pdf = await renderPdf(table);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const text = pdf.toString('latin1');
    const pages = (text.match(/\/Type\s*\/Page[^s]/g) ?? []).length;
    expect(pages).toBeGreaterThan(1);
    expect(pdf.length).toBeGreaterThan(5000);
  });

  it('renders an empty selection without failing', async () => {
    const pdf = await renderPdf({ ...table, rows: [] });
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });
});

describe('seed roster argument parsing', () => {
  it('parses a City Admin with a city', () => {
    expect(parseMemberSpec('Blairbalogun@Gmail.com|city_admin|Uyo|Blair Balogun')).toEqual({
      email: 'blairbalogun@gmail.com',
      pulseRole: 'city_admin',
      city: 'Uyo',
      displayName: 'Blair Balogun',
    });
  });

  it('parses an Engineer with no city, using "-" or blank', () => {
    expect(parseMemberSpec('officiallinkedapp@gmail.com|engineer|-|Mr. Daniel').city).toBeNull();
    expect(parseMemberSpec('officiallinkedapp@gmail.com|engineer||Mr. Daniel').city).toBeNull();
  });

  it('rejects bad roles, bad cities, cities on Engineers, and malformed lines', () => {
    expect(() => parseMemberSpec('a@b.co|admin|Uyo|X')).toThrow(/pulse_role/);
    expect(() => parseMemberSpec('a@b.co|city_admin|Lagos|X')).toThrow(/needs a city/);
    expect(() => parseMemberSpec('a@b.co|engineer|Uyo|X')).toThrow(/must not have a city/);
    expect(() => parseMemberSpec('not-an-email|engineer|-|X')).toThrow(/Invalid email/);
    expect(() => parseMemberSpec('a@b.co|engineer|-')).toThrow(/Expected/);
  });
});
