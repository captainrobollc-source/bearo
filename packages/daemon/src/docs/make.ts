/**
 * Builders for files Bearo makes from structured content: Excel workbooks, CSV and PowerPoint decks.
 * (Word, PDF, HTML, Markdown and text come from Markdown through drafts.renderDraft.)
 */
import fs from 'node:fs';
import path from 'node:path';

export interface SheetSpec {
  name?: string;
  /** Rows of cells as text; the first row is the header. */
  rows: string[][];
  /** Column widths in characters; worked out from the content when left out. */
  widths?: number[];
}

export interface SlideSpec {
  title?: string;
  bullets?: string[];
  text?: string;
  notes?: string;
  /** An image file to show (already checked to be one Bearo may read). */
  image?: string;
}

export const MAX_ROWS = 20_000;
export const MAX_SLIDES = 60;

type Cell = { value: unknown; numFmt?: string };

/**
 * What a cell's text means: a number, money, a percentage, a date, TRUE/FALSE or a formula ("=SUM(B2:B9)").
 * Text that only looks like a number but isn't one (a ZIP code "02134", a phone number) stays text, and a
 * leading ' keeps anything exactly as typed.
 */
export function parseCell(raw: unknown): Cell {
  if (raw === null || raw === undefined) return { value: null };
  if (typeof raw === 'number' || typeof raw === 'boolean') return { value: raw };
  const s = String(raw);
  const t = s.trim();
  if (!t) return { value: null };
  if (t.startsWith("'")) return { value: s.trim().slice(1) };
  if (t.startsWith('=') && t.length > 1) return { value: { formula: t.slice(1) } };
  if (t === 'TRUE' || t === 'FALSE') return { value: t === 'TRUE' };
  // A plain number, but not one with a leading zero (an ID or ZIP code) or 12+ digits long: Excel shows those in
  // scientific notation (1.23457E+11), which is never what a tracking, account or card-like number should read as.
  if (/^-?(0|[1-9]\d{0,10})(\.\d+)?$/.test(t)) return { value: Number(t) };
  const money = t.match(/^(-)?\$(-)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/);
  if (money) {
    const n = Number(money[3]!.replace(/,/g, '')) * (money[1] || money[2] ? -1 : 1);
    return { value: n, numFmt: '"$"#,##0.00' };
  }
  if (/^-?(?:\d{1,3}(?:,\d{3})+)(\.\d+)?$/.test(t)) return { value: Number(t.replace(/,/g, '')), numFmt: t.includes('.') ? '#,##0.00' : '#,##0' };
  const pct = t.match(/^(-?\d+(?:\.\d+)?)%$/);
  if (pct) return { value: Number(pct[1]) / 100, numFmt: pct[1]!.includes('.') ? '0.0%' : '0%' };
  const date = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (date) {
    const d = new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3])));
    if (d.getUTCMonth() === Number(date[2]) - 1) return { value: d, numFmt: 'yyyy-mm-dd' };
  }
  return { value: s };
}

