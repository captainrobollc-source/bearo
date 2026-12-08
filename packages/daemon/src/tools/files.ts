import fs from 'node:fs';
import path from 'node:path';
import { register, S, ok, fail, type ToolContext, type ToolDef, type ToolResult } from '../agent/tools.js';
import { sha256, truncate } from '../core/util.js';
import { LAYOUTS, THEME_NAMES, chartData } from '../docs/deck.js';
import { draftsRoot, draftsSubfolder, madeSource, renderDraft, saveMadeFile } from '../docs/drafts.js';
import { loadImage } from '../docs/image.js';
import { readXlsx } from '../docs/formats.js';
import { cellName, colName, fillFormula, formulaRefs, mapFormulaStrings, relativeForm, renameSheetRefs, renameSheets, shiftRows } from '../docs/formula.js';
import { buildCsv, buildPptx, buildWorkbook, buildXlsx, MAX_ROWS, MAX_SLIDES, sheetsText, slidesText, workOut, type SheetSpec, type SlideSpec } from '../docs/make.js';
import { mdToText, type MdImage } from '../docs/markdown.js';
import { filePreview, pdfPageCount, PREVIEWABLE } from '../docs/preview.js';
import { columnOf, csvDelimiter, csvVerbatim, decodeTable, layoutOfRows, parseCsv, savedSheets, sheetName, type ColumnSpec, type Layout, type SheetChart } from '../docs/sheet.js';
import type { Part } from '../llm/types.js';
import { docs, type DocFull } from '../store/misc.js';
import { resolveAllowed } from './machine.js';

const FROM_MARKDOWN = ['docx', 'pdf', 'md', 'txt', 'html'] as const;
const FORMATS = [...FROM_MARKDOWN, 'xlsx', 'csv', 'pptx'] as const;
type Format = (typeof FORMATS)[number];

const MIME: Record<Format, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  md: 'text/markdown',
  txt: 'text/plain',
  html: 'text/html',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/** A file Clara may read for a slide image: inside the allowed folders, or something it saved in Clara Drafts. */
export function readableFile(p: string): string {
  try {
    return resolveAllowed(p);
  } catch (e) {
    const root = fs.realpathSync.native(draftsRoot());
    let real: string;
    try {
      real = fs.realpathSync.native(path.resolve(p));
    } catch {
      throw e;
    }
    const norm = (x: string) => (process.platform === 'win32' ? x.toLowerCase() : x);
    if (norm(real).startsWith(norm(root) + path.sep)) return real;
    throw e;
  }
}

/** An image's path as given, or a bare name found in Clara Drafts\Code output (where code_run saves charts) or Clara Drafts. */
export function imagePath(src: string): string {
  const p = src.trim().replace(/^file:\/\/\/?/i, '');
  if (!path.isAbsolute(p)) {
    for (const dir of [path.join(draftsRoot(), 'Code output'), draftsRoot()]) {
      const c = path.join(dir, p);
      if (fs.existsSync(c)) return readableFile(c);
    }
  }
  return readableFile(p);
}

/** What a file is built from: its content and its look. Kept with the file so file_edit can rebuild it. */
interface Content {
  format: Format;
  title: string;
  markdown?: string;
  sheets?: SheetSpec[];
  slides?: SlideSpec[];
  theme?: string;
  accent?: string;
  style?: 'modern' | 'classic';
  /**
   * A CSV or TSV read in from a file: saved again, it keeps its delimiter and extension, and `verbatim` holds the cells
   * it had that would otherwise be written differently (made inert), so those are written back exactly.
   */
  table?: { delim: string; ext: string; verbatim?: string[] };
}

interface Built {
  data: Buffer;
  text: string;
  /** Short facts for the result: "9 slides", "3 pages". */
  facts: string[];
  /** Lines worth reading after the facts: a workbook's worked-out totals, formulas Excel works out itself. */
  notes: string[];
  /** Things that didn't go in as asked (an image that couldn't be read, a chart with no numbers). */
  problems: string[];
  /** What to draw the preview from when not the file itself (a big workbook's first rows). */
  previewData?: Buffer;
}

const kindOf = (f: Format) => ((FROM_MARKDOWN as readonly string[]).includes(f) ? 'document' : f === 'pptx' ? 'deck' : 'sheet');

