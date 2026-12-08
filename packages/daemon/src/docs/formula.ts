/**
 * A small Excel formula engine. It reads formulas, works out their values over a workbook, shows numbers the way a
 * number format would, and moves references when rows are added or removed or a formula is filled across.
 * It covers the functions everyday spreadsheets use (budgets, trackers, grade books, loans, schedules, invoices).
 * A formula using anything else is left for Excel to work out when the file is opened.
 */

export type ErrorCode = '#NULL!' | '#DIV/0!' | '#VALUE!' | '#REF!' | '#NAME?' | '#NUM!' | '#N/A' | '#CALC!' | '#SPILL!';
const ERROR_CODES: ErrorCode[] = ['#NULL!', '#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#NUM!', '#N/A', '#CALC!', '#SPILL!'];

export class XlError {
  constructor(
    readonly code: ErrorCode,
    readonly why = '',
  ) {}
  toString() {
    return this.code;
  }
}
export type Scalar = number | string | boolean | null | XlError;
type Matrix = Scalar[][] & { ref?: Range };
type Value = Scalar | Matrix;

/** Something this engine can't work out (a function it doesn't have, a table reference): Excel will. */
export class Unsupported extends Error {}
/** A formula that depends on itself. */
export class Circular extends Unsupported {}

const isErr = (v: unknown): v is XlError => v instanceof XlError;
const isMat = (v: Value): v is Matrix => Array.isArray(v);

// ─── cells and references ───────────────────────────────────────────────────

/** "A" → 0, "AB" → 27. */
export function colIndex(letters: string): number {
  return [...letters.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
}
/** 0 → "A", 27 → "AB". */
export function colName(c: number): string {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
export const cellName = (r: number, c: number) => `${colName(c)}${r + 1}`;

const MAX_COL = 16383;
const MAX_ROW = 1_048_575;

/** A rectangle of cells, 0-based and inclusive. `sheet` is a name as written, or undefined for the formula's own sheet. */
export interface Range {
  sheet?: string;
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

/** "B3", "A2:C9", "Sheet 2!B:B" or "'My sheet'!A1:A5" as a range; null when it isn't one. */
export function parseRange(text: string): Range | null {
  const toks = tokenize(text.trim().replace(/^=/, ''));
  if (toks.length !== 1 || toks[0]!.t !== 'ref') return null;
  return refRange(toks[0]!.ref!);
}

export function rangeName(r: Range): string {
  const sheet = r.sheet ? `${quoteSheet(r.sheet)}!` : '';
  const a = cellName(r.r1, r.c1);
  return r.r1 === r.r2 && r.c1 === r.c2 ? `${sheet}${a}` : `${sheet}${a}:${cellName(r.r2, r.c2)}`;
}

export const quoteSheet = (name: string) => (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) && !/^[A-Za-z]{1,3}\d+$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`);

// ─── tokens ─────────────────────────────────────────────────────────────────

interface Pt {
  r?: number;
  c?: number;
  ra?: boolean;
  ca?: boolean;
}
interface RefTok {
  /** The sheet prefix as written, with its "!" ("" when there's none). */
  prefix: string;
  sheet?: string;
  a: Pt;
  b?: Pt;
}
interface Tok {
  t: 'num' | 'str' | 'bool' | 'err' | 'ref' | 'fn' | 'name' | 'op' | '(' | ')' | ',' | '{' | '}' | ';';
  v?: string | number | boolean;
  ref?: RefTok;
  s: number;
  e: number;
}

const SHEET_PREFIX = String.raw`(?:'((?:[^']|'')+)'|([A-Za-z_À-￿][\w.À-￿]*))!`;
const RE = {
  str: /"((?:[^"]|"")*)"/y,
  err: /#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|CALC!|SPILL!)/iy,
  fn: /([A-Za-z_][A-Za-z0-9_.]*)\s*\(/y,
  sheet: new RegExp(SHEET_PREFIX, 'y'),
  area: /(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})(?::(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7}))?(?![\w(])/y,
  cols: /(\$?)([A-Za-z]{1,3}):(\$?)([A-Za-z]{1,3})(?![\w(])/y,
  rows: /(\$?)(\d{1,7}):(\$?)(\d{1,7})(?![\w.])/y,
  num: /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/y,
  name: /[A-Za-z_\\][A-Za-z0-9_.\\?]*/y,
  op: /<>|<=|>=|[-+*/^&=<>%]/y,
};

function match(re: RegExp, s: string, i: number): RegExpExecArray | null {
  re.lastIndex = i;
  return re.exec(s);
}

function refAt(s: string, i: number): { ref: RefTok; end: number } | null {
  let prefix = '';
  let sheet: string | undefined;
  let j = i;
  const sh = match(RE.sheet, s, i);
  if (sh) {
    prefix = sh[0];
    sheet = sh[1] !== undefined ? sh[1].replace(/''/g, "'") : sh[2];
    j = i + sh[0].length;
  }
  const cols = match(RE.cols, s, j);
  if (cols && colIndex(cols[2]!) <= MAX_COL && colIndex(cols[4]!) <= MAX_COL) {
    return { ref: { prefix, sheet, a: { c: colIndex(cols[2]!), ca: !!cols[1] }, b: { c: colIndex(cols[4]!), ca: !!cols[3] } }, end: j + cols[0].length };
  }
  const rows = match(RE.rows, s, j);
  if (rows) return { ref: { prefix, sheet, a: { r: Number(rows[2]) - 1, ra: !!rows[1] }, b: { r: Number(rows[4]) - 1, ra: !!rows[3] } }, end: j + rows[0].length };
  const m = match(RE.area, s, j);
  if (!m || colIndex(m[2]!) > MAX_COL || Number(m[4]) < 1) return null;
  const a: Pt = { c: colIndex(m[2]!), ca: !!m[1], r: Number(m[4]) - 1, ra: !!m[3] };
  const b: Pt | undefined = m[6] ? { c: colIndex(m[6]), ca: !!m[5], r: Number(m[8]) - 1, ra: !!m[7] } : undefined;
  if (b && (b.c! > MAX_COL || b.r! < 0)) return null;
  return { ref: { prefix, sheet, a, b }, end: j + m[0].length };
}

export function tokenize(s: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = match(RE.str, s, i))) {
      out.push({ t: 'str', v: m[1]!.replace(/""/g, '"'), s: i, e: (i += m[0].length) });
      continue;
    }
    if (ch === '#' && (m = match(RE.err, s, i))) {
      out.push({ t: 'err', v: m[0].toUpperCase(), s: i, e: (i += m[0].length) });
      continue;
    }
    if ('(),{};'.includes(ch)) {
      out.push({ t: ch as Tok['t'], s: i, e: ++i });
      continue;
    }
    // Before references: LOG10( or ATAN2( read as cells too, but a "(" makes them functions.
    if ((m = match(RE.fn, s, i))) {
      out.push({ t: 'fn', v: m[1]!.toUpperCase().replace(/^_XLFN\.(_XLWS\.)?|^_XLWS\./, ''), s: i, e: (i += m[0].length) });
      continue;
    }
    const ref = refAt(s, i);
    if (ref) {
      out.push({ t: 'ref', ref: ref.ref, s: i, e: ref.end });
      i = ref.end;
      continue;
    }
    if ((m = match(RE.num, s, i))) {
      out.push({ t: 'num', v: Number(m[0]), s: i, e: (i += m[0].length) });
      continue;
    }
    if ((m = match(RE.name, s, i))) {
      const up = m[0].toUpperCase();
      if (s[i + m[0].length] === '[') throw new Unsupported('a table reference');
      out.push(up === 'TRUE' || up === 'FALSE' ? { t: 'bool', v: up === 'TRUE', s: i, e: (i += m[0].length) } : { t: 'name', v: m[0], s: i, e: (i += m[0].length) });
      continue;
    }
    if ((m = match(RE.op, s, i))) {
      out.push({ t: 'op', v: m[0], s: i, e: (i += m[0].length) });
      continue;
    }
    throw new Unsupported(`“${ch}” in a formula`);
  }
  return out;
}

function refRange(t: RefTok): Range {
  const r1 = t.a.r ?? 0;
  const c1 = t.a.c ?? 0;
  const r2 = t.b ? (t.b.r ?? (t.a.r === undefined ? MAX_ROW : r1)) : r1;
  const c2 = t.b ? (t.b.c ?? (t.a.c === undefined ? MAX_COL : c1)) : c1;
  const rr = t.a.r === undefined && t.b?.r === undefined ? [0, MAX_ROW] : [Math.min(r1, r2), Math.max(r1, r2)];
  const cc = t.a.c === undefined && t.b?.c === undefined ? [0, MAX_COL] : [Math.min(c1, c2), Math.max(c1, c2)];
  return { sheet: t.sheet, r1: rr[0]!, r2: rr[1]!, c1: cc[0]!, c2: cc[1]! };
}

function ptText(p: Pt): string {
  return `${p.c !== undefined ? `${p.ca ? '$' : ''}${colName(p.c)}` : ''}${p.r !== undefined ? `${p.ra ? '$' : ''}${p.r + 1}` : ''}`;
}
const refText = (t: RefTok) => `${t.prefix}${ptText(t.a)}${t.b ? `:${ptText(t.b)}` : ''}`;

/** The formula with each reference replaced by what `f` returns for it (null leaves it as it was). */
function mapRefs(formula: string, f: (t: RefTok) => string | null): string {
  let toks: Tok[];
  try {
    toks = tokenize(formula);
  } catch {
    return formula;
  }
  let out = '';
  let at = 0;
  for (const t of toks) {
    if (t.t !== 'ref') continue;
    const rep = f(t.ref!);
    if (rep === null) continue;
    out += formula.slice(at, t.s) + rep;
    at = t.e;
  }
  return out + formula.slice(at);
}

/** A formula copied `dr` rows down and `dc` columns across, as Excel's fill does: relative parts move, $ parts stay. */
export function fillFormula(formula: string, dr: number, dc: number): string {
  return mapRefs(formula, (t) => {
    const mv = (p: Pt): Pt | null => {
      const q = { ...p };
      if (q.r !== undefined && !q.ra) q.r += dr;
      if (q.c !== undefined && !q.ca) q.c += dc;
      return (q.r ?? 0) < 0 || (q.c ?? 0) < 0 || (q.r ?? 0) > MAX_ROW || (q.c ?? 0) > MAX_COL ? null : q;
    };
    const a = mv(t.a);
    const b = t.b ? mv(t.b) : undefined;
    if (!a || b === null) return '#REF!';
    return refText({ ...t, a, b });
  });
}

/**
 * A formula after rows were added or removed on a sheet: `count` rows at row `at` (0-based), added when positive and
 * removed when negative. `own` is the sheet the formula is on. A range that ends just above added rows grows to take
 * them in when `grow` is set (rows added under a list, above its total). A reference to a removed cell becomes #REF!.
 */
