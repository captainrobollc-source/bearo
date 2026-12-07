/**
 * Excel workbooks and CSV files from rows of typed cells: real numbers, money, dates and formulas under a styled
 * header row, with column formats, dropdowns, highlights and native charts. Formulas are worked out here (formula.ts)
 * so the file opens with its numbers in place (phone previews and Bearo's own reader don't recalculate) and so a
 * broken formula (#DIV/0!, a lookup that finds nothing) is caught before the user sees it.
 */
import type { Worksheet } from 'exceljs';
import {
  cellName,
  colIndex,
  colName,
  displayValue,
  Engine,
  fileFormula,
  formulaFunctions,
  isDateFormat,
  parseFormula,
  quoteSheet,
  relativeForm,
  renameSheets,
  SPILLS,
  toSerial,
  XlError,
  type BookSource,
  type Node,
  type Scalar,
} from './formula.js';

export interface ColumnSpec {
  /** A column letter ("C") or the column's heading ("Amount"). */
  column: string;
  /** A format name (money, percent, date, text…) or an Excel number format code. */
  format?: string;
  /** Width in characters. */
  width?: number;
  /** A dropdown of these choices in the column's cells. */
  choices?: string[];
  /** Colour cells (or their whole rows) that meet a condition. */
  highlight?: HighlightSpec[];
}

export interface HighlightSpec {
  /** "< 0", ">= 100", "= Done", "contains late", "blank", "before today", "within 7 days", "top 3", "above average", "bars", "scale". */
  when: string;
  /** red, green, yellow, orange, blue, purple, gray, or a hex colour. */
  color?: string;
  /** Colour the whole row of the table, not just the cell. */
  row?: boolean;
}

export interface SheetChart {
  type?: 'column' | 'bar' | 'line' | 'area' | 'pie' | 'doughnut';
  title?: string;
  /** The column of labels (letter or heading); the first text or date column when left out. */
  x?: string;
  /** The columns of numbers to plot; the number columns when left out. */
  y?: string[];
  /** Sheet rows to plot, "2-13"; the table's rows (not its total rows) when left out. */
  rows?: string;
  /** The cell its top-left corner sits at, "H2"; beside the table when left out. */
  at?: string;
  stacked?: boolean;
}

export interface SheetSpec {
  name?: string;
  /** Rows of cells as text. */
  rows: string[][];
  /** Column widths in characters (older form of columns[].width). */
  widths?: number[];
  /** The row (1 is the first) holding the column headings; 0 for none. Worked out when left out. */
  header?: number;
  columns?: ColumnSpec[];
  charts?: SheetChart[];
  /** Keep columns to the left of this column frozen too, e.g. "B" (rows above the table always are). */
  freeze?: string;
}

export const MAX_ROWS = 20_000;
const DEFAULT_ACCENT = '217346';
/** Every font names its face: a bare "bold" falls back to a serif in some apps. */
const FONT = { name: 'Calibri', size: 11, family: 2 } as const;

export type Cell = { value: unknown; numFmt?: string };

// ─── cells ──────────────────────────────────────────────────────────────────

const CURRENCY: Record<string, string> = { $: '"$"#,##0.00', '€': '"€"#,##0.00', '£': '"£"#,##0.00', '¥': '"¥"#,##0', '₹': '"₹"#,##0.00' };

/**
 * What a cell's text means: a number, money, a percentage, a date or time, TRUE/FALSE or a formula ("=SUM(B2:B9)").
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
  // Money: $1,234.50, -$5, $-5, (1,234.50), ($12), €9.99, £3
  const money = t.match(/^(-)?(\()?([$€£¥₹])(-)?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(\))?$/);
  if (money && !!money[2] === !!money[6]) {
    const n = Number(money[5]!.replace(/,/g, '')) * (money[1] || money[4] || money[2] ? -1 : 1);
    return { value: n, numFmt: CURRENCY[money[3]!] };
  }
  if (/^-?(?:\d{1,3}(?:,\d{3})+)(\.\d+)?$/.test(t)) return { value: Number(t.replace(/,/g, '')), numFmt: t.includes('.') ? '#,##0.00' : '#,##0' };
  const pct = t.match(/^(-?\d+(?:\.\d+)?)%$/);
  if (pct) return { value: Number(pct[1]) / 100, numFmt: pct[1]!.includes('.') ? '0.0%' : '0%' };
  const date = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/);
  if (date) {
    const d = new Date(Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]), Number(date[4] ?? 0), Number(date[5] ?? 0)));
    if (d.getUTCMonth() === Number(date[2]) - 1 && d.getUTCDate() === Number(date[3]) && Number(date[4] ?? 0) < 24) return { value: d, numFmt: date[4] ? 'yyyy-mm-dd h:mm' : 'yyyy-mm-dd' };
  }
  const time = t.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?$/);
  if (time && Number(time[2]) < 60) {
    let h = Number(time[1]);
    const ap = time[4]?.toLowerCase();
    if ((ap && (h < 1 || h > 12)) || h > 23) return { value: s };
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
    return { value: (h * 3600 + Number(time[2]) * 60 + Number(time[3] ?? 0)) / 86400, numFmt: ap || h < 13 ? 'h:mm AM/PM' : 'h:mm' };
  }
  return { value: s };
}

/** Format names a model may use for a column, and the Excel number formats they stand for. */
export const NAMED_FORMATS: Record<string, string> = {
  text: '@',
  general: 'General',
  number: '#,##0.00',
  decimal: '#,##0.00',
  integer: '#,##0',
  whole: '#,##0',
  money: '"$"#,##0.00',
  currency: '"$"#,##0.00',
  dollars: '"$"#,##0',
  usd: '"$"#,##0.00',
  eur: '"€"#,##0.00',
  euro: '"€"#,##0.00',
  gbp: '"£"#,##0.00',
  accounting: '_("$"* #,##0.00_);_("$"* (#,##0.00);_("$"* "-"??_);_(@_)',
  percent: '0%',
  percentage: '0%',
  percent1: '0.0%',
  percent2: '0.00%',
  date: 'yyyy-mm-dd',
  'short date': 'm/d/yyyy',
  'long date': 'mmmm d, yyyy',
  datetime: 'yyyy-mm-dd h:mm',
  time: 'h:mm AM/PM',
  month: 'mmm yyyy',
};