async function build(c: Content): Promise<Built | string> {
  const problems: string[] = [];
  if ((FROM_MARKDOWN as readonly string[]).includes(c.format)) {
    const md = String(c.markdown ?? '');
    if (!md.trim()) return `A ${c.format} file needs its content in "markdown".`;
    let images = 0;
    const image = (src: string): MdImage | null => {
      try {
        const img = loadImage(imagePath(src));
        if (img) images++;
        else problems.push(`${path.basename(src)} isn't a PNG, JPEG or GIF, so it was left out.`);
        return img;
      } catch (e) {
        problems.push(`Couldn't show ${src}: ${e instanceof Error ? e.message : String(e)}`);
        return null;
      }
    };
    const data = (await renderDraft(md, c.title, c.format as (typeof FROM_MARKDOWN)[number], { style: c.style ?? 'modern', accent: c.accent, image })).data;
    const text = mdToText(md);
    const facts: string[] = [];
    if (c.format === 'pdf') {
      const pages = pdfPageCount(data);
      if (pages) facts.push(`${pages} page${pages === 1 ? '' : 's'}`);
    } else facts.push(`${text.split(/\s+/).filter(Boolean).length} words`);
    if (images) facts.push(`${images} image${images === 1 ? '' : 's'}`);
    if (c.format === 'docx' || c.format === 'pdf' || c.format === 'html') facts.push(`${c.style ?? 'modern'} style`);
    return { data, text, facts, notes: [], problems };
  }
  if (c.format === 'xlsx' || c.format === 'csv') {
    const sheets = (Array.isArray(c.sheets) ? c.sheets : []) as SheetSpec[];
    const rows = sheets.reduce((n, s) => n + (Array.isArray(s?.rows) ? s.rows.length : 0), 0);
    if (!rows) return `A ${c.format} file needs "sheets" with at least one row.`;
    if (rows > MAX_ROWS) return `That's ${rows} rows; the most in one file is ${MAX_ROWS}. For more, build it with code_run.`;
    // Kept under the names they're saved with (formulas naming them follow), so later edits find them by those names.
    const clean: SheetSpec[] = savedSheets(
      sheets
        .filter((s) => s && Array.isArray(s.rows))
        .map((s) => ({ ...s, rows: s.rows.map((r) => (Array.isArray(r) ? r.map((x) => (x === null || x === undefined ? '' : String(x))) : [String(r)])) })),
    );
    c.sheets = clean;
    const count = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
    if (c.format === 'csv') {
      // Formulas are worked out over every sheet (one may read another), but a CSV holds the first.
      const w = workOut(clean);
      const first = clean[0]!;
      if (clean.length > 1) problems.push(`A CSV holds one sheet, so only “${w.shown[0]!.name}” was saved; make an xlsx to keep all ${clean.length}.`);
      if (first.columns?.length || first.charts?.length) problems.push('A CSV keeps no formats, dropdowns, highlights or charts; make an xlsx for those.');
      problems.push(...w.problems);
      const notes = w.formulas ? ['A CSV keeps no formulas: their worked-out results were written in their place.'] : [];
      const data = buildCsv(first, w.shown[0]!.rows, { delim: c.table?.delim, verbatim: c.table?.verbatim ? new Set(c.table.verbatim) : undefined });
      return { data, text: sheetsText([w.shown[0]!]), facts: [count(1, 'sheet'), count(first.rows.length, 'row')], notes, problems };
    }
    const w = await buildWorkbook(clean, { accent: c.accent });
    problems.push(...w.problems);
    const notes: string[] = [];
    if (w.results.length) notes.push(`Worked out: ${w.results.join('; ')}.`);
    if (w.unchecked.length) notes.push(`Excel works these out when it opens the file (Clara can't check them here): ${w.unchecked.slice(0, 6).join(', ')}${w.unchecked.length > 6 ? '…' : ''}.`);
    const facts = [count(clean.length, 'sheet'), count(rows, 'row')];
    if (w.formulas) facts.push(count(w.formulas, 'formula'));
    if (w.charts) facts.push(count(w.charts, 'chart'));
    // A big workbook is previewed from its first rows: printed whole it would be hundreds of pages.
    const previewData = rows > 400 ? await buildXlsx(clean.map((s) => ({ ...s, rows: s.rows.slice(0, 80) })), { accent: c.accent }) : undefined;
    return { data: w.data, text: await readXlsx(w.data), facts, notes, problems, previewData };
  }
  const slides = (Array.isArray(c.slides) ? c.slides : []) as SlideSpec[];
  if (!slides.length) return 'A pptx file needs "slides".';
  if (slides.length > MAX_SLIDES) return `That's ${slides.length} slides; the most in one deck is ${MAX_SLIDES}.`;
  // A slide image must be one Clara may read: a path it can't is an error, as with any file it's asked to read. One
  // that isn't there (moved, or cleaned up since the deck was made) leaves its slide without it, so the deck can
  // still be made or changed.
  const gone = (src: string) => !fs.existsSync(path.resolve(src.trim().replace(/^file:\/\/\/?/i, '')));
  const checked = slides.map((s, i) => {
    if (!s.image) return { ...s, image: undefined };
    const src = String(s.image);
    let p: string | undefined;
    try {
      p = imagePath(src);
    } catch (e) {
      if (!gone(src)) throw e;
    }
    if (p && fs.existsSync(p)) return { ...s, image: p };
    problems.push(`Slide ${i + 1}'s image ${path.basename(src)} wasn't found, so it was left out.`);
    return { ...s, image: undefined };
  });
  checked.forEach((s, i) => {
    if (s.chart && !chartData(s.chart)) problems.push(`Slide ${i + 1}'s chart has no labels or series, so it was left out.`);
    if (s.image && !loadImage(s.image)) problems.push(`Slide ${i + 1}'s image isn't a PNG, JPEG or GIF, so it was left out.`);
  });
  c.slides = checked;
  const data = await buildPptx(c.title, checked, { theme: c.theme, accent: c.accent });
  const theme = THEME_NAMES.includes(String(c.theme ?? '').toLowerCase()) ? String(c.theme).toLowerCase() : 'light';
  return { data, text: slidesText(checked), facts: [`${checked.length} slide${checked.length === 1 ? '' : 's'}`, `${theme} theme`], notes: [], problems };
}

/** Save what was built, then the result: where it is, its document id, anything that went wrong, and a preview. */
async function save(c: Content, built: Built, ctx: ToolContext, opts: { folder?: unknown; preview: boolean; versionOf?: string }): Promise<ToolResult> {
  // A table read in keeps its extension: a .tsv stays a .tsv.
  const ext = c.format === 'csv' && c.table?.ext ? c.table.ext : c.format;
  const mime = ext === 'tsv' || ext === 'tab' ? 'text/tab-separated-values' : MIME[c.format];
  const { file, doc } = saveMadeFile({ profileId: ctx.profile, title: c.title, ext, mime, data: built.data, text: built.text, folder: opts.folder as string | undefined, source: c });
  const kb = Math.max(1, Math.round(built.data.length / 1024));
  const lines = [
    `Saved ${file} (${[`${kb} KB`, ...built.facts].join(', ')})${opts.versionOf ? ` as a new version of “${opts.versionOf}”, which is unchanged` : ''}. Document id ${doc.id}: to change this file, use file_edit with it.`,
  ];
  lines.push(...built.notes);
  if (built.problems.length) lines.push(`Problems: ${built.problems.join(' ')}`);
  let preview: Awaited<ReturnType<typeof filePreview>> = null;
  if (opts.preview && PREVIEWABLE.has(c.format)) {
    ctx.progress('Drawing a preview');
    preview = await filePreview(file, c.format, built.previewData);
  }
  if (preview) {
    const which = (what: string) => (preview!.shown < preview!.pages ? `the first ${preview!.shown} of ${preview!.pages} ${what}` : `all ${preview!.pages} ${what}`);
    lines.push(
      c.format === 'xlsx'
        ? `A preview of the workbook as it prints (${which('pages')}${built.previewData ? ', from its first rows' : ''}) is attached. Look at it before replying, and fix with file_edit: #### (a column too narrow), cut-off text, wrong formats, a chart over the table.`
        : `A preview of ${which(c.format === 'pptx' ? 'slides' : 'pages')} is attached. Look at it before replying, and fix anything cut off, overlapping, crowded or hard to read with file_edit.`,
    );
  }
  const text = lines.join('\n');
  const data = { file, documentId: doc.id };
  if (!preview) return ok(text, path.basename(file), data);
  const content: Part[] = [
    { type: 'text', text },
    { type: 'image', mime: 'image/png', data: preview.png.toString('base64') },
  ];
  return { content, summary: path.basename(file), data };
}

// ─── schemas ────────────────────────────────────────────────────────────────

const cellsSchema = (d: string) => S.arr(S.arr({ type: 'string' }, 'Cells in this row'), d);
const strings = (d: string) => S.arr({ type: 'string' }, d);

