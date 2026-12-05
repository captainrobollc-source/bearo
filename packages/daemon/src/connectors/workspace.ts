/**
 * Google Sheets and Docs through their own APIs: reading tabs and ranges, and the edits Bearo makes to existing files
 * (each one approved by the user first). Reading works with the Drive connection's read-only access; editing needs the
 * Sheets/Docs access its sign-in asks for.
 */
import { createHash } from 'node:crypto';
import type { DriveAccount } from './drive.js';
import { DOCS_SCOPE, gfetch, grantedScopes, SHEETS_SCOPE } from './google.js';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const DOCS = 'https://docs.googleapis.com/v1/documents';

// ─── Ids, links and A1 ranges ───────────────────────────────────────────────

/** The file id in an id or a docs.google.com link, plus the tab a Sheets link points at (#gid=…). */
export function parseRef(ref: string): { id: string; gid: number | null } {
  const t = String(ref ?? '').trim();
  const m = t.match(/\/(?:spreadsheets|document|file)\/d\/([\w-]+)/);
  const gid = t.match(/[#&?]gid=(\d+)/);
  const id = m?.[1] ?? (/^[\w-]{20,}$/.test(t) ? t : null);
  if (!id) throw new Error(`"${t.slice(0, 80)}" isn't a Google file id or a docs.google.com link. Find the file with drive_search.`);
  return { id, gid: gid ? Number(gid[1]) : null };
}

export function colName(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

export function colNum(s: string): number {
  let n = 0;
  for (const c of s.toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64);
  return n;
}

export const quoteTab = (t: string) => `'${t.replace(/'/g, "''")}'`;
const unquote = (t: string) => (/^'.*'$/.test(t) ? t.slice(1, -1).replace(/''/g, "'") : t);
const CELLS = /^\$?[A-Za-z]{1,3}\$?\d*(:\$?[A-Za-z]{1,3}\$?\d*)?$|^\d+:\d+$/;

/**
 * "'My tab'!B3:D9" → tab and cells. A bare "B3:D9" has no tab; a bare "Budget" is a tab. A bare name that is one of
 * the sheet's tabs is that tab even when it looks like a cell ("Q1", "Jan"), and bare letters ("Jan") are never cells.
 */
export function splitRange(r: string | undefined, tabs: string[] = []): { tab: string | null; cells: string } {
  const t = String(r ?? '').trim();
  if (!t) return { tab: null, cells: '' };
  const i = t.lastIndexOf('!');
  if (i < 0) {
    const bare = unquote(t);
    if (tabs.some((x) => x.toLowerCase() === bare.toLowerCase())) return { tab: bare, cells: '' };
    return CELLS.test(t) && (/\d/.test(t) || t.includes(':')) ? { tab: null, cells: t } : { tab: bare, cells: '' };
  }
  return { tab: unquote(t.slice(0, i)), cells: t.slice(i + 1).trim() };
}

/** Top-left cell of "B3:D9" (column and row numbers); missing parts mean column A / row 1. */
function topLeft(cells: string): { col: number; row: number } {
  const m = cells.replace(/\$/g, '').match(/^([A-Za-z]{1,3})?(\d+)?/);
  return { col: m?.[1] ? colNum(m[1]) : 1, row: m?.[2] ? Number(m[2]) : 1 };
}

/** Bottom-right of "B3:D9" when it has one ("B3" alone, or whole columns/rows, give null for that part). */
function bottomRight(cells: string): { col: number | null; row: number | null } {
  const end = cells.replace(/\$/g, '').split(':')[1];
  if (!end) return { col: null, row: null };
  const m = end.match(/^([A-Za-z]{1,3})?(\d+)?$/);
  return { col: m?.[1] ? colNum(m[1]) : null, row: m?.[2] ? Number(m[2]) : null };
}

const a1 = (col: number, row: number) => `${colName(col)}${row}`;

// ─── Access ─────────────────────────────────────────────────────────────────

async function requireScope(d: DriveAccount, scope: string, what: string) {
  if (!(await grantedScopes(d.address)).includes(scope)) {
    throw new Error(
      `Bearo can't change ${what} for ${d.address} yet: open Connections and use “Sign in with Google” on the Google Drive connection to reconnect it with editing access. Reading still works.`,
    );
  }
}

/** The API's refusal for a file of the wrong kind, in words the agent can act on. */
function wrongKind(e: unknown, want: 'Google Sheet' | 'Google Doc'): never {
  const msg = e instanceof Error ? e.message : String(e);
  if (/not supported for this document|FAILED_PRECONDITION|must be a (spreadsheet|document)/i.test(msg)) {
    throw new Error(`That file isn't a ${want}. An uploaded Excel/Word file can't be changed in place: read it with drive_read, or make a new one.`);
  }
  throw e instanceof Error ? e : new Error(msg);
}

// ─── Sheets ─────────────────────────────────────────────────────────────────

export interface SheetTab {
  sheetId: number;
  title: string;
  rows: number;
  cols: number;
  hidden: boolean;
}

export interface SpreadsheetInfo {
  id: string;
  title: string;
  url: string;
  tabs: SheetTab[];
}

interface RawSpreadsheet {
  spreadsheetId: string;
  spreadsheetUrl?: string;
  properties?: { title?: string };
  sheets?: Array<{ properties?: { sheetId?: number; title?: string; hidden?: boolean; gridProperties?: { rowCount?: number; columnCount?: number } } }>;
}

export async function spreadsheetInfo(d: DriveAccount, id: string): Promise<SpreadsheetInfo> {
  const fields = 'spreadsheetId,spreadsheetUrl,properties(title),sheets(properties(sheetId,title,hidden,gridProperties(rowCount,columnCount)))';
  const r = await gfetch<RawSpreadsheet>(d.address, `${SHEETS}/${encodeURIComponent(id)}?fields=${encodeURIComponent(fields)}`).catch((e) => wrongKind(e, 'Google Sheet'));
  return {
    id: r.spreadsheetId,
    title: r.properties?.title ?? '(untitled)',
    url: r.spreadsheetUrl ?? `https://docs.google.com/spreadsheets/d/${r.spreadsheetId}/edit`,
    tabs: (r.sheets ?? []).map((s) => ({
      sheetId: s.properties?.sheetId ?? 0,
      title: s.properties?.title ?? '',
      rows: s.properties?.gridProperties?.rowCount ?? 0,
      cols: s.properties?.gridProperties?.columnCount ?? 0,
      hidden: !!s.properties?.hidden,
    })),
  };
}

/** The tab a range names (exact name first, then ignoring case), the link's #gid tab, or the first visible tab. */
export function pickTab(info: SpreadsheetInfo, want: string | null, gid: number | null = null): SheetTab {
  if (want) {
    const t = info.tabs.find((x) => x.title === want) ?? info.tabs.find((x) => x.title.toLowerCase() === want.toLowerCase());
    if (!t) throw new Error(`“${info.title}” has no tab named “${want}”. Its tabs: ${info.tabs.map((x) => x.title).join(', ')}.`);
    return t;
  }
  const byGid = gid !== null ? info.tabs.find((x) => x.sheetId === gid) : undefined;
  const t = byGid ?? info.tabs.find((x) => !x.hidden) ?? info.tabs[0];
  if (!t) throw new Error(`“${info.title}” has no tabs.`);
  return t;
}

type Cell = string | number | boolean | null;

async function getValues(d: DriveAccount, id: string, range: string, formulas: boolean): Promise<{ range: string; values: Cell[][] }> {
  const p = new URLSearchParams({ valueRenderOption: formulas ? 'FORMULA' : 'FORMATTED_VALUE', majorDimension: 'ROWS' });
  const r = await gfetch<{ range: string; values?: Cell[][] }>(d.address, `${SHEETS}/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}?${p}`);
  return { range: r.range, values: r.values ?? [] };
}

export interface SheetRead {
  info: SpreadsheetInfo;
  tab: SheetTab;
  /** The range Google read, e.g. 'Budget'!A1:H120. */
  range: string;
  startRow: number;
  startCol: number;
  rows: string[][];
}

export async function readSheet(d: DriveAccount, ref: string, range: string | undefined, formulas = false): Promise<SheetRead> {
  const { id, gid } = parseRef(ref);
  const info = await spreadsheetInfo(d, id);
  const { tab: want, cells } = splitRange(range, info.tabs.map((t) => t.title));
  const tab = pickTab(info, want, gid);
  const r = await getValues(d, info.id, cells ? `${quoteTab(tab.title)}!${cells}` : quoteTab(tab.title), formulas);
  const start = topLeft(splitRange(r.range).cells);
  return { info, tab, range: r.range, startRow: start.row, startCol: start.col, rows: r.values.map((row) => row.map((c) => (c === null || c === undefined ? '' : String(c)))) };
}

export const MAX_UPDATE_CELLS = 10_000;
export const MAX_APPEND_ROWS = 5_000;

export interface SheetUpdatePlan {
  info: SpreadsheetInfo;
  tab: SheetTab;
  /** The exact area that will be written, e.g. 'Budget'!B3:D5. */
  range: string;
  cells: number;
  /** Cells that already hold something different, which the write replaces. */
  overwrites: number;
  /** "B3: 120 → 150" for every cell that changes (capped). */
  changes: string[];
  more: number;
  /** The grid must grow to fit (rows/columns past its edge). */
  grow: { rows: number; cols: number };
  /** What the area holds now (formulas as written): the write is refused if this changes after approval. */
  beforeHash: string;
  /** Cells written as formulas (they run when written, and some fetch from or send to the web). */
  formulas: number;
}

/** The whole cell, so a card never hides the end of a long value or formula. */
const show = (v: string) => (v === '' ? '(empty)' : v);

/** Entered "as if typed", these become formulas: =…, +…, @…, and -… that isn't a plain negative number. */
export const isFormula = (v: string) => /^\s*[=+@]/.test(v) || /^\s*-(?![\s$€£]*[\d.,]+\s*%?\s*$)/.test(v);

/**
 * Work out exactly what writing `values` at `range` does: the area it covers, which cells change from what to what,
 * and whether it replaces anything. A null cell is left alone; "" empties a cell.
 */
export async function planUpdate(d: DriveAccount, ref: string, range: string, values: Cell[][]): Promise<SheetUpdatePlan> {
  if (!values.length || !values.some((r) => r.length)) throw new Error('No values to write.');
  const height = values.length;
  const width = Math.max(...values.map((r) => r.length));
  if (height * width > MAX_UPDATE_CELLS) throw new Error(`That's ${height * width} cells; the most in one change is ${MAX_UPDATE_CELLS}. Split it up.`);
  const { id, gid } = parseRef(ref);
  const info = await spreadsheetInfo(d, id);
  const { tab: want, cells } = splitRange(range, info.tabs.map((t) => t.title));
  const tab = pickTab(info, want, gid);
  const start = topLeft(cells || 'A1');
  const limit = bottomRight(cells);
  if ((limit.row !== null && start.row + height - 1 > limit.row) || (limit.col !== null && start.col + width - 1 > limit.col)) {
    throw new Error(`The values are ${height} row${height === 1 ? '' : 's'} by ${width} column${width === 1 ? '' : 's'}, which doesn't fit in ${cells}. Give just the top-left cell (e.g. "${tab.title}!${a1(start.col, start.row)}") or a range that fits.`);
  }
  const endRow = start.row + height - 1;
  const endCol = start.col + width - 1;
  const exact = `${quoteTab(tab.title)}!${a1(start.col, start.row)}:${a1(endCol, endRow)}`;
  // Cells past the grid's edge are empty now.
  const inGrid = start.row <= tab.rows && start.col <= tab.cols;
  const before = inGrid
    ? (await getValues(d, info.id, `${quoteTab(tab.title)}!${a1(start.col, start.row)}:${a1(Math.min(endCol, tab.cols), Math.min(endRow, tab.rows))}`, true)).values
    : [];
  const changes: string[] = [];
  let overwrites = 0;
  let count = 0;
  let formulas = 0;
  values.forEach((row, r) =>
    row.forEach((v, c) => {
      if (v === null || v === undefined) return;
      count++;
      if (typeof v === 'string' && isFormula(v)) formulas++;
      const was = before[r]?.[c] === undefined || before[r]?.[c] === null ? '' : String(before[r]![c]);
      const now = String(v);
      if (was === now) return;
      if (was !== '') overwrites++;
      changes.push(`${a1(start.col + c, start.row + r)}: ${show(was)} → ${show(now)}`);
    }),
  );
  const CAP = 200;
  return {
    info,
    tab,
    range: exact,
    cells: count,
    overwrites,
    changes: changes.slice(0, CAP),
    more: Math.max(0, changes.length - CAP),
    grow: { rows: Math.max(0, endRow - tab.rows), cols: Math.max(0, endCol - tab.cols) },
    beforeHash: createHash('sha256').update(JSON.stringify([tab.sheetId, exact, before])).digest('hex').slice(0, 32),
    formulas,
  };
}

/** Write values (as if typed: numbers, dates and =formulas work), growing the grid first when they run past its edge. */
export async function writeValues(d: DriveAccount, spreadsheetId: string, plan: Pick<SheetUpdatePlan, 'range' | 'grow' | 'tab'>, values: Cell[][]) {
  await requireScope(d, SHEETS_SCOPE, 'Google Sheets');
  const grow = [];
  if (plan.grow.rows > 0) grow.push({ appendDimension: { sheetId: plan.tab.sheetId, dimension: 'ROWS', length: plan.grow.rows } });
  if (plan.grow.cols > 0) grow.push({ appendDimension: { sheetId: plan.tab.sheetId, dimension: 'COLUMNS', length: plan.grow.cols } });
  if (grow.length) await gfetch(d.address, `${SHEETS}/${encodeURIComponent(spreadsheetId)}:batchUpdate`, { method: 'POST', body: JSON.stringify({ requests: grow }) });
  const p = new URLSearchParams({ valueInputOption: 'USER_ENTERED' });
  return gfetch<{ updatedRange?: string; updatedCells?: number }>(d.address, `${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(plan.range)}?${p}`, {
    method: 'PUT',
    body: JSON.stringify({ range: plan.range, majorDimension: 'ROWS', values }),
  });
}

/** The header row of a tab, to show on an approval which columns new rows land in. */
export async function headerRow(d: DriveAccount, spreadsheetId: string, tab: string): Promise<string[]> {
  const r = await getValues(d, spreadsheetId, `${quoteTab(tab)}!1:1`, false).catch(() => ({ values: [] as Cell[][] }));
  return (r.values[0] ?? []).map((c) => (c === null || c === undefined ? '' : String(c)));
}

/** Add rows below the table on a tab (new rows are inserted, so nothing below is overwritten). */
export async function appendRows(d: DriveAccount, spreadsheetId: string, tab: string, rows: Cell[][]) {
  await requireScope(d, SHEETS_SCOPE, 'Google Sheets');
  const p = new URLSearchParams({ valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS' });
  const range = `${quoteTab(tab)}!A1`;
  return gfetch<{ updates?: { updatedRange?: string; updatedRows?: number } }>(d.address, `${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:append?${p}`, {
    method: 'POST',
    body: JSON.stringify({ range, majorDimension: 'ROWS', values: rows }),
  });
}

// ─── Docs ───────────────────────────────────────────────────────────────────

interface RawContent {
  endIndex?: number;
  paragraph?: { elements?: Array<{ textRun?: { content?: string } }> };
  table?: { tableRows?: Array<{ tableCells?: Array<{ content?: RawContent[] }> }> };
  tableOfContents?: { content?: RawContent[] };
}

export interface DocInfo {
  id: string;
  title: string;
  url: string;
  /** The version read: a write that names it is refused if the document changed since. */
  revisionId: string | null;
  /** Where appended text goes: just before the body's final newline. */
  endIndex: number;
  lastParagraphEmpty: boolean;
  /** Every paragraph's text (tables included), without its newline: every tab's body, headers, footers and footnotes. */
  paragraphs: string[];
}

interface RawSegments {
  body?: { content?: RawContent[] };
  headers?: Record<string, { content?: RawContent[] }>;
  footers?: Record<string, { content?: RawContent[] }>;
  footnotes?: Record<string, { content?: RawContent[] }>;
}
interface RawTab {
  documentTab?: RawSegments;
  childTabs?: RawTab[];
}

export async function docInfo(d: DriveAccount, ref: string): Promise<DocInfo> {
  const { id } = parseRef(ref);
  // Every tab, as "replace all" changes text in all of them (and in headers, footers and footnotes too).
  const r = await gfetch<{ documentId: string; title?: string; revisionId?: string; tabs?: RawTab[] } & RawSegments>(
    d.address,
    `${DOCS}/${encodeURIComponent(id)}?includeTabsContent=true&fields=${encodeURIComponent('documentId,title,revisionId,tabs')}`,
  ).catch((e) => wrongKind(e, 'Google Doc'));
  const paragraphs: string[] = [];
  const walk = (content: RawContent[] | undefined) => {
    for (const c of content ?? []) {
      if (c.paragraph) paragraphs.push((c.paragraph.elements ?? []).map((e) => e.textRun?.content ?? '').join('').replace(/\n$/, ''));
      for (const row of c.table?.tableRows ?? []) for (const cell of row.tableCells ?? []) walk(cell.content);
      walk(c.tableOfContents?.content);
    }
  };
  const segments = (s: RawSegments | undefined) => {
    walk(s?.body?.content);
    for (const part of [s?.headers, s?.footers, s?.footnotes]) for (const seg of Object.values(part ?? {})) walk(seg.content);
  };
  const tabs = (list: RawTab[] | undefined) => {
    for (const t of list ?? []) {
      segments(t.documentTab);
      tabs(t.childTabs);
    }
  };
  // (A document read without tabs has its one body at the top.)
  if (r.tabs?.length) tabs(r.tabs);
  else segments(r);
  // New text goes at the end of the first tab, where the API puts it.
  const content = (r.tabs?.length ? r.tabs[0]!.documentTab?.body?.content : r.body?.content) ?? [];
  const last = content[content.length - 1];
  const lastText = last?.paragraph ? (last.paragraph.elements ?? []).map((e) => e.textRun?.content ?? '').join('') : 'x';
  return {
    id: r.documentId,
    title: r.title ?? '(untitled)',
    url: `https://docs.google.com/document/d/${r.documentId}/edit`,
    revisionId: r.revisionId ?? null,
    endIndex: last?.endIndex ?? 1,
    lastParagraphEmpty: lastText === '\n' || lastText === '',
    paragraphs,
  };
}

/** Where `find` occurs (Docs matches within one paragraph), with a little text around each for the approval card. */
export function findInDoc(doc: DocInfo, find: string, replace: string, maxShown = 6): { count: number; shown: string[] } {
  let count = 0;
  const shown: string[] = [];
  for (const p of doc.paragraphs) {
    for (let i = p.indexOf(find); i >= 0; i = p.indexOf(find, i + find.length)) {
      count++;
      if (shown.length < maxShown) {
        const pre = p.slice(Math.max(0, i - 40), i);
        const post = p.slice(i + find.length, i + find.length + 40);
        shown.push(`…${pre}[${find} → ${replace}]${post}…`);
      }
    }
  }
  return { count, shown };
}

/** A write refused because the document changed since the version named, in words the agent can act on. */
function changedSince(e: unknown): never {
  const msg = e instanceof Error ? e.message : String(e);
  if (/requiredRevisionId|revision|FAILED_PRECONDITION/i.test(msg)) throw new Error('The document changed since this was approved, so nothing was changed. Read it again and ask again.');
  throw e instanceof Error ? e : new Error(msg);
}

/** Replace text everywhere; with a revision, only if the document is still exactly what the approval card showed. */
export async function replaceInDoc(d: DriveAccount, id: string, find: string, replace: string, revisionId?: string | null): Promise<number> {
  await requireScope(d, DOCS_SCOPE, 'Google Docs');
  const r = await gfetch<{ replies?: Array<{ replaceAllText?: { occurrencesChanged?: number } }> }>(d.address, `${DOCS}/${encodeURIComponent(id)}:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({
      requests: [{ replaceAllText: { containsText: { text: find, matchCase: true }, replaceText: replace } }],
      ...(revisionId ? { writeControl: { requiredRevisionId: revisionId } } : {}),
    }),
  }).catch(changedSince);
  return r.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;
}

interface Mark {
  start: number;
  end: number;
  bold?: boolean;
  italic?: boolean;
  link?: string;
  code?: boolean;
}

interface DocPara {
  text: string;
  style: string;
  list?: 'ul' | 'ol';
  level: number;
  marks: Mark[];
}

/** ***bold italic***, **bold**, *italic*, _italic_, `code` and [links](https://…) → plain text plus where each style goes. */
export function inline(s: string): { text: string; marks: Mark[] } {
  const re =
    /\*\*\*(?<bi>.+?)\*\*\*|___(?<bi2>.+?)___|\*\*(?<b>.+?)\*\*|__(?<b2>.+?)__|\[(?<lt>[^\]]+)\]\((?<lu>https?:\/\/[^\s)]+)\)|`(?<c>[^`]+)`|\*(?<i>[^*\s](?:[^*]*?[^*\s])?)\*|(?<![\w])_(?<i2>[^_\s](?:[^_]*?[^_\s])?)_(?![\w])/g;
  let text = '';
  const marks: Mark[] = [];
  let last = 0;
  for (const m of s.matchAll(re)) {
    const g = m.groups!;
    text += s.slice(last, m.index);
    const inner = g.bi ?? g.bi2 ?? g.b ?? g.b2 ?? g.lt ?? g.c ?? g.i ?? g.i2 ?? '';
    const start = text.length;
    text += inner;
    const mark: Mark = { start, end: text.length };
    if (g.bi !== undefined || g.bi2 !== undefined) (mark.bold = true), (mark.italic = true);
    else if (g.b !== undefined || g.b2 !== undefined) mark.bold = true;
    else if (g.lt !== undefined) mark.link = g.lu;
    else if (g.c !== undefined) mark.code = true;
    else mark.italic = true;
    if (inner) marks.push(mark);
    last = m.index! + m[0].length;
  }
  text += s.slice(last);
  return { text, marks };
}

/** Markdown → Docs paragraphs: headings, bullet and numbered lists (indent two spaces per level), quotes, tables as rows. */
export function markdownParagraphs(md: string): DocPara[] {
  const out: DocPara[] = [];
  let buf: string[] = [];
  const flush = () => {
    if (!buf.length) return;
    const { text, marks } = inline(buf.join(' '));
    if (text.trim()) out.push({ text, style: 'NORMAL_TEXT', level: 0, marks });
    buf = [];
  };
  let code = false;
  for (const raw of md.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    if (/^\s*```/.test(line)) {
      flush();
      code = !code;
      continue;
    }
    if (code) {
      if (line) out.push({ text: line, style: 'NORMAL_TEXT', level: 0, marks: [{ start: 0, end: line.length, code: true }] });
      continue;
    }
    if (!line.trim() || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flush();
      continue;
    }
    const h = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      const { text, marks } = inline(h[2]!.replace(/\s+#+\s*$/, ''));
      out.push({ text, style: `HEADING_${h[1]!.length}`, level: 0, marks });
      continue;
    }
    // An empty item ("- " on its own) is still a list line: it must not join the paragraph after it.
    const li = line.match(/^(\s*)([-*+•]|\d+[.)])(?:\s+(.*))?$/);
    if (li) {
      flush();
      const { text, marks } = inline(li[3] ?? '');
      out.push({ text, style: 'NORMAL_TEXT', list: /\d/.test(li[2]!) ? 'ol' : 'ul', level: Math.min(8, Math.floor(li[1]!.replace(/\t/g, '  ').length / 2)), marks });
      continue;
    }
    if (/^\s*\|/.test(line)) {
      flush();
      if (/^\s*\|?\s*:?-{2,}/.test(line)) continue; // the |---|---| line under a table header
      const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const { text, marks } = inline(cells.join('  ·  '));
      out.push({ text, style: 'NORMAL_TEXT', level: 0, marks });
      continue;
    }
    buf.push(line.replace(/^\s*>\s?/, '').trim());
  }
  flush();
  // An empty heading or list item ("- ") would be an empty range, which Docs refuses.
  return out.filter((p) => p.text.trim());
}

/** The batchUpdate requests that add `md` at the end of a document, styled. Indices are UTF-16, like JS strings. */
export function appendRequests(doc: Pick<DocInfo, 'endIndex' | 'lastParagraphEmpty'>, md: string): { requests: unknown[]; chars: number } {
  const paras = markdownParagraphs(md);
  if (!paras.length) throw new Error('Nothing to add.');
  const at = Math.max(1, doc.endIndex - 1);
  const lead = doc.lastParagraphEmpty ? '' : '\n';
  // Nesting is given to createParagraphBullets as leading tabs, which it then removes.
  const lines = paras.map((p) => `${p.list ? '\t'.repeat(p.level) : ''}${p.text}`);
  const text = lead + lines.join('\n');
  const requests: unknown[] = [{ insertText: { location: { index: at }, text } }];
  const firstNew = at + lead.length;
  const end = at + text.length;
  // New paragraphs inherit the style of the one they were split from (a heading, a list item): reset them first.
  requests.push({ deleteParagraphBullets: { range: { startIndex: firstNew, endIndex: end } } });
  requests.push({
    updateTextStyle: { range: { startIndex: at, endIndex: end }, textStyle: {}, fields: 'bold,italic,underline,strikethrough,link,weightedFontFamily,backgroundColor,foregroundColor,fontSize,baselineOffset,smallCaps' },
  });
  const spans: Array<{ start: number; end: number; p: DocPara }> = [];
  let pos = firstNew;
  paras.forEach((p, i) => {
    const len = lines[i]!.length;
    spans.push({ start: pos, end: pos + len, p });
    const prefix = len - p.text.length; // the nesting tabs
    requests.push({ updateParagraphStyle: { range: { startIndex: pos, endIndex: pos + Math.max(1, len) }, paragraphStyle: { namedStyleType: p.style }, fields: 'namedStyleType,indentStart,indentFirstLine' } });
    for (const m of p.marks) {
      const style: Record<string, unknown> = {};
      const fields: string[] = [];
      if (m.bold) (style.bold = true), fields.push('bold');
      if (m.italic) (style.italic = true), fields.push('italic');
      if (m.link) (style.link = { url: m.link }), fields.push('link');
      if (m.code) (style.weightedFontFamily = { fontFamily: 'Courier New' }), fields.push('weightedFontFamily');
      if (fields.length) requests.push({ updateTextStyle: { range: { startIndex: pos + prefix + m.start, endIndex: pos + prefix + m.end }, textStyle: style, fields: fields.join(',') } });
    }
    pos += len + 1;
  });
  // Lists last, from the bottom up: removing each run's tabs shifts only what comes after it.
  const runs: Array<{ start: number; end: number; kind: 'ul' | 'ol' }> = [];
  for (const s of spans) {
    const prev = runs[runs.length - 1];
    if (s.p.list && prev && prev.kind === s.p.list && prev.end + 1 === s.start) prev.end = s.end;
    else if (s.p.list) runs.push({ start: s.start, end: s.end, kind: s.p.list });
  }
  for (const r of runs.reverse()) {
    requests.push({
      createParagraphBullets: { range: { startIndex: r.start, endIndex: r.end }, bulletPreset: r.kind === 'ol' ? 'NUMBERED_DECIMAL_ALPHA_ROMAN' : 'BULLET_DISC_CIRCLE_SQUARE' },
    });
  }
  return { requests, chars: text.length };
}

export async function appendToDoc(d: DriveAccount, ref: string, md: string): Promise<{ doc: DocInfo; chars: number }> {
  await requireScope(d, DOCS_SCOPE, 'Google Docs');
  // Fresh: where the end is now, not when it was approved. Pinned to that version, so typing elsewhere in the
  // meantime can't shift the text into the middle; one retry from a fresh read if it did.
  for (let attempt = 0; ; attempt++) {
    const doc = await docInfo(d, ref);
    const { requests, chars } = appendRequests(doc, md);
    try {
      await gfetch(d.address, `${DOCS}/${encodeURIComponent(doc.id)}:batchUpdate`, {
        method: 'POST',
        body: JSON.stringify({ requests, ...(doc.revisionId ? { writeControl: { requiredRevisionId: doc.revisionId } } : {}) }),
      });
      return { doc, chars };
    } catch (e) {
      if (attempt === 0 && /requiredRevisionId|revision|FAILED_PRECONDITION/i.test(e instanceof Error ? e.message : String(e))) continue;
      throw e;
    }
  }
}
