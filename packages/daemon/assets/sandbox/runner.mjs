// Runs one Python job inside Deno with no permissions beyond reading Python itself and its libraries: no network,
// no writing to disk, no environment, no programs, no native code. Bearo starts it with those flags; this file only
// does the work. Input: one JSON job on stdin. Output: one JSON result line on stdout, after MARK.
const MARK = '\u0000BEARO_RESULT\u0000';
const MAX_STREAM = 100_000;
const MAX_FILES = 20;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

// Web storage and the Cache API save to disk even with writing denied: one run could leave something for the next.
for (const k of ['localStorage', 'sessionStorage', 'caches']) {
  try {
    delete globalThis[k];
  } catch {
    Object.defineProperty(globalThis, k, { value: undefined, configurable: false });
  }
}

const job = JSON.parse(new TextDecoder().decode(await new Response(Deno.stdin.readable).arrayBuffer()));

let stdout = '';
let stderr = '';
const add = (which, s) => {
  if (which === 'out') stdout = stdout.length < MAX_STREAM ? stdout + s + '\n' : stdout;
  else stderr = stderr.length < MAX_STREAM ? stderr + s + '\n' : stderr;
};
const finish = (r) => {
  Deno.stdout.writeSync(new TextEncoder().encode(`\n${MARK}${JSON.stringify(r)}\n`));
  Deno.exit(0);
};

/**
 * Python's traceback without Pyodide's own frames, which only say how the code was started: everything before the
 * first frame in the user's code goes.
 */
function cleanError(msg) {
  const lines = String(msg).split('\n');
  const first = lines.findIndex((l) => /^\s*File "main\.py"/.test(l));
  const head = lines.findIndex((l) => l.startsWith('Traceback'));
  const kept = first > 0 ? [head >= 0 && head < first ? lines[head] : 'Traceback (most recent call last):', ...lines.slice(first)] : lines;
  return kept.join('\n').trim().slice(-6000);
}

try {
  const { loadPyodide } = await import(job.pyodideModule);
  const py = await loadPyodide({
    indexURL: job.indexURL,
    packageBaseUrl: job.packageBaseUrl,
    stdout: (s) => add('out', s),
    stderr: (s) => add('err', s),
    env: { HOME: '/home/pyodide', MPLBACKEND: 'Agg' },
  });

  // Pure-Python libraries from PyPI (openpyxl, python-docx…) go straight into site-packages.
  const sitePackages = py.runPython("import sysconfig\nsysconfig.get_paths()['purelib']");
  for (const w of job.extraWheels) py.unpackArchive(await Deno.readFile(w), 'wheel', { extractDir: sitePackages });

  // Load only the compiled libraries the code imports, plus what the imported extras need.
  const imports = py.runPython(`from pyodide.code import find_imports\nfind_imports(${JSON.stringify(job.code)})`).toJs();
  const want = new Set();
  const missing = [];
  for (const name of imports) {
    const top = name.split('.')[0];
    if (job.extraImports[top]) for (const d of job.extraImports[top]) want.add(d);
    else if (job.importToPackage[top]) {
      const pkg = job.importToPackage[top];
      if (job.available.includes(pkg)) want.add(pkg);
      else missing.push(top);
    }
  }
  if (missing.length) {
    finish({
      stdout,
      stderr,
      error: `ModuleNotFoundError: ${missing.join(', ')} isn't installed in the sandbox (it has no internet to fetch it). Available: ${job.availableImports.join(', ')}.`,
      result: null,
      files: [],
    });
  }
  if (want.size) await py.loadPackage([...want], { messageCallback: () => {}, errorCallback: (m) => add('err', m) });

  py.FS.mkdirTree('/work/in');
  py.FS.mkdirTree('/work/out');
  for (const f of job.files) py.FS.writeFile(`/work/in/${f.name}`, Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0)));
  py.runPython("import os\nos.chdir('/work')");

  let error = null;
  let result = null;
  try {
    const r = await py.runPythonAsync(job.code, { filename: 'main.py' });
    if (r !== undefined && r !== null) {
      result = String(r).slice(0, 10_000);
      if (typeof r.destroy === 'function') r.destroy();
    }
  } catch (e) {
    error = cleanError(e?.message ?? e);
  }

  // Charts left open are saved, unless the code already saved images of its own.
  try {
    py.runPython(`
import sys, os
if 'matplotlib.pyplot' in sys.modules:
    _plt = sys.modules['matplotlib.pyplot']
    _saved = [f for f in os.listdir('/work/out') if f.lower().endswith(('.png', '.jpg', '.jpeg', '.svg', '.pdf'))]
    if not _saved:
        for _i, _n in enumerate(_plt.get_fignums()):
            _plt.figure(_n).savefig(f'/work/out/figure-{_i + 1}.png', dpi=120, bbox_inches='tight')
`);
  } catch (e) {
    add('err', `Couldn't save open charts: ${String(e?.message ?? e).split('\n').slice(-1)[0]}`);
  }

  // What to hand back: everything in out/, and files the code wrote next to it (not the inputs).
  const files = [];
  let total = 0;
  const take = (full, rel) => {
    if (files.length >= MAX_FILES) return;
    const data = py.FS.readFile(full);
    if (total + data.length > MAX_FILE_BYTES) return;
    total += data.length;
    let bin = '';
    for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
    files.push({ name: rel, data: btoa(bin) });
  };
  const walk = (dir, rel) => {
    for (const n of py.FS.readdir(dir)) {
      if (n === '.' || n === '..') continue;
      const full = `${dir}/${n}`;
      const st = py.FS.stat(full);
      if (py.FS.isDir(st.mode)) walk(full, rel ? `${rel}/${n}` : n);
      else take(full, rel ? `${rel}/${n}` : n);
    }
  };
  walk('/work/out', '');
  for (const n of py.FS.readdir('/work')) {
    if (n === '.' || n === '..' || n === 'in' || n === 'out') continue;
    const full = `/work/${n}`;
    if (!py.FS.isDir(py.FS.stat(full).mode)) take(full, n);
  }
  finish({ stdout, stderr, error, result, files });
} catch (e) {
  finish({ stdout, stderr, error: `Sandbox error: ${cleanError(e?.message ?? e)}`, result: null, files: [] });
}