export function shiftRows(formula: string, own: string, sheet: string, at: number, count: number, grow = false): string {
  const same = (t: RefTok) => (t.sheet ?? own).toLowerCase() === sheet.toLowerCase();
  return mapRefs(formula, (t) => {
    if (!same(t) || t.a.r === undefined) return null;
    const a = { ...t.a };
    const b = t.b ? { ...t.b } : undefined;
    if (count > 0) {
      if (a.r! >= at) a.r! += count;
      if (b && b.r! >= at) b.r! += count;
      else if (grow && b && b.r === at - 1) b.r += count;
      return refText({ ...t, a, b });
    }
    const n = -count;
    const end = at + n;
    if (!b) {
      if (a.r! >= at && a.r! < end) return '#REF!';
      if (a.r! >= end) a.r! -= n;
      return refText({ ...t, a });
    }
    const lo = Math.min(a.r!, b.r!);
    const hi = Math.max(a.r!, b.r!);
    const nlo = lo < at ? lo : lo >= end ? lo - n : at;
    const nhi = hi < at ? hi : hi >= end ? hi - n : at - 1;
    if (nhi < nlo) return '#REF!';
    a.r = nlo;
    b.r = nhi;
    return refText({ ...t, a, b });
  });
}

/** A formula after a sheet it names was renamed. */
export function renameSheetRefs(formula: string, from: string, to: string): string {
  return renameSheets(formula, (name) => (name.toLowerCase() === from.toLowerCase() ? to : undefined));
}

/** A formula with each sheet it names renamed to what `to` gives for that name (undefined leaves it), quoted as needed. */
export function renameSheets(formula: string, to: (name: string) => string | undefined): string {
  return mapRefs(formula, (t) => {
    const name = t.sheet !== undefined ? to(t.sheet) : undefined;
    return name === undefined ? null : refText({ ...t, prefix: `${quoteSheet(name)}!` });
  });
}

/**
 * A formula with `f` applied to the text of its quoted strings ("Done" in =COUNTIF(C:C,"Done")), everything else
 * kept as written: a find and replace changes what a formula looks for, never its references or functions.
 * A formula Clara can't read has `f` applied to all of it, as plain text.
 */
export function mapFormulaStrings(formula: string, f: (text: string) => string): string {
  let toks: Tok[];
  try {
    toks = tokenize(formula);
  } catch {
    return f(formula);
  }
  let out = '';
  let at = 0;
  for (const t of toks) {
    if (t.t !== 'str') continue;
    out += `${formula.slice(at, t.s)}"${f(String(t.v)).replace(/"/g, '""')}"`;
    at = t.e;
  }
  return out + formula.slice(at);
}

/** A formula with relative references written as offsets from its cell, so the same formula filled down reads the same. */
export function relativeForm(formula: string, r: number, c: number): string {
  return mapRefs(formula, (t) => {
    const p = (q: Pt) => `${q.c !== undefined ? (q.ca ? `C${q.c}` : `C[${q.c - c}]`) : ''}${q.r !== undefined ? (q.ra ? `R${q.r}` : `R[${q.r - r}]`) : ''}`;
    return `${t.prefix}${p(t.a)}${t.b ? `:${p(t.b)}` : ''}`;
  });
}

/** Every cell range a formula reads, in order (sheet as written, or undefined for its own sheet). */
export function formulaRefs(formula: string): Range[] {
  try {
    return tokenize(formula)
      .filter((t) => t.t === 'ref')
      .map((t) => refRange(t.ref!));
  } catch {
    return [];
  }
}

/** The functions a formula calls, upper case. */
export function formulaFunctions(formula: string): string[] {
  try {
    return tokenize(formula)
      .filter((t) => t.t === 'fn')
      .map((t) => String(t.v));
  } catch {
    return [];
  }
}

// ─── parsing ────────────────────────────────────────────────────────────────

export type Node =
  | { k: 'num'; v: number }
  | { k: 'str'; v: string }
  | { k: 'bool'; v: boolean }
  | { k: 'err'; v: ErrorCode }
  | { k: 'ref'; range: Range }
  | { k: 'name'; v: string }
  | { k: 'fn'; name: string; args: Node[] }
  | { k: 'un'; op: string; a: Node }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'arr'; rows: Node[][] }
  | { k: 'missing' };

const PREC: Record<string, number> = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };

export function parseFormula(formula: string): Node {
  const toks = tokenize(formula.replace(/^=/, ''));
  let i = 0;
  const peek = () => toks[i];
  const take = (t: Tok['t'], v?: string) => {
    const k = toks[i];
    if (!k || k.t !== t || (v !== undefined && k.v !== v)) throw new Unsupported('a formula Clara can’t read');
    i++;
    return k;
  };
  const expr = (min = 1): Node => {
    let left = unary();
    for (;;) {
      const t = peek();
      if (!t || t.t !== 'op' || t.v === '%') break;
      const p = PREC[String(t.v)];
      if (p === undefined || p < min) break;
      i++;
      const right = expr(p + 1);
      left = { k: 'bin', op: String(t.v), a: left, b: right };
    }
    return left;
  };
  const unary = (): Node => {
    const t = peek();
    if (t?.t === 'op' && (t.v === '-' || t.v === '+')) {
      i++;
      return { k: 'un', op: String(t.v), a: unary() };
    }
    let n = primary();
    while (peek()?.t === 'op' && peek()!.v === '%') {
      i++;
      n = { k: 'un', op: '%', a: n };
    }
    return n;
  };
  const primary = (): Node => {
    const t = toks[i++];
    if (!t) throw new Unsupported('an unfinished formula');
    switch (t.t) {
      case 'num':
        return { k: 'num', v: Number(t.v) };
      case 'str':
        return { k: 'str', v: String(t.v) };
      case 'bool':
        return { k: 'bool', v: !!t.v };
      case 'err':
        return { k: 'err', v: t.v as ErrorCode };
      case 'ref':
        return { k: 'ref', range: refRange(t.ref!) };
      case 'name':
        return { k: 'name', v: String(t.v) };
      case '(': {
        const e = expr();
        take(')');
        return e;
      }
      case '{': {
        const rows: Node[][] = [[]];
        for (;;) {
          rows[rows.length - 1]!.push(unary());
          const k = toks[i++];
          if (k?.t === ',') continue;
          if (k?.t === ';') {
            rows.push([]);
            continue;
          }
          if (k?.t === '}') break;
          throw new Unsupported('an array Clara can’t read');
        }
        return { k: 'arr', rows };
      }
      case 'fn': {
        const args: Node[] = [];
        if (peek()?.t === ')') {
          i++;
          return { k: 'fn', name: String(t.v), args };
        }
        for (;;) {
          const k = peek();
          args.push(k?.t === ',' || k?.t === ')' ? { k: 'missing' } : expr());
          const sep = toks[i++];
          if (sep?.t === ',') continue;
          if (sep?.t === ')') break;
          throw new Unsupported('a formula Clara can’t read');
        }
        return { k: 'fn', name: String(t.v), args };
      }
      default:
        throw new Unsupported('a formula Clara can’t read');
    }
  };
  const n = expr();
  if (i < toks.length) throw new Unsupported('a formula Clara can’t read');
  return n;
}

// ─── values ─────────────────────────────────────────────────────────────────

const EPOCH = Date.UTC(1899, 11, 30);
/** A date (its UTC day and time) as Excel's day number. */
export const toSerial = (d: Date) => (d.getTime() - EPOCH) / 86_400_000;
/** Excel's day number as a date, its day and time in UTC. */
export const fromSerial = (n: number) => new Date(EPOCH + Math.round(n * 86_400_000));
const ymd = (n: number) => {
  const d = fromSerial(Math.floor(n + 1e-9));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), wd: d.getUTCDay() };
};
const serialOf = (y: number, m: number, d: number) => (Date.UTC(y, m - 1, d) - EPOCH) / 86_400_000;

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Text a person typed as a date ("2026-12-05", "12/5/2026", "Dec 5, 2026", "5 December 2026") as a day number. */
export function dateFromText(s: string): number | null {
  const t = s.trim();
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return checked(+m[1]!, +m[2]!, +m[3]!, m[4] ? (+m[4] * 3600 + +m[5]! * 60 + +(m[6] ?? 0)) / 86400 : 0);
  m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/);
  if (m) return checked(m[3]!.length === 2 ? 2000 + +m[3]! : +m[3]!, +m[1]!, +m[2]!, 0);
  m = t.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) {
    const mo = MONTHS.findIndex((x) => x.startsWith(m![1]!.toLowerCase()));
    if (mo >= 0) return checked(+m[3]!, mo + 1, +m[2]!, 0);
  }
  m = t.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})$/);
  if (m) {
    const mo = MONTHS.findIndex((x) => x.startsWith(m![2]!.toLowerCase()));
    if (mo >= 0) return checked(+m[3]!, mo + 1, +m[1]!, 0);
  }
  return null;
  function checked(y: number, mo: number, d: number, frac: number): number | null {
    const dt = new Date(Date.UTC(y, mo - 1, d));
    return dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? serialOf(y, mo, d) + frac : null;
  }
}

/** A number the way Excel's General format writes it into text (up to 15 significant digits). */
export function general(n: number, digits = 15): string {
  if (!Number.isFinite(n)) return '#NUM!';
  if (n === 0) return '0';
  const a = Math.abs(n);
  if (a >= 1e15 || a < 1e-9) {
    const [m = '', e = '0'] = n.toExponential(Math.min(digits, 15) - 1).split('e');
    const ex = Number(e);
    return `${m.includes('.') ? m.replace(/\.?0+$/, '') : m}E${ex < 0 ? '-' : '+'}${String(Math.abs(ex)).padStart(2, '0')}`;
  }
  return String(Number(n.toPrecision(digits)));
}