const slideSchema = (d: string) => ({
  ...S.obj({
    layout: S.enum([...LAYOUTS], 'How the slide is laid out; left out, it follows from what the slide holds'),
    title: S.str('Slide title'),
    text: S.str('A paragraph; the subtitle of a title or section slide; the quote on a quote slide; a takeaway line under stats or a table'),
    bullets: strings('Points (3–5 short ones read best). Two spaces before a point make it a sub-point. On a cards slide, "Heading: detail" gives each card a heading'),
    notes: S.str('Speaker notes'),
    image: S.str('Path of a PNG, JPEG or GIF to show (a chart code_run saved, say)'),
    caption: S.str('A line under the image or chart'),
    chart: S.obj({
      type: S.enum(['column', 'bar', 'line', 'area', 'pie', 'doughnut', 'radar'], 'Chart type (column when left out; bar is horizontal)'),
      title: S.str('Chart title (optional; the slide title often says it)'),
      labels: strings('Category labels, in order'),
      series: S.arr(S.obj({ name: S.str('Series name, shown in the legend'), values: S.arr({ type: 'number' }, 'One number per label'), color: S.str('Hex colour (optional)') }, ['values']), 'One or more series (a pie or doughnut shows the first)'),
      unit: S.str('Shown after each number: "%", " h", "k"'),
      prefix: S.str('Shown before each number: "$"'),
      stacked: S.bool('Stack the series (column and bar charts)'),
    }),
    stats: S.arr(S.obj({ value: S.str('The number, short: "89M", "2×", "$1.2k", "94%"'), label: S.str('What it counts, a few words') }), '2–6 big numbers'),
    columns: S.arr(S.obj({ heading: S.str('Column heading'), bullets: strings('Points'), text: S.str('A paragraph instead of points') }), '2–4 side-by-side groups'),
    table: cellsSchema('Rows of a table, the first being the header'),
    by: S.str('Who said it, on a quote slide'),
  }),
  description: d,
});

const columnSchema = S.obj(
  {
    column: S.str('Column letter ("C") or heading ("Amount")'),
    format: S.str('money, percent, percent1 (0.0%), number, integer, date, long date, datetime, time, text (keeps IDs, ZIP codes and phone numbers as typed), or an Excel code ("mmm d, yyyy", "\\"€\\"#,##0.00")'),
    width: S.num('Width in characters'),
    choices: strings('A dropdown of these choices in its cells (a Status or Priority column, say)'),
    highlight: S.arr(
      S.obj(
        {
          when: S.str('"< 0", ">= 100", "= Done", "contains late", "blank", "before today" (overdue), "within 7 days", "top 3", "above average", "duplicates", "bars" (data bars) or "scale" (colour scale)'),
          color: S.str('red, green, yellow, orange, blue, purple, gray or a hex colour'),
          row: S.bool('Colour the whole row of the table'),
        },
        ['when'],
      ),
      'Colour cells (or rows) that meet a condition',
    ),
  },
  ['column'],
);
const sheetChartSchema = S.obj({
  type: S.enum(['column', 'bar', 'line', 'area', 'pie', 'doughnut'], 'Chart type (column when left out; line over dates; bar is horizontal)'),
  title: S.str('Chart title'),
  x: S.str('Column of labels (letter or heading); the first text or date column when left out'),
  y: strings('Columns of numbers to plot; every number column when left out'),
  rows: S.str('Sheet rows to plot, "2-13"; the table without its totals when left out'),
  at: S.str('Cell for its top-left corner, "H2"; beside the table when left out'),
  stacked: S.bool('Stack the series'),
});
const sheetSchema = S.obj(
  {
    name: S.str('Sheet name'),
    rows: cellsSchema('Rows of cells: a title line, then the headings row, then data; a row starting “Total” is a total row'),
    header: S.num('Row number of the column headings (worked out when left out; 0 for none)'),
    columns: S.arr(columnSchema, 'Formats, widths, dropdowns and highlights, by column'),
    charts: S.arr(sheetChartSchema, 'Native Excel charts of this sheet’s data'),
    freeze: S.str('Also keep the columns left of this one in view, e.g. "B" (the headings always are)'),
  },
  ['rows'],
);
const sheetsSchema = S.arr(sheetSchema, 'For xlsx (one or more sheets) or csv (the first sheet)');

const lookSchema = {
  theme: S.enum(THEME_NAMES, 'pptx colour theme: light (default), dark, bold, warm, fresh or minimal'),
  accent: S.str('A main colour as hex ("#C8792B"): a brand or subject colour, replacing the theme’s; in a spreadsheet, its headings and charts'),
  style: S.enum(['modern', 'classic'], 'docx, pdf, html: modern (default: clean sans-serif, coloured headings, page numbers) or classic (an essay or school paper: Times, double-spaced, centred title)'),
};

// ─── file_create ────────────────────────────────────────────────────────────

const fileCreate: ToolDef = {
  name: 'file_create',
  group: 'files',
  tier: 1,
  inChat: true,
  description: [
    'Make a real file and save it in Documents\\Clara Drafts (a new file every time, never overwriting): reports, resumes, letters, handouts, budgets, trackers, schedules and slide decks.',
    'docx, pdf, html, md, txt: write the content as `markdown`: headings, lists, bold/italic, links, tables, > callouts, \\pagebreak on a line of its own, and an image on a line of its own as ![caption](path) (a chart code_run saved, say). A PDF or Word report with charts is made this way, not drawn with matplotlib.',
    'xlsx: one or more `sheets`; csv: the first sheet. Cells are text: 42, 3.5, $1,234.50, 12%, 2026-12-05, 14:30 and TRUE/FALSE become numbers, money, percentages, dates, times and booleans; "=SUM(B2:B9)" is a formula; a leading \' keeps text as typed (\'00123). Give a headings row (a title line above it is fine) and a row starting "Total" for totals: they’re styled in the accent colour, and the headings stay in view with filter buttons.',
    'In a spreadsheet, use formulas for everything derived (totals, differences, running balances, lookups) so it stays live, rather than typing results. Formulas are worked out as the file is made: the result gives key values and any errors (#DIV/0!, #N/A) to fix. `columns` set formats, widths, dropdown choices and highlights (negative red, overdue dates, a "Done" row green, data bars); `charts` add native Excel charts of the sheet’s rows.',
    'pptx: `slides` in order, in a `theme`. Each slide is laid out by what it holds, or by the `layout` named: title (the first slide: title and a subtitle as text), section (a divider), bullets (an image beside them if given), cards (2–6 short points as numbered cards), stats (2–6 big numbers), columns (2–4 side-by-side groups, as in a comparison), chart (a native chart PowerPoint can edit: labels and series), table, quote (text and by) and image (one picture, large).',
    'A good deck mixes layouts (a title slide, then cards, stats, a chart, columns, a quote) instead of bullets on every slide, keeps to 3–5 short points a slide, shows numbers as charts or stats, and uses a theme and accent that suit the subject.',
    'The result gives the file’s document id and, for pdf, docx, pptx and xlsx, a picture of its pages, slides or printed sheets: look at it, and fix problems with file_edit rather than making the file again.',
  ].join('\n'),
  parameters: S.obj(
    {
      title: S.str('File name, without the extension'),
      format: S.enum([...FORMATS], 'File type'),
      markdown: S.str('Content for docx, pdf, md, txt or html, in Markdown'),
      sheets: sheetsSchema,
      slides: S.arr(slideSchema('A slide'), 'For pptx'),
      ...lookSchema,
      folder: S.str('Sub-folder of Clara Drafts to save in (optional)'),
      preview: S.bool('Attach a picture of the pages, slides or sheets (default true for pdf, docx, pptx and xlsx)'),
    },
    ['title', 'format'],
  ),
  title: (a) => `Made ${String(a.title ?? 'a file')}.${a.format ?? ''}`,
  async run(a, ctx) {
    const format = a.format as Format;
    if (!FORMATS.includes(format)) return fail(`format must be one of ${FORMATS.join(', ')}.`);
    const c: Content = {
      format,
      title: String(a.title ?? '').trim() || 'File',
      ...(a.markdown !== undefined ? { markdown: String(a.markdown) } : {}),
      ...(Array.isArray(a.sheets) ? { sheets: a.sheets as SheetSpec[] } : {}),
      ...(Array.isArray(a.slides) ? { slides: a.slides as SlideSpec[] } : {}),
      ...(a.theme ? { theme: String(a.theme) } : {}),
      ...(a.accent ? { accent: String(a.accent) } : {}),
      ...(a.style === 'classic' || a.style === 'modern' ? { style: a.style } : {}),
    };
    const built = await build(c);
    if (typeof built === 'string') return fail(built);
    return save(c, built, ctx, { folder: a.folder, preview: a.preview !== false });
  },
};

