import fs from 'node:fs';
import path from 'node:path';
import { register, S, ok, fail, type ToolDef } from '../agent/tools.js';
import { mimeFor, safeFileName, truncate } from '../core/util.js';
import { saveMadeFile } from '../docs/drafts.js';
import type { Part } from '../llm/types.js';
import { MAX_TIMEOUT_S, pythonLibraries, runPython, type PythonFile } from '../sandbox/python.js';
import { docs } from '../store/misc.js';
import { readableFile } from './files.js';

const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const TEXTY = /^(text\/|application\/json)/;

function tooBig(name: string, size: number) {
  if (size > MAX_INPUT_BYTES) throw new Error(`${name} is ${Math.round(size / 1024 / 1024)} MB; files handed in can be up to ${MAX_INPUT_BYTES / 1024 / 1024} MB in all.`);
}

/** A file to hand in: a document id from the library, or a local file Bearo may read. */
function inputFile(ref: string, profiles: string[]): { name: string; data: Buffer } {
  if (/^doc_[\w-]+$/.test(ref)) {
    const d = docs.get(ref);
    if (!d || !profiles.includes(d.profileId)) throw new Error(`No document "${ref}" in this task's profiles.`);
    tooBig(d.name, fs.statSync(d.path).size);
    return { name: d.name, data: fs.readFileSync(d.path) };
  }
  const p = readableFile(ref);
  const st = fs.statSync(p);
  if (!st.isFile()) throw new Error(`${p} is a folder, not a file.`);
  // Checked before reading: a huge file would otherwise be read into memory whole first.
  tooBig(path.basename(p), st.size);
  return { name: path.basename(p), data: fs.readFileSync(p) };
}

const codeRun: ToolDef = {
  name: 'code_run',
  group: 'code',
  tier: 1,
  inChat: true,
  description: [
    'Run Python 3.14 in a locked sandbox: no internet, no access to this computer, no programs. It only sees the files you hand in. Use it for anything that needs real computation instead of guessing: math, budgets and loan math, statistics, cleaning or analyzing spreadsheets/CSVs, charts, converting or merging files, parsing text or HTML.',
    `Libraries: ${pythonLibraries()}.`,
    'Files you hand in are in in/ (by their own names). Save results in out/ — every file there is saved in Documents\\Bearo Drafts\\Code output and you see images. Open matplotlib figures are saved automatically. print() what you need to see; the last expression is returned too.',
  ].join('\n'),
  parameters: S.obj(
    {
      code: S.str('Python code'),
      files: S.arr({ type: 'string' }, 'Files to hand in: document ids (doc_…) from documents_list, or paths of local files'),
      timeout_seconds: S.num(`Time limit (default 60, up to ${MAX_TIMEOUT_S})`),
    },
    ['code'],
  ),
  title: () => 'Ran Python',
  async run(a, ctx) {
    const code = String(a.code ?? '');
    if (!code.trim()) return fail('No code given.');
    const inputs: PythonFile[] = [];
    const used = new Set<string>();
    let total = 0;
    for (const ref of (Array.isArray(a.files) ? a.files : []).map(String)) {
      const f = inputFile(ref, ctx.profiles);
      total += f.data.length;
      if (total > MAX_INPUT_BYTES) return fail(`Files handed in add up to over ${MAX_INPUT_BYTES / 1024 / 1024} MB.`);
      // Two files with one name: the second becomes "name (2).ext".
      const ext = path.extname(f.name);
      const base = safeFileName(path.basename(f.name, ext), 100, 'file');
      let name = `${base}${ext}`;
      for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
      used.add(name.toLowerCase());
      inputs.push({ name, data: f.data });
    }
    const r = await runPython(code, inputs, {
      timeoutMs: (Number(a.timeout_seconds) || 60) * 1000,
      signal: ctx.signal,
      onProgress: (m) => ctx.progress(m),
    });

    const saved: string[] = [];
    const images: Part[] = [];
    for (const f of r.files) {
      const ext = path.extname(f.name).slice(1).toLowerCase() || 'bin';
      const mime = mimeFor(f.name);
      const title = path.basename(f.name.replace(/\//g, ' - '), path.extname(f.name));
      const text = TEXTY.test(mime) && f.data.length < 2_000_000 ? f.data.toString('utf8') : '';
      const { file } = saveMadeFile({ profileId: ctx.profile, title, ext, mime, data: f.data, text, folder: 'Code output', note: 'output of code_run' });
      saved.push(file);
      // Let the agent look at its charts (a few, and not huge ones).
      if (/^image\/(png|jpeg|gif|webp)$/.test(mime) && images.length < 3 && f.data.length < 3_000_000) {
        images.push({ type: 'image', mime, data: f.data.toString('base64') });
      }
    }
    const lines = [
      r.error ? `Error:\n${r.error}` : `Finished in ${(r.ms / 1000).toFixed(1)} s.`,
      r.stdout.trim() ? `--- output ---\n${truncate(r.stdout.trim(), 20_000)}` : '',
      r.result ? `--- last value ---\n${truncate(r.result, 4000)}` : '',
      r.stderr.trim() ? `--- warnings ---\n${truncate(r.stderr.trim(), 3000)}` : '',
      saved.length ? `--- saved ---\n${saved.join('\n')}` : '',
    ].filter(Boolean);
    const text = lines.join('\n');
    const summary = r.error ? (r.timedOut ? 'Timed out' : 'Python error') : saved.length ? `${saved.length} file${saved.length === 1 ? '' : 's'} saved` : 'Done';
    if (!images.length) return { content: text, summary, isError: !!r.error, data: { files: saved } };
    return { content: [{ type: 'text', text }, ...images], summary, isError: !!r.error, data: { files: saved } };
  },
};

register(codeRun);
