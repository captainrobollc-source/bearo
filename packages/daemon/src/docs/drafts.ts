import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { config, paths } from '../core/config.js';
import { db, kvGet, kvSet } from '../core/db.js';
import { logger } from '../core/log.js';
import { errMsg, safeFileName, sha256, truncate, uid } from '../core/util.js';
import { indexOwner } from '../store/memory.js';
import { docs, type DocFull } from '../store/misc.js';
import { mdToDocx, mdToHtml, mdToText, type RenderOpts } from './markdown.js';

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
  if (process.env.DOT_DOCUMENTS_DIR) return path.resolve(process.env.DOT_DOCUMENTS_DIR);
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

/**
 * Clara's folder of this kind in Documents ("Clara Drafts", "Clara Plugins"). Clara used to be called Bearo: until
 * moveOldFolders has renamed the old "Bearo …" folder (a file in it was open), that one is used.
 */
export function namedFolder(kind: 'Drafts' | 'Plugins'): string {
  const now = path.join(documentsDir(), `Clara ${kind}`);
  const old = path.join(documentsDir(), `Bearo ${kind}`);
  return !fs.existsSync(now) && fs.existsSync(old) ? old : now;
}

/** At startup: Documents\Bearo Drafts and Bearo Plugins become Clara Drafts and Clara Plugins, and saved paths follow. */
export function moveOldFolders(): void {
  for (const [kind, override] of [
    ['Drafts', process.env.DOT_DRAFTS_DIR],
    ['Plugins', process.env.DOT_PLUGINS_DIR],
  ] as const) {
    if (override) continue;
    const from = `Bearo ${kind}`;
    const to = `Clara ${kind}`;
    const old = path.join(documentsDir(), from);
    const now = path.join(documentsDir(), to);
    if (fs.existsSync(old) && !fs.existsSync(now)) {
      try {
        fs.renameSync(old, now);
        log.info(`renamed ${old} to ${to}`);
        kvSet(pathsFixedKey(kind), null);
      } catch (e) {
        log.warn(`couldn't rename ${old} to ${to} (a file in it may be open); using it as it is for now`, errMsg(e));
        continue;
      }
    }
    // Once only the new folder is there, saved paths point at it: once, and again after a later rename (files made
    // while the old folder was still in use kept its name). A version that only fixed some places didn't set this.
    if (!fs.existsSync(old) && fs.existsSync(now) && !kvGet<boolean>(pathsFixedKey(kind), false)) {
      fixSavedPaths(from, to);
      kvSet(pathsFixedKey(kind), true);
    }
  }
}

const pathsFixedKey = (kind: string) => `renamed.paths.${kind.toLowerCase()}`;

function fixSavedPaths(from: string, to: string): void {
  let n = 0;
  try {
    for (const [table, col] of [
      ['tasks', 'state'],
      ['messages', 'text'],
      ['documents', 'facts'],
      ['documents', 'summary'],
    ] as const) {
      n += db.prepare(`UPDATE ${table} SET ${col} = replace(${col}, ?, ?) WHERE instr(${col}, ?) > 0`).run(from, to, from).changes;
    }
  } catch (e) {
    log.warn(`couldn't update saved paths to ${to}`, errMsg(e));
  }
  // What a made file was built from, and where it was saved (<library>/<profile>/<id>.source.json).
  try {
    for (const profile of fs.existsSync(paths.files) ? fs.readdirSync(paths.files) : []) {
      const dir = path.join(paths.files, profile);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.source.json')) continue;
        const p = path.join(dir, f);
        const raw = fs.readFileSync(p, 'utf8');
        if (!raw.includes(from)) continue;
        fs.writeFileSync(p, raw.split(from).join(to));
        n++;
      }
    }
  } catch (e) {
    log.warn(`couldn't update made files' sources to ${to}`, errMsg(e));
  }
  if (n) log.info(`pointed ${n} saved path(s) at ${to}`);
}

