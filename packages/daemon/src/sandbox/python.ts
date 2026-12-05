/**
 * The safe code runner: Python (Pyodide) inside Deno with no permissions but reading Python itself. It can't use the
 * internet, read or write this computer's files, read environment variables, start programs or load native code;
 * Deno refuses all of that even if the Python code reaches into JavaScript. Files go in and out as data.
 *
 * Libraries are downloaded once by Bearo itself (never by the sandbox) and checked against the hashes Pyodide and
 * PyPI publish before they're kept.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, paths } from '../core/config.js';
import { logger } from '../core/log.js';
import { errMsg } from '../core/util.js';

const log = logger('sandbox');
const require = createRequire(import.meta.url);

/** Compiled libraries from Pyodide's own build, with everything they need. */
const PRELOAD = [
  'numpy',
  'pandas',
  'matplotlib',
  'scipy',
  'pillow',
  'sympy',
  'lxml',
  'beautifulsoup4',
  'regex',
  'pyyaml',
  'xlrd',
  'scikit-learn',
  'statsmodels',
  'networkx',
  'typing-extensions',
  'fonttools',
];

/** Pure-Python libraries from PyPI, pinned to a version and its published SHA-256. */
const EXTRAS: Array<{ file: string; url: string; sha256: string; imports: string[]; needs: string[] }> = [
  {
    file: 'openpyxl-3.1.5-py2.py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/c0/da/977ded879c29cbd04de313843e76868e6e13408a94ed6b987245dc7c8506/openpyxl-3.1.5-py2.py3-none-any.whl',
    sha256: '5282c12b107bffeef825f4617dc029afaf41d0ea60823bbb665ef3079dc79de2',
    imports: ['openpyxl'],
    needs: [],
  },
  {
    file: 'et_xmlfile-2.0.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/c1/8b/5fe2cc11fee489817272089c4203e679c63b570a5aaeb18d852ae3cbba6a/et_xmlfile-2.0.0-py3-none-any.whl',
    sha256: '7a91720bc756843502c3b7504c77b8fe44217c85c537d85037f0f536151b2caa',
    imports: ['et_xmlfile'],
    needs: [],
  },
  {
    file: 'xlsxwriter-3.3.5-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/a8/30/c896baec721610b0c594ff3660387c21227c8fa0ed05610cae036c90447e/xlsxwriter-3.3.5-py3-none-any.whl',
    sha256: '655bd84020f3edbff5b5b6bd188d0b9865064c999aafccdae63e44d3f9dadf7e',
    imports: ['xlsxwriter'],
    needs: [],
  },
  {
    file: 'python_docx-1.2.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/d0/00/1e03a4989fa5795da308cd774f05b704ace555a70f9bf9d3be057b680bcf/python_docx-1.2.0-py3-none-any.whl',
    sha256: '3fd478f3250fbbbfd3b94fe1e985955737c145627498896a8a6bf81f4baf66c7',
    imports: ['docx'],
    needs: ['lxml', 'typing-extensions'],
  },
  {
    file: 'python_pptx-1.0.2-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/d9/4f/00be2196329ebbff56ce564aa94efb0fbc828d00de250b1980de1a34ab49/python_pptx-1.0.2-py3-none-any.whl',
    sha256: '160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba',
    imports: ['pptx'],
    needs: ['lxml', 'pillow', 'typing-extensions'],
  },
  {
    file: 'tabulate-0.10.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/99/55/db07de81b5c630da5cbf5c7df646580ca26dfaefa593667fc6f2fe016d2e/tabulate-0.10.0-py3-none-any.whl',
    sha256: 'f0b0622e567335c8fabaaa659f1b33bcb6ddfe2e496071b743aa113f8774f2d3',
    imports: ['tabulate'],
    needs: [],
  },
  {
    file: 'pypdf-7.2.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/9d/b5/36b52010264f40f35fcd469f62586c0d88753c16682f2e156c42347f884b/pypdf-7.2.0-py3-none-any.whl',
    sha256: '5edb9b033dd55cecead9303370e6854c1a3b979669bde1c46024cde0228405b1',
    imports: ['pypdf'],
    needs: [],
  },
  {
    file: 'fpdf2-2.9.0-py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/2f/b0/f0e770163d0e635c81e8ba117686e31c6b172715e1185ff00ea2eb0b2f3d/fpdf2-2.9.0-py3-none-any.whl',
    sha256: 'e57f9eb183a61bbfc1a16ccb3eb68654f9ef3de0d9a78e37015a0df2eb29ab89',
    imports: ['fpdf'],
    needs: ['pillow', 'fonttools'],
  },
  {
    file: 'defusedxml-0.7.1-py2.py3-none-any.whl',
    url: 'https://files.pythonhosted.org/packages/07/6c/aa3f2f849e01cb6a001cd8554a88d4c77c5c1a31c95bdf1cf9301e6d9ef4/defusedxml-0.7.1-py2.py3-none-any.whl',
    sha256: 'a352e7e428770286cc899e2542b6cdaedb2b4953ff269a210103ec58f6198a61',
    imports: ['defusedxml'],
    needs: [],
  },
];