function toNum(v: Scalar): number | XlError {
  if (v === null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (isErr(v)) return v;
  const t = v.trim();
  if (!t) return new XlError('#VALUE!', 'text where a number is needed');
  const n = numberFromText(t);
  return n ?? new XlError('#VALUE!', `“${v.length > 30 ? `${v.slice(0, 30)}…` : v}” isn't a number`);
}

/** "1,234.5", "$12", "-4%", "(5)" or a date as a number, as Excel reads typed text. */
export function numberFromText(t: string): number | null {
  const s = t.trim();
  const m = s.match(/^([-+])?\(?([$€£¥₹])?\s*([-+])?((?:\d{1,3}(?:,\d{3})+|\d*)(?:\.\d*)?(?:[eE][-+]?\d+)?)\)?\s*(%)?$/);
  if (m && /\d/.test(m[4]!)) {
    let n = Number(m[4]!.replace(/,/g, ''));
    if (Number.isNaN(n)) return null;
    if (m[1] === '-' || m[3] === '-' || (s.startsWith('(') && s.endsWith(')'))) n = -n;
    return m[5] ? n / 100 : n;
  }
  return dateFromText(s);
}

function toStr(v: Scalar): string | XlError {
  if (v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return general(v);
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return v;
}

function toBool(v: Scalar): boolean | XlError {
  if (v === null) return false;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (isErr(v)) return v;
  const u = v.trim().toUpperCase();
  if (u === 'TRUE') return true;
  if (u === 'FALSE') return false;
  return new XlError('#VALUE!', `“${v}” isn't TRUE or FALSE`);
}

/** Excel's order for comparing: numbers < text < TRUE/FALSE, text without regard to case. */
function compare(a: Scalar, b: Scalar): number {
  const rank = (v: Scalar) => (typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : typeof v === 'boolean' ? 2 : 0);
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (typeof a === 'string') {
    const x = a.toLowerCase();
    const y = (b as string).toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  // Excel compares numbers to 15 significant digits, so 10.1 + 20.2 equals 30.3 there (JavaScript's sum is
  // 30.299999999999997): without this a check like =IF(SUM(B2:B3)=B4,…) would take the wrong branch here.
  const x = digits15(Number(a));
  const y = digits15(Number(b));
  return x < y ? -1 : x > y ? 1 : 0;
}
const digits15 = (n: number) => (Number.isFinite(n) && n !== 0 ? Number(n.toPrecision(15)) : n);

const WILD = /~([*?~])|([.+^${}()|[\]\\])|(\*)|(\?)/g;
/** An Excel wildcard pattern (* any text, ? one character, ~ escapes) as a whole-text, any-case regex. */
const wildRe = (pat: string) => new RegExp(`^${pat.replace(WILD, (_m, esc?: string, sp?: string, star?: string) => (esc ? `\\${esc}` : sp ? `\\${sp}` : star ? '.*' : '.'))}$`, 'is');

/** A SUMIF/COUNTIF criterion ("Done", ">100", "<>", "a*", 5) as a test of a cell. */
function criterion(c: Scalar): (v: Scalar) => boolean {
  if (typeof c === 'number' || typeof c === 'boolean') return (v) => v === c || (typeof v === 'string' && typeof c === 'number' && numberFromText(v) === c);
  if (c === null) return (v) => v === 0;
  if (isErr(c)) return (v) => isErr(v) && v.code === c.code;
  const m = c.match(/^(<=|>=|<>|<|>|=)?([\s\S]*)$/)!;
  const op = m[1] ?? '=';
  const rhs = m[2]!;
  const n = rhs.trim() ? numberFromText(rhs) : null;
  if (rhs === '') {
    if (op === '=') return (v) => v === null || v === '';
    if (op === '<>') return (v) => v !== null && v !== '';
  }
  if (n !== null) {
    const test = (x: number) => (op === '=' ? x === n : op === '<>' ? x !== n : op === '<' ? x < n : op === '>' ? x > n : op === '<=' ? x <= n : x >= n);
    return (v) => (typeof v === 'number' ? test(v) : op === '<>' ? true : typeof v === 'string' && numberFromText(v) !== null && op === '=' ? numberFromText(v) === n : false);
  }
  const lower = rhs.toLowerCase();
  if (op === '=' || op === '<>') {
    const re = /[*?]/.test(rhs) ? wildRe(rhs) : null;
    const eq = (v: Scalar) => typeof v === 'string' && (re ? re.test(v) : v.toLowerCase() === lower);
    return op === '=' ? eq : (v) => !eq(v);
  }
  return (v) => {
    if (typeof v !== 'string') return false;
    const x = v.toLowerCase();
    return op === '<' ? x < lower : op === '>' ? x > lower : op === '<=' ? x <= lower : x >= lower;
  };
}

// ─── number formats ─────────────────────────────────────────────────────────

function splitSections(fmt: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < fmt.length; i++) {
    const ch = fmt[i]!;
    if (ch === '"') q = !q;
    if (ch === '\\' && !q) {
      cur += ch + (fmt[++i] ?? '');
      continue;
    }
    if (ch === ';' && !q) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** Whether a number format shows dates or times. */
export function isDateFormat(fmt: string | undefined): boolean {
  if (!fmt) return false;
  const bare = fmt.replace(/"[^"]*"|\\.|\[[^\]]*\]/g, '');
  return /[ymdhs]/i.test(bare) && !/^general$/i.test(bare.trim());
}

function roundTo(n: number, d: number): number {
  const s = Math.sign(n);
  const x = Number((Math.abs(n) * 10 ** d).toPrecision(15));
  return (s * Math.round(x)) / 10 ** d;
}

function formatDate(n: number, fmt: string): string {
  const day = Math.floor(n + 1e-9);
  const secs = Math.round((n - day) * 86400);
  const { y, m, d, wd } = ymd(day);
  const H = Math.floor(secs / 3600) % 24;
  const M = Math.floor(secs / 60) % 60;
  const S = secs % 60;
  const ampm = /AM\/PM|A\/P/i.test(fmt);
  const toks: Array<{ k: string; lit?: string }> = [];
  for (let i = 0; i < fmt.length; ) {
    const rest = fmt.slice(i);
    let mm: RegExpMatchArray | null;
    if ((mm = rest.match(/^"([^"]*)"/))) {
      toks.push({ k: 'lit', lit: mm[1] });
      i += mm[0].length;
    } else if (rest[0] === '\\') {
      toks.push({ k: 'lit', lit: rest[1] ?? '' });
      i += 2;
    } else if ((mm = rest.match(/^\[[^\]]*\]/))) {
      i += mm[0].length;
    } else if ((mm = rest.match(/^(AM\/PM|A\/P|y+|m+|d+|h+|s+)/i))) {
      toks.push({ k: mm[1]!.toLowerCase().replace(/^(am\/pm|a\/p)$/, (x) => x) });
      i += mm[0].length;
    } else {
      toks.push({ k: 'lit', lit: rest[0] === '_' ? ' ' : rest[0] === '*' ? '' : rest[0] });
      i += rest[0] === '_' || rest[0] === '*' ? 2 : 1;
    }
  }
  // "m" right after an hour or right before seconds means minutes.
  toks.forEach((t, i) => {
    if (!/^m{1,2}$/.test(t.k)) return;
    const prev = toks.slice(0, i).reverse().find((x) => x.k !== 'lit');
    const next = toks.slice(i + 1).find((x) => x.k !== 'lit');
    if (prev?.k.startsWith('h') || next?.k.startsWith('s')) t.k = t.k === 'm' ? 'M' : 'MM';
  });
  const pad = (x: number) => String(x).padStart(2, '0');
  const h12 = H % 12 || 12;
  return toks
    .map((t) => {
      switch (t.k) {
        case 'lit':
          return t.lit;
        case 'yyyy':
        case 'yyy':
          return String(y);
        case 'yy':
        case 'y':
          return pad(y % 100);
        case 'mmmmm':
          return MONTHS[m - 1]![0]!.toUpperCase();
        case 'mmmm':
          return cap(MONTHS[m - 1]!);
        case 'mmm':
          return cap(MONTHS[m - 1]!.slice(0, 3));
        case 'mm':
          return pad(m);
        case 'm':
          return String(m);
        case 'dddd':
          return cap(DAYS[wd]!);
        case 'ddd':
          return cap(DAYS[wd]!.slice(0, 3));
        case 'dd':
          return pad(d);
        case 'd':
          return String(d);
        case 'hh':
          return pad(ampm ? h12 : H);
        case 'h':
          return String(ampm ? h12 : H);
        case 'MM':
          return pad(M);
        case 'M':
          return String(M);
        case 'ss':
          return pad(S);
        case 's':
          return String(S);
        case 'am/pm':
          return H < 12 ? 'AM' : 'PM';
        case 'a/p':
          return H < 12 ? 'A' : 'P';
        default:
          return t.k;
      }
    })
    .join('');
}
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** A number shown the way an Excel number format would show it ("$#,##0.00", "0.0%", "mmm d, yyyy"…). */
export function formatNumber(n: number, fmt?: string): string {
  if (!Number.isFinite(n)) return '#NUM!';
  if (!fmt || /^general$/i.test(fmt.trim())) return general(n, 11);
  const sections = splitSections(fmt);
  let sec = sections[0]!;
  let neg = n < 0;
  if (n < 0 && sections.length > 1 && sections[1]!.trim()) {
    sec = sections[1]!;
    n = -n;
    neg = false;
  } else if (n === 0 && sections.length > 2 && sections[2]!.trim()) sec = sections[2]!;
  sec = sec.replace(/\[\$([^\]-]*)(?:-[^\]]*)?\]/g, (_m, sym: string) => (sym ? `"${sym}"` : '')).replace(/\[[^\]]*\]/g, '');
  if (/^general$/i.test(sec.trim())) return (neg ? '-' : '') + general(Math.abs(n), 11);
  if (isDateFormat(sec)) return n < 0 ? '#####' : formatDate(n, sec);
  // Split into literal text and the digit pattern.
  const parts: Array<{ lit?: string; pat?: string }> = [];
  for (let i = 0; i < sec.length; ) {
    const rest = sec.slice(i);
    let m: RegExpMatchArray | null;
    if ((m = rest.match(/^"([^"]*)"/))) {
      parts.push({ lit: m[1] });
      i += m[0].length;
    } else if (rest[0] === '\\') {
      parts.push({ lit: rest[1] ?? '' });
      i += 2;
    } else if (rest[0] === '_') {
      parts.push({ lit: ' ' });
      i += 2;
    } else if (rest[0] === '*') {
      i += 2;
    } else if ((m = rest.match(/^[0#?,.]*[0#?][0#?,.]*(?:[eE][-+][0#]+)?/))) {
      parts.push({ pat: m[0] });
      i += m[0].length;
    } else {
      parts.push({ lit: rest[0] });
      i += 1;
    }
  }
  const pct = parts.filter((p) => p.lit === '%').length;
  let x = Math.abs(n) * 100 ** pct;
  const patIdx = parts.findIndex((p) => p.pat);
  let body = '';
  if (patIdx >= 0) {
    const pat = parts[patIdx]!.pat!;
    const exp = pat.match(/[eE][-+]([0#]+)$/);
    const main = exp ? pat.slice(0, exp.index) : pat;
    const [ip = '', dp = ''] = main.split('.');
    const decimals = (dp.match(/[0#?]/g) ?? []).length;
    const minDec = (dp.match(/0/g) ?? []).length;
    const commas = ip.replace(/,+$/, '').includes(',');
    const scale = ip.match(/,+$/)?.[0].length ?? 0;
    x = x / 1000 ** scale;
    const minInt = (ip.match(/0/g) ?? []).length;
    if (exp) {
      body = x.toExponential(decimals).toUpperCase().replace(/E([+-])(\d)$/, 'E$10$2');
    } else {
      const r = roundTo(x, decimals);
      let [is, ds = ''] = r.toFixed(decimals).split('.');
      while (ds.length > minDec && ds.endsWith('0')) ds = ds.slice(0, -1);
      if (is === '0' && minInt === 0) is = '';
      is = is!.padStart(minInt, '0');
      if (commas) is = is.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      body = is + (decimals ? `.${ds}` : '');
      if (roundTo(x, decimals) === 0) neg = false;
    }
  }
  const text = parts.map((p, i) => (i === patIdx ? body : (p.lit ?? ''))).join('');
  return neg ? `-${text}` : text;
}

/** A cell's value as Excel shows it with its number format. */
export function displayValue(v: Scalar | Date, fmt?: string): string {
  if (v instanceof Date) return formatNumber(toSerial(v), fmt && isDateFormat(fmt) ? fmt : 'yyyy-mm-dd');
  if (typeof v === 'number') return formatNumber(v, fmt);
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (isErr(v)) return v.code;
  return v;
}

// ─── the engine ─────────────────────────────────────────────────────────────

/** What a workbook holds, for the engine: values and formulas by sheet, row and column (all 0-based). */
export interface BookSource {
  sheets: string[];
  /** A cell: its value, or its formula (without "="). Undefined when empty. */
  cell(sheet: number, r: number, c: number): { v: Scalar } | { f: string } | undefined;
  /** How many rows and columns the sheet uses. */
  size(sheet: number): { rows: number; cols: number };
  /** Defined names and what they refer to ("Sheet1!$B$2:$B$9"). */
  names?: Record<string, string>;
  /** A sheet's index by another name formulas may use for it. */
  sheetIndex?(name: string): number | undefined;
}

/** The most cells one workbook's formulas may read before the engine stops (a huge SUMIF grid takes Excel, not us). */
const WORK_LIMIT = 30_000_000;

interface Ctx {
  s: number;
  r: number;
  c: number;
}

type Fn = (a: Args) => Value;

class Args {
  constructor(
    readonly eng: Engine,
    readonly nodes: Node[],
    readonly ctx: Ctx,
  ) {}
  get n() {
    return this.nodes.length;
  }
  has(i: number) {
    return i < this.nodes.length && this.nodes[i]!.k !== 'missing';
  }
  v(i: number): Value {
    return i < this.nodes.length ? this.eng.ev(this.nodes[i]!, this.ctx) : null;
  }
  /** A single value (a range in a single-value place takes the cell in the formula's row or column). */
  s(i: number): Scalar {
    return i < this.nodes.length ? this.eng.scalar(this.nodes[i]!, this.ctx) : null;
  }
  num(i: number, dflt?: number): number {
    if (!this.has(i)) {
      if (dflt !== undefined) return dflt;
      if (i >= this.nodes.length) throw new XlError('#VALUE!', 'a missing argument');
    }
    const x = toNum(this.s(i));
    if (isErr(x)) throw x;
    return x;
  }
  str(i: number, dflt?: string): string {
    if (!this.has(i) && dflt !== undefined) return dflt;
    const x = toStr(this.s(i));
    if (isErr(x)) throw x;
    return x;
  }
  bool(i: number, dflt?: boolean): boolean {
    if (!this.has(i) && dflt !== undefined) return dflt;
    const x = toBool(this.s(i));
    if (isErr(x)) throw x;
    return x;
  }
  /** An argument as cells: a reference (even to one cell) or an array keeps range rules, where text is skipped. */
  cells(i: number): Matrix | null {
    const v = this.v(i);
    if (isMat(v)) return v;
    const k = this.nodes[i]?.k;
    return k === 'ref' || k === 'name' ? [[v]] : null;
  }
  mat(i: number): Matrix {
    const v = this.v(i);
    return isMat(v) ? v : Object.assign([[v]], {});
  }
  ref(i: number): Range | null {
    const n = this.nodes[i];
    return n?.k === 'ref' ? n.range : null;
  }
  /** Every number in the arguments: numbers in ranges (text, TRUE/FALSE and blanks there are skipped), and arguments given directly. */
  nums(from = 0): number[] {
    const out: number[] = [];
    for (let i = from; i < this.nodes.length; i++) {
      if (!this.has(i)) continue;
      const m = this.cells(i);
      if (m) {
        for (const row of m)
          for (const x of row) {
            if (isErr(x)) throw x;
            if (typeof x === 'number') out.push(x);
          }
      } else {
        const x = toNum(this.s(i));
        if (isErr(x)) throw x;
        out.push(x);
      }
    }
    return out;
  }
  /** Every value in the arguments, ranges flattened. */
  all(from = 0): Scalar[] {
    const out: Scalar[] = [];
    for (let i = from; i < this.nodes.length; i++) {
      const v = this.v(i);
      if (isMat(v)) for (const row of v) out.push(...row);
      else out.push(v);
    }
    return out;
  }
}

export class Engine {
  private memo = new Map<string, Scalar | Unsupported>();
  private busy = new Set<string>();
  private parsed = new Map<string, Node | Unsupported>();
  private rangeCache = new Map<string, Matrix>();
  private work = 0;
  private sheetIdx: Map<string, number>;
  readonly today: Date;

  constructor(
    readonly src: BookSource,
    opts: { now?: Date } = {},
  ) {
    this.sheetIdx = new Map(src.sheets.map((s, i) => [s.toLowerCase(), i]));
    this.today = opts.now ?? new Date();
  }

  /** A cell's value, working out its formula (and the formulas it depends on) when it has one. Throws Unsupported. */
  value(s: number, r: number, c: number): Scalar {
    const key = `${s}:${r}:${c}`;
    const got = this.memo.get(key);
    if (got !== undefined) {
      if (got instanceof Unsupported) throw got;
      return got;
    }
    const cell = this.src.cell(s, r, c);
    if (!cell) return null;
    if ('v' in cell) return cell.v;
    if (this.busy.has(key)) throw new Circular(`a circular reference (${cellName(r, c)} depends on itself)`);
    this.busy.add(key);
    let out: Scalar | Unsupported;
    try {
      let node = this.parsed.get(cell.f);
      if (!node) {
        try {
          node = parseFormula(cell.f);
        } catch (e) {
          node = e instanceof Unsupported ? e : new Unsupported('a formula Clara can’t read');
        }
        this.parsed.set(cell.f, node);
      }
      if (node instanceof Unsupported) throw node;
      const v = this.ev(node, { s, r, c });
      out = isMat(v) ? (v[0]?.[0] ?? null) : v;
      if (typeof out === 'number' && !Number.isFinite(out)) out = new XlError('#NUM!', 'a number too big for Excel');
    } catch (e) {
      if (e instanceof RangeError) out = new Unsupported('formulas chained too deep');
      else if (e instanceof Unsupported) out = e;
      else if (isErr(e)) out = e;
      else throw e;
    } finally {
      this.busy.delete(key);
    }
    // A cycle is a fact about the cells in it, not about this evaluation: remember it for each.
    this.memo.set(key, out);
    if (out instanceof Unsupported) throw out;
    return out;
  }

  /** A cell's worked-out value, or why it couldn't be. */
  result(s: number, r: number, c: number): { value: Scalar } | { unsupported: string; circular: boolean } {
    try {
      return { value: this.value(s, r, c) };
    } catch (e) {
      if (e instanceof Unsupported) return { unsupported: e.message, circular: e instanceof Circular };
      throw e;
    }
  }

  private sheetOf(name: string | undefined, ctx: Ctx): number {
    if (name === undefined) return ctx.s;
    const i = this.sheetIdx.get(name.toLowerCase()) ?? this.src.sheetIndex?.(name);
    if (i === undefined) throw new XlError('#REF!', `there's no sheet “${name}”`);
    return i;
  }

  private range(rg: Range, ctx: Ctx): Matrix {
    const s = this.sheetOf(rg.sheet, ctx);
    const size = this.src.size(s);
    // A whole column or row stops at the last one in use; a range written out is taken as written (blanks count).
    const r2 = rg.r2 >= MAX_ROW ? Math.max(rg.r1, size.rows - 1) : rg.r2;
    const c2 = rg.c2 >= MAX_COL ? Math.max(rg.c1, size.cols - 1) : rg.c2;
    const key = `${s}:${rg.r1}:${rg.c1}:${r2}:${c2}`;
    const hit = this.rangeCache.get(key);
    if (hit) return hit;
    this.work += (r2 - rg.r1 + 1) * (c2 - rg.c1 + 1);
    if (this.work > WORK_LIMIT) throw new Unsupported('too much to work out here');
    const m: Matrix = [];
    for (let r = rg.r1; r <= r2; r++) {
      const row: Scalar[] = [];
      for (let c = rg.c1; c <= c2; c++) row.push(this.value(s, r, c));
      m.push(row);
    }
    m.ref = { ...rg, r2, c2 };
    // Only a range with no formula in progress inside it can be kept (cycles show up as throws, which aren't cached).
    this.rangeCache.set(key, m);
    return m;
  }

  ev(n: Node, ctx: Ctx): Value {
    switch (n.k) {
      case 'num':
        return n.v;
      case 'str':
        return n.v;
      case 'bool':
        return n.v;
      case 'err':
        return new XlError(n.v);
      case 'missing':
        return null;
      case 'ref': {
        try {
          const rg = n.range;
          if (rg.r1 === rg.r2 && rg.c1 === rg.c2) return this.value(this.sheetOf(rg.sheet, ctx), rg.r1, rg.c1);
          return this.range(rg, ctx);
        } catch (e) {
          if (isErr(e)) return e;
          throw e;
        }
      }
      case 'name': {
        const target = this.src.names?.[n.v] ?? Object.entries(this.src.names ?? {}).find(([k]) => k.toLowerCase() === n.v.toLowerCase())?.[1];
        if (target === undefined) return new XlError('#NAME?', `“${n.v}” isn't a function, cell or named range`);
        const rg = parseRange(target.replace(/^=/, ''));
        if (!rg) throw new Unsupported(`the name ${n.v}`);
        return this.ev({ k: 'ref', range: rg }, ctx);
      }
      case 'arr':
        return n.rows.map((row) => row.map((x) => this.scalar(x, ctx)));
      case 'un': {
        const v = this.ev(n.a, ctx);
        const f = (x: Scalar): Scalar => {
          if (n.op === '+') return x;
          const y = toNum(x);
          if (isErr(y)) return y;
          return n.op === '-' ? -y : y / 100;
        };
        return isMat(v) ? v.map((row) => row.map(f)) : f(v);
      }
      case 'bin':
        return this.binary(n.op, this.ev(n.a, ctx), this.ev(n.b, ctx));
      case 'fn':
        return this.call(n.name, n.args, ctx);
    }
  }

  /** A single value from a node: a range takes the cell in the formula's own row (or column), as Excel does. */
  scalar(n: Node, ctx: Ctx): Scalar {
    const v = this.ev(n, ctx);
    if (!isMat(v)) return v;
    if (v.length === 1 && v[0]!.length === 1) return v[0]![0]!;
    const rg = v.ref;
    if (rg && n.k === 'ref') {
      const own = this.sheetOf(rg.sheet, ctx) === ctx.s;
      if (rg.c1 === rg.c2 && own && ctx.r >= rg.r1 && ctx.r <= rg.r2) return v[ctx.r - rg.r1]?.[0] ?? null;
      if (rg.r1 === rg.r2 && own && ctx.c >= rg.c1 && ctx.c <= rg.c2) return v[0]?.[ctx.c - rg.c1] ?? null;
      return new XlError('#VALUE!', 'a range where one value is needed');
    }
    return v[0]?.[0] ?? null;
  }

  private binary(op: string, a: Value, b: Value): Value {
    if (isMat(a) || isMat(b)) {
      const A = isMat(a) ? a : null;
      const B = isMat(b) ? b : null;
      const rows = Math.max(A?.length ?? 1, B?.length ?? 1);
      const cols = Math.max(A?.[0]?.length ?? 1, B?.[0]?.length ?? 1);
      const at = (m: Matrix | null, s: Value, r: number, c: number): Scalar => {
        if (!m) return s as Scalar;
        const rr = m.length === 1 ? 0 : r;
        const cc = m[0]!.length === 1 ? 0 : c;
        return m[rr]?.[cc] ?? new XlError('#N/A', 'arrays of different sizes');
      };
      const out: Matrix = [];
      for (let r = 0; r < rows; r++) {
        const row: Scalar[] = [];
        for (let c = 0; c < cols; c++) row.push(this.op(op, at(A, a, r, c), at(B, b, r, c)));
        out.push(row);
      }
      return out;
    }
    return this.op(op, a, b);
  }

  private op(op: string, a: Scalar, b: Scalar): Scalar {
    if (isErr(a)) return a;
    if (isErr(b)) return b;
    switch (op) {
      case '&': {
        const x = toStr(a);
        const y = toStr(b);
        return isErr(x) ? x : isErr(y) ? y : x + y;
      }
      case '=':
        return compare(a, b) === 0;
      case '<>':
        return compare(a, b) !== 0;
      case '<':
        return compare(a, b) < 0;
      case '>':
        return compare(a, b) > 0;
      case '<=':
        return compare(a, b) <= 0;
      case '>=':
        return compare(a, b) >= 0;
    }
    const x = toNum(a);
    const y = toNum(b);
    if (isErr(x)) return x;
    if (isErr(y)) return y;
    switch (op) {
      case '+':
        return x + y;
      case '-':
        return x - y;
      case '*':
        return x * y;
      case '/':
        return y === 0 ? new XlError('#DIV/0!', 'divides by zero or an empty cell') : x / y;
      case '^': {
        if (x === 0 && y < 0) return new XlError('#DIV/0!', 'zero to a negative power');
        const p = x ** y;
        return Number.isNaN(p) ? new XlError('#NUM!', 'no real answer') : p;
      }
    }
    throw new Unsupported(`the ${op} operator`);
  }

  private call(name: string, nodes: Node[], ctx: Ctx): Value {
    const f = FNS[name];
    if (!f) {
      if (SHEETS_ONLY.has(name)) return new XlError('#NAME?', `${name} is a Google Sheets function; Excel doesn't have it`);
      throw new Unsupported(name);
    }
    try {
      return f(new Args(this, nodes, ctx));
    } catch (e) {
      if (isErr(e)) return e;
      throw e;
    }
  }
}

/** Functions only Google Sheets has: in an Excel file they show #NAME?. */
const SHEETS_ONLY = new Set(
  'ARRAYFORMULA QUERY GOOGLEFINANCE GOOGLETRANSLATE IMPORTRANGE IMPORTHTML IMPORTXML IMPORTDATA IMPORTFEED SPLIT REGEXMATCH SPARKLINE JOIN CONTINUE FLATTEN DETECTLANGUAGE ISEMAIL ISURL TO_DATE TO_DOLLARS TO_PERCENT TO_PURE_NUMBER TO_TEXT ARRAY_CONSTRAIN SORTN UNARY_PERCENT MINUS ADD MULTIPLY DIVIDE EQ NE GT GTE LT LTE COUNTUNIQUE'.split(
    ' ',
  ),
);

// ─── functions ──────────────────────────────────────────────────────────────

const err = (code: ErrorCode, why = '') => new XlError(code, why);
const NA = (why = 'no match found') => err('#N/A', why);

/** A 1-D list from a row or column range (or array). */
function line(m: Matrix): Scalar[] {
  if (m.length === 1) return m[0]!;
  if (m[0]!.length === 1) return m.map((r) => r[0]!);
  throw err('#N/A', 'a lookup range must be one row or one column');
}

function lookupIndex(v: Scalar, list: Scalar[], mode: number, reverse = false): number {
  const order = reverse ? [...list.keys()].reverse() : [...list.keys()];
  if (mode === 0 || mode === 2) {
    const re = typeof v === 'string' && (mode === 2 || /[*?]/.test(v)) ? wildRe(v) : null;
    for (const i of order) {
      const x = list[i]!;
      if (re ? typeof x === 'string' && re.test(x) : x !== null && compare(x, v) === 0 && typeof x === typeof v) return i;
    }
    return -1;
  }
  // mode -1: exact or next smaller; 1: exact or next larger.
  let best = -1;
  for (const i of order) {
    const x = list[i]!;
    if (x === null || typeof x !== typeof v) continue;
    const c = compare(x, v);
    if (c === 0) return i;
    if (mode === -1 && c < 0 && (best < 0 || compare(x, list[best]!) > 0)) best = i;
    if (mode === 1 && c > 0 && (best < 0 || compare(x, list[best]!) < 0)) best = i;
  }
  return best;
}

/** VLOOKUP/MATCH's sorted ("approximate") search: the last value not greater than v. */
function sortedIndex(v: Scalar, list: Scalar[], descending = false): number {
  let best = -1;
  for (let i = 0; i < list.length; i++) {
    const x = list[i]!;
    if (x === null || typeof x !== typeof v) continue;
    const c = compare(x, v);
    if (descending ? c >= 0 : c <= 0) best = i;
    else break;
  }
  return best;
}

function conditional(a: Args, start: number, valuesAt: number | null): { values: Scalar[]; count: number; matched: number[] } {
  // Pairs of (range, criterion) from `start`; every range has the same shape as the first.
  const pairs: Array<{ m: Matrix; test: (v: Scalar) => boolean }> = [];
  for (let i = start; i + 1 < a.n; i += 2) pairs.push({ m: a.mat(i), test: criterion(a.s(i + 1)) });
  const first = pairs[0]!.m;
  const rows = first.length;
  const cols = first[0]?.length ?? 0;
  for (const p of pairs) if (p.m.length !== rows || (p.m[0]?.length ?? 0) !== cols) throw err('#VALUE!', 'ranges of different sizes');
  let vals: Matrix | null = null;
  if (valuesAt !== null) {
    const rg = a.ref(valuesAt);
    // SUMIF's sum range takes the shape of its criteria range, from its top-left cell.
    const got = rg ? a.eng.ev({ k: 'ref', range: { ...rg, r2: rg.r1 + rows - 1, c2: rg.c1 + cols - 1 } }, a.ctx) : a.v(valuesAt);
    vals = isMat(got) ? got : [[got]];
  }
  const values: Scalar[] = [];
  const matched: number[] = [];
  let count = 0;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      if (!pairs.every((p) => p.test(p.m[r]![c]!))) continue;
      count++;
      matched.push(r * cols + c);
      if (vals) values.push(vals[r]?.[c] ?? null);
    }
  return { values, count, matched };
}

const numsOf = (vals: Scalar[]) => {
  const out: number[] = [];
  for (const v of vals) {
    if (isErr(v)) throw v;
    if (typeof v === 'number') out.push(v);
  }
  return out;
};

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : NaN);
function variance(xs: number[], sample: boolean): number {
  if (xs.length < (sample ? 2 : 1)) throw err('#DIV/0!', 'too few numbers');
  const m = mean(xs);
  return sum(xs.map((x) => (x - m) ** 2)) / (xs.length - (sample ? 1 : 0));
}
function percentile(xs: number[], k: number): number {
  if (!xs.length || k < 0 || k > 1) throw err('#NUM!', 'no numbers, or a percentile outside 0–1');
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * k;
  const lo = Math.floor(pos);
  return s[lo]! + (s[Math.min(lo + 1, s.length - 1)]! - s[lo]!) * (pos - lo);
}

function roundFn(mode: 'round' | 'up' | 'down'): Fn {
  return (a) => {
    const n = a.num(0);
    const d = Math.trunc(a.num(1, 0));
    const f = 10 ** d;
    const x = Number((Math.abs(n) * f).toPrecision(15));
    const r = mode === 'round' ? Math.round(x) : mode === 'up' ? Math.ceil(x) : Math.floor(x);
    return (Math.sign(n) * r) / f;
  };
}

const workday = (serial: number, holidays: Set<number>) => {
  const wd = ymd(serial).wd;
  return wd !== 0 && wd !== 6 && !holidays.has(Math.floor(serial));
};
const holidaySet = (a: Args, i: number) => new Set(a.has(i) ? numsOf(a.all(i)).map(Math.floor) : []);

function addMonths(serial: number, months: number, end: boolean): number {
  const { y, m, d } = ymd(serial);
  const t = y * 12 + (m - 1) + Math.trunc(months);
  const ny = Math.floor(t / 12);
  const nm = (t % 12) + 1;
  const last = new Date(Date.UTC(ny, nm, 0)).getUTCDate();
  return serialOf(ny, nm, end ? last : Math.min(d, last));
}

function pmt(r: number, n: number, pv: number, fv = 0, type = 0): number {
  if (n === 0) throw err('#NUM!', 'zero periods');
  if (r === 0) return -(pv + fv) / n;
  const g = (1 + r) ** n;
  return -(r * (pv * g + fv)) / ((1 + r * type) * (g - 1));
}
function fvOf(r: number, n: number, p: number, pv = 0, type = 0): number {
  if (r === 0) return -(pv + p * n);
  const g = (1 + r) ** n;
  return -(pv * g + (p * (1 + r * type) * (g - 1)) / r);
}

function solve(f: (x: number) => number, guess: number): number {
  let x = guess;
  for (let i = 0; i < 100; i++) {
    const y = f(x);
    if (Math.abs(y) < 1e-10) return x;
    const h = 1e-7 * Math.max(1, Math.abs(x));
    const d = (f(x + h) - y) / h;
    if (!Number.isFinite(d) || d === 0) break;
    const nx = x - y / d;
    if (!Number.isFinite(nx)) break;
    if (Math.abs(nx - x) < 1e-12) return nx;
    x = nx;
  }
  throw err('#NUM!', 'no answer found');
}

const textArg = (a: Args, i: number) => a.str(i);

const FNS: Record<string, Fn> = {
  // Math
  SUM: (a) => sum(a.nums()),
  PRODUCT: (a) => a.nums().reduce((p, x) => p * x, 1),
  SUMSQ: (a) => sum(a.nums().map((x) => x * x)),
  AVERAGE: (a) => {
    const xs = a.nums();
    if (!xs.length) throw err('#DIV/0!', 'no numbers to average');
    return mean(xs);
  },
  MIN: (a) => {
    const xs = a.nums();
    return xs.length ? Math.min(...xs) : 0;
  },
  MAX: (a) => {
    const xs = a.nums();
    return xs.length ? Math.max(...xs) : 0;
  },
  COUNT: (a) => {
    let n = 0;
    for (let i = 0; i < a.n; i++) {
      if (!a.has(i)) continue;
      const m = a.cells(i);
      const v = m ? null : a.v(i);
      if (m) n += m.flat().filter((x) => typeof x === 'number').length;
      else if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && numberFromText(v) !== null)) n++;
    }
    return n;
  },
  COUNTA: (a) => a.all().filter((x) => x !== null).length,
  COUNTBLANK: (a) => a.all().filter((x) => x === null || x === '').length,
  ROUND: roundFn('round'),
  ROUNDUP: roundFn('up'),
  ROUNDDOWN: roundFn('down'),
  MROUND: (a) => {
    const n = a.num(0);
    const m = a.num(1);
    if (m === 0) return 0;
    if (Math.sign(n) * Math.sign(m) < 0) throw err('#NUM!', 'number and multiple have different signs');
    return Math.round(Number((n / m).toPrecision(15))) * m;
  },
  INT: (a) => Math.floor(a.num(0)),
  TRUNC: roundFn('down'),
  ABS: (a) => Math.abs(a.num(0)),
  SIGN: (a) => Math.sign(a.num(0)),
  MOD: (a) => {
    const n = a.num(0);
    const d = a.num(1);
    if (d === 0) throw err('#DIV/0!', 'MOD by zero');
    return n - d * Math.floor(n / d);
  },
  QUOTIENT: (a) => {
    const d = a.num(1);
    if (d === 0) throw err('#DIV/0!', 'divides by zero');
    return Math.trunc(a.num(0) / d);
  },
  POWER: (a) => {
    const p = a.num(0) ** a.num(1);
    if (Number.isNaN(p)) throw err('#NUM!', 'no real answer');
    return p;
  },
  SQRT: (a) => {
    const n = a.num(0);
    if (n < 0) throw err('#NUM!', 'square root of a negative number');
    return Math.sqrt(n);
  },
  EXP: (a) => Math.exp(a.num(0)),
  LN: (a) => {
    const n = a.num(0);
    if (n <= 0) throw err('#NUM!', 'log of zero or less');
    return Math.log(n);
  },
  LOG: (a) => {
    const n = a.num(0);
    const b = a.num(1, 10);
    if (n <= 0 || b <= 0 || b === 1) throw err('#NUM!', 'log of zero or less');
    return Math.log(n) / Math.log(b);
  },
  LOG10: (a) => {
    const n = a.num(0);
    if (n <= 0) throw err('#NUM!', 'log of zero or less');
    return Math.log10(n);
  },
  PI: () => Math.PI,
  CEILING: (a) => {
    const n = a.num(0);
    const s = a.num(1, n < 0 ? -1 : 1);
    if (s === 0) return 0;
    if (n > 0 && s < 0) throw err('#NUM!', 'number and significance have different signs');
    return Math.ceil(Number((n / s).toPrecision(15))) * s;
  },
  'CEILING.MATH': (a) => {
    const n = a.num(0);
    const s = Math.abs(a.num(1, 1)) || 1;
    const away = a.num(2, 0) !== 0 && n < 0;
    return (away ? Math.floor(Number((n / s).toPrecision(15))) : Math.ceil(Number((n / s).toPrecision(15)))) * s;
  },
  FLOOR: (a) => {
    const n = a.num(0);
    const s = a.num(1, n < 0 ? -1 : 1);
    if (s === 0) throw err('#DIV/0!', 'significance of zero');
    if (n > 0 && s < 0) throw err('#NUM!', 'number and significance have different signs');
    return Math.floor(Number((n / s).toPrecision(15))) * s;
  },
  'FLOOR.MATH': (a) => {
    const n = a.num(0);
    const s = Math.abs(a.num(1, 1)) || 1;
    const toward = a.num(2, 0) !== 0 && n < 0;
    return (toward ? Math.ceil(Number((n / s).toPrecision(15))) : Math.floor(Number((n / s).toPrecision(15)))) * s;
  },
  SUMPRODUCT: (a) => {
    const ms = Array.from({ length: a.n }, (_, i) => a.mat(i));
    const rows = ms[0]!.length;
    const cols = ms[0]![0]?.length ?? 0;
    if (ms.some((m) => m.length !== rows || (m[0]?.length ?? 0) !== cols)) throw err('#VALUE!', 'arrays of different sizes');
    let total = 0;
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        let p = 1;
        for (const m of ms) {
          const x = m[r]![c]!;
          if (isErr(x)) throw x;
          p *= typeof x === 'number' ? x : 0;
        }
        total += p;
      }
    return total;
  },
  // Statistics
  MEDIAN: (a) => percentile(a.nums(), 0.5),
  'PERCENTILE.INC': (a) => percentile(numsOf(a.mat(0).flat()), a.num(1)),
  PERCENTILE: (a) => percentile(numsOf(a.mat(0).flat()), a.num(1)),
  QUARTILE: (a) => percentile(numsOf(a.mat(0).flat()), Math.trunc(a.num(1)) / 4),
  'QUARTILE.INC': (a) => percentile(numsOf(a.mat(0).flat()), Math.trunc(a.num(1)) / 4),
  MODE: (a) => {
    const xs = a.nums();
    const counts = new Map<number, number>();
    let best: number | null = null;
    for (const x of xs) {
      counts.set(x, (counts.get(x) ?? 0) + 1);
      if (best === null || counts.get(x)! > counts.get(best)!) best = x;
    }
    if (best === null || counts.get(best)! < 2) throw NA('no value repeats');
    return best;
  },
  LARGE: (a) => {
    const xs = numsOf(a.mat(0).flat()).sort((x, y) => y - x);
    const k = Math.ceil(a.num(1));
    if (k < 1 || k > xs.length) throw err('#NUM!', 'k is outside the list');
    return xs[k - 1]!;
  },
  SMALL: (a) => {
    const xs = numsOf(a.mat(0).flat()).sort((x, y) => x - y);
    const k = Math.ceil(a.num(1));
    if (k < 1 || k > xs.length) throw err('#NUM!', 'k is outside the list');
    return xs[k - 1]!;
  },
  RANK: (a) => {
    const n = a.num(0);
    const xs = numsOf(a.mat(1).flat());
    if (!xs.includes(n)) throw NA('the number isn’t in the list');
    const asc = a.num(2, 0) !== 0;
    return xs.filter((x) => (asc ? x < n : x > n)).length + 1;
  },
  STDEV: (a) => Math.sqrt(variance(a.nums(), true)),
  'STDEV.P': (a) => Math.sqrt(variance(a.nums(), false)),
  VAR: (a) => variance(a.nums(), true),
  'VAR.P': (a) => variance(a.nums(), false),
  // Conditional sums and counts
  SUMIF: (a) => sum(numsOf(conditional(a, 0, a.has(2) ? 2 : 0).values)),
  SUMIFS: (a) => sum(numsOf(conditionalFrom(a, 1, 0).values)),
  COUNTIF: (a) => conditional(a, 0, null).count,
  COUNTIFS: (a) => conditional(a, 0, null).count,
  AVERAGEIF: (a) => {
    const xs = numsOf(conditional(a, 0, a.has(2) ? 2 : 0).values);
    if (!xs.length) throw err('#DIV/0!', 'nothing matches');
    return mean(xs);
  },
  AVERAGEIFS: (a) => {
    const xs = numsOf(conditionalFrom(a, 1, 0).values);
    if (!xs.length) throw err('#DIV/0!', 'nothing matches');
    return mean(xs);
  },
  MAXIFS: (a) => {
    const xs = numsOf(conditionalFrom(a, 1, 0).values);
    return xs.length ? Math.max(...xs) : 0;
  },
  MINIFS: (a) => {
    const xs = numsOf(conditionalFrom(a, 1, 0).values);
    return xs.length ? Math.min(...xs) : 0;
  },
  // Logic
  IF: (a) => {
    const cond = a.v(0);
    const pick = (c: Scalar): Value => {
      if (isErr(c)) return c;
      const b = toBool(c);
      if (isErr(b)) return b;
      return b ? (a.has(1) ? a.v(1) : a.n > 1 ? 0 : true) : a.n > 2 ? (a.has(2) ? a.v(2) : 0) : false;
    };
    if (!isMat(cond)) return pick(cond);
    if (cond.length === 1 && cond[0]!.length === 1) return pick(cond[0]![0]!);
    const yes = a.has(1) ? a.v(1) : 0;
    const no = a.has(2) ? a.v(2) : false;
    const at = (v: Value, r: number, c: number): Scalar => (isMat(v) ? (v[v.length === 1 ? 0 : r]?.[v[0]!.length === 1 ? 0 : c] ?? null) : v);
    return cond.map((row, r) =>
      row.map((x, c) => {
        if (isErr(x)) return x;
        const b = toBool(x);
        return isErr(b) ? b : b ? at(yes, r, c) : at(no, r, c);
      }),
    );
  },
  IFS: (a) => {
    for (let i = 0; i + 1 < a.n; i += 2) if (a.bool(i)) return a.v(i + 1);
    throw NA('no condition in IFS is true');
  },
  IFERROR: (a) => {
    const v = a.v(0);
    if (isMat(v)) return v.map((row) => row.map((x) => (isErr(x) ? a.s(1) : x)));
    return isErr(v) ? a.v(1) : v;
  },
  IFNA: (a) => {
    const v = a.v(0);
    return isErr(v) && v.code === '#N/A' ? a.v(1) : v;
  },
  AND: (a) => logic(a).every(Boolean),
  OR: (a) => logic(a).some(Boolean),
  XOR: (a) => logic(a).filter(Boolean).length % 2 === 1,
  NOT: (a) => !a.bool(0),
  TRUE: () => true,
  FALSE: () => false,
  SWITCH: (a) => {
    const v = a.s(0);
    let i = 1;
    for (; i + 1 < a.n; i += 2) if (compare(v, a.s(i)) === 0 && typeof v === typeof a.s(i)) return a.v(i + 1);
    if (i < a.n) return a.v(i);
    throw NA('no case in SWITCH matches');
  },
  CHOOSE: (a) => {
    const i = Math.trunc(a.num(0));
    if (i < 1 || i >= a.n) throw err('#VALUE!', 'CHOOSE index out of range');
    return a.v(i);
  },
  // Lookups
  VLOOKUP: (a) => {
    const v = a.s(0);
    const t = a.mat(1);
    const col = Math.trunc(a.num(2));
    if (col < 1) throw err('#VALUE!', 'column number below 1');
    if (col > (t[0]?.length ?? 0)) throw err('#REF!', 'column number past the table');
    const first = t.map((r) => r[0]!);
    const i = a.has(3) && !a.bool(3) ? lookupIndex(v, first, 0) : sortedIndex(v, first);
    if (i < 0) throw NA(`“${displayValue(v)}” isn't in the lookup column`);
    return t[i]![col - 1]!;
  },
  HLOOKUP: (a) => {
    const v = a.s(0);
    const t = a.mat(1);
    const row = Math.trunc(a.num(2));
    if (row < 1) throw err('#VALUE!', 'row number below 1');
    if (row > t.length) throw err('#REF!', 'row number past the table');
    const i = a.has(3) && !a.bool(3) ? lookupIndex(v, t[0]!, 0) : sortedIndex(v, t[0]!);
    if (i < 0) throw NA(`“${displayValue(v)}” isn't in the lookup row`);
    return t[row - 1]![i]!;
  },
  MATCH: (a) => {
    const v = a.s(0);
    const list = line(a.mat(1));
    const type = a.has(2) ? Math.sign(a.num(2)) : 1;
    const i = type === 0 ? lookupIndex(v, list, 0) : sortedIndex(v, list, type < 0);
    if (i < 0) throw NA(`“${displayValue(v)}” isn't in the list`);
    return i + 1;
  },
  XMATCH: (a) => {
    const v = a.s(0);
    const list = line(a.mat(1));
    const i = lookupIndex(v, list, Math.trunc(a.num(2, 0)), a.num(3, 1) < 0);
    if (i < 0) throw NA(`“${displayValue(v)}” isn't in the list`);
    return i + 1;
  },
  XLOOKUP: (a) => {
    const v = a.s(0);
    const look = a.mat(1);
    const ret = a.mat(2);
    const vertical = look[0]!.length === 1;
    const list = line(look);
    const i = lookupIndex(v, list, Math.trunc(a.num(4, 0)), a.num(5, 1) < 0);
    if (i < 0) {
      if (a.has(3)) return a.v(3);
      throw NA(`“${displayValue(v)}” isn't in the lookup range`);
    }
    if (vertical) {
      const row = ret[i];
      if (!row) throw err('#VALUE!', 'lookup and return ranges of different sizes');
      return row.length === 1 ? row[0]! : [row];
    }
    const col = ret.map((r) => r[i]!);
    if (col.some((x) => x === undefined)) throw err('#VALUE!', 'lookup and return ranges of different sizes');
    return col.length === 1 ? col[0]! : col.map((x) => [x]);
  },
  INDEX: (a) => {
    const m = a.mat(0);
    let r = Math.trunc(a.num(1, 0));
    let c = Math.trunc(a.num(2, 0));
    if (m.length === 1 && a.n < 3) {
      c = r;
      r = 1;
    }
    if (r < 0 || c < 0 || r > m.length || c > (m[0]?.length ?? 0)) throw err('#REF!', 'INDEX outside the range');
    if (r === 0 && c === 0) return m;
    if (r === 0) return m.map((row) => [row[c - 1]!]);
    if (c === 0) return m[0]!.length === 1 ? m[r - 1]![0]! : [m[r - 1]!];
    return m[r - 1]![c - 1]!;
  },
  ROW: (a) => (a.ref(0) ? a.ref(0)!.r1 + 1 : a.ctx.r + 1),
  COLUMN: (a) => (a.ref(0) ? a.ref(0)!.c1 + 1 : a.ctx.c + 1),
  ROWS: (a) => a.mat(0).length,
  COLUMNS: (a) => a.mat(0)[0]?.length ?? 0,
  HYPERLINK: (a) => (a.has(1) ? a.v(1) : a.v(0)),
  // Text
  CONCATENATE: (a) => Array.from({ length: a.n }, (_, i) => a.str(i)).join(''),
  CONCAT: (a) =>
    a
      .all()
      .map((x) => {
        const s = toStr(x);
        if (isErr(s)) throw s;
        return s;
      })
      .join(''),
  TEXTJOIN: (a) => {
    const d = a.str(0);
    const skip = a.bool(1);
    const parts = a.all(2).map((x) => {
      const s = toStr(x);
      if (isErr(s)) throw s;
      return s;
    });
    return (skip ? parts.filter((s) => s !== '') : parts).join(d);
  },
  LEFT: (a) => textArg(a, 0).slice(0, Math.max(0, a.num(1, 1))),
  RIGHT: (a) => {
    const s = textArg(a, 0);
    const n = Math.max(0, a.num(1, 1));
    return n ? s.slice(-n) : '';
  },
  MID: (a) => {
    const start = Math.trunc(a.num(1));
    if (start < 1) throw err('#VALUE!', 'MID starts before the text');
    return textArg(a, 0).substr(start - 1, Math.max(0, a.num(2)));
  },
  LEN: (a) => textArg(a, 0).length,
  UPPER: (a) => textArg(a, 0).toUpperCase(),
  LOWER: (a) => textArg(a, 0).toLowerCase(),
  PROPER: (a) => textArg(a, 0).toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_m, p: string, ch: string) => p + ch.toUpperCase()),
  TRIM: (a) => textArg(a, 0).trim().replace(/ {2,}/g, ' '),
  CLEAN: (a) => textArg(a, 0).replace(/[\x00-\x1f]/g, ''),
  SUBSTITUTE: (a) => {
    const s = textArg(a, 0);
    const from = a.str(1);
    const to = a.str(2);
    if (!from) return s;
    if (!a.has(3)) return s.split(from).join(to);
    const k = Math.trunc(a.num(3));
    let idx = -1;
    for (let i = 0; i < k; i++) {
      idx = s.indexOf(from, idx + 1);
      if (idx < 0) return s;
    }
    return s.slice(0, idx) + to + s.slice(idx + from.length);
  },
  REPLACE: (a) => {
    const s = textArg(a, 0);
    const start = Math.trunc(a.num(1));
    if (start < 1) throw err('#VALUE!', 'REPLACE starts before the text');
    return s.slice(0, start - 1) + a.str(3) + s.slice(start - 1 + Math.max(0, a.num(2)));
  },
  FIND: (a) => {
    const i = a.str(1).indexOf(a.str(0), Math.trunc(a.num(2, 1)) - 1);
    if (i < 0) throw err('#VALUE!', 'the text isn’t found');
    return i + 1;
  },
  SEARCH: (a) => {
    const pat = a.str(0);
    const s = a.str(1);
    const from = Math.trunc(a.num(2, 1)) - 1;
    const re = new RegExp(wildRe(pat).source.slice(1, -1), 'is');
    const m = re.exec(s.slice(from));
    if (!m) throw err('#VALUE!', 'the text isn’t found');
    return m.index + from + 1;
  },
  REPT: (a) => textArg(a, 0).repeat(Math.max(0, Math.trunc(a.num(1)))),
  EXACT: (a) => a.str(0) === a.str(1),
  TEXT: (a) => {
    const v = a.s(0);
    if (isErr(v)) return v;
    const fmt = a.str(1);
    const n = typeof v === 'number' ? v : typeof v === 'string' ? numberFromText(v) : typeof v === 'boolean' ? null : 0;
    return n === null ? toStr(v) : formatNumber(n, fmt);
  },
  FIXED: (a) => {
    const d = Math.trunc(a.num(1, 2));
    return formatNumber(roundTo(a.num(0), d), `${a.has(2) && a.bool(2) ? '0' : '#,##0'}${d > 0 ? `.${'0'.repeat(d)}` : ''}`);
  },
  DOLLAR: (a) => formatNumber(a.num(0), `"$"#,##0${a.num(1, 2) > 0 ? `.${'0'.repeat(a.num(1, 2))}` : ''}`),
  VALUE: (a) => {
    const v = a.s(0);
    if (typeof v === 'number') return v;
    const n = numberFromText(String(toStr(v)));
    if (n === null) throw err('#VALUE!', 'the text isn’t a number');
    return n;
  },
  NUMBERVALUE: (a) => FNS.VALUE!(a),
  CHAR: (a) => String.fromCharCode(Math.trunc(a.num(0))),
  CODE: (a) => {
    const s = a.str(0);
    if (!s) throw err('#VALUE!', 'empty text');
    return s.charCodeAt(0);
  },
  T: (a) => {
    const v = a.s(0);
    return typeof v === 'string' ? v : '';
  },
  N: (a) => {
    const v = a.s(0);
    return typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : isErr(v) ? v : 0;
  },
  // Information
  ISBLANK: (a) => a.s(0) === null,
  ISNUMBER: (a) => typeof a.s(0) === 'number',
  ISTEXT: (a) => typeof a.s(0) === 'string',
  ISNONTEXT: (a) => typeof a.s(0) !== 'string',
  ISLOGICAL: (a) => typeof a.s(0) === 'boolean',
  ISERROR: (a) => isErr(a.s(0)),
  ISERR: (a) => {
    const v = a.s(0);
    return isErr(v) && v.code !== '#N/A';
  },
  ISNA: (a) => {
    const v = a.s(0);
    return isErr(v) && v.code === '#N/A';
  },
  ISEVEN: (a) => Math.trunc(a.num(0)) % 2 === 0,
  ISODD: (a) => Math.abs(Math.trunc(a.num(0)) % 2) === 1,
  NA: () => NA('NA()'),
  // Dates
  DATE: (a) => {
    let y = Math.trunc(a.num(0));
    if (y < 1900) y += 1900;
    const s = (Date.UTC(y, Math.trunc(a.num(1)) - 1, Math.trunc(a.num(2))) - EPOCH) / 86_400_000;
    if (s < 0) throw err('#NUM!', 'a date before 1900');
    return s;
  },
  TODAY: (a) => {
    const t = a.eng.today;
    return serialOf(t.getFullYear(), t.getMonth() + 1, t.getDate());
  },
  NOW: (a) => {
    const t = a.eng.today;
    return serialOf(t.getFullYear(), t.getMonth() + 1, t.getDate()) + (t.getHours() * 3600 + t.getMinutes() * 60 + t.getSeconds()) / 86400;
  },
  YEAR: (a) => ymd(dateArg(a, 0)).y,
  MONTH: (a) => ymd(dateArg(a, 0)).m,
  DAY: (a) => ymd(dateArg(a, 0)).d,
  WEEKDAY: (a) => {
    const wd = ymd(dateArg(a, 0)).wd;
    const t = Math.trunc(a.num(1, 1));
    if (t === 1 || t === 17) return wd + 1;
    if (t === 2 || t === 11) return ((wd + 6) % 7) + 1;
    if (t === 3) return (wd + 6) % 7;
    throw err('#NUM!', 'an unknown WEEKDAY type');
  },
  WEEKNUM: (a) => {
    const s = Math.floor(dateArg(a, 0));
    const start = Math.trunc(a.num(1, 1)) === 2 ? 1 : 0;
    const jan1 = serialOf(ymd(s).y, 1, 1);
    const off = (ymd(jan1).wd - start + 7) % 7;
    return Math.floor((s - jan1 + off) / 7) + 1;
  },
  ISOWEEKNUM: (a) => {
    const d = fromSerial(Math.floor(dateArg(a, 0)));
    d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
    return Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86_400_000 + 1) / 7);
  },
  EDATE: (a) => addMonths(dateArg(a, 0), a.num(1), false),
  EOMONTH: (a) => addMonths(dateArg(a, 0), a.num(1), true),
  DAYS: (a) => Math.floor(dateArg(a, 0)) - Math.floor(dateArg(a, 1)),
  DATEDIF: (a) => {
    const s = Math.floor(dateArg(a, 0));
    const e = Math.floor(dateArg(a, 1));
    if (s > e) throw err('#NUM!', 'the start date is after the end date');
    const A = ymd(s);
    const B = ymd(e);
    const unit = a.str(2).toUpperCase();
    const months = (B.y - A.y) * 12 + (B.m - A.m) - (B.d < A.d ? 1 : 0);
    switch (unit) {
      case 'D':
        return e - s;
      case 'M':
        return months;
      case 'Y':
        return Math.floor(months / 12);
      case 'YM':
        return months % 12;
      case 'MD': {
        if (B.d >= A.d) return B.d - A.d;
        const prevEnd = new Date(Date.UTC(B.y, B.m - 1, 0)).getUTCDate();
        return prevEnd - A.d + B.d;
      }
      case 'YD': {
        let anniv = serialOf(B.y, A.m, A.d);
        if (anniv > e) anniv = serialOf(B.y - 1, A.m, A.d);
        return e - anniv;
      }
      default:
        throw err('#NUM!', `an unknown DATEDIF unit “${unit}”`);
    }
  },
  NETWORKDAYS: (a) => {
    let s = Math.floor(dateArg(a, 0));
    let e = Math.floor(dateArg(a, 1));
    const sign = s > e ? -1 : 1;
    if (s > e) [s, e] = [e, s];
    if (e - s > 40_000) throw err('#NUM!', 'too long a span');
    const hol = holidaySet(a, 2);
    let n = 0;
    for (let d = s; d <= e; d++) if (workday(d, hol)) n++;
    return n * sign;
  },
  WORKDAY: (a) => {
    let d = Math.floor(dateArg(a, 0));
    let left = Math.trunc(a.num(1));
    if (Math.abs(left) > 20_000) throw err('#NUM!', 'too many days');
    const step = left < 0 ? -1 : 1;
    const hol = holidaySet(a, 2);
    while (left !== 0) {
      d += step;
      if (workday(d, hol)) left -= step;
    }
    return d;
  },
  TIME: (a) => (((a.num(0) * 3600 + a.num(1) * 60 + a.num(2)) / 86400) % 1 + 1) % 1,
  HOUR: (a) => Math.floor((((dateArg(a, 0) % 1) + 1e-9) * 24) % 24),
  MINUTE: (a) => Math.floor((((dateArg(a, 0) % 1) * 1440) + 1e-6) % 60),
  SECOND: (a) => Math.round((dateArg(a, 0) % 1) * 86400) % 60,
  DATEVALUE: (a) => {
    const n = dateFromText(a.str(0));
    if (n === null) throw err('#VALUE!', 'the text isn’t a date');
    return Math.floor(n);
  },
  // Money
  PMT: (a) => pmt(a.num(0), a.num(1), a.num(2), a.num(3, 0), a.num(4, 0) ? 1 : 0),
  FV: (a) => fvOf(a.num(0), a.num(1), a.num(2), a.num(3, 0), a.num(4, 0) ? 1 : 0),
  PV: (a) => {
    const r = a.num(0);
    const n = a.num(1);
    const p = a.num(2);
    const fv = a.num(3, 0);
    const type = a.num(4, 0) ? 1 : 0;
    if (r === 0) return -(fv + p * n);
    const g = (1 + r) ** n;
    return -(fv + (p * (1 + r * type) * (g - 1)) / r) / g;
  },
  NPER: (a) => {
    const r = a.num(0);
    const p = a.num(1);
    const pv = a.num(2);
    const fv = a.num(3, 0);
    const type = a.num(4, 0) ? 1 : 0;
    if (r === 0) {
      if (p === 0) throw err('#NUM!', 'no payment');
      return -(pv + fv) / p;
    }
    const x = (p * (1 + r * type) - fv * r) / (p * (1 + r * type) + pv * r);
    if (x <= 0) throw err('#NUM!', 'the loan is never paid off');
    return Math.log(x) / Math.log(1 + r);
  },
  RATE: (a) => {
    const n = a.num(0);
    const p = a.num(1);
    const pv = a.num(2);
    const fv = a.num(3, 0);
    const type = a.num(4, 0) ? 1 : 0;
    return solve((r) => (Math.abs(r) < 1e-12 ? pv + p * n + fv : pv * (1 + r) ** n + (p * (1 + r * type) * ((1 + r) ** n - 1)) / r + fv), a.num(5, 0.1));
  },
  IPMT: (a) => {
    const r = a.num(0);
    const per = a.num(1);
    const n = a.num(2);
    const pv = a.num(3);
    const fv = a.num(4, 0);
    if (a.num(5, 0)) throw new Unsupported('IPMT with payments at the start of each period');
    if (per < 1 || per > n) throw err('#NUM!', 'the period is outside the loan');
    return fvOf(r, per - 1, pmt(r, n, pv, fv), pv) * r;
  },
  PPMT: (a) => {
    const r = a.num(0);
    const per = a.num(1);
    const n = a.num(2);
    const pv = a.num(3);
    const fv = a.num(4, 0);
    if (a.num(5, 0)) throw new Unsupported('PPMT with payments at the start of each period');
    if (per < 1 || per > n) throw err('#NUM!', 'the period is outside the loan');
    const p = pmt(r, n, pv, fv);
    return p - fvOf(r, per - 1, p, pv) * r;
  },
  NPV: (a) => {
    const r = a.num(0);
    return a.nums(1).reduce((s, x, i) => s + x / (1 + r) ** (i + 1), 0);
  },
  IRR: (a) => {
    const xs = numsOf(a.mat(0).flat());
    if (!xs.some((x) => x > 0) || !xs.some((x) => x < 0)) throw err('#NUM!', 'IRR needs money both in and out');
    return solve((r) => xs.reduce((s, x, i) => s + x / (1 + r) ** i, 0), a.num(1, 0.1));
  },
};

