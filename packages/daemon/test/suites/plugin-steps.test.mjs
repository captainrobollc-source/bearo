// Plugin tests that run their own tool calls ("steps") without the AI, and check what landed in a grid ("expect.cells"),
// on a made-up journal page. No AI provider is configured here: steps tests must run anyway, and a test that asks
// Bearo something must be refused with a clear reason.
// Usage: node test/suites/plugin-steps.test.mjs <daemon build dir>   (with DOT_PLUGINS_DIR set to an empty folder)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(dist, p)).href);
if (!process.env.DOT_PLUGINS_DIR) throw new Error('Set DOT_PLUGINS_DIR to an empty folder (npm test does).');

let fails = 0;
const ok = (cond, name, extra = '') => {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};

// ─── a made-up plugin with a journal page and four tests ───
const PLUGIN = 'journal-helper';
const folder = path.join(process.env.DOT_PLUGINS_DIR, PLUGIN);
fs.mkdirSync(path.join(folder, 'skills'), { recursive: true });
fs.mkdirSync(path.join(folder, 'tests', 'pages'), { recursive: true });
const write = (rel, data) => fs.writeFileSync(path.join(folder, rel), typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`);
write('bearo-plugin.json', { name: PLUGIN, title: 'Journal helper', version: '1.0.0', description: 'Enters journal entries into an example bookkeeping site.', author: 'Bearo test' });
write('skills/enter-journal.md', '---\nname: enter-journal\ndescription: Use when the user asks to enter a journal entry on the example bookkeeping site.\n---\n\nFill each row with browser_fill_cell, then read it back with browser_read_table.\n');

// Accounts must come from the chart of accounts; amounts are shown as "1,200.00"; a negative amount is refused.
write(
  'tests/pages/journal.html',
  `<!doctype html><body style="font:14px sans-serif">
<h2>General Journal</h2>
<table border=1>
  <thead><tr><th>Date</th><th>Account</th><th>Debit</th><th>Credit</th></tr></thead>
  <tbody>
    <tr><td><input class=d></td><td><input class=acct></td><td><input class=amt></td><td><input class=amt></td></tr>
    <tr><td><input class=d></td><td><input class=acct></td><td><input class=amt></td><td><input class=amt></td></tr>
  </tbody>
</table>
<p id=msg role=alert></p>
<script>
  const ACCOUNTS = ['Cash', 'Common Stock', 'Revenue', 'Supplies'];
  const msg = document.getElementById('msg');
  for (const b of document.querySelectorAll('input.acct'))
    b.addEventListener('change', () => {
      const hit = ACCOUNTS.find((a) => a.toLowerCase() === b.value.trim().toLowerCase());
      b.value = hit ?? '';
      msg.textContent = hit ? '' : 'Pick an account from the chart of accounts.';
    });
  for (const b of document.querySelectorAll('input.amt'))
    b.addEventListener('change', () => {
      const n = Number(b.value.replace(/[^\\d.-]/g, ''));
      if (!b.value.trim()) return;
      if (Number.isNaN(n) || n < 0) {
        b.value = '';
        b.setAttribute('aria-invalid', 'true');
        msg.textContent = 'Amounts must be positive.';
        return;
      }
      b.removeAttribute('aria-invalid');
      b.value = n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    });
</script>`,
);
const PAGE = 'https://books.example.com/journal';
const base = { start: PAGE, pages: { [PAGE]: 'tests/pages/journal.html' } };
const cell = (row, column, text, extra = {}) => ({ tool: 'browser_fill_cell', args: { row, column, text, ...extra } });

// Passes: four cells filled, a step that is meant to fail (no such column), and what each cell shows afterwards.
write('tests/journal-entry.json', {
  description: 'Enters a two-line journal entry and checks every cell kept its value.',
  ...base,
  steps: [
    cell('1', 'Account', 'Cash'),
    cell('1', 'Debit', '1200'),
    cell('2', 'Account', 'common stock'),
    cell('2', 'Credit', '1200'),
    { ...cell('1', 'Memo', 'Opening entry'), fails: true },
    { tool: 'browser_read_table', args: {} },
  ],
  expect: {
    cells: [
      { row: '1', column: 'Debit', value: '1,200.00' },
      { row: 'Cash', column: 'Debit', value: '1,200.00' },
      { row: '2', column: 'Account', value: 'Common Stock' },
      { row: '2', column: 'Credit', value: '1,200.00' },
      { row: '2', column: 'Debit', value: '' },
    ],
  },
});
// Fails on a cell: the site throws away an account that isn't in its chart of accounts.
write('tests/unknown-account.json', {
  description: 'An account the site does not have is not kept.',
  ...base,
  steps: [cell('1', 'Account', 'Petty cash'), cell('1', 'Debit', '50')],
  expect: { cells: [{ row: '1', column: 'Account', value: 'Petty cash' }, { row: '1', column: 'Debit', value: '50.00' }] },
});
// Fails on a step: the first one errors though it isn't marked "fails", so the second never runs.
write('tests/step-breaks.json', {
  description: 'A step that errors stops the test there.',
  ...base,
  steps: [cell('1', 'Memo', 'x'), cell('1', 'Debit', '5')],
  expect: { cells: [{ row: '1', column: 'Debit', value: '' }] },
});
// Needs the AI, which isn't set up here.
write('tests/asks-bearo.json', {
  description: 'Asks Bearo to enter the entry itself.',
  request: 'Enter the opening journal entry: debit Cash 1200, credit Common Stock 1200.',
  ...base,
  expect: { skill: 'enter-journal' },
});

await imp('tools/browser.js');
await imp('tools/control.js');
const { plugins } = await imp('plugins/registry.js');
const testing = await imp('plugins/testing.js');
const { checkTest } = await imp('plugins/manifest.js');
const { llm } = await imp('llm/router.js');
await plugins.rescan();

ok(!llm.configured(), 'no AI provider is configured in this suite');
const loaded = plugins.get(PLUGIN);
ok(!!loaded?.manifest, 'the made-up plugin loads', loaded?.errors?.join('; '));

const snap = testing.testsSnapshot(PLUGIN);
const info = (n) => snap.tests.find((t) => t.name === n);
ok(snap.tests.length === 4, 'all four tests are listed', snap.tests.map((t) => t.name).join(', '));
ok(/6 steps, run without the AI/.test(info('journal-entry')?.request ?? ''), 'a steps test is described by its steps, not a request', info('journal-entry')?.request);
ok(snap.tests.every((t) => !t.errors.length), 'every test file is valid', snap.tests.flatMap((t) => t.errors).join('; '));

// The whole set includes a test that needs the AI: refused, saying why.
let refused = null;
try {
  testing.startTests(PLUGIN);
} catch (e) {
  refused = e;
}
ok(refused && /AI provider/.test(refused.message) && /steps/.test(refused.message), 'a run that needs the AI is refused when none is set up', refused?.message);

async function runTest(name) {
  testing.startTests(PLUGIN, name);
  const t0 = Date.now();
  while (Date.now() - t0 < 120_000) {
    await new Promise((r) => setTimeout(r, 250));
    const s = testing.testsSnapshot(PLUGIN);
    if (s.run && !s.run.running) return s.run.results.find((r) => r.test === name) ?? null;
  }
  throw new Error(`${name} didn't finish in 2 minutes`);
}
const checkText = (r) => (r?.checks ?? []).map((c) => `${c.passed ? '✓' : '✗'} ${c.label}${c.detail ? ` (${c.detail})` : ''}`).join(' | ');

