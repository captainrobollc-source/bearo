import { register, S, ok, fail, type Args, type Gate, type ToolContext, type ToolDef } from '../agent/tools.js';
import { connectors } from '../connectors/registry.js';
import {
  appendRows,
  appendToDoc,
  colName,
  docInfo,
  findInDoc,
  headerRow,
  isFormula,
  MAX_APPEND_ROWS,
  parseRef,
  pickTab,
  planUpdate,
  quoteTab,
  readSheet,
  replaceInDoc,
  spreadsheetInfo,
  splitRange,
  writeValues,
} from '../connectors/workspace.js';
import { truncate } from '../core/util.js';
import { buildXlsx, MAX_ROWS, type SheetSpec } from '../docs/make.js';
import { pickDrive } from './drive.js';

const accountArg = S.str('Drive account id (optional; defaults to the task profile’s Drive)');
const sheetArg = S.str('Spreadsheet id (from drive_search) or its docs.google.com link');
const docArg = S.str('Document id (from drive_search) or its docs.google.com link');
const rowsSchema = (what: string) => S.arr(S.arr({ type: 'string' }, 'Cells in this row'), what);
const CELL_RULES =
  'Cells are entered as if typed: 42, $1,234.50, 12%, 2026-12-05 become numbers, money, percentages and dates; "=SUM(B2:B9)" is a formula; a leading \' keeps text exactly as written.';
const PAGE_CHARS = 40_000;

const available = (p: string[]) => connectors.driveFor(p).length > 0;

/** Rows from the model: every cell text, or null (leave that cell as it is). */
function cleanRows(v: unknown): Array<Array<string | null>> {
  if (!Array.isArray(v)) return [];
  return v.map((r) => (Array.isArray(r) ? r : [r]).map((c) => (c === null || c === undefined ? null : String(c))));
}

/** A failure on one Drive account shows on its Connections row (a missing permission asks for sign-in there). */
async function tracked<T>(ctx: ToolContext, account: string | undefined, fn: (d: ReturnType<typeof pickDrive>) => Promise<T>): Promise<T> {
  const d = pickDrive(account, ctx);
  try {
    const r = await fn(d);
    connectors.markSynced(d.cfg.id);
    return r;
  } catch (e) {
    connectors.markError(d.cfg.id, e);
    throw e;
  }
}

// ─── Sheets ─────────────────────────────────────────────────────────────────

const sheetsRead: ToolDef = {
  name: 'sheets_read',
  group: 'drive',
  tier: 1,
  inChat: 'foreground',
  description:
    'Read a Google Sheet: its tabs, and the cells of one tab or range with their row numbers and column letters (so you can address them in sheets_update). Use formulas=true to see formulas instead of their results.',
  parameters: S.obj(
    {
      account: accountArg,
      spreadsheet: sheetArg,
      range: S.str('A tab name ("Budget"), a range ("Budget!A1:F50", "B2:D9" on the first tab), or leave out for the whole first tab'),
      formulas: S.bool('Show formulas instead of their values'),
      max_rows: S.num('Most rows to show (default 300)'),
    },
    ['spreadsheet'],
  ),
  available,
  title: () => 'Read a Google Sheet',
  async run(a, ctx) {
    const r = await tracked(ctx, a.account, (d) => readSheet(d, a.spreadsheet, a.range, !!a.formulas));
    const max = Number.isFinite(a.max_rows) && a.max_rows > 0 ? Math.min(5000, Math.floor(a.max_rows)) : 300;
    const width = Math.max(0, ...r.rows.map((x) => x.length));
    const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ⏎ ');
    const head = [
      `# ${r.info.title} (Google Sheet) ${r.info.url}`,
      `Tabs: ${r.info.tabs.map((t) => `${t.title} (${t.rows}×${t.cols}${t.hidden ? ', hidden' : ''})`).join(', ')}`,
      `## ${r.range}${a.formulas ? ' — formulas' : ''}`,
    ];
    if (!r.rows.length) return ok(`${head.join('\n')}\n(empty)`, 'Empty range');
    head.push(`Columns: ${Array.from({ length: width }, (_, i) => colName(r.startCol + i)).join(' | ')}`);
    const lines: string[] = [];
    let chars = 0;
    let shown = 0;
    for (const [i, row] of r.rows.entries()) {
      if (shown >= max || chars > PAGE_CHARS) break;
      const line = `${r.startRow + i}: ${row.map(cell).join(' | ')}`;
      lines.push(line);
      chars += line.length;
      shown++;
    }
    const rest = r.rows.length - shown;
    const next = `${quoteTab(r.tab.title)}!${colName(r.startCol)}${r.startRow + shown}:${colName(r.startCol + Math.max(0, width - 1))}${r.startRow + r.rows.length - 1}`;
    if (rest > 0) lines.push(`[…${rest} more rows — read range ${next}]`);
    return ok(`${head.join('\n')}\n${lines.join('\n')}`, `${r.rows.length} row${r.rows.length === 1 ? '' : 's'} of ${truncate(r.info.title, 40)}`, { id: r.info.id, link: r.info.url, range: r.range });
  },
};