interface LockPackage {
  name: string;
  file_name: string;
  sha256: string;
  depends?: string[];
  imports?: string[];
}

const pyodideDir = () => path.dirname(require.resolve('pyodide/package.json'));
const sandboxDir = () => (process.env.DOT_SANDBOX_DIR ? path.resolve(process.env.DOT_SANDBOX_DIR) : path.join(paths.data, 'sandbox'));
const wheelsDir = () => path.join(sandboxDir(), 'wheels');
const runnerPath = () => path.join(ROOT, 'packages', 'daemon', 'assets', 'sandbox', 'runner.mjs');

/** Deno from its npm package for this platform. */
export function denoPath(): string {
  const pkg = path.dirname(require.resolve(`@deno/${process.platform}-${process.arch}/package.json`));
  return path.join(pkg, process.platform === 'win32' ? 'deno.exe' : 'deno');
}

function lock(): { version: string; packages: Record<string, LockPackage> } {
  const dir = pyodideDir();
  const version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version as string;
  const packages = JSON.parse(fs.readFileSync(path.join(dir, 'pyodide-lock.json'), 'utf8')).packages as Record<string, LockPackage>;
  return { version, packages };
}

/** PRELOAD and everything it depends on, by Pyodide package name. */
function closure(packages: Record<string, LockPackage>): string[] {
  const seen = new Set<string>();
  const stack = [...PRELOAD];
  while (stack.length) {
    const n = stack.pop()!;
    if (seen.has(n) || !packages[n]) continue;
    seen.add(n);
    stack.push(...(packages[n].depends ?? []));
  }
  return [...seen].sort();
}

const sha256File = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

async function download(url: string, sha: string, dest: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== sha) throw new Error(`${path.basename(dest)} didn't match its published checksum; not kept.`);
  const tmp = `${dest}.part`;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, dest);
}

let preparing: Promise<void> | null = null;

/** Download (once) and verify every library the sandbox offers. Safe to call repeatedly. */
export function preparePython(onProgress?: (msg: string) => void): Promise<void> {
  if (preparing) return preparing;
  preparing = (async () => {
    const { version, packages } = lock();
    const dir = wheelsDir();
    fs.mkdirSync(dir, { recursive: true });
    const todo: Array<{ url: string; sha: string; file: string }> = [];
    for (const name of closure(packages)) {
      const p = packages[name]!;
      const dest = path.join(dir, p.file_name);
      if (fs.existsSync(dest) && sha256File(dest) === p.sha256) continue;
      todo.push({ url: `https://cdn.jsdelivr.net/pyodide/v${version}/full/${p.file_name}`, sha: p.sha256, file: dest });
    }
    for (const e of EXTRAS) {
      const dest = path.join(dir, e.file);
      if (fs.existsSync(dest) && sha256File(dest) === e.sha256) continue;
      todo.push({ url: e.url, sha: e.sha256, file: dest });
    }
    if (!todo.length) return;
    log.info(`downloading ${todo.length} Python libraries for the code sandbox`);
    let done = 0;
    // A few at a time: fast, without opening dozens of connections.
    const queue = [...todo];
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let t = queue.shift(); t; t = queue.shift()) {
          await download(t.url, t.sha, t.file);
          onProgress?.(`Setting up Python (one-time download): ${++done}/${todo.length}`);
        }
      }),
    );
    log.info('code sandbox libraries ready');
  })().catch((e) => {
    preparing = null;
    throw e;
  });
  return preparing;
}