/** A column format as an Excel number format, or null when it's neither a name above nor a format code. */
export function numberFormat(f: string): string | null {
  const k = f.trim().toLowerCase();
  if (NAMED_FORMATS[k]) return NAMED_FORMATS[k]!;
  if (/[0#@?]|[ymdhs]/i.test(f.replace(/"[^"]*"/g, '')) && f.length <= 100) return f.trim();
  return null;
}

/** Excel's rules for sheet names: at most 31 characters, none of \ / ? * [ ] :, unique in the workbook. */
export function sheetName(want: string, used: Set<string>): string {
  const base = want.replace(/[\\/?*[\]:]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Sheet';
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 31 - String(n).length - 1)} ${n}`;
  used.add(name.toLowerCase());
  return name;
}

/**
 * Sheets under the names they're saved with (an unnamed one as "Sheet2", "Q1/Q2" as "Q1 Q2", a name over 31
 * characters cut short, a second "Data" as "Data 2"), with formulas that named a sheet as it was given changed to
 * name it as saved: Excel only finds a sheet by its saved name. A saved name wins when a formula's name could mean
 * either (two sheets given "Data": "Data" is the first).
 */
export function savedSheets(sheets: SheetSpec[]): SheetSpec[] {
  const used = new Set<string>();
  const given = sheets.map((s) => String(s.name ?? '').trim());
  const names = sheets.map((_s, i) => sheetName(given[i] || `Sheet${i + 1}`, used));
  const index = new Map(names.map((n, i) => [n.toLowerCase(), i]));
  given.forEach((g, i) => g && !index.has(g.toLowerCase()) && index.set(g.toLowerCase(), i));
  const to = (name: string) => {
    const i = index.get(name.toLowerCase());
    return i === undefined || names[i]!.toLowerCase() === name.toLowerCase() ? undefined : names[i];
  };
  const renamed = sheets.some((s, i) => s.name !== names[i]);
  return sheets.map((s, i) => ({
    ...s,
    name: names[i],
    rows: renamed && Array.isArray(s.rows) ? s.rows.map((r) => (Array.isArray(r) ? r.map((x) => (typeof x === 'string' && x.trim().startsWith('=') ? renameSheets(x, to) : x)) : r)) : s.rows,
  }));
}

// ─── the shape of a sheet ───────────────────────────────────────────────────

export interface Layout {
  /** 0-based row of column headings, -1 for none. */
  header: number;
  /** 0-based row of a title above the table, -1 for none. */
  title: number;
  /** First and last 0-based rows of the table's data (empty when dataEnd < dataStart). */
  dataStart: number;
  dataEnd: number;
  /** Total and subtotal rows. */
  totals: Set<number>;
  /** Columns in use. */
  width: number;
}

const TOTAL_RE = /^(?:(?:grand\s+|sub-?)?totals?\b.*|(?:sum|net(?: income| total| profit| pay)?|average|avg|remaining(?: balance)?|left ?over|balance(?: due| remaining)?)\s*:?)$/i;
const filled = (v: unknown) => v !== null && v !== undefined && v !== '';
const isText = (c: Cell) => typeof c.value === 'string';

/** Where a sheet's title, headings, data and totals are. A given `header` (1-based, 0 for none) wins. */
export function layoutOf(cells: Cell[][], header?: number): Layout {
  const width = Math.max(0, ...cells.map((r) => r.reduce((w, c, i) => (filled(c.value) ? i + 1 : w), 0)));
  const count = (r: number) => (cells[r] ?? []).filter((c) => filled(c.value)).length;
  let h = -1;
  if (header !== undefined && Number.isInteger(header) && header >= 0) h = header - 1;
  else {
    for (let r = 0; r < Math.min(cells.length - 1, 15); r++) {
      const n = count(r);
      const row = cells[r]!.filter((c) => filled(c.value));
      // Headings are text; years ("2024", "2025") count as headings after a text one.
      const heading = row.every((c, i) => isText(c) || (i > 0 && isText(row[0]!) && typeof c.value === 'number' && Number.isInteger(c.value) && c.value >= 1900 && c.value <= 2100));
      if (n >= 2 && n >= Math.ceil(width * 0.6) && heading && cells.slice(r + 1).some((x) => x.some((c) => filled(c.value)))) {
        h = r;
        break;
      }
    }
  }
  const title = h > 0 && count(0) === 1 && isText(cells[0]!.find((c) => filled(c.value))!) ? 0 : -1;
  const totals = new Set<number>();
  for (let r = h + 1; r < cells.length; r++) {
    const first = cells[r]!.find((c) => filled(c.value));
    if (first && typeof first.value === 'string' && TOTAL_RE.test(first.value.trim())) totals.add(r);
  }
  const start = h + 1;
  let end = start - 1;
  for (let r = start; r < cells.length; r++) {
    if (totals.has(r)) break;
    if (count(r)) end = r;
  }
  return { header: h, title, dataStart: start, dataEnd: end, totals, width };
}

/** The layout of rows as typed (for edits: where totals are). */
export const layoutOfRows = (rows: string[][], header?: number) => layoutOf(rows.map((r) => r.map(parseCell)), header);

/** A column named by letter or by heading (a heading wins: "Qty" is a heading before it's column QTY). */
export function columnOf(key: string, headings: string[]): number | null {
  const k = String(key ?? '').trim();
  if (!k) return null;
  const byName = headings.findIndex((h) => h.trim().toLowerCase() === k.toLowerCase());
  if (byName >= 0) return byName;
  if (/^[A-Za-z]{1,3}$/.test(k)) {
    const c = colIndex(k);
    return c <= 16383 ? c : null;
  }
  return null;
}

// ─── colours ────────────────────────────────────────────────────────────────

const hexOf = (s: unknown, dflt: string) => {
  const m = String(s ?? '').trim().replace(/^#/, '');
  return /^[0-9a-f]{6}$/i.test(m) ? m.toUpperCase() : /^[0-9a-f]{3}$/i.test(m) ? [...m].map((ch) => ch + ch).join('').toUpperCase() : dflt;
};
function mix(hex: string, other: string, t: number): string {
  const p = (h: string, i: number) => parseInt(h.slice(i, i + 2), 16);
  return [0, 2, 4].map((i) => Math.round(p(hex, i) * (1 - t) + p(other, i) * t).toString(16).padStart(2, '0')).join('').toUpperCase();
}
const argb = (hex: string) => `FF${hex}`;

const NAMED_COLORS: Record<string, { fill: string; font: string; mid: string }> = {
  red: { fill: 'FFC7CE', font: '9C0006', mid: 'F8696B' },
  green: { fill: 'C6EFCE', font: '006100', mid: '63BE7B' },
  yellow: { fill: 'FFEB9C', font: '7F6000', mid: 'FFD966' },
  amber: { fill: 'FFEB9C', font: '9C5700', mid: 'FFC000' },
  orange: { fill: 'FCE4D6', font: '9C4A00', mid: 'F4B183' },
  blue: { fill: 'DDEBF7', font: '1F4E78', mid: '5B9BD5' },
  purple: { fill: 'E4DFEC', font: '5B2C6F', mid: '9F7FC4' },
  gray: { fill: 'EDEDED', font: '404040', mid: 'A6A6A6' },
  grey: { fill: 'EDEDED', font: '404040', mid: 'A6A6A6' },
};
function colorOf(c: string | undefined, dflt = 'red') {
  const k = String(c ?? '').trim().toLowerCase();
  if (NAMED_COLORS[k]) return NAMED_COLORS[k]!;
  const hex = hexOf(c, '');
  if (hex) return { fill: mix(hex, 'FFFFFF', 0.75), font: mix(hex, '000000', 0.35), mid: hex };
  return NAMED_COLORS[dflt]!;
}

const PALETTE = ['4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47', '9E480E', '264478'];
const paletteFor = (accent: string) => [accent, ...PALETTE.filter((p) => p !== accent)];

// ─── formats of worked-out cells ────────────────────────────────────────────

const DATE_FNS = new Set(['DATE', 'TODAY', 'EDATE', 'EOMONTH', 'WORKDAY', 'WORKDAY.INTL', 'DATEVALUE']);
const PLAIN_FNS = new Set(
  'COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS ROWS COLUMNS ROW COLUMN LEN FIND SEARCH MATCH XMATCH RANK RANK.EQ DATEDIF DAYS NETWORKDAYS NETWORKDAYS.INTL YEAR MONTH DAY WEEKDAY WEEKNUM ISOWEEKNUM HOUR MINUTE SECOND NPER CODE'.split(' '),
);
const MONEY_FNS = new Set(['PMT', 'PV', 'FV', 'IPMT', 'PPMT', 'NPV']);
const isPct = (f?: string) => !!f && /%/.test(f.replace(/"[^"]*"/g, ''));
const isMoney = (f?: string) => !!f && /[$€£¥₹]/.test(f);

/**
 * The number format a formula's answer should show in, when none was given: what Excel's own typing does
 * (=B2*C2 takes C2's money format, =A2+30 stays a date, =C2/B2 of two amounts is a percentage, a count is plain).
 */
function inferFormat(n: Node, fmtAt: (sheet: string | undefined, r: number, c: number) => string | undefined): string | undefined {
  switch (n.k) {
    case 'ref': {
      const { sheet, r1, c1, r2 } = n.range;
      for (let r = r1; r <= Math.min(r2, r1 + 20); r++) {
        const f = fmtAt(sheet, r, c1);
        if (f) return f;
      }
      return undefined;
    }
    case 'un':
      return n.op === '%' ? '0%' : inferFormat(n.a, fmtAt);
    case 'bin': {
      const a = inferFormat(n.a, fmtAt);
      const b = inferFormat(n.b, fmtAt);
      if (n.op === '-' && isDateFormat(a) && isDateFormat(b)) return undefined;
      if ((n.op === '+' || n.op === '-') && (isDateFormat(a) || isDateFormat(b))) return isDateFormat(a) ? a : b;
      if (n.op === '/' && a && b && a === b && !isDateFormat(a) && !isPct(a)) return '0.0%';
      if (n.op === '/' && a && !b) return a;
      if (n.op === '*' && isPct(a) && b) return b;
      if (n.op === '*' && isPct(b) && a) return a;
      if (['=', '<>', '<', '>', '<=', '>=', '&'].includes(n.op)) return undefined;
      return a ?? b;
    }
    case 'fn': {
      if (PLAIN_FNS.has(n.name)) return undefined;
      if (n.name === 'NOW') return 'yyyy-mm-dd h:mm';
      if (n.name === 'TIME') return 'h:mm AM/PM';
      if (n.name === 'RATE' || n.name === 'IRR') return '0.00%';
      const inner = n.args.map((x) => inferFormat(x, fmtAt)).filter((f): f is string => !!f);
      if (DATE_FNS.has(n.name)) return inner.find(isDateFormat) ?? 'yyyy-mm-dd';
      if (MONEY_FNS.has(n.name)) return inner.find(isMoney) ?? '"$"#,##0.00';
      if (n.name === 'TEXT' || n.name.startsWith('IS')) return undefined;
      return inner[0];
    }
    default:
      return undefined;
  }
}

// ─── building ───────────────────────────────────────────────────────────────

interface Built {
  name: string;
  spec: SheetSpec;
  cells: Cell[][];
  layout: Layout;
  headings: string[];
  /** Number formats per cell after columns and formulas are taken into account. */
  fmt: Array<Array<string | undefined>>;
  /** Worked-out values of formula cells (undefined: not worked out). */
  results: Map<string, Scalar>;
}

export interface WorkbookResult {
  data: Buffer;
  /** Things that went wrong: formula errors, columns or charts that don't fit the data. */
  problems: string[];
  /** Formulas Excel works out itself when the file opens (this engine doesn't have them). */
  unchecked: string[];
  /** Worked-out totals and other key results, "Dec!B4 Total Cost = $1,245.50". */
  results: string[];
  formulas: number;
  charts: number;
  /** Rows of every sheet as shown (formulas as their results), for CSV and searching. */
  shown: Array<{ name: string; rows: string[][] }>;
}

/** Turn sheets into cells, work out every formula, and say what each cell shows. */
function prepare(sheets: SheetSpec[], problems: string[], unchecked: string[]) {
  // Formulas name sheets as they're saved, which is what Excel goes by.
  const built: Built[] = savedSheets(sheets).map((spec) => {
    const name = spec.name!;
    let cells = spec.rows.map((r) => (Array.isArray(r) ? r : [r]).map(parseCell));
    const layout = layoutOf(cells, spec.header);
    const headings = layout.header >= 0 ? (cells[layout.header] ?? []).map((c) => (typeof c.value === 'string' ? c.value : c.value === null || c.value === undefined ? '' : String(c.value))) : [];
    // Column formats: a "text" column keeps its cells as typed (IDs, ZIP codes, phone numbers).
    const colFmt = new Map<number, string>();
    for (const col of spec.columns ?? []) {
      if (!col || typeof col !== 'object') continue;
      const c = columnOf(col.column, headings);
      if (c === null) {
        problems.push(`${name}: there's no column “${col.column}”${headings.length ? ` (the headings are ${headings.filter(Boolean).map((h) => `“${h}”`).join(', ')})` : ''}.`);
        continue;
      }
      if (col.format) {
        const f = numberFormat(col.format);
        if (f) colFmt.set(c, f);
        else problems.push(`${name}: “${col.format}” isn't a format (use money, percent, date, number, integer, text… or an Excel code like "0.0%").`);
      }
    }
    if (colFmt.size) {
      cells = cells.map((row, r) =>
        row.map((cell, c) => {
          const f = colFmt.get(c);
          if (!f || r <= layout.header) return cell;
          if (f === '@') return cell.value && typeof cell.value === 'object' && !(cell.value instanceof Date) ? cell : { value: String(spec.rows[r]?.[c] ?? '').replace(/^'/, '') || null, numFmt: '@' };
          if (typeof cell.value === 'number' || cell.value instanceof Date || (cell.value && typeof cell.value === 'object')) {
            // A column format replaces what typing implied, except a date column keeps times it was given.
            return { ...cell, numFmt: isDateFormat(f) && cell.numFmt?.includes('h') && !f.includes('h') ? `${f} h:mm` : f };
          }
          return cell;
        }),
      );
    }
    const fmt = cells.map((row) => row.map((c) => c.numFmt));
    return { name, spec, cells, layout, headings, fmt, results: new Map() } as Built;
  });

  const index = new Map(built.map((b, i) => [b.name.toLowerCase(), i]));
  // Sheet names as the formulas wrote them may differ from the made names (a "/" replaced): match both.
  sheets.forEach((s, i) => s.name && !index.has(s.name.toLowerCase()) && index.set(s.name.toLowerCase(), i));
  const src: BookSource = {
    sheets: built.map((b) => b.name),
    sheetIndex: (n) => index.get(n.toLowerCase()),
    cell(s, r, c) {
      const v = built[s]?.cells[r]?.[c]?.value;
      if (v === null || v === undefined || v === '') return undefined;
      if (v instanceof Date) return { v: toSerial(v) };
      if (typeof v === 'object') return { f: (v as { formula: string }).formula };
      return { v: v as Scalar };
    },
    size(s) {
      const b = built[s]!;
      return { rows: b.cells.length, cols: b.layout.width };
    },
  };
  const engine = new Engine(src);

  // Formats of formula cells, worked out in reading order (a formula's format can come from another's).
  built.forEach((b, s) => {
    const fmtAt = (sheet: string | undefined, r: number, c: number, depth = 0): string | undefined => {
      const t = sheet === undefined ? s : index.get(sheet.toLowerCase());
      if (t === undefined) return undefined;
      const tb = built[t]!;
      const own = tb.fmt[r]?.[c];
      if (own || depth > 20) return own;
      const v = tb.cells[r]?.[c]?.value;
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        try {
          const f = inferFormat(parseFormula((v as { formula: string }).formula), (sh, rr, cc) => fmtAt(sh ?? tb.name, rr, cc, depth + 1));
          if (f) tb.fmt[r]![c] = f;
          return f;
        } catch {
          return undefined;
        }
      }
      return undefined;
    };
    b.cells.forEach((row, r) => row.forEach((_c, c) => fmtAt(undefined, r, c)));
  });

  // Work out every formula; collect errors once per column and kind.
  const seen = new Set<string>();
  let formulas = 0;
  built.forEach((b, s) => {
    b.cells.forEach((row, r) =>
      row.forEach((cell, c) => {
        const v = cell.value;
        if (!v || typeof v !== 'object' || v instanceof Date) return;
        formulas++;
        const f = (v as { formula: string }).formula;
        const spill = formulaFunctions(f).find((n) => SPILLS.has(n));
        if (spill && !seen.has(`spill:${spill}`)) {
          seen.add(`spill:${spill}`);
          problems.push(`${b.name}!${cellName(r, c)} uses ${spill}, which spills a list into the cells below; a file made here can't set that up, so Excel would show one value or #VALUE!. Write a formula in each cell instead (or work the list out with code_run).`);
        }
        const res = engine.result(s, r, c);
        if ('value' in res) {
          b.results.set(`${r}:${c}`, res.value);
          if (res.value instanceof XlError) {
            const key = `${s}:${c}:${res.value.code}:${relativeForm(f, r, c)}`;
            if (!seen.has(key)) {
              seen.add(key);
              problems.push(`${b.name}!${cellName(r, c)} =${f} gives ${res.value.code}${res.value.why ? ` (${res.value.why})` : ''}.`);
            }
          }
        } else if (res.circular) {
          if (!seen.has(`circ:${s}`)) {
            seen.add(`circ:${s}`);
            problems.push(`${b.name}!${cellName(r, c)} =${f} is ${res.unsupported}.`);
          }
        } else if (!seen.has(`un:${res.unsupported}`)) {
          seen.add(`un:${res.unsupported}`);
          unchecked.push(`${b.name}!${cellName(r, c)} (${res.unsupported})`);
        }
      }),
    );
  });
  return { built, formulas, engine };
}

