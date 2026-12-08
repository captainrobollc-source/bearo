/**
 * LibreOffice, when it's installed: it turns Office files into PDFs (for previews) and old or other spreadsheet
 * formats (.xls, .ods) into .xlsx, which Clara reads itself. Without it these simply aren't available.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { paths } from '../core/config.js';

let sofficeCache: string | null | undefined;

/** LibreOffice's converter, if it's installed in the usual place. */
export function findSoffice(): string | null {
  if (sofficeCache !== undefined) return sofficeCache;
  const candidates =
    process.platform === 'win32'
      ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files']
          .filter((p): p is string => !!p)
          .map((p) => path.join(p, 'LibreOffice', 'program', 'soffice.exe'))
      : process.platform === 'darwin'
        ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice']
        : ['/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/local/bin/soffice', '/snap/bin/libreoffice'];
  sofficeCache = candidates.find((p) => fs.existsSync(p)) ?? null;
  return sofficeCache;
}

let queue: Promise<unknown> = Promise.resolve();

/** What LibreOffice is told to write for each target. */
const FILTERS = { pdf: 'pdf', xlsx: 'xlsx:Calc MS Excel 2007 XML' } as const;

/**
 * A file (a path, or bytes and their extension) converted by LibreOffice, or null when it isn't installed or the
 * conversion fails. One conversion at a time, with Clara's own LibreOffice profile, so a LibreOffice the user has
 * open is neither used nor disturbed.
 */
export async function officeConvert(input: string | { data: Buffer; ext: string }, to: keyof typeof FILTERS): Promise<Buffer | null> {
  const soffice = findSoffice();
  if (!soffice) return null;
  const run = async (): Promise<Buffer | null> => {
    const dir = fs.mkdtempSync(path.join(paths.tmp, 'office-'));
    try {
      const ext = typeof input === 'string' ? path.extname(input).toLowerCase() : `.${input.ext.replace(/^\./, '').toLowerCase()}`;
      const src = path.join(dir, `file${ext}`);
      if (typeof input === 'string') fs.copyFileSync(input, src);
      else fs.writeFileSync(src, input.data);
      const outDir = path.join(dir, 'out');
      fs.mkdirSync(outDir);
      const profile = pathToFileURL(path.join(paths.data, 'libreoffice-profile')).href;
      await new Promise<void>((resolve, reject) =>
        execFile(soffice, [`-env:UserInstallation=${profile}`, '--headless', '--norestore', '--nolockcheck', '--convert-to', FILTERS[to], '--outdir', outDir, src], { timeout: 120_000, windowsHide: true }, (e) =>
          e ? reject(e) : resolve(),
        ),
      );
      const out = path.join(outDir, `file.${to}`);
      return fs.existsSync(out) ? fs.readFileSync(out) : null;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p.catch(() => null);
}

/** An Office file as a PDF. */
export const officeToPdf = (file: string | { data: Buffer; ext: string }) => officeConvert(file, 'pdf');
