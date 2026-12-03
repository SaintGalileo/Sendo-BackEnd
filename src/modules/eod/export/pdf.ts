/**
 * PDF rendering for GM exports (landscape A4, repeated headers, page-number footer).
 *
 * Fonts: pdfkit's built-in Helvetica only covers WinAnsi, which drops names such as "Enwọñọ".
 * The DejaVu Sans TTF files (dejavu-fonts-ttf, licence in its README) cover the full Latin
 * range needed for Nigerian names and addresses.
 *
 * Wrapping is done here rather than by pdfkit, so long tokens (for example a URL or a
 * pasted string with no spaces) break inside the cell instead of running into the next column.
 */
import PDFDocument from 'pdfkit';

import type { ExportTable } from './dataset';
import type { CsvCell } from './csv';

const REGULAR_FONT = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf');
const BOLD_FONT = require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf');

const MARGIN = 28;
const CELL_PAD = 3;
const FOOTER_RESERVE = 22;
const HEADER_FONT_SIZE = 7.5;

function cellText(value: CsvCell): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return value;
}

/** Breaks text into lines that fit `width`. Spaces are preferred; over-long tokens are split by character. */
export function wrapLines(doc: PDFKit.PDFDocument, text: string, width: number): string[] {
  const lines: string[] = [];
  const paragraphs = text.split(/\r?\n/);
  for (const paragraph of paragraphs) {
    const words = paragraph.split(/\s+/).filter((w) => w.length > 0);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (doc.widthOfString(candidate) <= width) {
        current = candidate;
        continue;
      }
      if (current) lines.push(current);
      current = '';
      // A single token wider than the cell: split it character by character.
      let chunk = '';
      for (const ch of word) {
        if (doc.widthOfString(chunk + ch) > width && chunk) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      current = chunk;
    }
    if (current) lines.push(current);
  }
  return lines;
}

export function renderPdf(table: ExportTable): Promise<Buffer> {
  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin: MARGIN,
    bufferPages: true,
    info: { Title: table.title, Author: 'SENDO Admin', Creator: 'SENDO Admin' },
  });
  doc.registerFont('Body', REGULAR_FONT);
  doc.registerFont('Heading', BOLD_FONT);

  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const usableWidth = doc.page.width - MARGIN * 2;
  const totalWeight = table.widths.reduce((a, b) => a + b, 0);
  const colWidths = table.widths.map((w) => (w / totalWeight) * usableWidth);
  const colX: number[] = [];
  colWidths.reduce((x, w) => {
    colX.push(x);
    return x + w;
  }, MARGIN);
  const bodySize = table.dataset === 'daily' ? 7 : 6.5;
  const lineHeight = bodySize * 1.25;
  const bottomLimit = doc.page.height - MARGIN - FOOTER_RESERVE;

  const drawHeader = (y: number): number => {
    const headerLines = table.headers.map((h, i) => wrapLines(doc, h, colWidths[i] - CELL_PAD * 2));
    const height = Math.max(...headerLines.map((l) => l.length)) * (HEADER_FONT_SIZE * 1.25) + CELL_PAD * 2;
    doc.save().rect(MARGIN, y, usableWidth, height).fill('#eef2f6').restore();
    doc.font('Heading').fontSize(HEADER_FONT_SIZE).fillColor('#111827');
    headerLines.forEach((lines, i) => {
      lines.forEach((line, n) => {
        doc.text(line, colX[i] + CELL_PAD, y + CELL_PAD + n * HEADER_FONT_SIZE * 1.25, { lineBreak: false });
      });
    });
    return y + height;
  };

  // Title block
  doc.font('Heading').fontSize(14).fillColor('#111827').text(table.title, MARGIN, MARGIN, { lineBreak: false });
  doc.font('Body').fontSize(8).fillColor('#4b5563').text(table.subtitle, MARGIN, MARGIN + 20, { lineBreak: false });
  doc
    .font('Body')
    .fontSize(7)
    .fillColor('#4b5563')
    .text(
      'Blank cells mean not submitted or not applicable. They are not zero. Missing = no record after the 8:00 PM West African Time cutoff.',
      MARGIN,
      MARGIN + 32,
      { lineBreak: false },
    );

  let y = drawHeader(MARGIN + 46);

  if (table.rows.length === 0) {
    doc.font('Body').fontSize(9).fillColor('#111827').text('No records for this selection.', MARGIN, y + 8, { lineBreak: false });
  }

  for (const row of table.rows) {
    const cells = row.map((value, i) => wrapLines(doc, cellText(value), colWidths[i] - CELL_PAD * 2));
    const rowLines = Math.max(1, ...cells.map((c) => c.length));
    const rowHeight = rowLines * lineHeight + CELL_PAD * 2;

    if (y + rowHeight > bottomLimit) {
      doc.addPage();
      y = drawHeader(MARGIN);
    }

    doc.font('Body').fontSize(bodySize).fillColor('#111827');
    cells.forEach((lines, i) => {
      lines.forEach((line, n) => {
        doc.text(line, colX[i] + CELL_PAD, y + CELL_PAD + n * lineHeight, { lineBreak: false });
      });
    });
    doc
      .save()
      .moveTo(MARGIN, y + rowHeight)
      .lineTo(MARGIN + usableWidth, y + rowHeight)
      .lineWidth(0.3)
      .strokeColor('#d1d5db')
      .stroke()
      .restore();
    y += rowHeight;
  }

  // Footer on every page. Margins are zeroed while drawing so pdfkit does not start a new page.
  const range = doc.bufferedPageRange();
  const pageCount = range.count;
  for (let i = 0; i < pageCount; i += 1) {
    doc.switchToPage(range.start + i);
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc
      .font('Body')
      .fontSize(7)
      .fillColor('#6b7280')
      .text(`SENDO Admin · ${table.title} · West African Time (WAT) · Confidential`, MARGIN, doc.page.height - 16, {
        lineBreak: false,
      });
    doc.text(`Page ${i + 1} of ${pageCount}`, MARGIN, doc.page.height - 16, {
      width: usableWidth,
      align: 'right',
      lineBreak: false,
    });
    doc.page.margins.bottom = savedBottom;
  }

  doc.end();
  return finished;
}
