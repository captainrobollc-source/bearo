// Sandbox fixes: nothing persists between runs through browser storage, and a stopped run never starts.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const dist = process.argv[2];
const { runPython } = await import(pathToFileURL(path.join(dist, 'sandbox/python.js')).href);
let fails = 0;
const report = (ok, name, extra = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const text = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ?? ''}${r.result ?? ''}`;

const first = await runPython(
  `import js
try:
    js.localStorage.setItem('clara-test', 'left behind')
    print('SET')
except Exception as e:
    print('NO-STORAGE', type(e).__name__)`,
  [],
);
report(/NO-STORAGE/.test(text(first)), 'localStorage is gone inside the sandbox', text(first).trim().slice(0, 120));
const second = await runPython(
  `import js
try:
    print('GOT', js.localStorage.getItem('clara-test'))
except Exception as e:
    print('NO-STORAGE', type(e).__name__)`,
  [],
);
report(!/left behind/.test(text(second)), 'a later run can’t read what an earlier one stored', text(second).trim().slice(0, 120));

const ac = new AbortController();
ac.abort();
const t0 = Date.now();
const stopped = await runPython('print("should not run")', [], { signal: ac.signal }).then(
  (r) => ({ ok: true, r }),
  (e) => ({ ok: false, e }),
);
report((!stopped.ok || !/should not run/.test(text(stopped.r))) && Date.now() - t0 < 3000, 'a run stopped before it starts never runs', stopped.ok ? text(stopped.r).slice(0, 80) : String(stopped.e?.message ?? stopped.e).slice(0, 80));

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