const sheetsUpdate: ToolDef = {
  name: 'sheets_update',
  group: 'drive',
  tier: 3,
  inChat: true,
  description: `Change cells in an existing Google Sheet: the values are written starting at the range's top-left cell. Read the sheet first (sheets_read) so the cells line up. ${CELL_RULES} "" empties a cell; null leaves it as it is. Needs the user's approval, which shows every cell that changes.`,
  parameters: S.obj(
    {
      account: accountArg,
      spreadsheet: sheetArg,
      range: S.str('Where to write: "Budget!B3" (top-left cell) or "Budget!B3:D5"; no tab name means the first tab'),
      values: rowsSchema('Rows of cells to write, top to bottom'),
    },
    ['spreadsheet', 'range', 'values'],
  ),
  available,
  title: (a) => `Change ${truncate(String(a.range ?? 'cells'), 40)} in a Google Sheet`,
  async gate(a, ctx): Promise<Gate> {
    const values = cleanRows(a.values);
    const d = pickDrive(a.account, ctx);
    const plan = await planUpdate(d, a.spreadsheet, a.range, values);
    if (!plan.changes.length) throw new Error(`Nothing would change: ${plan.range} already holds those values.`);
    const n = plan.changes.length + plan.more;
    const formulaNote = plan.formulas ? ` Includes ${plan.formulas} formula${plan.formulas === 1 ? '' : 's'}, which run when written.` : '';
    return {
      kind: 'file',
      title: `Change ${n} cell${n === 1 ? '' : 's'} in “${truncate(plan.info.title, 50)}”`,
      summary: `${plan.range}${plan.overwrites ? ` — replaces ${plan.overwrites} filled cell${plan.overwrites === 1 ? '' : 's'}` : ''}`,
      reason: (plan.overwrites ? 'Changes cells that already hold something in a Google Sheet.' : 'Fills empty cells in a Google Sheet.') + formulaNote,
      payload: {
        account: d.address,
        spreadsheet: plan.info.title,
        link: plan.info.url,
        tab: plan.tab.title,
        range: plan.range,
        overwrites: plan.overwrites,
        changes: plan.changes.join('\n') + (plan.more ? `\n…and ${plan.more} more` : ''),
      },
      editable: [],
      // Filling empty cells can be pre-approved by a rule; replacing what's there, formulas (which can fetch from or
      // send to the web) and changes too many to show in full are always asked about.
      whitelistable: plan.overwrites === 0 && plan.formulas === 0 && plan.more === 0,
      profileId: d.cfg.profileId,
      // Run exactly what was shown: the resolved file, the exact area, the same values, over the same cells.
      args: { ...a, account: d.cfg.id, spreadsheet: plan.info.id, range: plan.range, values, expectBefore: plan.beforeHash },
    };
  },
  async run(a, ctx) {
    const values = cleanRows(a.values);
    return tracked(ctx, a.account, async (d) => {
      // Re-check against the sheet as it is now (grid size), then write the approved area.
      const plan = await planUpdate(d, a.spreadsheet, a.range, values);
      if (a.expectBefore && plan.beforeHash !== a.expectBefore) {
        return fail(`Those cells in “${plan.info.title}” changed since this was approved, so nothing was written. Read the sheet again and ask again.`, 'Sheet changed');
      }
      const r = await writeValues(d, plan.info.id, plan, values);
      return ok(`Updated ${r.updatedRange ?? plan.range} (${r.updatedCells ?? plan.cells} cells) in “${plan.info.title}”: ${plan.info.url}`, `Updated ${plan.range}`, {
        id: plan.info.id,
        link: plan.info.url,
      });
    });
  },
};