FNS['RANK.EQ'] = FNS.RANK!;
FNS['STDEV.S'] = FNS.STDEV!;
FNS.STDEVP = FNS['STDEV.P']!;
FNS['VAR.S'] = FNS.VAR!;
FNS.VARP = FNS['VAR.P']!;
FNS['MODE.SNGL'] = FNS.MODE!;
FNS['CEILING.PRECISE'] = FNS['CEILING.MATH']!;
FNS['FLOOR.PRECISE'] = FNS['FLOOR.MATH']!;
FNS['NETWORKDAYS.INTL'] = (a) => {
  if (a.has(2)) throw new Unsupported('NETWORKDAYS.INTL with a weekend given');
  return FNS.NETWORKDAYS!(new Args(a.eng, [a.nodes[0]!, a.nodes[1]!, ...(a.nodes[3] ? [a.nodes[3]] : [])], a.ctx));
};

/** SUMIFS-style arguments: the values first, then (range, criterion) pairs. */
function conditionalFrom(a: Args, start: number, valuesAt: number) {
  const pairs: Node[] = [];
  for (let i = start; i < a.n; i++) pairs.push(a.nodes[i]!);
  const sub = new Args(a.eng, [...pairs, a.nodes[valuesAt]!], a.ctx);
  return conditional(sub, 0, pairs.length);
}