export const draftsRoot = () => (process.env.DOT_DRAFTS_DIR ? path.resolve(process.env.DOT_DRAFTS_DIR) : namedFolder('Drafts'));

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

/** A sub-folder of Clara Drafts (blank for the top), refusing anything that would land outside it. */
function draftsFolder(folder?: string | null): string {
  const root = draftsRoot();
  // A blank folder (or one that sanitizes to nothing, like "..") means the top of Clara Drafts.
  const sub = folder?.trim() ? safeFileName(folder.trim(), 80, '') : '';
  const dir = path.resolve(root, sub);
  const rel = path.relative(root, dir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`Draft folder “${folder}” would be outside ${root}.`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Extensions Windows runs, installs, mounts or opens as a shortcut when double-clicked. With them: management
 * consoles (msc) and troubleshooter packs (diagcab), which run what's inside; Remote Desktop files (rdp), which connect
 * and share drives; update packages (msu); Python scripts, which run when Python is installed; Access databases,
 * which run their macros.
 */
const RISKY_EXT =
  /^(exe|com|bat|cmd|ps1|psm1|psd1|ps1xml|vbs|vbe|js|jse|wsf|wsh|wsc|msi|msp|mst|msu|scr|lnk|hta|reg|dll|cpl|ocx|sys|jar|pif|scf|inf|url|application|gadget|sh|appx|msix|msixbundle|appinstaller|chm|iso|img|vhd|vhdx|library|settingcontent|xll|xlam|ppam|docm|xlsm|pptm|dotm|xltm|potm|website|msc|diagcab|rdp|py|pyw|pyz|pyzw|mde|accde|ade|adp)$/;

/**
 * Save a file Clara made (a spreadsheet, a deck, a chart) in Documents\Clara Drafts\<folder>\ under a new name, and
 * list it in the document library with its text so it can be found and read later.
 */
export function saveMadeFile(opts: {
  profileId: string;
  title: string;
  ext: string;
  mime: string;
  data: Buffer;
  /** What the file says, for search and for reading it back. */
  text: string;
  folder?: string | null;
  note?: string | null;
  /** What the file was built from (file_create's content and look), kept so file_edit can rebuild it with changes. */
  source?: unknown;
}): SavedDraft {
  const title = opts.title.trim() || 'File';
  // A plain extension only, and never one Windows would run or mount on a double-click: those are kept as text.
  let bare = opts.ext.replace(/^\./, '').toLowerCase();
  if (!/^[a-z0-9]{1,10}$/.test(bare)) bare = 'bin';
  const risky = RISKY_EXT.test(bare);
  if (risky) bare = `${bare}.txt`;
  const ext = `.${bare}`;
  const mime = risky ? 'text/plain' : opts.mime;
  const file = writeNew(draftsFolder(opts.folder), safeFileName(title, 100, 'File'), ext, opts.data);
  const id = uid('doc');
  const libDir = path.join(paths.files, opts.profileId);
  fs.mkdirSync(libDir, { recursive: true });
  // The library keeps its own copy: deleting it there must never delete the user's file.
  const libPath = path.join(libDir, `${id}__${safeFileName(path.basename(file))}`);
  fs.writeFileSync(libPath, opts.data);
  if (opts.source !== undefined) fs.writeFileSync(sourcePath(libDir, id), JSON.stringify({ ...(opts.source as object), file, folder: path.relative(draftsRoot(), path.dirname(file)) }));
  const doc = docs.insert({
    id,
    profileId: opts.profileId,
    name: path.basename(file),
    mime,
    size: opts.data.length,
    sha256: sha256(opts.data),
    path: libPath,
    source: 'draft',
    status: 'ready',
    title,
    docType: 'draft',
    summary: truncate(`Made by Clara${opts.note ? ` — ${opts.note}` : ''}. Saved as ${file}`, 500),
    facts: [{ label: 'File', value: file }],
    dates: [],
    text: truncate(opts.text, 200_000),
    error: null,
  });
  indexOwner('document', doc.id, opts.profileId, `${title}\n${truncate(opts.text, 50_000)}`);
  log.info(`saved ${file}`);
  return { doc, file };
}

const sourcePath = (libDir: string, id: string) => path.join(libDir, `${id}.source.json`);

/** What a file Clara made was built from (with `file`, where it was saved, and `folder`, its Clara Drafts sub-folder). */
export function madeSource<T = Record<string, unknown>>(doc: DocFull): (T & { file: string; folder: string }) | null {
  try {
    return JSON.parse(fs.readFileSync(sourcePath(path.dirname(doc.path), doc.id), 'utf8'));
  } catch {
    return null;
  }
}

/** The Clara Drafts sub-folder a saved file is in ('' for the top), or null when it's outside Clara Drafts. */
export function draftsSubfolder(file: string): string | null {
  const rel = path.relative(draftsRoot(), path.dirname(file));
  return rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
}

/**
 * Save a draft for the user to review: a Word file in Documents\Clara Drafts\<folder>\ (a new file every time),
 * plus the Markdown source in Clara's document library (which is what gets submitted later).
 */
export async function saveDraft(opts: { profileId: string; title: string; markdown: string; folder?: string | null; note?: string | null }): Promise<SavedDraft> {
  const title = opts.title.trim() || 'Draft';
  const file = writeNew(draftsFolder(opts.folder), safeFileName(title, 100, 'Draft'), '.docx', await mdToDocx(opts.markdown, title));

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
    summary: truncate(`Draft by Clara (${words} words)${opts.note ? ` — ${opts.note}` : ''}. Word copy: ${file}`, 500),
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

/** Render Markdown to a PDF with a headless browser. The modern style gets page numbers at the foot of each page. */
export async function mdToPdf(markdown: string, title: string, opts: RenderOpts = {}): Promise<Buffer> {
  const b = await chromium.launch({
    headless: true,
    channel: config.browser.executablePath ? undefined : config.browser.channel,
    executablePath: config.browser.executablePath,
  });
  try {
    const page = await b.newPage();
    await page.setContent(mdToHtml(markdown, title, opts), { waitUntil: 'load' });
    if (opts.style !== 'modern') return await page.pdf({ format: 'Letter', margin: { top: '1in', bottom: '1in', left: '1in', right: '1in' }, printBackground: true });
    return await page.pdf({
      format: 'Letter',
      margin: { top: '0.8in', bottom: '0.9in', left: '0.85in', right: '0.85in' },
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: '<div></div>',
      footerTemplate: '<div style="width:100%;text-align:center;font-size:8pt;color:#9ca3af;font-family:Segoe UI,Arial,sans-serif"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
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
  throw new Error(`This assignment only accepts ${al.map((f) => `.${f}`).join(', ')} files, and Clara can make .docx, .pdf, .txt, .md or .html. Export the draft yourself in the right format.`);
}

export async function renderDraft(markdown: string, title: string, format: 'docx' | 'pdf' | 'txt' | 'md' | 'html', opts: RenderOpts = {}): Promise<{ name: string; mime: string; data: Buffer }> {
  const base = safeFileName(title, 100, 'submission');
  switch (format) {
    case 'docx':
      return { name: `${base}.docx`, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: await mdToDocx(markdown, title, opts) };
    case 'pdf':
      return { name: `${base}.pdf`, mime: 'application/pdf', data: await mdToPdf(markdown, title, opts) };
    case 'html':
      return { name: `${base}.html`, mime: 'text/html', data: Buffer.from(mdToHtml(markdown, title, opts)) };
    case 'md':
      return { name: `${base}.md`, mime: 'text/markdown', data: Buffer.from(markdown) };
    case 'txt':
      return { name: `${base}.txt`, mime: 'text/plain', data: Buffer.from(mdToText(markdown)) };
  }
}