// ─── file_edit ──────────────────────────────────────────────────────────────

const NOT_MADE = (name: string, ref: string) =>
  `“${name}” wasn't made by file_create, so file_edit can't rebuild it. To change it, hand it to code_run (files: ["${ref}"]) and edit it with python-docx, python-pptx or openpyxl, which keep its formatting, saving the result in out/ under the same name.`;

const CHANGED = (file: string, table: boolean) =>
  `“${path.basename(file)}” was changed outside Clara since Clara made it, so file_edit can't rebuild it from what Clara made: those changes would be lost. ${
    table
      ? `To change it as it is now, give file_edit its path (${file}) instead of its document id.`
      : `To change it as it is now, hand it to code_run (files: ["${file}"]) and edit it with python-docx, python-pptx or openpyxl, which keep its formatting, saving the result in out/ under the same name.`
  } Nothing was saved.`;

const isTable = (name: string) => /\.(csv|tsv|tab)$/i.test(name);

/** A CSV or TSV file as a sheet file_edit can change and save again (or as a workbook). */
function tableContent(file: string, name: string): Content | string {
  if (fs.statSync(file).size > 50 * 1024 * 1024) return `${name} is over 50 MB; work with it in code_run (pandas) instead.`;
  const text = decodeTable(fs.readFileSync(file));
  const ext = path.extname(name).slice(1).toLowerCase();
  const base = path.basename(name, path.extname(name));
  // A .tsv is tab-separated even when its first line has no tab in it (one column, or a heading with commas).
  const delim = ext === 'tsv' || ext === 'tab' ? '\t' : csvDelimiter(text);
  const raw = parseCsv(text, delim);
  // Its cells stay as they were: text that looks like a formula isn't made live (a CSV from elsewhere could carry one).
  const rows = raw.map((r) => r.map((v) => (/^['=]/.test(v) ? `'${v}` : v)));
  return { format: 'csv', title: base, sheets: [{ name: base, rows }], table: { delim, ext: /^(csv|tsv|tab)$/.test(ext) ? ext : 'csv', verbatim: csvVerbatim(raw) } };
}

/**
 * The document a file_edit names: by id, or by the path of a file Clara saved (found by its contents). A CSV or TSV
 * file Clara didn't make comes back as `table`, to be read in.
 */
function findDoc(ref: string, profiles: string[]): DocFull | { table: string } | string {
  if (/^doc_[\w-]+$/.test(ref)) {
    const d = docs.get(ref);
    return d && profiles.includes(d.profileId) ? d : `No document "${ref}" in this task's profiles.`;
  }
  let p: string;
  try {
    p = readableFile(ref);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  if (!fs.statSync(p).isFile()) return `${p} is a folder, not a file.`;
  const sha = sha256(fs.readFileSync(p));
  for (const prof of profiles) {
    const d = docs.bySha(sha, prof);
    if (d && madeSource(d)) return d;
  }
  if (isTable(p)) return { table: p };
  return NOT_MADE(path.basename(p), p);
}

/** A Markdown draft in the library (an assignment draft, say) can be rebuilt as a document too. */
function fromText(doc: DocFull): (Content & { folder?: string }) | null {
  if (!/^text\/(markdown|plain)$/.test(doc.mime) || !doc.text) return null;
  const word = doc.facts.find((f) => f.label === 'Word file')?.value;
  return { format: 'docx', title: doc.title || path.basename(doc.name, path.extname(doc.name)), markdown: doc.text, style: doc.source === 'draft' ? 'classic' : 'modern', folder: word ? (draftsSubfolder(word) ?? undefined) : undefined };
}

interface Edit {
  find?: string;
  replace?: string;
  append?: string;
  slide?: number;
  set?: Record<string, unknown>;
  remove?: boolean;
  after?: number;
  add?: SlideSpec;
  sheet?: string;
  cell?: string;
  value?: string;
  to?: string;
  add_rows?: string[][];
  row?: number;
  insert?: string[][];
  delete?: number;
  columns?: ColumnSpec[];
  charts?: SheetChart[];
  header?: number;
  freeze?: string;
  add_sheet?: SheetSpec;
  rename?: string;
}

/** Edit fields that change a spreadsheet. */
const SHEET_EDITS = ['cell', 'add_rows', 'row', 'columns', 'charts', 'header', 'freeze', 'add_sheet', 'rename'] as const;

/** Every string in a slide changed by `f`, except its image path and layout name. */
function mapSlide(s: SlideSpec, f: (v: string) => string): SlideSpec {
  const walk = (v: unknown, key = ''): unknown => {
    if (typeof v === 'string') return key === 'image' || key === 'layout' ? v : f(v);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x, k)]));
    return v;
  };
  return walk(s) as SlideSpec;
}

/** Column and row (0-based) of a cell like "B3". */
function cellRef(ref: string): { col: number; row: number } | null {
  const m = ref.trim().toUpperCase().match(/^([A-Z]{1,3})([1-9]\d{0,5})$/);
  if (!m) return null;
  const col = [...m[1]!].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  return { col, row: Number(m[2]) - 1 };
}

