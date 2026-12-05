import fs from 'node:fs';
import path from 'node:path';
import { register, S, ok, fail, type ToolDef } from '../agent/tools.js';
import { draftsRoot, renderDraft, saveMadeFile } from '../docs/drafts.js';
import { buildCsv, buildPptx, buildXlsx, MAX_ROWS, MAX_SLIDES, sheetsText, slidesText, type SheetSpec, type SlideSpec } from '../docs/make.js';
import { mdToText } from '../docs/markdown.js';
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

/** A file Bearo may read for a slide image: inside the allowed folders, or something it saved in Bearo Drafts. */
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

const cellsSchema = S.arr(S.arr({ type: 'string' }, 'Cells in this row'), 'Rows, the first being the header row');

const fileCreate: ToolDef = {
  name: 'file_create',
  group: 'files',
  tier: 1,
  inChat: true,
  description: [
    'Make a real file and save it in Documents\\Bearo Drafts (a new file every time, never overwriting). Use it for resumes, letters, reports, budgets, trackers, schedules and slide decks.',
    'docx, pdf, md, txt, html: write the content as `markdown` (headings, lists, bold/italic, links, tables).',
    'xlsx: one or more `sheets`; csv: the first sheet. Cells are text: 42, 3.5, $1,234.50, 12%, 2026-12-05 and TRUE/FALSE become real numbers, money, percentages, dates and booleans; "=SUM(B2:B9)" is a formula; a leading \' keeps text exactly as typed (e.g. \'00123).',
    'pptx: `slides` in order. A slide with only a title (and optional text) is a title slide; otherwise bullets (indent a sub-point with two spaces) or a paragraph, an optional image (a chart from code_run, say) and speaker notes.',
  ].join('\n'),
  parameters: S.obj(
    {
      title: S.str('File name, without the extension'),
      format: S.enum([...FORMATS], 'File type'),
      markdown: S.str('Content for docx, pdf, md, txt or html, in Markdown'),
      sheets: S.arr(
        S.obj({ name: S.str('Sheet name'), rows: cellsSchema, widths: S.arr({ type: 'number' }, 'Column widths in characters (optional)') }, ['rows']),
        'For xlsx (one or more sheets) or csv (the first sheet)',
      ),
      slides: S.arr(
        S.obj({
          title: S.str('Slide title'),
          bullets: S.arr({ type: 'string' }, 'Bullet points'),
          text: S.str('A paragraph instead of bullets, or the subtitle of a title slide'),
          notes: S.str('Speaker notes'),
          image: S.str('Path of an image (PNG, JPEG or GIF) to show'),
        }),
        'For pptx',
      ),
      folder: S.str('Sub-folder of Bearo Drafts to save in (optional)'),
    },
    ['title', 'format'],
  ),
  title: (a) => `Made ${String(a.title ?? 'a file')}.${a.format ?? ''}`,
  async run(a, ctx) {
    const format = a.format as Format;
    if (!FORMATS.includes(format)) return fail(`format must be one of ${FORMATS.join(', ')}.`);
    const title = String(a.title ?? '').trim() || 'File';
    let data: Buffer;
    let text: string;
    if ((FROM_MARKDOWN as readonly string[]).includes(format)) {
      const md = String(a.markdown ?? '');
      if (!md.trim()) return fail(`A ${format} file needs its content in "markdown".`);
      data = (await renderDraft(md, title, format as (typeof FROM_MARKDOWN)[number])).data;
      text = mdToText(md);
    } else if (format === 'xlsx' || format === 'csv') {
      const sheets = (Array.isArray(a.sheets) ? a.sheets : []) as SheetSpec[];
      const rows = sheets.reduce((n, s) => n + (Array.isArray(s?.rows) ? s.rows.length : 0), 0);
      if (!rows) return fail(`A ${format} file needs "sheets" with at least one row.`);
      if (rows > MAX_ROWS) return fail(`That's ${rows} rows; the most in one file is ${MAX_ROWS}. For more, build it with code_run.`);
      const clean = sheets
        .filter((s) => Array.isArray(s?.rows))
        .map((s) => ({ name: s.name, widths: s.widths, rows: s.rows.map((r) => (Array.isArray(r) ? r.map((c) => (c === null || c === undefined ? '' : String(c))) : [String(r)])) }));
      data = format === 'xlsx' ? await buildXlsx(clean) : buildCsv(clean[0]!);
      text = sheetsText(format === 'xlsx' ? clean : clean.slice(0, 1));
    } else {
      const slides = (Array.isArray(a.slides) ? a.slides : []) as SlideSpec[];
      if (!slides.length) return fail('A pptx file needs "slides".');
      if (slides.length > MAX_SLIDES) return fail(`That's ${slides.length} slides; the most in one deck is ${MAX_SLIDES}.`);
      const checked = slides.map((s) => ({ ...s, image: s.image ? readableFile(String(s.image)) : undefined }));
      data = await buildPptx(title, checked);
      text = slidesText(slides);
    }
    const { file, doc } = saveMadeFile({ profileId: ctx.profile, title, ext: format, mime: MIME[format], data, text, folder: a.folder });
    return ok(`Saved ${file} (${Math.max(1, Math.round(data.length / 1024))} KB). It's also in Documents as “${doc.name}”.`, path.basename(file), { file, documentId: doc.id });
  },
};

register(fileCreate);