export interface PythonFile {
  name: string;
  data: Buffer;
}

export interface PythonRun {
  stdout: string;
  stderr: string;
  error: string | null;
  result: string | null;
  files: PythonFile[];
  ms: number;
  timedOut: boolean;
}

const MARK = '\u0000BEARO_RESULT\u0000';
export const MAX_TIMEOUT_S = 300;
let running = 0;
const waiting: Array<() => void> = [];
const MAX_PARALLEL = 2;

/** Run Python in the sandbox. Input files appear in in/ (by name); files it writes come back. */
export async function runPython(code: string, files: PythonFile[], opts: { timeoutMs?: number; signal?: AbortSignal; onProgress?: (msg: string) => void } = {}): Promise<PythonRun> {
  await preparePython(opts.onProgress);
  if (opts.signal?.aborted) throw new Error('Stopped');
  if (running >= MAX_PARALLEL) {
    // A task stopped while waiting its turn leaves the queue instead of running later.
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        opts.signal?.removeEventListener('abort', stop);
        resolve();
      };
      const stop = () => {
        const i = waiting.indexOf(go);
        if (i >= 0) waiting.splice(i, 1);
        reject(new Error('Stopped'));
      };
      waiting.push(go);
      opts.signal?.addEventListener('abort', stop, { once: true });
    });
  }
  if (opts.signal?.aborted) {
    waiting.shift()?.();
    throw new Error('Stopped');
  }
  running++;
  try {
    return await runOnce(code, files, opts);
  } finally {
    running--;
    waiting.shift()?.();
  }
}