const rowOf = (r: unknown): string[] => (Array.isArray(r) ? r.map((x) => (x === null || x === undefined ? '' : String(x))) : [String(r ?? '')]);
const isFormula = (v: unknown): v is string => typeof v === 'string' && v.length > 1 && v.startsWith('=');
const blankRow = (r: string[] | undefined) => !(r ?? []).some((x) => String(x ?? '').trim() !== '');

/** Every formula in the workbook rewritten by `f`, which is told the (named) sheet and the row each one is on. */
function mapFormulas(sheets: SheetSpec[], f: (formula: string, own: string, sheet: SheetSpec, row: number) => string): void {
  for (const s of sheets) s.rows = s.rows.map((r, i) => rowOf(r).map((x) => (isFormula(x) ? f(x, s.name!, s, i) : x)));
}

/**
 * Columns whose last rows of data all hold one formula filled down (a Difference or a running Balance column), with
 * the rows that run covers: after rows go in or out, the run is filled again so it stays whole.
 */
function filledColumns(rows: string[][], lay: Layout): Map<number, { s: number; e: number }> {
  const runs = new Map<number, { s: number; e: number }>();
  const end = lay.dataEnd;
  if (lay.header < 0 || end < lay.dataStart) return runs;
  for (let c = 0; c < lay.width; c++) {
    const last = rows[end]?.[c];
    if (!isFormula(last)) continue;
    const form = relativeForm(last, end, c);
    let s = end;
    for (; s > lay.dataStart; s--) {
      const up = rows[s - 1]?.[c];
      if (!isFormula(up) || relativeForm(up, s - 1, c) !== form) break;
    }
    if (end > s || s === lay.dataStart) runs.set(c, { s, e: end });
  }
  return runs;
}

/** Column `c`'s formula at row `from` filled into rows `from`…`to`, except the rows `keep` says to leave. */
function refill(rows: string[][], c: number, tmpl: number, from: number, to: number, keep: (r: number) => boolean): void {
  const f = rows[tmpl]?.[c];
  if (!isFormula(f) || f.includes('#REF!')) return;
  for (let r = from; r <= to; r++) {
    const row = rows[r];
    if (r === tmpl || !row || keep(r)) continue;
    while (row.length <= c) row.push('');
    row[c] = fillFormula(f, r - tmpl, 0);
  }
}

/** A sheet's headings row and chart rows moved by an insert (count > 0) or delete (count < 0) at row `at` (0-based). */
function moveMarks(sh: SheetSpec, at: number, count: number, grow: boolean): void {
  const mv = (r: number) => (count > 0 ? (r >= at ? r + count : r) : r < at ? r : r >= at - count ? r + count : null);
  if (sh.header && sh.header > 0) {
    const h = mv(sh.header - 1);
    if (h === null) delete sh.header;
    else sh.header = h + 1;
  }
  if (!sh.charts) return;
  sh.charts = sh.charts.map((ch) => {
    const out = { ...ch };
    const m = String(ch.rows ?? '').match(/^\s*(\d{1,6})\s*[-–:]\s*(\d{1,6})\s*$/);
    if (m) {
      let lo = Number(m[1]) - 1;
      let hi = Number(m[2]) - 1;
      if (count > 0) {
        if (lo >= at) lo += count;
        if (hi >= at || (grow && hi === at - 1)) hi += count;
      } else {
        const n = -count;
        lo = lo < at ? lo : lo >= at + n ? lo - n : at;
        hi = hi < at ? hi : hi >= at + n ? hi - n : at - 1;
      }
      if (hi < lo) delete out.rows;
      else out.rows = `${lo + 1}-${hi + 1}`;
    }
    const a = ch.at ? cellRef(ch.at) : null;
    if (a) out.at = cellName(mv(a.row) ?? at, a.col);
    return out;
  });
}

/**
 * Rows put in at row `at` (0-based) of a sheet: formulas in every sheet follow the rows they read (ranges ending just
 * above grow to take the new rows in when `grow`), and filled-down formula columns are filled into the new rows where
 * they were left empty. The letters of those columns.
 */
function insertRows(sheets: SheetSpec[], sh: SheetSpec, at: number, add: string[][], grow: boolean): string[] {
  const lay = layoutOfRows(sh.rows, sh.header);
  const runs = at >= lay.dataStart && at <= lay.dataEnd + 1 ? filledColumns(sh.rows, lay) : new Map<number, { s: number; e: number }>();
  const k = add.length;
  // A range ending at the row above grows to take the new rows in (a Total's SUM), unless it ends at its own row (a
  // running total in that row): that one stays as it is.
  mapFormulas(sheets, (f, own, s, row) => shiftRows(f, own, sh.name!, at, k, grow && !(s === sh && row === at - 1)));
  while (sh.rows.length < at) sh.rows.push([]);
  sh.rows.splice(at, 0, ...add);
  moveMarks(sh, at, k, grow);
  const filled: string[] = [];
  for (const [c, { s, e }] of runs) {
    // New rows inside or just below the run join it; new rows just above it do too when nothing comes between.
    const tmpl = at > s ? s : s + k;
    const from = at > s || at === s ? Math.min(s, at) : s + k;
    const empty = (r: number) => String(sh.rows[r]?.[c] ?? '').trim() === '';
    if (from <= at && add.some((_, i) => empty(at + i))) filled.push(colName(c));
    refill(sh.rows, c, tmpl, from, e + k, (r) => r >= at && r < at + k && !empty(r));
  }
  return filled;
}

/** `k` rows taken out at row `at` (0-based): formulas follow (one that read a deleted cell gets #REF!), runs are refilled. */
function deleteRows(sheets: SheetSpec[], sh: SheetSpec, at: number, k: number): void {
  const runs = filledColumns(sh.rows, layoutOfRows(sh.rows, sh.header));
  mapFormulas(sheets, (f, own) => shiftRows(f, own, sh.name!, at, -k));
  sh.rows.splice(at, k);
  moveMarks(sh, at, -k, false);
  const mv = (r: number) => (r < at ? r : r >= at + k ? r - k : null);
  for (const [c, { s, e }] of runs) {
    const from = mv(s) ?? at;
    const to = mv(e) ?? at - 1;
    let tmpl = -1;
    for (let r = from; r <= to && tmpl < 0; r++) if (isFormula(sh.rows[r]?.[c]) && !sh.rows[r]![c]!.includes('#REF!')) tmpl = r;
    if (tmpl >= 0) refill(sh.rows, c, tmpl, from, to, () => false);
  }
}

const span = (a: number, b: number) => (a === b ? `row ${a + 1}` : `rows ${a + 1}–${b + 1}`);

