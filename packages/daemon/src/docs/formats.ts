/**
 * Readers for file types beyond plain text: spreadsheets, slide decks, scanned PDFs, iPhone photos and audio.
 * Each returns text (or page images for something that has to be looked at) in the shape extractFromBuffer uses.
 */
import { llm } from '../llm/router.js';

export type Extracted = { text: string; images: Array<{ mime: string; data: string }> };

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const XLSM_MIME = 'application/vnd.ms-excel.sheet.macroEnabled.12';
/** Excel 97–2003 workbooks, and OpenDocument spreadsheets (LibreOffice, Google Sheets' .ods download). */
export const XLS_MIME = 'application/vnd.ms-excel';
export const ODS_MIME = 'application/vnd.oasis.opendocument.spreadsheet';
export const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Most text one file may hand the model: a big workbook is cut here, with a note saying so. */
const MAX_TEXT = 200_000;
const MAX_ROWS_PER_SHEET = 3000;
/** Pages of a scanned PDF to look at; each is a full-page image. */
const MAX_SCANNED_PAGES = 10;
/** The transcription API's upload limit. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

const isAudio = (mime: string) => mime.startsWith('audio/') || mime === 'video/mp4' || mime === 'video/webm';
export const canTranscribe = (mime: string) => isAudio(mime);

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? '' : v.toISOString().replace(/T00:00:00\.000Z$/, '').replace(/\.000Z$/, 'Z');
  if (typeof v === 'object') {
    const o = v as { result?: unknown; text?: unknown; richText?: Array<{ text: string }>; hyperlink?: string; error?: string; formula?: string };
    if (o.error) return String(o.error);
    if ('result' in o) return cellText(o.result);
    if (o.richText) return o.richText.map((r) => r.text).join('');
    if (typeof o.text === 'string') return o.hyperlink && o.hyperlink !== o.text ? `${o.text} (${o.hyperlink})` : o.text;
    if (o.formula) return `=${o.formula}`;
    return '';
  }
  return String(v);
}

/** Quote a value for CSV only when it needs it. */
const csvCell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** Unpacked size limits for Office files: a few-MB "zip bomb" can otherwise unpack to gigabytes in memory. */
const MAX_UNZIPPED = 300 * 1024 * 1024;
const MAX_PART = 120 * 1024 * 1024;
const MAX_PARTS = 20_000;

type JSZipT = import('jszip');
/**
 * Open an Office file's zip and make sure it unpacks to a sane size. Each part is inflated with a hard output limit,
 * since the sizes a zip declares can lie. Returns the opened zip.
 */
export async function checkedZip(buf: Buffer, what: string): Promise<JSZipT> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buf);
  const parts = Object.values(zip.files).filter((f) => !f.dir);
  if (parts.length > MAX_PARTS) throw new Error(`This ${what} has too many parts to read safely.`);
  const { inflateRawSync } = await import('node:zlib');
  let total = 0;
  for (const f of parts) {
    const d = (f as unknown as { _data?: { uncompressedSize?: number; compressedContent?: Uint8Array; compression?: { magic?: string } } })._data;
    let size = d?.uncompressedSize ?? 0;
    if (size > MAX_PART) throw new Error(`This ${what} unpacks to more than ${MAX_PART / 1024 / 1024} MB in one part; it can't be read safely.`);
    if (d?.compressedContent && d.compression?.magic === '\u0008\u0000') {
      try {
        size = Math.max(size, inflateRawSync(d.compressedContent, { maxOutputLength: MAX_PART }).length);
      } catch {
        throw new Error(`This ${what} unpacks to more than ${MAX_PART / 1024 / 1024} MB in one part (or is damaged); it can't be read safely.`);
      }
    }
    total += size;
    if (total > MAX_UNZIPPED) throw new Error(`This ${what} unpacks to more than ${MAX_UNZIPPED / 1024 / 1024} MB; it can't be read safely.`);
  }
  return zip;
}

/**
 * Every sheet as CSV under a "## Sheet" heading, each row numbered, with the column letters and headings, and the
 * formulas listed under it. Formula cells show their value: the one saved in the file, or, for a file saved without
 * them (as openpyxl and scripts do), one worked out here.
 */