const good = await runTest('journal-entry');
ok(good?.passed === true, 'journal-entry passes without the AI', checkText(good));
ok(good?.steps?.length === 6, 'every step ran, in order', (good?.steps ?? []).map((s) => s.tool).join(', '));
ok(good?.steps?.[4]?.error === true && /Memo/.test(good?.steps?.[4]?.result ?? ''), 'the step marked "fails" did fail, and the run went on', good?.steps?.[4]?.result);
ok(/Common Stock/.test(good?.steps?.[5]?.result ?? '') && /1,200\.00/.test(good?.steps?.[5]?.result ?? ''), 'browser_read_table read the filled grid', (good?.steps?.[5]?.result ?? '').slice(0, 200));
ok((good?.checks ?? []).filter((c) => /shows/.test(c.label)).length === 5, 'one check per expected cell', checkText(good));
ok(good?.model == null || good?.model === '', 'no AI model was used', String(good?.model));

const bad = await runTest('unknown-account');
const acct = (bad?.checks ?? []).find((c) => /Account/.test(c.label));
const debit = (bad?.checks ?? []).find((c) => /Debit/.test(c.label));
ok(bad?.passed === false, 'unknown-account fails', checkText(bad));
ok(acct && !acct.passed && /nothing|“”|""/i.test(acct.detail ?? ''), 'the account check says the cell is empty', acct?.detail);
ok(debit?.passed === true, 'the other cell still passes on its own', debit?.detail);
ok(/didn.t keep|refused/i.test(bad?.steps?.[0]?.result ?? ''), 'the step itself said the cell didn’t keep it', bad?.steps?.[0]?.result);