/** One spreadsheet edit. A message when it can't be applied; `notes` get what the model should know (where rows went). */
function sheetEdit(c: Content, e: Edit, n: string, notes: string[]): string | null {
  if (!c.sheets?.length) return `${n}: this file has no sheets (it's a ${kindOf(c.format)}).`;
  // Sheets go by the names they're saved under ("Sheet2" for an unnamed one, "Data 2" for a second "Data"), so an
  // edit to one never moves the formulas of another given the same name, and formulas name them as Excel will.
  c.sheets = savedSheets(c.sheets.map((s) => ({ ...s, rows: (Array.isArray(s.rows) ? s.rows : []).map(rowOf) })));
  const sheets = c.sheets;
  const names = () => sheets.map((s) => `“${s.name}”`).join(', ');
  const taken = (name: string, except?: SheetSpec) => sheets.some((s) => s !== except && s.name!.toLowerCase() === name.toLowerCase());
  if (e.add_sheet !== undefined) {
    const add = e.add_sheet;
    if (!add || !Array.isArray(add.rows)) return `${n}: add_sheet needs its rows.`;
    const name = sheetName(String(add.name ?? '').trim() || `Sheet${sheets.length + 1}`, new Set());
    if (taken(name)) return `${n}: there's already a sheet “${name}”.`;
    sheets.push({ ...add, name, rows: add.rows.map(rowOf) });
    return null;
  }
  const key = String(e.sheet ?? '').trim().toLowerCase();
  // By its saved name, or the name it was given before it was saved ("Q1/Q2" is saved as "Q1 Q2").
  const sh = key ? (sheets.find((s) => s.name!.toLowerCase() === key) ?? sheets.find((s) => s.name!.toLowerCase() === sheetName(String(e.sheet).trim(), new Set()).toLowerCase())) : sheets[0];
  if (!sh) return `${n}: no sheet “${e.sheet}” (there are: ${names()}).`;
  const own = sh.name!;
  if (e.remove) {
    if (sheets.length === 1) return `${n}: “${own}” is the only sheet.`;
    for (const s of sheets) {
      if (s === sh) continue;
      for (const [r, row] of s.rows.entries()) {
        const at = row.findIndex((x) => isFormula(x) && formulaRefs(x).some((g) => g.sheet?.toLowerCase() === own.toLowerCase()));
        if (at >= 0) return `${n}: ${cellName(r, at)} on “${s.name}” (${row[at]}) reads “${own}”; change or clear the formulas that read it first.`;
      }
    }
    sheets.splice(sheets.indexOf(sh), 1);
    return null;
  }
  if (e.rename !== undefined) {
    const to = sheetName(String(e.rename).trim(), new Set());
    if (!String(e.rename).trim()) return `${n}: rename needs the sheet's new name.`;
    if (taken(to, sh)) return `${n}: there's already a sheet “${to}”.`;
    mapFormulas(sheets, (f) => renameSheetRefs(f, own, to));
    sh.name = to;
  }
  if (e.row !== undefined) {
    const r = Number(e.row);
    if (!Number.isInteger(r) || r < 1 || r > sh.rows.length + 1) return `${n}: there's no row ${e.row} in “${sh.name}”; it has ${sh.rows.length} (${sh.rows.length + 1} adds at the end).`;
    if (e.delete !== undefined) {
      const k = e.delete === (true as unknown) ? 1 : Number(e.delete);
      if (!Number.isInteger(k) || k < 1) return `${n}: delete is how many rows to delete (1 or more).`;
      if (r - 1 + k > sh.rows.length) return `${n}: “${sh.name}” has only ${sh.rows.length} rows, so ${k} can't be deleted from row ${r}.`;
      deleteRows(sheets, sh, r - 1, k);
      notes.push(`Deleted ${span(r - 1, r + k - 2)} of “${sh.name}”; the rows below moved up, and formulas everywhere were changed to match.`);
    } else if (Array.isArray(e.insert) && e.insert.length) {
      const lay = layoutOfRows(sh.rows, sh.header);
      const at = r - 1;
      const filled = insertRows(sheets, sh, at, e.insert.map(rowOf), lay.dataEnd >= lay.dataStart && at === lay.dataEnd + 1);
      notes.push(`Put in ${span(at, at + e.insert.length - 1)} of “${sh.name}”; the rows below moved down and formulas everywhere were changed to match${filled.length ? `; column ${filled.join(', ')}’s formula was filled into the new rows` : ''}.`);
    } else return `${n}: say what to do at row ${r}: insert (the rows to put there) or delete (how many rows).`;
  }
  if (Array.isArray(e.add_rows) && e.add_rows.length) {
    const lay = layoutOfRows(sh.rows, sh.header);
    const totals = [...lay.totals].some((t) => t > lay.dataEnd);
    let at = lay.dataEnd + 1;
    // With no Total row, the table ends at its first blank row (notes may sit below it).
    if (!totals) for (let r = lay.dataStart; r <= lay.dataEnd; r++) if (blankRow(sh.rows[r])) {
      at = r;
      break;
    }
    const filled = insertRows(sheets, sh, at, e.add_rows.map(rowOf), true);
    notes.push(
      `Added ${span(at, at + e.add_rows.length - 1)} to “${sh.name}”${totals ? ', above its totals; sums of the rows above now take them in' : ''}${filled.length ? `; column ${filled.join(', ')}’s formula was filled into them` : ''}.`,
    );
  }
  if (e.cell !== undefined) {
    const at = cellRef(String(e.cell));
    if (!at) return `${n}: “${e.cell}” isn't a cell like B3.`;
    if (at.row >= MAX_ROWS || at.col > 500) return `${n}: ${e.cell} is too far out.`;
    const put = (r: number, col: number, v: string) => {
      while (sh.rows.length <= r) sh.rows.push([]);
      const row = sh.rows[r]!;
      while (row.length <= col) row.push('');
      row[col] = v;
    };
    if (e.value !== undefined || e.to === undefined) put(at.row, at.col, String(e.value ?? ''));
    if (e.to !== undefined) {
      const end = cellRef(String(e.to));
      if (!end) return `${n}: “${e.to}” isn't a cell like D20.`;
      if (end.row >= MAX_ROWS || end.col > 500) return `${n}: ${e.to} is too far out.`;
      const src = String(sh.rows[at.row]?.[at.col] ?? '');
      if (!src) return `${n}: ${String(e.cell).toUpperCase()} is empty, so there's nothing to fill.`;
      const [r1, r2] = [Math.min(at.row, end.row), Math.max(at.row, end.row)];
      const [c1, c2] = [Math.min(at.col, end.col), Math.max(at.col, end.col)];
      for (let r = r1; r <= r2; r++) for (let col = c1; col <= c2; col++) if (r !== at.row || col !== at.col) put(r, col, isFormula(src) ? fillFormula(src, r - at.row, col - at.col) : src);
    }
  }
  if (Array.isArray(e.columns)) {
    const headings = (sh.rows[layoutOfRows(sh.rows, sh.header).header] ?? []).map((x) => String(x ?? ''));
    const cols = [...(sh.columns ?? [])];
    for (const col of e.columns) {
      if (!col || !String(col.column ?? '').trim()) return `${n}: each of columns needs its "column".`;
      const k = columnOf(col.column, headings);
      const i = cols.findIndex((x) => (k !== null ? columnOf(x.column, headings) === k : String(x.column).trim().toLowerCase() === String(col.column).trim().toLowerCase()));
      if (i >= 0) cols[i] = { ...cols[i]!, ...col };
      else cols.push(col);
    }
    sh.columns = cols;
  }
  if (Array.isArray(e.charts)) sh.charts = e.charts;
  if (e.header !== undefined) {
    const h = Number(e.header);
    if (!Number.isInteger(h) || h < 0) return `${n}: header is the row number of the headings (0 for none).`;
    sh.header = h;
  }
  if (e.freeze !== undefined) sh.freeze = String(e.freeze ?? '');
  return null;
}