export async function readXlsx(buf: Buffer): Promise<string> {
  await checkedZip(buf, 'workbook');
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const { Engine, displayValue, general, isDateFormat, plainFormula, relativeForm, cellName, colName, XlError, toSerial } = await import('./formula.js');
  const { layoutOf } = await import('./sheet.js');
  type Scalar = import('./formula.js').Scalar;
  type XCell = import('exceljs').Cell;
  const sheets = wb.worksheets;
  const cellAt = (s: number, r: number, c: number): XCell | undefined => {
    const x = sheets[s]?.findCell(r + 1, c + 1);
    // A merged cell's other parts are empty to formulas, as in Excel.
    return x && x.isMerged && x.master !== x ? undefined : x;
  };
  const scalarOf = (v: unknown): Scalar | undefined => {
    if (v === null || v === undefined) return undefined;
    if (v instanceof Date) return toSerial(v);
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return v;
    if (typeof v === 'object') {
      const o = v as { error?: string; richText?: Array<{ text: string }>; text?: unknown };
      if (o.error) return new XlError(o.error as never);
      if (o.richText) return o.richText.map((r) => r.text).join('');
      if (typeof o.text === 'string') return o.text;
    }
    return undefined;
  };
  const formulaOf = (x: XCell): string | undefined => (x.type === ExcelJS.ValueType.Formula ? (x.formula ?? undefined) : undefined);
  const names: Record<string, string> = {};
  for (const n of (wb.definedNames as unknown as { model?: Array<{ name: string; ranges: string[] }> }).model ?? []) if (n.ranges.length === 1) names[n.name] = n.ranges[0]!;
  const engine = new Engine({
    sheets: sheets.map((w) => w.name),
    names,
    cell(s, r, c) {
      const x = cellAt(s, r, c);
      if (!x) return undefined;
      const f = formulaOf(x);
      if (f !== undefined) {
        const res = scalarOf(x.result);
        return res !== undefined ? { v: res } : { f };
      }
      const v = scalarOf(x.value);
      return v === undefined ? undefined : { v };
    },
    size(s) {
      return { rows: sheets[s]?.rowCount ?? 0, cols: sheets[s]?.columnCount ?? 0 };
    },
  });

  let worked = 0;
  /** What a cell shows: numbers plain (percentages and dates as such), formulas as their value. */
  const shown = (x: XCell, s: number): string => {
    const f = formulaOf(x);
    let v: unknown = f !== undefined ? x.result : x.value;
    if (f !== undefined && (v === undefined || v === null)) {
      const r = engine.result(s, Number(x.row) - 1, Number(x.col) - 1);
      if (!('value' in r)) return `=${plainFormula(f)}`;
      worked++;
      v = r.value;
    }
    const fmt = x.numFmt;
    if (typeof v === 'number') {
      if (fmt && isDateFormat(fmt)) return displayValue(v, /h/i.test(fmt) && v % 1 ? (v < 1 ? 'hh:mm' : 'yyyy-mm-dd hh:mm') : 'yyyy-mm-dd');
      if (fmt && /%/.test(fmt.replace(/"[^"]*"/g, ''))) return displayValue(v, fmt.split(';')[0]);
      return general(v, 12);
    }
    if (v instanceof Date) {
      // A time alone is stored as a time on Excel's day zero.
      if (v.getUTCFullYear() < 1900) return v.toISOString().slice(11, 16);
      return cellText(v);
    }
    if (v instanceof XlError) return v.code;
    return cellText(v);
  };

  const parts: string[] = [];
  let total = 0;
  for (const [s, ws] of sheets.entries()) {
    if (ws.state === 'veryHidden') continue;
    const lines: string[] = [];
    const grid: Array<{ value: unknown }[]> = [];
    const formulas: Array<{ r: number; c: number; f: string }> = [];
    let rows = 0;
    ws.eachRow({ includeEmpty: false }, (row) => {
      rows++;
      const vals: string[] = [];
      row.eachCell({ includeEmpty: false }, (x, col) => {
        if (x.isMerged && x.master !== x) return;
        vals[col - 1] = shown(x, s);
        const f = formulaOf(x);
        if (f !== undefined) formulas.push({ r: Number(row.number) - 1, c: col - 1, f: plainFormula(f) });
      });
      if (row.number <= 30) {
        const cells: { value: unknown }[] = [];
        row.eachCell({ includeEmpty: false }, (x, col) => {
          // A merged title's other cells repeat its text: counted, they'd make the title row look like the headings.
          if (x.isMerged && x.master !== x) return;
          cells[col - 1] = { value: formulaOf(x) !== undefined ? { formula: 1 } : x.value instanceof Date ? x.value : typeof x.value === 'object' && x.value ? cellText(x.value) : x.value };
        });
        grid[row.number - 1] = Array.from({ length: cells.length }, (_, i) => cells[i] ?? { value: null });
      }
      if (lines.length >= MAX_ROWS_PER_SHEET) return;
      const cells = Array.from({ length: vals.length }, (_, i) => csvCell(vals[i] ?? ''));
      while (cells.length && !cells[cells.length - 1]) cells.pop();
      lines.push(`${row.number}: ${cells.join(',')}`);
    });
    // The column headings, by letter, so cells can be named ("C" is Amount).
    const top = Array.from({ length: grid.length }, (_, i) => grid[i] ?? []);
    const layout = layoutOf(top as never);
    let columns = '';
    if (layout.header >= 0) {
      const heads = (top[layout.header] ?? []).map((c, i) => {
        const h = String(c?.value ?? '').trim();
        if (!h) return '';
        const sample = ws.getRow(layout.dataStart + 1).getCell(i + 1).numFmt;
        const kind = sample && isDateFormat(sample) ? ' (dates)' : sample && /%/.test(sample) ? ' (%)' : sample && /[$€£¥₹]/.test(sample) ? ' (money)' : '';
        return `${colName(i)} ${h}${kind}`;
      });
      columns = `Columns (headings in row ${layout.header + 1}): ${heads.filter(Boolean).join(' · ')}\n`;
    }
    // Formulas, a formula filled down a column shown once with its range.
    const groups: string[] = [];
    formulas.sort((a, b) => a.c - b.c || a.r - b.r);
    for (let i = 0; i < formulas.length; ) {
      const f = formulas[i]!;
      const key = relativeForm(f.f, f.r, f.c);
      let j = i + 1;
      while (j < formulas.length && formulas[j]!.c === f.c && formulas[j]!.r === formulas[j - 1]!.r + 1 && relativeForm(formulas[j]!.f, formulas[j]!.r, formulas[j]!.c) === key) j++;
      groups.push(j - i > 1 ? `${cellName(f.r, f.c)}:${cellName(formulas[j - 1]!.r, f.c)} =${f.f} (filled down)` : `${cellName(f.r, f.c)} =${f.f}`);
      i = j;
    }
    groups.sort((a, b) => {
      const pa = a.match(/^([A-Z]+)(\d+)/)!;
      const pb = b.match(/^([A-Z]+)(\d+)/)!;
      return Number(pa[2]) - Number(pb[2]) || pa[1]!.length - pb[1]!.length || pa[1]!.localeCompare(pb[1]!);
    });
    const fx = groups.length ? `\nFormulas: ${groups.slice(0, 60).join('; ')}${groups.length > 60 ? `; … ${groups.length - 60} more` : ''}` : '';
    const more = rows > lines.length ? `\n… ${rows - lines.length} more rows not shown` : '';
    const block = `## Sheet: ${ws.name}${ws.state === 'hidden' ? ' (hidden)' : ''} — ${rows} rows\n${columns}${lines.join('\n')}${more}${fx}`;
    parts.push(block);
    total += block.length;
    if (total > MAX_TEXT) break;
  }
  const note = worked ? `(The file was saved without its formula results; Bearo worked out ${worked}. Excel works them out again when it opens the file.)\n\n` : '';
  const text = note + parts.join('\n\n');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (workbook cut off here)` : text;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s: string) =>
  s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      // Out of Unicode's range (or a lone surrogate) would throw and stop the whole file being read.
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : '�';
    }
    return XML_ENTITIES[e.toLowerCase()] ?? m;
  });

/** The text of DrawingML paragraphs (<a:p> holding <a:t> runs), one line each. */
function drawingText(xml: string): string[] {
  // A plain left-to-right scan: a lazy regex over a slide with many unclosed tags takes quadratic time.
  const out: string[] = [];
  const isTagEnd = (c: string | undefined) => c === '>' || c === ' ' || c === '\t' || c === '\r' || c === '\n';
  for (let i = xml.indexOf('<a:p'); i >= 0; i = xml.indexOf('<a:p', i)) {
    if (!isTagEnd(xml[i + 4])) {
      i += 4; // <a:pPr>, <a:p/> and the like
      continue;
    }
    const end = xml.indexOf('</a:p>', i);
    if (end < 0) break;
    const p = xml.slice(i, end);
    const runs: string[] = [];
    for (let j = p.indexOf('<a:t'); j >= 0; j = p.indexOf('<a:t', j)) {
      if (!isTagEnd(p[j + 4])) {
        j += 4;
        continue;
      }
      const open = p.indexOf('>', j);
      if (open < 0) break;
      if (p[open - 1] === '/') {
        j = open + 1;
        continue;
      }
      const close = p.indexOf('</a:t>', open);
      if (close < 0) break;
      runs.push(unxml(p.slice(open + 1, close)));
      j = close + 6;
    }
    const line = runs.join('').trim();
    if (line) out.push(line);
    i = end + 6;
  }
  return out;
}

/** Each slide's text and speaker notes, in slide order. */
export async function readPptx(buf: Buffer): Promise<string> {
  const zip = await checkedZip(buf, 'slide deck');
  const num = (n: string) => Number(n.match(/(\d+)\.xml$/)?.[1] ?? 0);
  const slides = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => num(a) - num(b));
  const parts: string[] = [];
  for (const name of slides) {
    const xml = await zip.file(name)!.async('string');
    const lines = drawingText(xml);
    // Notes belong to a slide through its relationships file.
    const rels = await zip.file(name.replace('slides/', 'slides/_rels/') + '.rels')?.async('string');
    const notesTarget = rels?.match(/Target="\.\.\/notesSlides\/(notesSlide\d+\.xml)"/)?.[1];
    const notesXml = notesTarget ? await zip.file(`ppt/notesSlides/${notesTarget}`)?.async('string') : undefined;
    // Notes slides repeat the slide number as text; keep only real notes.
    const notes = notesXml ? drawingText(notesXml).filter((l) => !/^\d+$/.test(l)) : [];
    parts.push(`## Slide ${num(name)}\n${lines.join('\n') || '(no text)'}${notes.length ? `\nNotes: ${notes.join(' ')}` : ''}`);
  }
  const text = parts.join('\n\n');
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (deck cut off here)` : text;
}

/** An iPhone photo (HEIC/HEIF) as a JPEG. */
export async function heicToJpeg(buf: Buffer): Promise<Buffer> {
  const convert = (await import('heic-convert')).default as (o: { buffer: Buffer; format: 'JPEG' | 'PNG'; quality?: number }) => Promise<ArrayBuffer>;
  return Buffer.from(await convert({ buffer: buf, format: 'JPEG', quality: 0.85 }));
}

/**
 * Text from a PDF, or, for a scan (pages with little or no text), the first pages as images to read by eye.
 */
export async function readPdf(buf: Buffer): Promise<Extracted> {
  const { extractText, getDocumentProxy, renderPageAsImage } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buf));
  const { text: pages, totalPages } = await extractText(pdf, { mergePages: false });
  const perPage = pages as string[];
  const text = perPage.join('\n\n').replace(/[ \t]+\n/g, '\n').trim();
  // Judged page by page: a typed cover page in front of scanned ones would otherwise hide every scan. A page with
  // almost no text (none, or only a stamp or page number) is a scan; a typed PDF with the odd blank page isn't.
  const scanned = perPage.map((t, i) => (t.replace(/\s+/g, '').length < 40 ? i + 1 : 0)).filter((n) => n > 0);
  if (!scanned.length || (scanned.length < totalPages * 0.2 && text.replace(/\s+/g, '').length >= 200 * (totalPages - scanned.length))) {
    return { text, images: [] };
  }
  const images: Extracted['images'] = [];
  const shown: number[] = [];
  for (const n of scanned.slice(0, MAX_SCANNED_PAGES)) {
    try {
      const img = await renderPageAsImage(pdf, n, { canvasImport: () => import('@napi-rs/canvas'), width: 1400, format: 'jpeg', quality: 0.8 });
      images.push({ mime: 'image/jpeg', data: Buffer.from(img).toString('base64') });
      shown.push(n);
    } catch {
      break;
    }
  }
  const pageList = (ns: number[]) => (ns.length > 12 ? `${ns.slice(0, 12).join(', ')}…` : ns.join(', '));
  const note = shown.length
    ? `\n(Scanned page${shown.length === 1 ? '' : 's'} ${pageList(shown)} ${shown.length === 1 ? 'is' : 'are'} shown as image${shown.length === 1 ? '' : 's'}, in that order${scanned.length > shown.length ? `; ${scanned.length - shown.length} more scanned page${scanned.length - shown.length === 1 ? '' : 's'} weren’t read` : ''}.)`
    : '';
  return { text: text ? `${text}${note}` : note.trim(), images };
}

/** Speech in an audio (or video) file, as text. */
export async function transcribe(buf: Buffer, mime: string): Promise<string> {
  if (!llm.canTranscribe()) throw new Error('Reading audio needs a transcription model: add an OpenAI API key (or a local transcription model) in Settings.');
  if (buf.length > MAX_AUDIO_BYTES) throw new Error(`Audio over ${MAX_AUDIO_BYTES / 1024 / 1024} MB can't be transcribed in one go. Trim or compress it first.`);
  return (await llm.transcribe(buf, mime)).trim();
}