function logic(a: Args): boolean[] {
  const out: boolean[] = [];
  for (let i = 0; i < a.n; i++) {
    if (!a.has(i)) continue;
    const m = a.cells(i);
    if (m) {
      for (const x of m.flat()) {
        if (isErr(x)) throw x;
        if (typeof x === 'boolean') out.push(x);
        else if (typeof x === 'number') out.push(x !== 0);
      }
    } else {
      const b = toBool(a.s(i));
      if (isErr(b)) throw b;
      out.push(b);
    }
  }
  if (!out.length) throw err('#VALUE!', 'no TRUE/FALSE values');
  return out;
}

function dateArg(a: Args, i: number): number {
  const v = a.s(i);
  if (typeof v === 'string') {
    const n = dateFromText(v);
    if (n === null) throw err('#VALUE!', `“${v}” isn't a date`);
    return n;
  }
  const n = toNum(v);
  if (isErr(n)) throw n;
  if (n < 0) throw err('#NUM!', 'a negative date');
  return n;
}

/**
 * Functions added to Excel after 2007, which a file must store as "_xlfn.NAME" (FILTER and SORT as "_xlfn._xlws.NAME");
 * written bare, Excel shows #NAME? until the cell is retyped.
 */
const FUTURE = new Set(
  `AGGREGATE ARABIC ARRAYTOTEXT BASE BETA.DIST BETA.INV BINOM.DIST BINOM.DIST.RANGE BINOM.INV BITAND BITLSHIFT BITOR BITRSHIFT BITXOR BYCOL BYROW
CEILING.MATH CEILING.PRECISE CHISQ.DIST CHISQ.DIST.RT CHISQ.INV CHISQ.INV.RT CHISQ.TEST CHOOSECOLS CHOOSEROWS COMBINA CONCAT CONFIDENCE.NORM CONFIDENCE.T
COT COTH COVARIANCE.P COVARIANCE.S CSC CSCH DAYS DECIMAL DROP ERF.PRECISE ERFC.PRECISE EXPAND EXPON.DIST F.DIST F.DIST.RT F.INV F.INV.RT F.TEST FILTERXML
FLOOR.MATH FLOOR.PRECISE FORECAST.ETS FORECAST.ETS.CONFINT FORECAST.ETS.SEASONALITY FORECAST.ETS.STAT FORECAST.LINEAR FORMULATEXT GAMMA GAMMA.DIST
GAMMA.INV GAMMALN.PRECISE GAUSS GROUPBY HSTACK HYPGEOM.DIST IFNA IFS IMAGE ISFORMULA ISOMITTED ISOWEEKNUM LAMBDA LET LOGNORM.DIST LOGNORM.INV MAKEARRAY
MAP MAXIFS MINIFS MODE.MULT MODE.SNGL NEGBINOM.DIST NETWORKDAYS.INTL NORM.DIST NORM.INV NORM.S.DIST NORM.S.INV NUMBERVALUE PDURATION PERCENTILE.EXC
PERCENTILE.INC PERCENTOF PERCENTRANK.EXC PERCENTRANK.INC PERMUTATIONA PHI PIVOTBY POISSON.DIST QUARTILE.EXC QUARTILE.INC RANDARRAY RANK.AVG RANK.EQ
REDUCE REGEXEXTRACT REGEXREPLACE REGEXTEST RRI SCAN SEC SECH SEQUENCE SHEET SHEETS SKEW.P SORTBY STDEV.P STDEV.S STOCKHISTORY SWITCH T.DIST T.DIST.2T
T.DIST.RT T.INV T.INV.2T T.TEST TAKE TEXTAFTER TEXTBEFORE TEXTJOIN TEXTSPLIT TOCOL TOROW TRIMRANGE UNICHAR UNICODE UNIQUE VALUETOTEXT VAR.P VAR.S VSTACK
WEBSERVICE WEIBULL.DIST WORKDAY.INTL WRAPCOLS WRAPROWS XLOOKUP XMATCH XOR Z.TEST`.split(/\s+/),
);
const XLWS = new Set(['FILTER', 'SORT']);