/** What a cell shows: its value (a formula's worked-out result) in its number format. */
function shownAt(b: Built, r: number, c: number): string {
  const cell = b.cells[r]?.[c];
  if (!cell || cell.value === null || cell.value === undefined) return '';
  const v = cell.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    const res = b.results.get(`${r}:${c}`);
    return res === undefined ? `=${(v as { formula: string }).formula}` : displayValue(res, b.fmt[r]?.[c]);
  }
  return displayValue(v as Scalar | Date, b.fmt[r]?.[c]);
}

function keyResults(built: Built[]): string[] {
  const out: string[] = [];
  let all = 0;
  built.forEach((b) => b.results.forEach(() => all++));
  for (const b of built) {
    for (const [key, v] of b.results) {
      const [r, c] = key.split(':').map(Number) as [number, number];
      const total = b.layout.totals.has(r);
      if (!total && all > 8) continue;
      if (v instanceof XlError) continue;
      const rowLabel = b.cells[r]?.find((x, i) => i !== c && typeof x.value === 'string' && x.value.trim())?.value as string | undefined;
      const label = [rowLabel, b.headings[c]].filter(Boolean).join(' ');
      out.push(`${b.name}!${cellName(r, c)}${label ? ` ${label}` : ''} = ${shownAt(b, r, c)}`);
      if (out.length >= 12) return out;
    }
  }
  return out;
}