const broke = await runTest('step-breaks');
const ran = (broke?.checks ?? []).find((c) => /Ran the/.test(c.label));
ok(broke?.passed === false, 'step-breaks fails', checkText(broke));
ok(broke?.steps?.length === 1, 'it stopped at the step that failed', `${broke?.steps?.length} steps ran`);
ok(ran && !ran.passed && /Step 1 \(browser_fill_cell\) failed/.test(ran.detail ?? ''), 'the result names the step that failed', ran?.detail);

// The plugin checker Bearo writes for coding agents reads steps tests too (its copy of the checks runs on its own).
const { writeGuide } = await imp('plugins/guide.js');
writeGuide(process.env.DOT_PLUGINS_DIR);
const { spawnSync } = await import('node:child_process');
const cli = spawnSync(process.execPath, [path.join(process.env.DOT_PLUGINS_DIR, 'bearo-dev.mjs'), 'check', PLUGIN], { cwd: process.env.DOT_PLUGINS_DIR, encoding: 'utf8', timeout: 60_000 });
const cliOut = `${cli.stdout ?? ''}${cli.stderr ?? ''}`;
ok(cli.status === 0 && /All good/.test(cliOut) && !/ReferenceError|TypeError|is not defined/.test(cliOut), 'bearo-dev.mjs check passes on a plugin with steps tests', cliOut.replace(/\s+/g, ' ').slice(-300));

// The test file checker.
const exists = () => true;
const steps = [{ tool: 'browser_fill_cell', args: { row: '1', column: 'Debit', text: '5' } }];
const withReply = checkTest('x', { steps, expect: { reply: ['done'] } }, exists);
ok(withReply.errors.some((e) => /doesn't use the AI/.test(e)), 'steps plus "reply" is an error', withReply.errors.join('; '));
const noRequest = checkTest('x', { expect: { url: 'https://x.example.com/' } }, exists);
ok(noRequest.errors.some((e) => /"request" is required/.test(e)), 'a test with neither request nor steps is an error', noRequest.errors.join('; '));
const badFails = checkTest('x', { steps: [{ ...steps[0], fails: 'yes' }], expect: { url: 'https://x.example.com/' } }, exists);
ok(badFails.errors.some((e) => /"fails" must be true or false/.test(e)), '"fails" must be a boolean', badFails.errors.join('; '));
const both = checkTest('x', { request: 'Do it', steps, expect: { url: 'https://x.example.com/' } }, exists);
ok(!both.errors.length && both.warnings.some((w) => /ignored/.test(w)), 'a request next to steps is only a warning', [...both.errors, ...both.warnings].join('; '));
const badCells = checkTest('x', { steps, expect: { cells: [{ row: '1', value: '5' }] } }, exists);
ok(badCells.errors.some((e) => /"expect.cells" #1/.test(e)), 'a cell without a column is an error', badCells.errors.join('; '));

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