const sheetsAppend: ToolDef = {
  name: 'sheets_append',
  group: 'drive',
  tier: 3,
  inChat: true,
  description: `Add rows at the bottom of the table on a tab of an existing Google Sheet (new rows are inserted, nothing is overwritten). Give the cells in the same column order as the sheet. ${CELL_RULES} Needs the user's approval.`,
  parameters: S.obj(
    {
      account: accountArg,
      spreadsheet: sheetArg,
      tab: S.str('Tab name (default: the first tab)'),
      rows: rowsSchema('Rows to add'),
    },
    ['spreadsheet', 'rows'],
  ),
  available,
  title: (a) => `Add ${Array.isArray(a.rows) ? a.rows.length : ''} row${Array.isArray(a.rows) && a.rows.length === 1 ? '' : 's'} to a Google Sheet`,
  async gate(a, ctx): Promise<Gate> {
    const rows = cleanRows(a.rows).filter((r) => r.length);
    if (!rows.length) throw new Error('No rows to add.');
    if (rows.length > MAX_APPEND_ROWS) throw new Error(`That's ${rows.length} rows; the most at once is ${MAX_APPEND_ROWS}.`);
    const d = pickDrive(a.account, ctx);
    const { id, gid } = parseRef(a.spreadsheet);
    const info = await spreadsheetInfo(d, id);
    const tab = pickTab(info, a.tab ? splitRange(String(a.tab), info.tabs.map((t) => t.title)).tab ?? String(a.tab) : null, gid);
    const header = await headerRow(d, info.id, tab.title);
    const SHOWN = 40;
    const preview = rows.slice(0, SHOWN).map((r) => r.map((c) => c ?? '').join(' | '));
    const formulas = rows.reduce((n, r) => n + r.filter((c) => c !== null && isFormula(c)).length, 0);
    return {
      kind: 'file',
      title: `Add ${rows.length} row${rows.length === 1 ? '' : 's'} to “${truncate(info.title, 50)}”`,
      summary: `Tab “${tab.title}”, below its last row`,
      reason: `Adds rows to a Google Sheet.${formulas ? ` Includes ${formulas} formula${formulas === 1 ? '' : 's'}, which run when written.` : ''}`,
      payload: {
        account: d.address,
        spreadsheet: info.title,
        link: info.url,
        tab: tab.title,
        columns: header.length ? header.join(' | ') : '(no header row)',
        rows: preview.join('\n') + (rows.length > SHOWN ? `\n…and ${rows.length - SHOWN} more` : ''),
      },
      editable: [],
      // A rule may add rows only when the card shows every one of them and none is a formula.
      whitelistable: rows.length <= SHOWN && formulas === 0,
      profileId: d.cfg.profileId,
      args: { ...a, account: d.cfg.id, spreadsheet: info.id, tab: tab.title, rows },
    };
  },
  async run(a, ctx) {
    const rows = cleanRows(a.rows).filter((r) => r.length);
    return tracked(ctx, a.account, async (d) => {
      const { id, gid } = parseRef(a.spreadsheet);
      const info = await spreadsheetInfo(d, id);
      const tab = pickTab(info, a.tab ? String(a.tab) : null, gid);
      const r = await appendRows(d, info.id, tab.title, rows);
      const where = r.updates?.updatedRange ?? quoteTab(tab.title);
      return ok(`Added ${r.updates?.updatedRows ?? rows.length} row${rows.length === 1 ? '' : 's'} at ${where} in “${info.title}”: ${info.url}`, `Added ${rows.length} row${rows.length === 1 ? '' : 's'}`, {
        id: info.id,
        link: info.url,
        range: where,
      });
    });
  },
};

const sheetsCreate: ToolDef = {
  name: 'sheets_create',
  group: 'drive',
  tier: 1,
  inChat: true,
  description: `Make a NEW Google Sheet in the "Bearo drafts" folder of the user's Drive (private; never overwrites anything). The first row of each tab is its header (bold, frozen). ${CELL_RULES}`,
  parameters: S.obj(
    {
      account: accountArg,
      title: S.str('Spreadsheet name'),
      sheets: S.arr(S.obj({ name: S.str('Tab name'), rows: rowsSchema('Rows, the first being the header row') }, ['rows']), 'One or more tabs'),
    },
    ['title', 'sheets'],
  ),
  available,
  title: (a) => `Made Google Sheet “${truncate(String(a.title ?? ''), 40)}”`,
  async run(a, ctx) {
    const sheets: SheetSpec[] = (Array.isArray(a.sheets) ? a.sheets : [])
      .filter((s: Args) => Array.isArray(s?.rows))
      .map((s: Args) => ({ name: s.name, rows: cleanRows(s.rows).map((r) => r.map((c) => c ?? '')) }));
    const rows = sheets.reduce((n, s) => n + s.rows.length, 0);
    if (!rows) return fail('A spreadsheet needs "sheets" with at least one row.');
    if (rows > MAX_ROWS) return fail(`That's ${rows} rows; the most in one spreadsheet is ${MAX_ROWS}.`);
    const title = String(a.title ?? '').trim() || 'Spreadsheet';
    const f = await tracked(ctx, a.account, async (d) => d.createSheet(title, await buildXlsx(sheets)));
    return ok(`Created Google Sheet “${f.name}” in Bearo drafts: ${f.webViewLink ?? f.id} (id ${f.id})`, 'Saved to Drive', { id: f.id, link: f.webViewLink });
  },
};