/** Work out a workbook's formulas without making the file: what each cell shows, and what went wrong. */
export function workOut(sheets: SheetSpec[]): Omit<WorkbookResult, 'data' | 'charts'> {
  const problems: string[] = [];
  const unchecked: string[] = [];
  const { built, formulas } = prepare(sheets, problems, unchecked);
  return { problems, unchecked, results: keyResults(built), formulas, shown: built.map((b) => ({ name: b.name, rows: b.cells.map((row, r) => row.map((_c, c) => shownAt(b, r, c))) })) };
}

/** An Excel workbook from sheets, with its formulas worked out, and what went wrong. */
export async function buildWorkbook(sheets: SheetSpec[], look: { accent?: string } = {}): Promise<WorkbookResult> {
  const problems: string[] = [];
  const unchecked: string[] = [];
  const { built, formulas } = prepare(sheets, problems, unchecked);
  const accent = hexOf(look.accent, DEFAULT_ACCENT);
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Bearo';
  wb.created = new Date();
  // Excel works every formula out again when it opens the file, so anything not worked out here still shows.
  wb.calcProperties.fullCalcOnLoad = true;
  const charts: Array<{ sheet: number; xml: string; from: { col: number; row: number; colOff: number; rowOff: number }; to: { col: number; row: number; colOff: number; rowOff: number } }> = [];
  const listValues: string[][] = [];
  const sheetNames = new Set(built.map((b) => b.name.toLowerCase()));

  built.forEach((b, s) => {
    const ws = wb.addWorksheet(b.name);
    const { layout, cells } = b;
    const L = layout;
    const width = Math.max(1, L.width);
    // Values
    cells.forEach((row, r) => {
      const xr = ws.getRow(r + 1);
      row.forEach((cell, c) => {
        const v = cell.value;
        if (v === null || v === undefined) return;
        const x = xr.getCell(c + 1);
        if (v && typeof v === 'object' && !(v instanceof Date)) {
          const f = fileFormula((v as { formula: string }).formula);
          const res = b.results.get(`${r}:${c}`);
          x.value = res === undefined ? { formula: f } : ({ formula: f, result: res instanceof XlError ? { error: res.code } : res === null ? 0 : res } as never);
        } else x.value = v as never;
        const f = b.fmt[r]?.[c];
        if (f) x.numFmt = f;
      });
    });

    // Widths from what cells show.
    const shown = cells.map((row, r) => row.map((_c, c) => shownAt(b, r, c)));
    const widths: number[] = [];
    for (let c = 0; c < width; c++) {
      let w = 0;
      shown.forEach((row, r) => {
        if (r === L.title || (r < L.header && (cells[r] ?? []).filter((x) => filled(x.value)).length === 1)) return;
        const t = row[c] ?? '';
        w = Math.max(w, r === L.header ? Math.min(t.length, 30) + 4 : t.length + 1);
      });
      const set = (b.spec.columns ?? []).find((col) => col && columnOf(col.column, b.headings) === c)?.width ?? b.spec.widths?.[c];
      widths[c] = Math.min(60, Math.max(6, Number(set) > 0 ? Number(set) : Math.min(w + 2, 50)));
      ws.getColumn(c + 1).width = widths[c]!;
    }
    // Long text wraps in its column, and the rest of its row lines up with its top.
    shown.forEach((row, r) => {
      const wraps = row.map((t, c) => r !== L.title && t.length > (widths[c] ?? 60) && typeof cells[r]?.[c]?.value === 'string' && !(r < L.header && (cells[r] ?? []).filter((x) => filled(x.value)).length === 1));
      if (!wraps.some(Boolean)) return;
      for (let c = 0; c < width; c++) ws.getCell(r + 1, c + 1).alignment = wraps[c] ? { wrapText: true, vertical: 'top' } : { vertical: 'top' };
    });

    // Title, notes and the heading row.
    /** What a column of the table holds: numbers (right-aligned), dates (centred) or text. */
    const kindOf = (c: number): 'number' | 'date' | 'text' => {
      let n = 0;
      let d = 0;
      let all = 0;
      for (let r = L.dataStart; r <= L.dataEnd; r++) {
        const v = cells[r]?.[c]?.value;
        if (!filled(v)) continue;
        all++;
        const res = v && typeof v === 'object' && !(v instanceof Date) ? b.results.get(`${r}:${c}`) : v;
        if (res instanceof Date || (typeof res === 'number' && isDateFormat(b.fmt[r]?.[c]))) d++;
        else if (typeof res === 'number') n++;
      }
      return all && d / all >= 0.6 ? 'date' : all && (n + d) / all >= 0.6 ? 'number' : 'text';
    };
    const kinds = Array.from({ length: width }, (_, c) => kindOf(c));
    // Dates sit centred, under a centred heading.
    kinds.forEach((k, c) => {
      if (k !== 'date') return;
      for (let r = L.dataStart; r <= Math.max(L.dataEnd, ...L.totals); r++) {
        const x = ws.getCell(r + 1, c + 1);
        x.alignment = { ...(x.alignment ?? {}), horizontal: 'center' };
      }
    });
    if (L.title >= 0) {
      const t = ws.getRow(L.title + 1);
      t.getCell(1).font = { ...FONT, bold: true, size: 16, color: { argb: argb(mix(accent, '000000', 0.15)) } };
      t.height = 26;
    }
    for (let r = 0; r < L.header; r++) {
      if (r === L.title) continue;
      const n = (cells[r] ?? []).filter((x) => filled(x.value)).length;
      if (n === 1) {
        const c = (cells[r] ?? []).findIndex((x) => filled(x.value));
        ws.getCell(r + 1, c + 1).font = { ...FONT, italic: true, color: { argb: 'FF595959' } };
      } else if (n > 1) {
        const c = (cells[r] ?? []).findIndex((x) => filled(x.value));
        ws.getCell(r + 1, c + 1).font = { ...FONT, bold: true };
      }
    }
    if (L.header >= 0) {
      const hr = ws.getRow(L.header + 1);
      let lines = 1;
      for (let c = 0; c < width; c++) {
        const x = hr.getCell(c + 1);
        x.font = { ...FONT, bold: true, color: { argb: 'FFFFFFFF' } };
        x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(accent) } };
        x.alignment = { vertical: 'middle', wrapText: true, horizontal: kinds[c] === 'number' ? 'right' : kinds[c] === 'date' ? 'center' : 'left' };
        lines = Math.max(lines, Math.min(3, Math.ceil(String(x.value ?? '').length / Math.max(1, (widths[c] ?? 10) - 1))));
      }
      hr.height = Math.max(20, lines * 15 + 5);
    }
    // Banded rows (by formatting rules, so sorting and filtering keep them even).
    if (L.header >= 0 && L.dataEnd - L.dataStart >= 3) {
      ws.addConditionalFormatting({
        ref: `A${L.dataStart + 1}:${colName(width - 1)}${L.dataEnd + 1}`,
        rules: [{ type: 'expression', priority: 99, formulae: [`MOD(ROW(),2)=${(L.dataStart + 1) % 2}`], style: { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: argb(mix(accent, 'FFFFFF', 0.9)) } } } }],
      });
    }
    // Total rows: bold, a rule above, a light fill.
    for (const r of L.totals) {
      for (let c = 0; c < width; c++) {
        const x = ws.getCell(r + 1, c + 1);
        x.font = { ...FONT, bold: true };
        x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(mix(accent, 'FFFFFF', 0.82)) } };
        x.border = { top: { style: 'thin', color: { argb: argb(accent) } } };
      }
    }

    // Freeze the headings (and columns, if asked); filter buttons on the table, not its totals.
    const fc = b.spec.freeze ? columnOf(String(b.spec.freeze).replace(/\d+$/, ''), b.headings) : null;
    if (L.header >= 0 || fc) ws.views = [{ state: 'frozen', ySplit: L.header + 1, xSplit: fc ?? 0 }];
    if (L.header >= 0 && L.dataEnd > L.header) ws.autoFilter = { from: { row: L.header + 1, column: 1 }, to: { row: L.dataEnd + 1, column: width } };

    // Columns: dropdowns and highlights, on the table's rows (not its totals). With nothing below the table they
    // reach 200 rows further, so rows the user adds get them too.
    const lastRow = Math.max(L.dataEnd, L.dataStart) + 1;
    const below = cells.slice(L.dataEnd + 1).some((row) => row.some((c) => filled(c.value)));
    const grow = below ? 0 : 200;
    for (const col of b.spec.columns ?? []) {
      if (!col || typeof col !== 'object') continue;
      const c = columnOf(col.column, b.headings);
      if (c === null) continue;
      const letter = colName(c);
      const first = L.dataStart + 1;
      if (Array.isArray(col.choices) && col.choices.length) {
        const choices = [...new Set(col.choices.map((x) => String(x).trim()).filter(Boolean))];
        const inline = choices.join(',');
        let formula: string;
        if (inline.length <= 250 && !choices.some((x) => /[,"]/.test(x))) formula = `"${inline}"`;
        else {
          listValues.push(choices);
          formula = `${quoteSheet(listsName(sheetNames))}!$${colName(listValues.length - 1)}$1:$${colName(listValues.length - 1)}$${choices.length}`;
        }
        // exceljs has dataValidations at run time but not in its types.
        (ws as unknown as { dataValidations: { add(ref: string, v: unknown): void } }).dataValidations.add(`${letter}${first}:${letter}${lastRow + grow}`, {
          type: 'list',
          allowBlank: true,
          formulae: [formula],
          showErrorMessage: true,
          errorStyle: 'warning',
          errorTitle: 'Not one of the choices',
          error: `Pick one of: ${truncateText(choices.join(', '), 200)}`,
        });
        const off: string[] = [];
        for (let r = L.dataStart; r <= L.dataEnd; r++) {
          const t = shownAt(b, r, c);
          if (t && !choices.some((x) => x.toLowerCase() === t.toLowerCase())) off.push(`${letter}${r + 1} “${t}”`);
        }
        if (off.length) problems.push(`${b.name}: ${off.slice(0, 4).join(', ')}${off.length > 4 ? ` and ${off.length - 4} more` : ''} ${off.length === 1 ? "isn't" : "aren't"} one of column ${letter}'s choices.`);
      }
      for (const h of Array.isArray(col.highlight) ? col.highlight : []) {
        const rule = highlightRule(h, letter, first, width);
        if (typeof rule === 'string') {
          problems.push(`${b.name}: column ${letter}: ${rule}`);
          continue;
        }
        const end = rule.extend ? lastRow + grow : lastRow;
        const ref = h.row ? `A${first}:${colName(width - 1)}${end}` : `${letter}${first}:${letter}${end}`;
        ws.addConditionalFormatting({ ref, rules: [rule.rule as never] });
      }
    }

    // Printing: the whole width on a page, headings repeated, page numbers.
    const placed = (b.spec.charts ?? []).length > 0;
    const total = widths.reduce((x, y) => x + y, 0) + (placed && width <= 8 ? 70 : 0);
    ws.pageSetup = {
      orientation: total > 100 ? 'landscape' : 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      margins: { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
      ...(L.header >= 0 ? { printTitlesRow: `${L.header + 1}:${L.header + 1}` } : {}),
    };
    ws.headerFooter = { oddFooter: '&L&A&RPage &P of &N' };

    // Charts
    (b.spec.charts ?? []).forEach((ch, k) => {
      if (!ch || typeof ch !== 'object') return;
      const made = chartXml(b, ch, accent);
      if (typeof made === 'string') {
        problems.push(`${b.name}: chart ${k + 1}: ${made}`);
        return;
      }
      const at = anchor(ch.at, b, k, widths, ws);
      charts.push({ sheet: s, xml: made.xml, ...at });
    });
  });

  if (listValues.length) {
    const ls = wb.addWorksheet(listsName(sheetNames));
    ls.state = 'hidden';
    listValues.forEach((vals, c) => vals.forEach((v, r) => (ls.getCell(r + 1, c + 1).value = v)));
  }

  let data: Buffer = Buffer.from(await wb.xlsx.writeBuffer());
  if (charts.length) data = await addCharts(data, charts);
  return {
    data,
    problems,
    unchecked,
    results: keyResults(built),
    formulas,
    charts: charts.length,
    shown: built.map((b) => ({ name: b.name, rows: b.cells.map((row, r) => row.map((_c, c) => shownAt(b, r, c))) })),
  };
}

const listsName = (names: Set<string>) => (names.has('lists') ? 'Lists 2' : 'Lists');
const truncateText = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Just the workbook (for Google Sheets uploads and callers that don't report problems). */
export async function buildXlsx(sheets: SheetSpec[], look: { accent?: string } = {}): Promise<Buffer> {
  return (await buildWorkbook(sheets, look)).data;
}

/**
 * A CSV that opens cleanly in Excel: UTF-8 with a byte-order mark. CSV keeps no formulas, so a formula's worked-out
 * result is written in its place; one that can't be worked out, and any text Excel might run as a formula, is made inert.
 * A table read in from a file keeps its delimiter, and `verbatim` holds cells as that file had them: those are
 * written back exactly ("+1 555 0100" stays as it was), as the file already held them.
 */
export function buildCsv(sheet: SheetSpec, shown?: string[][], opts: { delim?: string; verbatim?: Set<string> } = {}): Buffer {
  const delim = opts.delim ?? ',';
  const cell = (raw: string, r: number, c: number) => {
    let s = String(raw ?? '');
    // Read in, text that starts like a formula was kept as text with a ' (see tableContent): the file had it without.
    if (s.startsWith("'") && /^['=]/.test(s.slice(1)) && opts.verbatim?.has(s.slice(1))) return quoted(s.slice(1), delim);
    if (/^[+\-@\t\r]/.test(s) && opts.verbatim?.has(s)) return quoted(s, delim);
    const res = shown?.[r]?.[c];
    if (/^=/.test(s.trim()) && res !== undefined && !res.startsWith('=')) s = res;
    // "=HYPERLINK(...)" text from an email shouldn't run. Negative numbers, money, percentages and thousands stay numbers.
    if (/^[=+\-@\t\r]/.test(s) && !/^-\$?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?$/.test(s)) s = `'${s}`;
    return quoted(s, delim);
  };
  return Buffer.from(`﻿${sheet.rows.map((row, r) => row.map((x, c) => cell(x, r, c)).join(delim)).join('\r\n')}\r\n`, 'utf8');
}

const quoted = (s: string, delim: string) => (s.includes('"') || s.includes(delim) || /[\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** Cells of a table read in that buildCsv would otherwise change (made inert): kept so they're written back as they were. */
export const csvVerbatim = (rows: string[][]) => [...new Set(rows.flat().filter((v) => /^[=+\-@\t\r']/.test(v)))];

/**
 * The text of a CSV or TSV file. Excel saves "Unicode text" and some exports (Google Ads) as UTF-16, and a CSV
 * saved by Excel in the US is Windows-1252, where € and ’ aren't the bytes Latin-1 would read them as.
 */
export function decodeTable(data: Buffer): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    // Not TextDecoder('windows-1252'): Node 24 reads that as Latin-1, so € and ’ came out as control codes.
    return data.toString('latin1').replace(/[\x80-\x9f]/g, (c) => String.fromCharCode(CP1252[c.charCodeAt(0) - 0x80]));
  }
}

/** What Windows-1252 has at 0x80–0x9F, where Latin-1 has control codes (the five it leaves unused stay as they are). */
const CP1252 = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];

/** The delimiter of a CSV or TSV (comma, semicolon or tab): whichever its first line uses most outside quotes. */
export function csvDelimiter(text: string): string {
  const t = text.replace(/^﻿/, '');
  const first = t.slice(0, Math.max(0, t.search(/\r?\n|$/))).replace(/"(?:[^"]|"")*"/g, '');
  const counts = [',', ';', '\t'].map((d) => first.split(d).length - 1);
  return [',', ';', '\t'][counts.indexOf(Math.max(...counts))]!;
}

/**
 * Rows of a CSV or TSV file: a byte-order mark is dropped, the delimiter is the one given or worked out
 * (csvDelimiter), and quoted fields may hold delimiters, doubled quotes and line breaks.
 */
export function parseCsv(text: string, delimiter?: string): string[][] {
  const t = text.replace(/^﻿/, '');
  const delim = delimiter ?? csvDelimiter(t);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === '') quoted = true;
    else if (ch === delim) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && t[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** The sheets as plain text: each row's cells as shown. */
export function sheetsText(sheets: Array<{ name?: string; rows: string[][] }>): string {
  return sheets.map((s, i) => `## ${s.name || `Sheet${i + 1}`}\n${s.rows.map((r) => r.join(', ')).join('\n')}`).join('\n\n');
}

// ─── highlights ─────────────────────────────────────────────────────────────

function highlightRule(h: HighlightSpec, letter: string, first: number, _width: number): { rule: Record<string, unknown>; extend: boolean } | string {
  const when = String(h?.when ?? '').trim();
  const col = colorOf(h?.color, /^(>|>=)\s*0$|positive|above|top|after/i.test(when) ? 'green' : 'red');
  const style = { fill: { type: 'pattern', pattern: 'solid', bgColor: { argb: argb(col.fill) } }, font: { color: { argb: argb(col.font) } } };
  const X = `${h?.row ? '$' : ''}${letter}${first}`;
  const expr = (f: string, extend = true) => ({ rule: { type: 'expression', priority: 1, formulae: [f], style }, extend });
  const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
  let m: RegExpMatchArray | null;
  if (/^(data\s*)?bars?$/i.test(when)) {
    return { rule: { type: 'dataBar', priority: 1, cfvo: [{ type: 'min' }, { type: 'max' }], color: { argb: argb(col.mid) }, gradient: false, showValue: true } as never, extend: true };
  }
  if (/^(colou?r\s*)?scale$|^heat\s*map$/i.test(when)) {
    return { rule: { type: 'colorScale', priority: 1, cfvo: [{ type: 'min' }, { type: 'max' }], color: [{ argb: 'FFFFFFFF' }, { argb: argb(col.mid) }] }, extend: true };
  }
  if ((m = when.match(/^(top|bottom)\s+(\d{1,3})(%)?$/i))) {
    return { rule: { type: 'top10', priority: 1, rank: Number(m[2]), percent: !!m[3], bottom: m[1]!.toLowerCase() === 'bottom', style }, extend: true };
  }
  if ((m = when.match(/^(above|below)\s+average$/i))) return { rule: { type: 'aboveAverage', priority: 1, aboveAverage: m[1]!.toLowerCase() === 'above', style }, extend: true };
  if (/^(blank|empty|missing)$/i.test(when)) return expr(`LEN(TRIM(${X}))=0`, false);
  if (/^not\s+(blank|empty)$|^filled$/i.test(when)) return expr(`LEN(TRIM(${X}))>0`);
  if (/^negative$/i.test(when)) return expr(`AND(ISNUMBER(${X}),${X}<0)`);
  if (/^positive$/i.test(when)) return expr(`AND(ISNUMBER(${X}),${X}>0)`);
  if (/^(before today|overdue|past|in the past)$/i.test(when)) return expr(`AND(ISNUMBER(${X}),${X}<TODAY())`);
  if (/^(after today|future|in the future)$/i.test(when)) return expr(`AND(ISNUMBER(${X}),${X}>TODAY())`);
  if (/^today$/i.test(when)) return expr(`AND(ISNUMBER(${X}),INT(${X})=TODAY())`);
  if ((m = when.match(/^(?:within|next|in the next)\s+(\d{1,4})\s+days?$/i))) return expr(`AND(ISNUMBER(${X}),${X}>=TODAY(),${X}<=TODAY()+${m[1]})`);
  if ((m = when.match(/^(?:duplicates?|repeated)$/i))) {
    const range = `$${letter}$${first}:$${letter}$${first + 5000}`;
    return expr(`AND(LEN(${X})>0,COUNTIF(${range},${X})>1)`);
  }
  if ((m = when.match(/^(?:contains|has|includes)\s+["“]?(.+?)["”]?$/i))) return expr(`ISNUMBER(SEARCH(${q(m[1]!)},${X}))`);
  if ((m = when.match(/^(?:is\s+)?(<=|>=|<>|!=|=|==|<|>)\s*["“]?(.*?)["”]?$/i))) {
    const op = m[1] === '!=' ? '<>' : m[1] === '==' ? '=' : m[1]!;
    const rhs = m[2]!.trim();
    const cell = parseCell(rhs);
    if (typeof cell.value === 'number') return expr(`AND(ISNUMBER(${X}),${X}${op}${cell.value})`);
    if (cell.value instanceof Date) return expr(`AND(ISNUMBER(${X}),${X}${op}${toSerial(cell.value)})`);
    if (op === '=' || op === '<>') return expr(`${X}${op}${q(rhs)}`, op === '=');
    return `“${when}” compares text with ${op}; use = or <>, or a number.`;
  }
  return `“${when}” isn't a condition Bearo knows (try "< 0", "= Done", "contains late", "blank", "before today", "within 7 days", "top 3", "above average", "duplicates", "bars" or "scale").`;
}

// ─── charts ─────────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function chartXml(b: Built, ch: SheetChart, accent: string): { xml: string } | string {
  const L = b.layout;
  if (L.header < 0 && !ch.rows) return 'the sheet has no heading row, so say which rows to plot with "rows" (e.g. "2-13").';
  let r1 = L.dataStart;
  let r2 = L.dataEnd;
  if (ch.rows) {
    const m = String(ch.rows).match(/^\s*(\d{1,6})\s*[-–:]\s*(\d{1,6})\s*$/);
    if (!m) return `rows “${ch.rows}” should look like "2-13".`;
    r1 = Number(m[1]) - 1;
    r2 = Number(m[2]) - 1;
  }
  if (r2 < r1) return 'there are no rows to plot.';
  if (r2 - r1 > 4000) return 'that is too many rows for one chart (4,000 at most).';
  const kind = (c: number) => {
    let num = 0;
    let date = 0;
    let all = 0;
    for (let r = r1; r <= r2; r++) {
      const v = b.cells[r]?.[c]?.value;
      if (!filled(v)) continue;
      all++;
      const res = v && typeof v === 'object' && !(v instanceof Date) ? b.results.get(`${r}:${c}`) : v;
      if (v instanceof Date || (typeof res === 'number' && isDateFormat(b.fmt[r]?.[c]))) date++;
      else if (typeof res === 'number') num++;
    }
    return all === 0 ? 'empty' : date / all >= 0.6 ? 'date' : num / all >= 0.6 ? 'number' : 'text';
  };
  let x: number | null = ch.x ? columnOf(ch.x, b.headings) : null;
  if (ch.x && x === null) return `there's no column “${ch.x}” for the labels.`;
  if (x === null) {
    x = 0;
    for (let c = 0; c < L.width; c++)
      if (kind(c) === 'text' || kind(c) === 'date') {
        x = c;
        break;
      }
  }
  let ys: number[] = [];
  if (Array.isArray(ch.y) && ch.y.length) {
    for (const key of ch.y) {
      const c = columnOf(key, b.headings);
      if (c === null) return `there's no column “${key}” to plot.`;
      ys.push(c);
    }
  } else for (let c = 0; c < L.width; c++) if (c !== x && kind(c) === 'number') ys.push(c);
  ys = ys.slice(0, 8);
  if (!ys.length) return 'no column of numbers to plot (name them with "y").';
  for (const c of ys) if (kind(c) !== 'number') return `column ${colName(c)}${b.headings[c] ? ` (“${b.headings[c]}”)` : ''} isn't numbers.`;
  const type = ch.type && ['column', 'bar', 'line', 'area', 'pie', 'doughnut'].includes(ch.type) ? ch.type : kind(x) === 'date' && r2 - r1 >= 6 ? 'line' : 'column';
  const round = type === 'pie' || type === 'doughnut';
  if (round) ys = ys.slice(0, 1);
  const n = r2 - r1 + 1;
  const sheet = quoteSheet(b.name);
  const abs = (c: number, r: number) => `$${colName(c)}$${r + 1}`;
  const label = (r: number) => shownAt(b, r, x!);
  const num = (r: number, c: number) => {
    const v = b.cells[r]?.[c]?.value;
    const res = v && typeof v === 'object' && !(v instanceof Date) ? b.results.get(`${r}:${c}`) : v instanceof Date ? toSerial(v) : v;
    return typeof res === 'number' ? res : null;
  };
  if (round) {
    const vals = Array.from({ length: n }, (_, i) => num(r1 + i, ys[0]!));
    if (vals.some((v) => v !== null && v < 0)) return 'a pie or doughnut can’t show negative numbers; use a column or bar chart.';
    if (n > 12) return `a ${type} with ${n} slices is unreadable; use a bar chart, or plot fewer rows.`;
  }
  const palette = paletteFor(accent);
  // The largest number plotted: values a billionth of it are rounding drift (a loan's last balance), shown as 0.
  const all = ys.flatMap((c) => Array.from({ length: n }, (_, i) => num(r1 + i, c))).filter((v): v is number => v !== null);
  const peak = Math.max(1e-300, ...all.map(Math.abs));
  // Bars start at zero; so does any chart whose numbers are never below it.
  const fromZero = all.every((v) => v >= -1e-9 * peak);
  // Axis labels without cents or decimals: $1,600 rather than $1,600.00.
  const fmtCode = esc((b.fmt[r1]?.[ys[0]!] ?? 'General').replace(/\.0+(?=[^0-9]|$)/g, ''));
  const strCache = (vals: string[]) => `<c:strCache><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join('')}</c:strCache>`;
  const catXml = `<c:cat><c:strRef><c:f>${sheet}!${abs(x, r1)}:${abs(x, r2)}</c:f>${strCache(Array.from({ length: n }, (_, i) => label(r1 + i)))}</c:strRef></c:cat>`;
  const fill = (hex: string) => `<a:solidFill><a:srgbClr val="${hex}"/></a:solidFill>`;
  const txt = (sz: number, color = '404040', bold = false) => `<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${sz}"${bold ? ' b="1"' : ''}>${fill(color)}</a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;
  const sers = ys.map((c, k) => {
    const color = palette[k % palette.length]!;
    const name = b.headings[c] || colName(c);
    const tx = L.header >= 0 ? `<c:tx><c:strRef><c:f>${sheet}!${abs(c, L.header)}</c:f>${strCache([name])}</c:strRef></c:tx>` : `<c:tx><c:v>${esc(name)}</c:v></c:tx>`;
    const vals = Array.from({ length: n }, (_, i) => num(r1 + i, c)).map((v) => (v !== null && Math.abs(v) < 1e-9 * peak ? 0 : v));
    const val = `<c:val><c:numRef><c:f>${sheet}!${abs(c, r1)}:${abs(c, r2)}</c:f><c:numCache><c:formatCode>${esc(b.fmt[r1]?.[c] ?? 'General')}</c:formatCode><c:ptCount val="${n}"/>${vals
      .map((v, i) => (v === null ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`))
      .join('')}</c:numCache></c:numRef></c:val>`;
    if (round) {
      const pts = Array.from({ length: n }, (_, i) => `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr>${fill(palette[i % palette.length]!)}<a:ln w="12700">${fill('FFFFFF')}</a:ln></c:spPr></c:dPt>`).join('');
      const lbls = `<c:dLbls><c:numFmt formatCode="0%" sourceLinked="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>${txt(1000, 'FFFFFF', true)}${type === 'pie' ? '<c:dLblPos val="ctr"/>' : ''}<c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="1"/><c:showBubbleSize val="0"/><c:showLeaderLines val="1"/></c:dLbls>`;
      return `<c:ser><c:idx val="${k}"/><c:order val="${k}"/>${tx}${pts}${lbls}${catXml}${val}</c:ser>`;
    }
    if (type === 'line') {
      const marker = n > 24 ? '<c:marker><c:symbol val="none"/></c:marker>' : `<c:marker><c:symbol val="circle"/><c:size val="5"/><c:spPr>${fill(color)}<a:ln><a:noFill/></a:ln></c:spPr></c:marker>`;
      return `<c:ser><c:idx val="${k}"/><c:order val="${k}"/>${tx}<c:spPr><a:ln w="28575" cap="rnd">${fill(color)}<a:round/></a:ln></c:spPr>${marker}${catXml}${val}<c:smooth val="0"/></c:ser>`;
    }
    if (type === 'area') return `<c:ser><c:idx val="${k}"/><c:order val="${k}"/>${tx}<c:spPr>${fill(color)}</c:spPr>${catXml}${val}</c:ser>`;
    return `<c:ser><c:idx val="${k}"/><c:order val="${k}"/>${tx}<c:spPr>${fill(color)}</c:spPr><c:invertIfNegative val="0"/>${catXml}${val}</c:ser>`;
  });
  const title = ch.title ?? (ys.length === 1 ? `${b.headings[ys[0]!] || 'Values'}${b.headings[x] ? ` by ${b.headings[x]}` : ''}` : b.name);
  const grouping = ch.stacked ? 'stacked' : type === 'line' || type === 'area' ? 'standard' : 'clustered';
  const axes = `<c:axId val="500001"/><c:axId val="500002"/>`;
  let plot: string;
  if (type === 'pie') plot = `<c:pieChart><c:varyColors val="1"/>${sers.join('')}<c:firstSliceAng val="0"/></c:pieChart>`;
  else if (type === 'doughnut') plot = `<c:doughnutChart><c:varyColors val="1"/>${sers.join('')}<c:firstSliceAng val="0"/><c:holeSize val="55"/></c:doughnutChart>`;
  else if (type === 'line') plot = `<c:lineChart><c:grouping val="${ch.stacked ? 'stacked' : 'standard'}"/><c:varyColors val="0"/>${sers.join('')}<c:marker val="1"/>${axes}</c:lineChart>`;
  else if (type === 'area') plot = `<c:areaChart><c:grouping val="${ch.stacked ? 'stacked' : 'standard'}"/><c:varyColors val="0"/>${sers.join('')}${axes}</c:areaChart>`;
  else plot = `<c:barChart><c:barDir val="${type === 'bar' ? 'bar' : 'col'}"/><c:grouping val="${grouping}"/><c:varyColors val="0"/>${sers.join('')}<c:gapWidth val="${ys.length > 1 ? 60 : 80}"/>${ch.stacked ? '<c:overlap val="100"/>' : ''}${axes}</c:barChart>`;
  const line = (hex: string) => `<c:spPr><a:ln w="9525">${fill(hex)}</a:ln></c:spPr>`;
  const axisXml = round
    ? ''
    : `<c:catAx><c:axId val="500001"/><c:scaling><c:orientation val="${type === 'bar' ? 'maxMin' : 'minMax'}"/></c:scaling><c:delete val="0"/><c:axPos val="${type === 'bar' ? 'l' : 'b'}"/><c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="low"/>${line('BFBFBF')}${txt(900)}<c:crossAx val="500002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx><c:valAx><c:axId val="500002"/><c:scaling><c:orientation val="minMax"/>${fromZero ? '<c:min val="0"/>' : ''}</c:scaling><c:delete val="0"/><c:axPos val="${type === 'bar' ? 't' : 'l'}"/><c:majorGridlines>${line('E5E5E5')}</c:majorGridlines><c:numFmt formatCode="${fmtCode}" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${txt(900)}<c:crossAx val="500001"/><c:crosses val="${type === 'bar' ? 'max' : 'autoZero'}"/><c:crossBetween val="between"/></c:valAx>`;
  const legend = round || ys.length > 1 ? `<c:legend><c:legendPos val="${round ? 'r' : 'b'}"/><c:overlay val="0"/>${txt(900)}</c:legend>` : '';
  return {
    xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><c:roundedCorners val="0"/><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1300" b="1"/></a:pPr><a:r><a:rPr lang="en-US" sz="1300" b="1">${fill('262626')}</a:rPr><a:t>${esc(String(title))}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${plot}${axisXml}<c:spPr><a:noFill/></c:spPr></c:plotArea>${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart><c:spPr>${fill('FFFFFF')}<a:ln w="9525">${fill('D9D9D9')}</a:ln></c:spPr><c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1000"/></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr></c:chartSpace>`,
  };
}

const CHART_W = 6.2; // inches
const CHART_H = 3.6;
const EMU = 914400;

/** Where a chart sits: at the cell asked for, or beside the table (below it when the table is wide), one under another. */
function anchor(at: string | undefined, b: Built, k: number, widths: number[], ws: Worksheet) {
  const L = b.layout;
  let col: number;
  let row: number;
  const m = String(at ?? '').trim().toUpperCase().match(/^([A-Z]{1,3})(\d{1,6})$/);
  if (m) {
    col = colIndex(m[1]!);
    row = Number(m[2]) - 1;
  } else if (L.width <= 8) {
    col = L.width + 1;
    row = Math.max(0, L.header) + k * 20;
  } else {
    col = 0;
    row = Math.max(L.dataEnd, ...L.totals, L.header, 0) + 2 + k * 20;
  }
  // Column widths in pixels (Excel's rule for Calibri 11: 7 px a character plus 5), rows 20 px unless set.
  const colPx = (c: number) => Math.round((ws.getColumn(c + 1).width ?? widths[c] ?? 8.43) * 7 + 5);
  const rowPx = (r: number) => Math.round(((ws.getRow(r + 1).height as number | undefined) ?? 15) * (96 / 72));
  let w = CHART_W * 96;
  let c = col;
  while (w > colPx(c)) w -= colPx(c++);
  let h = CHART_H * 96;
  let r = row;
  while (h > rowPx(r)) h -= rowPx(r++);
  const px = EMU / 96;
  return { from: { col, row, colOff: 0, rowOff: 0 }, to: { col: c, row: r, colOff: Math.round(w * px), rowOff: Math.round(h * px) } };
}

/** Put charts into a workbook exceljs wrote: chart and drawing parts, their links, and their content types. */
async function addCharts(buf: Buffer, charts: Array<{ sheet: number; xml: string; from: Record<string, number>; to: Record<string, number> }>): Promise<Buffer> {
  const JSZip = (await import('jszip')).default;
  const zip = await JSZip.loadAsync(buf);
  const ct = await zip.file('[Content_Types].xml')!.async('string');
  const wbRels = await zip.file('xl/_rels/workbook.xml.rels')!.async('string');
  const wbXml = await zip.file('xl/workbook.xml')!.async('string');
  // The sheet parts in workbook order.
  const ids = [...wbXml.matchAll(/<sheet [^>]*r:id="([^"]+)"/g)].map((m) => m[1]!);
  const target = (id: string) => wbRels.match(new RegExp(`Id="${id}"[^>]*Target="([^"]+)"|Target="([^"]+)"[^>]*Id="${id}"`))?.slice(1).find(Boolean) ?? '';
  const parts = ids.map((id) => `xl/${target(id).replace(/^\/?xl\//, '')}`);
  let types = ct;
  const bySheet = new Map<number, typeof charts>();
  for (const ch of charts) bySheet.set(ch.sheet, [...(bySheet.get(ch.sheet) ?? []), ch]);
  let chartN = 0;
  let drawingN = 0;
  for (const [s, list] of bySheet) {
    const part = parts[s];
    if (!part || !zip.file(part)) continue;
    drawingN++;
    const anchors: string[] = [];
    const dRels: string[] = [];
    for (const [i, ch] of list.entries()) {
      chartN++;
      zip.file(`xl/charts/chart${chartN}.xml`, ch.xml);
      types = types.replace('</Types>', `<Override PartName="/xl/charts/chart${chartN}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>`);
      dRels.push(`<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/chart${chartN}.xml"/>`);
      const pt = (p: Record<string, number>) => `<xdr:col>${p.col}</xdr:col><xdr:colOff>${p.colOff}</xdr:colOff><xdr:row>${p.row}</xdr:row><xdr:rowOff>${p.rowOff}</xdr:rowOff>`;
      anchors.push(
        `<xdr:twoCellAnchor editAs="oneCell"><xdr:from>${pt(ch.from)}</xdr:from><xdr:to>${pt(ch.to)}</xdr:to><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${i + 2}" name="Chart ${i + 1}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rId${i + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`,
      );
    }
    zip.file(
      `xl/drawings/drawing${drawingN}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${anchors.join('')}</xdr:wsDr>`,
    );
    zip.file(`xl/drawings/_rels/drawing${drawingN}.xml.rels`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${dRels.join('')}</Relationships>`);
    types = types.replace('</Types>', `<Override PartName="/xl/drawings/drawing${drawingN}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>`);
    // Link the drawing from its sheet.
    const relsPath = part.replace(/([^/]+)$/, '_rels/$1.rels');
    const rel = `<Relationship Id="rIdBearoDrawing" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${drawingN}.xml"/>`;
    const existing = await zip.file(relsPath)?.async('string');
    zip.file(
      relsPath,
      existing ? existing.replace('</Relationships>', `${rel}</Relationships>`) : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel}</Relationships>`,
    );
    let sx = await zip.file(part)!.async('string');
    // <drawing> goes after the last part the schema puts before it (an <extLst> nested in a rule doesn't count).
    const tag = '<drawing r:id="rIdBearoDrawing"/>';
    let at = 0;
    for (const el of ['sheetData', 'mergeCells', 'phoneticPr', 'conditionalFormatting', 'dataValidations', 'hyperlinks', 'printOptions', 'pageMargins', 'pageSetup', 'headerFooter', 'rowBreaks', 'colBreaks', 'customProperties', 'cellWatches', 'ignoredErrors', 'smartTags']) {
      const close = sx.lastIndexOf(`</${el}>`);
      if (close >= 0) at = Math.max(at, close + el.length + 3);
      const self = [...sx.matchAll(new RegExp(`<${el}\\b[^>]*/>`, 'g'))].pop();
      if (self) at = Math.max(at, self.index + self[0].length);
    }
    sx = sx.slice(0, at) + tag + sx.slice(at);
    zip.file(part, sx);
  }
  zip.file('[Content_Types].xml', types);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