/** Excel's rules for sheet names: at most 31 characters, none of \ / ? * [ ] :, unique in the workbook. */
function sheetName(want: string, used: Set<string>): string {
  const base = want.replace(/[\\/?*[\]:]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Sheet';
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  used.add(name.toLowerCase());
  return name;
}

export async function buildXlsx(sheets: SheetSpec[]): Promise<Buffer> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Bearo';
  wb.created = new Date();
  const used = new Set<string>();
  sheets.forEach((sh, i) => {
    const ws = wb.addWorksheet(sheetName(sh.name || `Sheet${i + 1}`, used));
    const widths: number[] = [];
    sh.rows.forEach((r, ri) => {
      const cells = r.map(parseCell);
      const row = ws.addRow(cells.map((c) => c.value));
      cells.forEach((c, ci) => {
        if (c.numFmt) row.getCell(ci + 1).numFmt = c.numFmt;
        const len = String(r[ci] ?? '').length;
        widths[ci] = Math.max(widths[ci] ?? 0, ri === 0 ? len + 2 : len);
      });
    });
    if (sh.rows.length > 1) {
      ws.getRow(1).font = { bold: true };
      ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF3F8' } };
      ws.views = [{ state: 'frozen', ySplit: 1 }];
      const cols = Math.max(...sh.rows.map((r) => r.length));
      if (cols > 0) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols } };
    }
    widths.forEach((w, ci) => {
      ws.getColumn(ci + 1).width = Math.min(60, Math.max(8, sh.widths?.[ci] ?? w + 2));
    });
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** A CSV that opens cleanly in Excel: UTF-8 with a byte-order mark, and cells that would run as formulas made inert. */
export function buildCsv(sheet: SheetSpec): Buffer {
  const cell = (raw: string) => {
    let s = String(raw ?? '');
    // CSV has no formulas, only text Excel might run as one: "=HYPERLINK(...)" from an email shouldn't.
    // Negative numbers, money, percentages and thousands ("-12.5", "-$1,234.50", "-4%") stay numbers.
    if (/^[=+\-@\t\r]/.test(s) && !/^-\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return Buffer.from(`﻿${sheet.rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`, 'utf8');
}

export function sheetsText(sheets: SheetSpec[]): string {
  return sheets.map((s, i) => `## ${s.name || `Sheet${i + 1}`}\n${s.rows.map((r) => r.join(', ')).join('\n')}`).join('\n\n');
}

const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif' };

/** Width and height of a PNG, JPEG or GIF, read from its header, to place it without stretching. */
function imageSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null;
      const marker = buf[i + 1]!;
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

const INK = '1F2937';
const MUTED = '6B7280';
const ACCENT = '2563EB';

/** A clean 16:9 deck: title slides for slides with only a title, bullets (indent with two spaces) or a paragraph otherwise. */
export async function buildPptx(title: string, slides: SlideSpec[]): Promise<Buffer> {
  // Its types describe the CommonJS build (class under .default.default); the ES build Node loads has it at .default.
  type PptxClass = new () => InstanceType<(typeof import('pptxgenjs'))['default']>;
  const mod = (await import('pptxgenjs')) as unknown as { default: PptxClass & { default?: PptxClass } };
  const PptxGenJS = mod.default.default ?? mod.default;
  const pres = new PptxGenJS();
  pres.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in
  pres.title = title;
  pres.company = 'Bearo';
  const W = 13.33;
  for (const sl of slides) {
    const s = pres.addSlide();
    s.background = { color: 'FFFFFF' };
    const bullets = (sl.bullets ?? []).filter((b) => b.trim());
    let img: { data: string; w: number; h: number } | null = null;
    if (sl.image) {
      const ext = path.extname(sl.image).toLowerCase();
      const buf = fs.readFileSync(sl.image);
      const size = imageSize(buf);
      if (IMAGE_TYPES[ext] && size && size.w > 0 && size.h > 0) img = { data: `data:${IMAGE_TYPES[ext]};base64,${buf.toString('base64')}`, ...size };
    }
    const titleOnly = !bullets.length && !img && (sl.text ?? '').length < 200;
    if (titleOnly) {
      s.addShape('rect', { x: 0.8, y: 3.05, w: 1.2, h: 0.08, fill: { color: ACCENT }, line: { color: ACCENT } });
      s.addText(sl.title ?? '', { x: 0.8, y: 1.4, w: W - 1.6, h: 1.6, fontSize: 40, bold: true, color: INK, valign: 'bottom', fontFace: 'Calibri' });
      if (sl.text) s.addText(sl.text, { x: 0.8, y: 3.3, w: W - 1.6, h: 1.2, fontSize: 20, color: MUTED, valign: 'top', fontFace: 'Calibri' });
    } else {
      s.addText(sl.title ?? '', { x: 0.6, y: 0.35, w: W - 1.2, h: 0.9, fontSize: 30, bold: true, color: INK, fontFace: 'Calibri' });
      s.addShape('rect', { x: 0.6, y: 1.25, w: 0.9, h: 0.06, fill: { color: ACCENT }, line: { color: ACCENT } });
      const bodyW = img ? (W - 1.2) * 0.5 : W - 1.2;
      if (bullets.length) {
        s.addText(
          bullets.map((b) => {
            const indent = Math.min(2, Math.floor((b.match(/^\s*/)?.[0].length ?? 0) / 2));
            return { text: b.trim().replace(/^[-*•]\s+/, ''), options: { bullet: true, indentLevel: indent, breakLine: true } };
          }),
          { x: 0.6, y: 1.55, w: bodyW, h: 5.4, fontSize: bullets.length > 7 ? 16 : 20, color: INK, valign: 'top', fontFace: 'Calibri', paraSpaceAfter: 8 },
        );
      } else if (sl.text) {
        s.addText(sl.text, { x: 0.6, y: 1.55, w: bodyW, h: 5.4, fontSize: 18, color: INK, valign: 'top', fontFace: 'Calibri' });
      }
      if (img) {
        const boxX = bullets.length || sl.text ? 0.6 + bodyW + 0.3 : 0.6;
        const boxW = bullets.length || sl.text ? W - boxX - 0.6 : W - 1.2;
        const boxH = 5.4;
        const scale = Math.min(boxW / img.w, boxH / img.h);
        const w = img.w * scale;
        const h = img.h * scale;
        s.addImage({ data: img.data, x: boxX + (boxW - w) / 2, y: 1.55 + (boxH - h) / 2, w, h });
      }
    }
    if (sl.notes) s.addNotes(sl.notes);
  }
  return (await pres.write({ outputType: 'nodebuffer' })) as Buffer;
}

export function slidesText(slides: SlideSpec[]): string {
  return slides
    .map((s, i) => `## Slide ${i + 1}: ${s.title ?? ''}\n${[...(s.bullets ?? []).map((b) => `- ${b.trim()}`), s.text ?? ''].filter(Boolean).join('\n')}${s.notes ? `\nNotes: ${s.notes}` : ''}`)
    .join('\n\n');
}
