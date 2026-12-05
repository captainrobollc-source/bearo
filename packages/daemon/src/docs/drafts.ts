import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { config, paths } from '../core/config.js';
import { logger } from '../core/log.js';
import { safeFileName, sha256, truncate, uid } from '../core/util.js';
import { indexOwner } from '../store/memory.js';
import { docs, type DocFull } from '../store/misc.js';
import { mdToDocx, mdToHtml, mdToText } from './markdown.js';

const log = logger('drafts');

let docsDirCache: string | null = null;

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The user's real Documents folder (follows OneDrive / moved-folder setups on Windows). Asked of Windows itself
 * through PowerShell with UTF-8 output, so non-ASCII user names come through intact.
 */
export function documentsDir(): string {
  if (docsDirCache) return docsDirCache;
  let dir = path.join(os.homedir(), 'Documents');
  if (process.platform === 'win32') {
    const system = path.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    try {
      const out = execFileSync(
        fs.existsSync(system) ? system : 'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; [Environment]::GetFolderPath('MyDocuments')",
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const found = out.replace(/^\uFEFF/, '').trim();
      if (found && path.isAbsolute(found) && isDir(found)) dir = found;
      else if (found) log.warn(`Documents folder "${found}" not found; using ${dir}`);
    } catch (e) {
      log.warn(`couldn't ask Windows for the Documents folder; using ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  docsDirCache = dir;
  return dir;
}

export const draftsRoot = () => (process.env.DOT_DRAFTS_DIR ? path.resolve(process.env.DOT_DRAFTS_DIR) : path.join(documentsDir(), 'Bearo Drafts'));

/**
 * Write `data` as "Essay.docx", or "Essay (v2).docx", "(v3)"… when taken. Never overwrites: the file is created
 * exclusively, so a draft saved at the same moment by another task just takes the next name.
 */
function writeNew(dir: string, base: string, ext: string, data: Buffer): string {
  for (let v = 1; v < 10_000; v++) {
    const file = path.join(dir, v === 1 ? `${base}${ext}` : `${base} (v${v})${ext}`);
    try {
      fs.writeFileSync(file, data, { flag: 'wx' });
      return file;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  throw new Error(`Too many versions of “${base}${ext}” in ${dir} — move some out and save again.`);
}

export interface SavedDraft {
  doc: DocFull;
  file: string;
}

/**
 * Save a draft for the user to review: a Word file in Documents\Bearo Drafts\<folder>\ (a new file every time),
 * plus the Markdown source in Bearo's document library (which is what gets submitted later).
 */
export async function saveDraft(opts: { profileId: string; title: string; markdown: string; folder?: string | null; note?: string | null }): Promise<SavedDraft> {
  const title = opts.title.trim() || 'Draft';
  const root = draftsRoot();
  // A blank folder (or one that sanitizes to nothing, like "..") means the top of Bearo Drafts.
  const sub = opts.folder?.trim() ? safeFileName(opts.folder.trim(), 80, '') : '';
  const dir = path.resolve(root, sub);
  const rel = path.relative(root, dir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`Draft folder “${opts.folder}” would be outside ${root}.`);
  fs.mkdirSync(dir, { recursive: true });
  const file = writeNew(dir, safeFileName(title, 100, 'Draft'), '.docx', await mdToDocx(opts.markdown, title));

  const id = uid('doc');
  const libDir = path.join(paths.files, opts.profileId);
  fs.mkdirSync(libDir, { recursive: true });
  const libPath = path.join(libDir, `${id}__${safeFileName(path.basename(file, '.docx'))}.md`);
  fs.writeFileSync(libPath, opts.markdown);
  const words = mdToText(opts.markdown).split(/\s+/).filter(Boolean).length;
  const doc = docs.insert({
    id,
    profileId: opts.profileId,
    name: `${path.basename(file, '.docx')}.md`,
    mime: 'text/markdown',
    size: Buffer.byteLength(opts.markdown),
    sha256: sha256(opts.markdown),
    path: libPath,
    source: 'draft',
    status: 'ready',
    title,
    docType: 'draft',
    summary: truncate(`Draft by Bearo (${words} words)${opts.note ? ` — ${opts.note}` : ''}. Word copy: ${file}`, 500),
    facts: [
      { label: 'Word file', value: file },
      { label: 'Words', value: String(words) },
    ],
    dates: [],
    text: opts.markdown,
    error: null,
  });
  indexOwner('document', doc.id, opts.profileId, `${title}\n${opts.markdown}`);
  log.info(`saved draft ${file}`);
  return { doc, file };
}

/** Render Markdown to a PDF with a headless browser. */
export async function mdToPdf(markdown: string, title: string): Promise<Buffer> {
  const b = await chromium.launch({
    headless: true,
    channel: config.browser.executablePath ? undefined : config.browser.channel,
    executablePath: config.browser.executablePath,
  });
  try {
    const page = await b.newPage();
    await page.setContent(mdToHtml(markdown, title), { waitUntil: 'load' });
    return await page.pdf({ format: 'Letter', margin: { top: '1in', bottom: '1in', left: '1in', right: '1in' }, printBackground: true });
  } finally {
    await b.close().catch(() => undefined);
  }
}

/** The file format to hand in, given what the assignment accepts. */
export function submissionFormat(allowed: string[] | undefined, want?: string): 'docx' | 'pdf' | 'txt' | 'md' | 'html' {
  const al = (allowed ?? []).map((s) => s.toLowerCase().replace(/^\./, ''));
  const ok = (f: string) => !al.length || al.includes(f);
  if (want && ['docx', 'pdf', 'txt', 'md', 'html'].includes(want) && ok(want)) return want as 'docx';
  if (ok('docx')) return 'docx';
  if (ok('pdf')) return 'pdf';
  for (const f of ['txt', 'md', 'html'] as const) if (al.includes(f)) return f;
  throw new Error(`This assignment only accepts ${al.map((f) => `.${f}`).join(', ')} files, and Bearo can make .docx, .pdf, .txt, .md or .html. Export the draft yourself in the right format.`);
}

export async function renderDraft(markdown: string, title: string, format: 'docx' | 'pdf' | 'txt' | 'md' | 'html'): Promise<{ name: string; mime: string; data: Buffer }> {
  const base = safeFileName(title, 100, 'submission');
  switch (format) {
    case 'docx':
      return { name: `${base}.docx`, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: await mdToDocx(markdown, title) };
    case 'pdf':
      return { name: `${base}.pdf`, mime: 'application/pdf', data: await mdToPdf(markdown, title) };
    case 'html':
      return { name: `${base}.html`, mime: 'text/html', data: Buffer.from(mdToHtml(markdown, title)) };
    case 'md':
      return { name: `${base}.md`, mime: 'text/markdown', data: Buffer.from(markdown) };
    case 'txt':
      return { name: `${base}.txt`, mime: 'text/plain', data: Buffer.from(mdToText(markdown)) };
  }
}