/** Functions whose answer is a list spilling into the cells below: a file made here can't set that up. */
export const SPILLS = new Set(['FILTER', 'SORT', 'SORTBY', 'UNIQUE', 'SEQUENCE', 'RANDARRAY', 'TEXTSPLIT', 'VSTACK', 'HSTACK', 'TOCOL', 'TOROW', 'WRAPROWS', 'WRAPCOLS', 'TAKE', 'DROP', 'CHOOSECOLS', 'CHOOSEROWS', 'EXPAND', 'MAKEARRAY', 'GROUPBY', 'PIVOTBY']);

/** A formula as an .xlsx file must store it: newer functions get their "_xlfn." prefix. */
export function fileFormula(formula: string): string {
  let toks: Tok[];
  try {
    toks = tokenize(formula);
  } catch {
    return formula;
  }
  let out = '';
  let at = 0;
  for (const t of toks) {
    if (t.t !== 'fn') continue;
    const name = String(t.v);
    const pre = XLWS.has(name) ? '_xlfn._xlws.' : FUTURE.has(name) ? '_xlfn.' : '';
    if (!pre) continue;
    const written = formula.slice(t.s, t.e);
    out += formula.slice(at, t.s) + pre + written.replace(/^(_xlfn\.)?(_xlws\.)?/i, '');
    at = t.e;
  }
  return out + formula.slice(at);
}

/** A formula as a person would type it (without "_xlfn." prefixes). */
export const plainFormula = (formula: string) => formula.replace(/_xlfn\.(_xlws\.)?/gi, '');

/** Function names this engine works out. */
export const KNOWN_FUNCTIONS = new Set(Object.keys(FNS));
export { ERROR_CODES };