async function runOnce(code: string, files: PythonFile[], opts: { timeoutMs?: number; signal?: AbortSignal }): Promise<PythonRun> {
  const { packages } = lock();
  const available = closure(packages);
  const importToPackage: Record<string, string> = {};
  for (const [name, p] of Object.entries(packages)) for (const i of p.imports ?? [name]) importToPackage[i] = name;
  const extraImports: Record<string, string[]> = {};
  for (const e of EXTRAS) for (const i of e.imports) extraImports[i] = e.needs;
  const availableImports = [...new Set([...available.flatMap((n) => packages[n]!.imports ?? [n]), ...EXTRAS.flatMap((e) => e.imports)])].sort();

  const pyDir = pyodideDir();
  const wDir = wheelsDir();
  const denoDir = path.join(sandboxDir(), 'deno');
  fs.mkdirSync(denoDir, { recursive: true });
  // Whatever an earlier run left in web storage goes (the runner also turns it off).
  fs.rmSync(path.join(denoDir, 'location_data'), { recursive: true, force: true });
  const job = {
    pyodideModule: pathToFileURL(path.join(pyDir, 'pyodide.mjs')).href,
    indexURL: `${pyDir.replace(/\\/g, '/')}/`,
    // A plain folder path: Pyodide finds the wheels there and reads them. Given a file: URL it thinks they're
    // missing and tries to download them into it, which the sandbox refuses.
    packageBaseUrl: `${wDir.replace(/\\/g, '/')}/`,
    extraWheels: EXTRAS.map((e) => path.join(wDir, e.file)),
    extraImports,
    importToPackage,
    available,
    availableImports,
    code,
    files: files.map((f) => ({ name: f.name, data: f.data.toString('base64') })),
  };
  const args = [
    'run',
    '--quiet',
    '--no-prompt',
    '--no-remote',
    '--no-npm',
    '--no-config',
    '--no-lock',
    `--allow-read=${pyDir},${wDir}`,
    '--deny-net',
    '--deny-write',
    '--deny-env',
    '--deny-run',
    '--deny-ffi',
    '--deny-sys',
    // JavaScript heap and WebAssembly memory (where Python lives) both capped: 2 GB of 64 KB pages.
    '--v8-flags=--max-old-space-size=1536,--wasm-max-mem-pages=32768',
    runnerPath(),
  ];
  const started = Date.now();
  const timeoutMs = Math.min(MAX_TIMEOUT_S * 1000, Math.max(5_000, opts.timeoutMs ?? 60_000));
  return new Promise<PythonRun>((resolve, reject) => {
    // Nothing of Bearo's environment (API keys, tokens) goes in: only what Windows needs to start a process.
    const env: Record<string, string> = { DENO_DIR: denoDir, DENO_NO_UPDATE_CHECK: '1', NO_COLOR: '1' };
    for (const k of ['SystemRoot', 'SYSTEMROOT', 'windir']) if (process.env[k]) env[k] = process.env[k]!;
    const child = spawn(denoPath(), args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let timedOut = false;
    const kill = () => child.kill('SIGKILL');
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    opts.signal?.addEventListener('abort', kill, { once: true });
    child.stdout.on('data', (d: Buffer) => {
      if (out.length < 60 * 1024 * 1024) out += d.toString('utf8');
    });
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 200_000) err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`Couldn't start the code sandbox: ${errMsg(e)}`));
    });
    child.on('close', () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', kill);
      const ms = Date.now() - started;
      if (opts.signal?.aborted) return reject(new Error('Stopped'));
      const at = out.lastIndexOf(MARK);
      if (timedOut || at < 0) {
        resolve({
          stdout: '',
          stderr: err.slice(-4000),
          error: timedOut ? `Stopped after ${Math.round(timeoutMs / 1000)} s (the time limit).` : `The sandbox ended without a result. ${err.slice(-1500)}`.trim(),
          result: null,
          files: [],
          ms,
          timedOut,
        });
        return;
      }
      try {
        // The code inside can write to this stream itself, so the answer is checked as untrusted input.
        resolve({ ...checkedResult(JSON.parse(out.slice(at + MARK.length).split('\n')[0]!)), ms, timedOut: false });
      } catch (e) {
        reject(new Error(`The sandbox's answer couldn't be read: ${errMsg(e)}`));
      }
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(JSON.stringify(job));
  });
}

const MAX_OUT_FILES = 20;
const MAX_OUT_BYTES = 25 * 1024 * 1024;

/** The runner's answer, held to the limits the runner itself keeps (the code in the sandbox could forge one). */
function checkedResult(raw: unknown): Omit<PythonRun, 'ms' | 'timedOut'> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const files: PythonFile[] = [];
  let total = 0;
  for (const f of Array.isArray(r.files) ? (r.files as Array<{ name?: unknown; data?: unknown }>).slice(0, MAX_OUT_FILES) : []) {
    const name =
      typeof f?.name === 'string'
        ? f.name
            .replace(/\\/g, '/')
            .split('/')
            .filter((x) => x && x !== '.' && x !== '..')
            .join('/')
            .slice(0, 200)
        : '';
    if (!name || typeof f?.data !== 'string') continue;
    const data = Buffer.from(f.data, 'base64');
    if (total + data.length > MAX_OUT_BYTES) break;
    total += data.length;
    files.push({ name, data });
  }
  return {
    stdout: str(r.stdout, 200_000),
    stderr: str(r.stderr, 200_000),
    error: typeof r.error === 'string' ? r.error.slice(0, 10_000) : null,
    result: typeof r.result === 'string' ? r.result.slice(0, 10_000) : null,
    files,
  };
}

/** Libraries the sandbox offers, for the tool description. */
export function pythonLibraries(): string {
  return 'numpy, pandas, scipy, scikit-learn, statsmodels, sympy, networkx, matplotlib, pillow, beautifulsoup4, lxml, regex, pyyaml, xlrd, openpyxl, xlsxwriter, python-docx (docx), python-pptx (pptx), fpdf2 (fpdf), pypdf, tabulate';
}