/** Apply the edits in order. A message saying which edit couldn't be applied, or null when all were. */
function applyEdits(c: Content, edits: Edit[], notes: string[] = []): string | null {
  for (const [i, e] of edits.entries()) {
    const n = `Edit ${i + 1}`;
    if (e.find !== undefined) {
      const find = String(e.find);
      if (!find) return `${n}: "find" is empty.`;
      const rep = String(e.replace ?? '');
      let count = 0;
      const swap = (v: string) => {
        const parts = v.split(find);
        count += parts.length - 1;
        return parts.join(rep);
      };
      if (c.markdown !== undefined) c.markdown = swap(c.markdown);
      if (c.slides) c.slides = c.slides.map((s) => mapSlide(s, swap));
      // A sheet's text, and the headings, choices and conditions its column settings and charts name. Column letters stay.
      const key = (k: string) => (/^[A-Z]{1,3}$/.test(k) ? k : swap(k));
      if (c.sheets) {
        // A sheet's name changes as a rename does: formulas naming it follow, quoted as needed (Sales!B4 must not
        // become Q1 Sales!B4). In a formula only its quoted text is searched, never its references or functions.
        const used = new Set<string>();
        const renamed = new Map<string, string>();
        const sheets = savedSheets(c.sheets.map((s) => ({ ...s, rows: (Array.isArray(s.rows) ? s.rows : []).map(rowOf) })));
        for (const s of sheets) {
          const to = sheetName(swap(s.name!), used);
          if (to !== s.name) renamed.set(s.name!.toLowerCase(), to);
        }
        const rename = (name: string) => renamed.get(name.toLowerCase());
        c.sheets = sheets.map((s) => ({
          ...s,
          name: rename(s.name!) ?? s.name,
          rows: s.rows.map((r) => r.map((x) => (isFormula(x) ? renameSheets(mapFormulaStrings(x, swap), rename) : swap(x)))),
          ...(s.columns
            ? {
                columns: s.columns.map((col) => ({
                  ...col,
                  column: key(String(col.column ?? '')),
                  ...(Array.isArray(col.choices) ? { choices: col.choices.map((x) => swap(String(x))) } : {}),
                  ...(Array.isArray(col.highlight) ? { highlight: col.highlight.map((h) => ({ ...h, when: swap(String(h.when ?? '')) })) } : {}),
                })),
              }
            : {}),
          ...(s.charts
            ? { charts: s.charts.map((ch) => ({ ...ch, ...(ch.title ? { title: swap(ch.title) } : {}), ...(ch.x ? { x: key(ch.x) } : {}), ...(Array.isArray(ch.y) ? { y: ch.y.map((y) => key(String(y))) } : {}) })) }
            : {}),
        }));
      }
      if (!count) return `${n}: “${truncate(find, 80)}” isn't in the file (find must match its text exactly; document_read shows it).`;
      continue;
    }
    if (e.append !== undefined) {
      if (c.markdown === undefined) return `${n}: append adds Markdown to a document; this file is a ${kindOf(c.format)}.`;
      c.markdown = `${c.markdown.trimEnd()}\n\n${String(e.append)}`;
      continue;
    }
    if (e.add !== undefined || e.slide !== undefined || e.after !== undefined) {
      if (!c.slides) return `${n}: this file has no slides (it's a ${kindOf(c.format)}).`;
      if (e.add !== undefined) {
        const after = Number(e.after ?? e.slide ?? c.slides.length);
        if (!Number.isInteger(after) || after < 0 || after > c.slides.length) return `${n}: can't add after slide ${e.after ?? e.slide}; the deck has ${c.slides.length} (0 puts it first).`;
        if (c.slides.length >= MAX_SLIDES) return `${n}: the deck already has ${MAX_SLIDES} slides, the most there can be.`;
        c.slides.splice(after, 0, e.add);
        continue;
      }
      const k = Number(e.slide);
      if (!Number.isInteger(k) || k < 1 || k > c.slides.length) return `${n}: there's no slide ${e.slide}; the deck has ${c.slides.length} now.`;
      if (e.remove) {
        if (c.slides.length === 1) return `${n}: that's the only slide left.`;
        c.slides.splice(k - 1, 1);
        continue;
      }
      if (e.set && typeof e.set === 'object') {
        const cur = { ...c.slides[k - 1]! } as Record<string, unknown>;
        for (const [key, v] of Object.entries(e.set)) {
          if (v === '' || v === null || (Array.isArray(v) && !v.length)) delete cur[key];
          else cur[key] = v;
        }
        c.slides[k - 1] = cur as SlideSpec;
        continue;
      }
      return `${n}: say what to do with slide ${k}: set (fields to change), remove: true, or add with after.`;
    }
    if (SHEET_EDITS.some((k) => e[k] !== undefined) || (e.sheet !== undefined && e.remove)) {
      const bad = sheetEdit(c, e, n, notes);
      if (bad) return bad;
      continue;
    }
    return `${n} doesn't say what to change: give find/replace, append, slide with set or remove, after with add, or for a sheet cell, add_rows, row, columns, charts, add_sheet or rename.`;
  }
  return null;
}

