/**
 * A picture of a file Bearo made, for the model to look at before telling the user it's done: its pages (or slides)
 * side by side in one image. PDFs are drawn with pdf.js in the headless browser; Word, PowerPoint and Excel files are
 * first turned into a PDF by LibreOffice when it's installed (without it they get no preview). A workbook is shown
 * as it would print: each sheet fitted to the page width.
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { config } from '../core/config.js';
import { logger } from '../core/log.js';
import { officeToPdf } from './office.js';

export { findSoffice, officeToPdf } from './office.js';

const log = logger('preview');
const require = createRequire(import.meta.url);

/** The number of pages in a PDF, counted from its page objects (no parsing library needed). */
export function pdfPageCount(pdf: Buffer): number {
  const m = pdf.toString('latin1').match(/\/Type\s*\/Page(?![a-zA-Z])/g);
  return m ? m.length : 0;
}

/**
 * The first `max` pages of a PDF drawn side by side (`cols` to a row, each `cell` pixels wide) as one PNG.
 * Null when the browser can't draw it.
 */
export async function pdfSheet(pdf: Buffer, opts: { max?: number; cols?: number; cell?: number } = {}): Promise<{ png: Buffer; pages: number; shown: number } | null> {
  const max = opts.max ?? 12;
  const cols = opts.cols ?? 3;
  const cell = opts.cell ?? 420;
  const dist = path.dirname(require.resolve('unpdf'));
  const b = await chromium.launch({ headless: true, channel: config.browser.executablePath ? undefined : config.browser.channel, executablePath: config.browser.executablePath });
  try {
    const page = await b.newPage({ viewport: { width: cols * (cell + 10) + 10, height: 800 } });
    await page.route('http://preview.bearo/**', (r) => {
      const p = decodeURIComponent(new URL(r.request().url()).pathname);
      if (p === '/') {
        return r.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><script type="importmap">{"imports":{"unpdf/pdfjs":"/pdfjs.mjs"}}</script><body style="margin:0;background:#9ca3af"><div id="g" style="display:grid;grid-template-columns:repeat(${cols},${cell}px);gap:10px;padding:10px;width:max-content"></div></body>`,
        });
      }
      if (p === '/file.pdf') return r.fulfill({ contentType: 'application/pdf', body: pdf });
      const f = path.join(dist, path.basename(p));
      return /\.mjs$/.test(f) && fs.existsSync(f) ? r.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(f) }) : r.fulfill({ status: 404, body: '' });
    });
    await page.goto('http://preview.bearo/');
    const pages = await page.evaluate(
      async ({ max, cell, cols }) => {
        const { getDocumentProxy } = await import('/index.mjs' as string);
        const data = new Uint8Array(await (await fetch('/file.pdf')).arrayBuffer());
        const doc = await getDocumentProxy(data);
        const grid = document.getElementById('g')!;
        grid.style.gridTemplateColumns = `repeat(${Math.max(1, Math.min(cols, max, doc.numPages))},${cell}px)`;
        for (let i = 1; i <= Math.min(max, doc.numPages); i++) {
          const pg = await doc.getPage(i);
          const vp = pg.getViewport({ scale: cell / pg.getViewport({ scale: 1 }).width });
          const c = document.createElement('canvas');
          c.width = Math.round(vp.width);
          c.height = Math.round(vp.height);
          c.style.cssText = 'display:block;background:#fff';
          grid.appendChild(c);
          await pg.render({ canvasContext: c.getContext('2d')!, viewport: vp }).promise;
        }
        return doc.numPages as number;
      },
      { max, cell, cols },
    );
    const png = await page.locator('#g').screenshot();
    return { png, pages, shown: Math.min(max, pages) };
  } catch (e) {
    log.warn(`couldn't draw a preview: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    await b.close().catch(() => undefined);
  }
}

/** Formats filePreview can draw. */
export const PREVIEWABLE = new Set(['pdf', 'docx', 'pptx', 'xlsx']);

/**
 * A preview of a made file (pdf, docx, pptx or xlsx), or null when there's no way to draw one here. `data` stands in
 * for the file's bytes (a shortened copy of a big workbook, say).
 */
export async function filePreview(file: string, format: string, data?: Buffer): Promise<{ png: Buffer; pages: number; shown: number } | null> {
  try {
    if (!PREVIEWABLE.has(format)) return null;
    const pdf = format === 'pdf' ? (data ?? fs.readFileSync(file)) : await officeToPdf(data ? { data, ext: format } : file);
    if (!pdf) return null;
    const layout = format === 'pptx' ? { max: 12, cols: 3, cell: 420 } : format === 'xlsx' ? { max: 4, cols: 2, cell: 620 } : { max: 8, cols: 4, cell: 320 };
    return await pdfSheet(pdf, layout);
  } catch (e) {
    log.warn(`no preview for ${path.basename(file)}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}