// ─── Docs ───────────────────────────────────────────────────────────────────

const docsAppend: ToolDef = {
  name: 'docs_append',
  group: 'drive',
  tier: 3,
  inChat: true,
  description:
    'Add text at the end of an existing Google Doc. Content is Markdown: # headings, - bullets and 1. numbered lists (indent two spaces to nest), **bold**, *italic*, `code`, [links](https://…). Needs the user\'s approval.',
  parameters: S.obj({ account: accountArg, document: docArg, markdown: S.str('What to add, in Markdown') }, ['document', 'markdown']),
  available,
  title: () => 'Add to a Google Doc',
  async gate(a, ctx): Promise<Gate> {
    const md = String(a.markdown ?? '');
    if (!md.trim()) throw new Error('Nothing to add.');
    const d = pickDrive(a.account, ctx);
    const doc = await docInfo(d, a.document);
    return {
      kind: 'file',
      title: `Add to “${truncate(doc.title, 60)}”`,
      summary: `${md.trim().split(/\s+/).length} words at the end of the document`,
      reason: 'Adds text to a Google Doc.',
      payload: { account: d.address, document: doc.title, link: doc.url, markdown: truncate(md, 20_000) },
      // A card showing only part of the text can't be edited: saving it would add the shortened text.
      editable: md.length > 20_000 ? [] : ['markdown'],
      whitelistable: true,
      profileId: d.cfg.profileId,
      args: { ...a, account: d.cfg.id, document: doc.id },
    };
  },
  async run(a, ctx) {
    const { doc, chars } = await tracked(ctx, a.account, (d) => appendToDoc(d, a.document, String(a.markdown ?? '')));
    return ok(`Added ${chars} characters to the end of “${doc.title}”: ${doc.url}`, `Added to ${truncate(doc.title, 40)}`, { id: doc.id, link: doc.url });
  },
};

const docsReplace: ToolDef = {
  name: 'docs_replace',
  group: 'drive',
  tier: 3,
  whitelistable: false,
  inChat: true,
  description:
    'Replace text everywhere it appears in an existing Google Doc (exact, case-sensitive; a match can\'t span two paragraphs). Read the doc first (drive_read) and copy the text exactly. Use an empty replacement to delete it. Needs the user\'s approval, which shows each place it changes.',
  parameters: S.obj(
    { account: accountArg, document: docArg, find: S.str('The exact text to find'), replace: S.str('What to put instead ("" deletes it)') },
    ['document', 'find', 'replace'],
  ),
  available,
  title: (a) => `Replace “${truncate(String(a.find ?? ''), 30)}” in a Google Doc`,
  async gate(a, ctx): Promise<Gate> {
    const find = String(a.find ?? '');
    const replace = String(a.replace ?? '');
    if (!find) throw new Error('Say what text to find.');
    if (find.includes('\n')) throw new Error("The text to find can't include a line break: replace one paragraph at a time.");
    if (find === replace) throw new Error('The replacement is the same as the text.');
    const d = pickDrive(a.account, ctx);
    const doc = await docInfo(d, a.document);
    const { count, shown } = findInDoc(doc, find, replace);
    if (!count) throw new Error(`“${truncate(find, 80)}” doesn't appear in “${doc.title}” (exact, case-sensitive). Read it again with drive_read and copy the text exactly.`);
    return {
      kind: 'file',
      title: `${replace ? 'Replace' : 'Delete'} “${truncate(find, 40)}” in “${truncate(doc.title, 50)}”`,
      summary: `${count} place${count === 1 ? '' : 's'}`,
      reason: replace ? 'Changes existing text in a Google Doc.' : 'Deletes text from a Google Doc.',
      payload: { account: d.address, document: doc.title, link: doc.url, find, replace, places: count, preview: shown.join('\n') + (count > shown.length ? `\n…and ${count - shown.length} more` : '') },
      editable: ['replace'],
      whitelistable: false,
      profileId: d.cfg.profileId,
      // Pinned to the version the card counted in: if the document changes first, nothing is replaced.
      args: { ...a, account: d.cfg.id, document: doc.id, revision: doc.revisionId },
    };
  },
  async run(a, ctx) {
    const n = await tracked(ctx, a.account, (d) => replaceInDoc(d, parseRef(a.document).id, String(a.find), String(a.replace ?? ''), a.revision ?? null));
    return n ? ok(`Changed ${n} place${n === 1 ? '' : 's'}.`, `Changed ${n} place${n === 1 ? '' : 's'}`) : fail('The text was no longer in the document; nothing changed.', 'Not found');
  },
};

register(sheetsRead, sheetsUpdate, sheetsAppend, sheetsCreate, docsAppend, docsReplace);