const editSchema = S.obj({
  find: S.str('Exact text to find; every place it appears is changed'),
  replace: S.str('What the found text becomes (empty deletes it)'),
  append: S.str('Markdown to add at the end of a document'),
  slide: S.num('A slide number (1 is the first) to change with set or drop with remove'),
  set: slideSchema('Fields of that slide to change; the rest stay. An empty value removes that field'),
  remove: S.bool('Drop that slide (or, with sheet, that sheet)'),
  after: S.num('Put the slide in add after this slide (0 puts it first)'),
  add: slideSchema('A new slide'),
  sheet: S.str('Sheet name (the first sheet when left out)'),
  cell: S.str('A cell to set, like B3'),
  value: S.str('The cell’s new content, as in file_create: 42, $1,200, 12%, =SUM(B2:B9)'),
  to: S.str('With cell: fill its formula (or value) through to this cell, as Excel’s fill handle does ("D20")'),
  add_rows: cellsSchema('Rows to add to the end of the table, above its Total row (whose sums then take them in); formulas filled down the table are filled into cells left empty'),
  row: S.num('A row number (1 is the first) to insert rows at or delete from'),
  insert: cellsSchema('With row: rows to put in at that row, pushing it down'),
  delete: S.num('With row: how many rows to delete, starting there'),
  columns: S.arr(columnSchema, 'Column settings to change (format, width, choices, highlight), by column; others stay'),
  charts: S.arr(sheetChartSchema, 'All the sheet’s charts, replacing those it has ([] removes them)'),
  header: S.num('Row number of the sheet’s headings (0 for none)'),
  freeze: S.str('Also keep the columns left of this one in view ("" for none)'),
  add_sheet: { ...sheetSchema, description: 'A new sheet, added after the others' },
  rename: S.str('A new name for the sheet; formulas that read it follow'),
});

const fileEdit: ToolDef = {
  name: 'file_edit',
  group: 'files',
  tier: 1,
  inChat: true,
  description: [
    'Change a file made with file_create: saves the changed copy next to it as “Name (v2).ext” and leaves the original as it was.',
    '`edits` apply in order (slide and row numbers count the file as it is at that edit): {find, replace} changes text anywhere in it; {append} adds Markdown to the end of a document; {slide, set} changes some fields of a slide (its layout, bullets, chart…); {slide, remove: true} drops one; {after, add} inserts a slide. If one can’t be applied, nothing is saved.',
    'Spreadsheets (add sheet to name one other than the first): {cell, value} sets a cell, and with {to} fills it through to another cell as Excel’s fill handle does; {add_rows} adds rows to the end of the table, above its Total row, whose sums then take them in; {row, insert} and {row, delete} put rows in or take them out, and formulas everywhere follow; {columns}, {charts}, {header} and {freeze} change its settings; {add_sheet}, {sheet, rename} and {sheet, remove: true} add, rename and drop sheets. The result says where added rows went.',
    'Or give whole new content (markdown, slides or sheets), a new theme, accent or style, a new title, or another format of the same kind (a document can go from docx to pdf, a CSV become an xlsx workbook).',
    'A CSV or TSV file can be changed here even if Clara didn’t make it. Other files Clara didn’t make (the user’s own Word, PowerPoint or Excel file) can’t: use code_run with python-docx, python-pptx or openpyxl, which keep their formatting.',
  ].join('\n'),
  parameters: S.obj(
    {
      file: S.str('The document id (doc_…) file_create gave, or the file’s path'),
      edits: S.arr(editSchema, 'Changes, applied in order'),
      markdown: S.str('All-new content for a document'),
      slides: S.arr(slideSchema('A slide'), 'All-new slides for a deck'),
      sheets: sheetsSchema,
      ...lookSchema,
      title: S.str('A new file name, without the extension (default: the same name, as a new version)'),
      format: S.enum([...FORMATS], 'Another file type of the same kind (default: the same type)'),
      preview: S.bool('Attach a picture of the pages, slides or sheets (default true for pdf, docx, pptx and xlsx)'),
    },
    ['file'],
  ),
  title: () => 'Changed a file',
  async run(a, ctx) {
    const found = findDoc(String(a.file ?? '').trim(), ctx.profiles);
    if (typeof found === 'string') return fail(found);
    const name = 'table' in found ? path.basename(found.table) : found.name;
    let stored: (Content & { file?: string; folder?: string }) | null;
    try {
      const table = (file: string) => {
        const t = tableContent(file, name);
        if (typeof t === 'string') throw new Error(t);
        return t;
      };
      stored =
        'table' in found
          ? table(found.table)
          : (madeSource<Content>(found) ?? (isTable(found.name) || /^text\/(csv|tab-separated-values)$/.test(found.mime) ? table(found.path) : null) ?? fromText(found));
    } catch (e) {
      return fail(`Couldn't read ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!stored) return fail(NOT_MADE(name, 'table' in found ? found.table : found.id));
    const { file: _file, folder, ...rest } = stored as Content & { file?: string; folder?: string };
    const c = structuredClone(rest) as Content;
    const format = (a.format ? String(a.format) : c.format) as Format;
    if (!FORMATS.includes(format)) return fail(`format must be one of ${FORMATS.join(', ')}.`);
    if (kindOf(format) !== kindOf(c.format)) return fail(`This file is a ${kindOf(c.format)} (${c.format}); file_edit can make it another ${kindOf(c.format)} format, not a ${format}. Make a ${format} with file_create instead.`);
    const notes: string[] = [];
    // The file as Clara saved it is what it's rebuilt from: one the user has changed since (in Excel, Word…) would
    // lose those changes. One that's been moved or deleted can still be made again from what Clara made it from.
    if (stored.file && !('table' in found)) {
      let st: fs.Stats | null = null;
      try {
        st = fs.statSync(stored.file);
      } catch {
        notes.push(`${stored.file} isn't there anymore, so this version was made from what Clara built it from.`);
      }
      if (st?.isFile() && (st.size !== found.size || sha256(fs.readFileSync(stored.file)) !== found.sha256)) return fail(CHANGED(stored.file, isTable(stored.file)));
    }
    c.format = format;
    if (typeof a.markdown === 'string') c.markdown = a.markdown;
    if (Array.isArray(a.slides)) c.slides = a.slides as SlideSpec[];
    if (Array.isArray(a.sheets)) c.sheets = a.sheets as SheetSpec[];
    if (a.theme) c.theme = String(a.theme);
    if (a.accent) c.accent = String(a.accent);
    if (a.style === 'classic' || a.style === 'modern') c.style = a.style;
    if (a.title && String(a.title).trim()) c.title = String(a.title).trim();
    const edits = (Array.isArray(a.edits) ? a.edits : []) as Edit[];
    const changes = edits.length + ['markdown', 'slides', 'sheets', 'theme', 'accent', 'style', 'title', 'format'].filter((k) => a[k] !== undefined).length;
    if (!changes) return fail('Nothing to change: give edits, new content, or a new theme, accent, style, title or format.');
    const bad = applyEdits(c, edits, notes);
    if (bad) return fail(`${bad} Nothing was saved.`);
    const built = await build(c);
    if (typeof built === 'string') return fail(built);
    built.notes.unshift(...notes);
    return save(c, built, ctx, { folder: folder ?? undefined, preview: a.preview !== false, versionOf: name.replace(/\.md$/, `.${stored.format}`) });
  },
};

register(fileCreate);
register(fileEdit);
